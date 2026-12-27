import type { Board } from './core/index.cjs'

// Buffer512 peers poll a shared, last-writer-wins UTF-8 register. One register
// lives for exactly one channel binding. Replaying a read never touches macOS.
export class DirectBoard implements Board {
  readonly backend = 'spice'
  private value = ''
  private send?: (text: string) => void
  constructor(send: (text: string) => void) {
    this.send = send
  }
  accept(text: string) {
    // Drop unrelated text copied in the guest instead of retaining it in the host.
    if (this.send)
      this.value = /^(?:T51|[BCEHIJKPQRW]512) /.test(text) && Buffer.byteLength(text) <= 65536 ? text : ''
  }
  async read(limit = 4096, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.send) throw Error('Канал SPICE закрыт.')
    return Buffer.byteLength(this.value) <= limit ? this.value : ''
  }
  async write(text: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.send) throw Error('Канал SPICE закрыт.')
    if (Buffer.byteLength(text) > 65536) throw Error('Слишком большой пакет Buffer512.')
    this.send(text)
    this.value = text
  }
  close() {
    this.send = undefined
    this.value = ''
  }
}
