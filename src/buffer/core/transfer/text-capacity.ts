// A single request can coexist as UTF-8 bytes, decoded JSON, a signed copy,
// compressed data and Base64URL strings. Reserve headroom for these copies
// and bound inflation even when the clipboard is controlled by another app.
import { constants } from 'node:buffer'
import { getHeapStatistics } from 'node:v8'
export const maxMessageBytes = Math.floor(
  Math.min(constants.MAX_STRING_LENGTH / 2, getHeapStatistics().heap_size_limit / 32),
)
// Leave room for the snapshot nonce, version, flags and envelope keys.
export const maxSnapshotBytes = maxMessageBytes - 512
// readSource ultimately returns a single JS string.
export const maxSourceBytes = constants.MAX_STRING_LENGTH
