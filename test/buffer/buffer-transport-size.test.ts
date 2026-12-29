import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { listen } from '../../src/buffer/transport.ts'

for (const embedded of [false, true]) {
  test(
    `${embedded ? 'embedded' : 'external'} MCP carries multi-MiB project text over stdio and IPC`,
    {
      timeout: 30000,
    },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'eds-mcp-size-'))
      const token = randomUUID()
      const stop = listen(
        root,
        (modes) => {
          assert.equal(!!modes.embedded, embedded)
          return {
            async call(name, args) {
              assert.equal(name, 'create_file')
              assert.ok(typeof args.content === 'string')
              return args.content
            },
            close() {},
          }
        },
        assert.fail,
        (value) => value === token,
      )
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { serveStdio } from ${JSON.stringify(new URL('../../src/buffer/stdio.ts', import.meta.url).href)}
       await serveStdio(process.argv[1], 'test', process.argv.slice(2))`,
          root,
          '--mcp',
          ...(embedded ? ['--embedded'] : []),
        ],
        { env: { ...process.env, SPICEBRIDGE_SESSION: token }, stdio: ['pipe', 'pipe', 'inherit'] },
      )
      const closed = once(child, 'close')
      t.after(async () => {
        if (child.exitCode === null) child.kill()
        await closed
        stop()
        if (process.platform !== 'win32') {
          const id = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)
          rmdirSync(join('/tmp', 'spicebridge512-' + id))
        }
        rmdirSync(root)
      })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
      async function ask(id: number, method: string, params: Record<string, unknown>) {
        send({ id, method, params })
        const { value, done } = await lines.next()
        assert.equal(done, false, 'MCP closed before replying')
        const reply = JSON.parse(value)
        assert.equal(reply.id, id, reply.error?.message)
        return reply.result
      }
      await ask(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      })
      send({ method: 'notifications/initialized' })
      // UTF-8 bytes and JSON escapes span many reads. A smaller follow-up must
      // still reach the same peer without stale bytes from the first request.
      const large = '/* Прошивка 🛠 */\n'.repeat(100000)
      assert.ok(Buffer.byteLength(large) > 2 * 1024 * 1024)
      for (const [id, content] of [
        [2, large],
        [3, 'int main() {}\n'],
      ] as const) {
        const result = await ask(id, 'tools/call', { name: 'create_file', arguments: { path: 'a.c', content } })
        assert.equal(result.isError, false, result.content[0].text)
        assert.equal(result.content[0].text, content)
      }
      child.stdin.end()
      assert.equal((await closed)[0], 0)
    },
  )
}
