'use strict';
// Eltex Developer Studio host adaptation of LittleBuster/buffer512 v1.5.1 (99177f5).
// See README.md in this directory for source provenance and boundaries.
// No macOS clipboard fallback. The caller supplies the pinned SPICE board.
const {createServices}=require('./services.cjs');
const {makeStore}=require('./profile.cjs');
const {createUpdates}=require('./updates.cjs');
const {createApp,LIMIT}=require('./protocol.cjs');
const {createSessionClient}=require('./mcp-session.cjs');
const {serveMcp}=require('./mcp-server.cjs');
const {allTools}=require('./dev-tools.cjs');

module.exports={createServices,makeStore,createUpdates,createApp,createSessionClient,serveMcp,allTools,LIMIT};
