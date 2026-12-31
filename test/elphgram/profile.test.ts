import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readSettings, saveSettings, viewBounds } from '../../src/elphgram/profile.ts'
import { defaults, parseSettings, serverOrigin } from '../../src/elphgram/shared/settings.ts'
import { chatPage, trusted, unreadBadge } from '../../src/elphgram/shared/site.ts'
import { validateNotice } from '../../src/elphgram/shared/notifications.ts'

test('Elphgram only accepts a bare HTTPS server or its Nova web entry point', () => {
  const origin = 'https://nova.example:8443'
  assert.equal(serverOrigin(' HTTPS://Nova.Example:8443/web/  '), origin)
  for (const server of ['http://nova.example', 'https://a@nova.example', 'file:///tmp', 'https://nova.example/web/#chat',
    origin + '/web/123', origin + '?foo', origin + '/other', '', null]) {
    assert.equal(serverOrigin(server), '')
  }
  assert.equal(trusted(origin + '/auth/login', origin), true)
  assert.equal(chatPage(origin + '/auth/login', origin), false)
  assert.equal(chatPage(origin + '/web/chats', origin), true)
  assert.equal(chatPage(origin + '/web2', origin), false)
  assert.equal(chatPage('https://nova.example/web/', origin), false)
})

test('Elphgram profile stores only approved preferences and origin, independently of Nova login', t => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-nova-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'elphgram.json')
  assert.deepEqual(readSettings(file), defaults)
  const settings = { ...defaults, server: 'https://nova.example/web/', password: 'never persist',
    layout: { ...defaults.layout, font: 16, compact: true, extra: 'unexpected' } }
  saveSettings(file, settings)
  const saved = readSettings(file)
  assert.deepEqual(saved, { ...defaults, server: 'https://nova.example', layout: { ...defaults.layout, font: 16, compact: true } })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved)
  assert.deepEqual(parseSettings({ theme: 'bad', layout: { font: -5 }, notifications: { preview: 9 } }), defaults)
})

test('Elphgram viewport stays below Studio tabs and within the host when resizing', () => {
  const rect = { x: 0, y: 105, width: 1200, height: 800 }
  assert.deepEqual(viewBounds(rect, 920, 600), { ...rect, width: 920, height: 495 })
  for (const bad of [null, { ...rect, x: -1 }, { ...rect, y: 48 }, { ...rect, width: Infinity }, { ...rect, height: 0 }]) {
    assert.equal(viewBounds(bad, 920, 600), null)
  }
})

test('Nova unread badge and private notifications do not expose a chat title on the Studio tab', () => {
  assert.equal(unreadBadge('  [3] Chat'), 3)
  assert.equal(unreadBadge('(101) Chat'), 100)
  assert.equal(unreadBadge('Новое сообщение (Имя)'), '•')
  assert.equal(unreadBadge('Личные сообщения'), 0)
  const input = { id: 'ad96b02d-4016-40ea-93c0-10623520864f', kind: 'MESSAGE', title: 'Имя', body: 'Текст' }
  assert.equal(validateNotice(input, defaults.notifications, true), null)
  assert.equal(validateNotice(input, defaults.notifications, false)?.body, 'Новое сообщение')
  assert.equal(validateNotice(input, { ...defaults.notifications, preview: 2 }, false)?.title, 'Elphgram Nova')
  assert.equal(validateNotice(input, { ...defaults.notifications, enabled: false }, false), null)
})
