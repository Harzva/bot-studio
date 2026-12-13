'use strict';

// Shared wire contract only. The existing identity service, team membership and
// room takeover grant remain the sole sources of authority.
const version = 2;
const defaultLeaseMs = 5000;
const maxLeaseMs = 5000;
const renewIntervalMs = 1000;
const queueTimeoutMs = 60000;
const maxExecutionMs = 120000;
const claimFields = Object.freeze(['teamId','deviceId','runId','claimNonce','epoch']);
module.exports = Object.freeze({version,defaultLeaseMs,maxLeaseMs,renewIntervalMs,queueTimeoutMs,maxExecutionMs,claimFields});
