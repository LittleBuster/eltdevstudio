// Paths inside a library are relative to its root, with "/" on every platform.
export type NoteEntry = { path: string; kind: 'note' | 'folder'; modified: number }
export type NoteLibrary = { root: string; entries: NoteEntry[] }
export type NoteDocument = { path: string; text: string; version: string }
export type NotesCommand =
  | { action: 'state' | 'choose' }
  | ({ root: string } & (
      | { action: 'create'; parent: string; kind: NoteEntry['kind']; name: string; text?: string }
      | { action: 'read'; path: string }
      | { action: 'save'; path: string; text: string; version: string }
      | { action: 'rename'; path: string; name: string }
      | { action: 'move'; path: string; parent: string }
      | { action: 'remove'; path: string }
    ))

export type NotesResult = {
  library?: NoteLibrary
  document?: NoteDocument
  path?: string
  error?: string
}
