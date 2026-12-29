// Run after npm run build:native. All connections stay on the loopback interface.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createServer } from 'node:tls'
import { promisify } from 'node:util'

const run = promisify(execFile)
const addon = join(import.meta.dirname, '../../build/spice.node')
const temporary = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sb512-native-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('BGRX damage, clipping, pitch, and RGB555/565 frames', (t) => {
  const mac = process.platform === 'darwin'
  const exe = join(temporary(t), process.platform === 'win32' ? 'surface.exe' : 'surface')
  const packages = ['spice-protocol', 'gio-2.0']
  if (!mac) packages.push('spice-client-glib-2.0')
  const flags = execFileSync('pkg-config', ['--cflags', ...packages], { encoding: 'utf8' })
  execFileSync(process.env.CXX || (mac ? 'clang++' : 'g++'), [
    '-std=c++17',
    '-DNOMINMAX',
    ...(mac ? ['-Ibuild/spice-cache/spice-gtk-0.43/src', '-Ibuild/spice-cache/out/src'] : []),
    ...flags.trim().split(/\s+/),
    join(import.meta.dirname, '../../native/surface_test.cc'),
    '-o',
    exe,
  ])
  execFileSync(exe)
})

test('the addon rejects missing endpoints and TLS without a TLS port', () => {
  const client = createRequire(import.meta.url)(addon)
  assert.throws(() => client.connect({ host: '127.0.0.1' }, () => {}))
  assert.throws(() => client.connect({ host: '127.0.0.1', port: 1, secureChannels: ['all'] }, () => {}))
})

test('SPICE file transfer delivers binary and empty files, supports cancellation and guest refusal', async (t) => {
  // The native client allows a single session per process, just like the app worker.
  await run(process.execPath, [join(import.meta.dirname, 'file-transfer-test.ts'), temporary(t)], {
    timeout: 15000,
    env: { ...process.env, SPICE_PROXY: '', GST_PLUGIN_SYSTEM_PATH_1_0: '', GST_PLUGIN_PATH_1_0: '' },
  })
})

test('SPICE TLS checks a temporary test CA, host subject and IP address', async (t) => {
  const dir = temporary(t)
  writeFileSync(
    join(dir, 'test.conf'),
    [
      '[req]',
      'prompt = no',
      'distinguished_name = subject',
      'x509_extensions = extensions',
      '[subject]',
      'CN = sb512-test',
      '[extensions]',
      'subjectAltName = IP:127.0.0.1',
      '',
    ].join('\n'),
  )
  await run(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-x509',
      '-days',
      '1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
      '-config',
      'test.conf',
    ],
    { cwd: dir },
  )
  const cert = readFileSync(join(dir, 'cert.pem'), 'utf8')
  const key = readFileSync(join(dir, 'key.pem'))

  for (const hostSubject of [undefined, 'CN=sb512-test', 'CN=mismatch']) {
    await t.test(hostSubject ?? 'IP SAN', async (t) => {
      // Only a TLS endpoint is needed. Stop once the SPICE link header arrives.
      let prefix = ''
      const server = createServer({ cert, key }, (socket) => {
        socket.on('error', () => {}) // The client closes as soon as the test ends.
        socket.on('data', (data) => {
          prefix += data.toString('latin1')
          if (prefix.length >= 4) socket.end()
        })
      })
      t.after(() => server.close())
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const options = { host: '127.0.0.1', tlsPort: address.port, ca: cert, hostSubject }
      // The app also uses a fresh process for every connection.
      const { stdout } = await run(
        process.execPath,
        [
          '-e',
          `
        const spice = require(process.argv[1])
        spice.connect(JSON.parse(process.argv[2]), e => console.log(JSON.stringify(e)))
      `,
          addon,
          JSON.stringify(options),
        ],
        {
          timeout: 10000,
          env: { ...process.env, SPICE_PROXY: '', GST_PLUGIN_SYSTEM_PATH_1_0: '', GST_PLUGIN_PATH_1_0: '' },
        },
      )
      assert.match(stdout, /"type":"disconnected"/)
      if (hostSubject === 'CN=mismatch') {
        assert.match(stdout, /"type":"error".*TLS/)
        assert.equal(prefix, '')
      } else {
        assert.equal(prefix.slice(0, 4), 'REDQ')
      }
    })
  }
})
