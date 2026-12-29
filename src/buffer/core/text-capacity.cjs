'use strict';
// A single request can coexist as UTF-8 bytes, decoded JSON, a signed copy,
// compressed data and Base64URL strings. Reserve headroom for these copies
// and bound inflation even when the clipboard is controlled by another app.
const {constants}=require('node:buffer');
const {getHeapStatistics}=require('node:v8');
const maxMessageBytes=Math.floor(Math.min(constants.MAX_STRING_LENGTH/2,getHeapStatistics().heap_size_limit/32));
// Leave room for the snapshot nonce, version, flags and envelope keys.
const maxSnapshotBytes=maxMessageBytes-512;
// readSource ultimately returns a single JS string.
const maxSourceBytes=constants.MAX_STRING_LENGTH;
module.exports={maxMessageBytes,maxSnapshotBytes,maxSourceBytes};
