import { contextBridge, ipcRenderer as ipc, webUtils } from 'electron'
import type { Client } from './shared/ipc.ts'
const api: Client = {
  errorLog: () => ipc.invoke('error-log', 'read'),
  openErrorFolder: () => ipc.invoke('error-log', 'folder'),
  inbox: (command) => ipc.invoke('inbox', command),
  onInboxUpdate: (cb) => {
    ipc.on('inbox-update', (_, state) => cb(state))
  },
  onInboxOpen: (cb) => {
    ipc.on('inbox-open', (_, id, uid) => cb(id, uid))
  },
  mail: (command) => ipc.invoke('mail', command),
  elphgram: (command) => ipc.invoke('elphgram', command),
  elphgramViewport: (rect) => ipc.send('elphgram-viewport', rect),
  onElphgram: (cb) => {
    ipc.on('elphgram-event', (_, event) => cb(event))
  },
  notes: (command) => ipc.invoke('notes', command),
  notePending: (pending) => ipc.send('note-pending', pending),
  validator: (command) => ipc.invoke('validator', command),
  onValidator: (cb) => {
    ipc.on('validator-state', (_, state) => cb(state))
  },
  serial: (command) => ipc.invoke('serial', command),
  onSerial: (cb) => {
    ipc.on('serial-event', (_, event) => cb(event))
  },
  closeWindow: () => ipc.send('close-window'),
  tftp: (command) => ipc.invoke('tftp', command),
  onTftp: (cb) => {
    ipc.on('tftp-state', (_, state) => cb(state))
  },
  ovirt: (request) => ipc.invoke('ovirt', request),
  onSessionPolicy: (cb) => {
    ipc.on('session-policy', (_, id, allowed) => cb(id, allowed))
  },
  codex: (request) => ipc.invoke('codex', request),
  prepareFile: (name, data) => ipc.invoke('chat-prepare-file', name, data),
  discardFile: (id) => ipc.send('chat-discard-file', id),
  onCodex: (cb) => {
    ipc.on('codex-event', (_, event) => cb(event))
  },
  onScreenRequest: (cb) => {
    ipc.on('screen-request', (_, request) => cb(request))
  },
  screenReply: (id, sessionId, url) => ipc.send('screen-reply', id, sessionId, url),
  onVmInput: (cb) => {
    ipc.on('vm-input', (_, request) => cb(request))
  },
  vmInputReply: (id, sessionId, error) => ipc.send('vm-input-reply', id, sessionId, error),
  appUpdate: (action) => ipc.invoke('app-update', action),
  onAppUpdate: (cb) => {
    ipc.on('app-update-state', (_, state) => cb(state))
  },
  buffer: (request) => ipc.invoke('buffer', request),
  onBuffer: (cb) => {
    ipc.on('buffer-state', (_, state) => cb(state))
  },
  ready: () => ipc.send('ready'),
  terminalRestored: (result) => ipc.send('terminal-restored', result),
  firstFrame: (id, success) => ipc.send('first-frame', id, success),
  open: () => ipc.send('open'),
  sendFile: (sessionId) => ipc.send('send-file', sessionId),
  cancelFile: (sessionId, id) => ipc.send('cancel-file', sessionId, id),
  onFileTransfer: (cb) => {
    ipc.on('file-transfer', (_, sessionId, transfer) => cb(sessionId, transfer))
  },
  drop: (files) =>
    ipc.send(
      'drop',
      files.slice(0, 16).map((file) => webUtils.getPathForFile(file)),
    ),
  connect: (id) => ipc.send('connect', id),
  abort: (id) => ipc.send('abort', id),
  close: (id) => ipc.send('close', id),
  active: (id, on) => ipc.send('active', id, on),
  clipboard: (id, on) => ipc.send('clipboard', id, on),
  fullscreen: () => ipc.send('fullscreen'),
  screenshot: (bytes) => ipc.invoke('screenshot', bytes),
  onOpen: (cb) => {
    ipc.on('session', (_, session) => cb(session))
  },
  onError: (cb) => {
    ipc.on('problem', (_, msg) => cb(msg))
  },
  onEnd: (cb) => {
    ipc.on('ended', (_, id, msg) => cb(id, msg))
  },
  onAction: (cb) => {
    ipc.on('action', (_, action) => cb(action))
  },
  onFullscreen: (cb) => {
    ipc.on('fullscreen', (_, on, restored) => cb(on, restored))
  },
  onTransfer: (cb) => {
    ipc.on('transfer', (_, id, rx, tx) => cb(id, rx, tx))
  },
  smoke: (phase) => ipc.send('smoke', phase),
}
ipc.on('channel', (event, id) => window.postMessage({ kind: 'spice-port', id }, '*', event.ports))
contextBridge.exposeInMainWorld('spice', api)
