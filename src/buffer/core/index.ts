// Eltex Developer Studio host adaptation of LittleBuster/buffer512.
// See README.md in this directory for source provenance and boundaries.
// No macOS clipboard fallback. The caller supplies the pinned SPICE board.
export { createServices } from './storage/services.ts'
export { makeStore } from './storage/profile.ts'
export { createUpdates } from './storage/updates.ts'
export { createApp, LIMIT } from './transfer/protocol.ts'
export { createSessionClient } from './mcp/mcp-session.ts'
export { serveMcp } from './mcp/mcp-server.ts'
export { allTools } from './tools/dev-tools.ts'
export type { Activity, Board, Call, SessionClient } from './types.ts'
