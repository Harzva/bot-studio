'use strict';
// This candidate only constructs one new SSH connection. It does not persist
// preferences, manage a tunnel, authenticate a Node, or replace live sessions.
const net = require('node:net');
const path = require('node:path');
const POLICY_ENV = 'OPENBOT_SSH_ROUTE_V1';
function invalid(reason) { throw Object.assign(new Error(reason), { code: 'INVALID_ENROLLED_ROUTE' }); }
function trustedName(s) { return typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}$/.test(s) && !s.includes('..'); }
function targetName(s) { return typeof s === 'string' && /^(?:[A-Za-z_][A-Za-z0-9_-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/.test(s) && !s.includes('..'); }
function validate(record) {
  if (!record || !trustedName(record.hostKeyAlias) || !targetName(record.target) ||
      !/^[a-f0-9]{64}$/.test(record.machine || '') || !trustedName(record.nodeId) ||
      !Array.isArray(record.routes) || !record.routes.length || record.routes.length > 8) invalid('Missing trusted node binding or invalid routes');
  const seen = new Set();
  const routes = record.routes.map(r => {
    if (!r || !['lan', 'mesh'].includes(r.kind) || net.isIP(r.host) === 0 || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) invalid('Invalid route');
    const k = r.host + ':' + r.port; if (seen.has(k)) invalid('Duplicate route'); seen.add(k);
    return Object.freeze({kind:r.kind, host:r.host, port:r.port});
  });
  if (!routes.some(r=>r.kind==='lan') || !routes.some(r=>r.kind==='mesh')) invalid('Both LAN and mesh must be enrolled');
  return Object.freeze({target:record.target, hostKeyAlias:record.hostKeyAlias, machine:record.machine, nodeId:record.nodeId, routes:Object.freeze(routes)});
}
function buildSshInvocation(record, lanPriority, {env=process.env,proxyDirectory=__dirname}={}) {
  if (typeof lanPriority !== 'boolean') invalid('Preference must be boolean');
  const binding = validate(record);
  const routes = lanPriority ? [...binding.routes.filter(r=>r.kind==='lan'), ...binding.routes.filter(r=>r.kind==='mesh')] : [...binding.routes];
  // The command string contains only this installation-controlled path. Route
  // addresses never enter a shell, and override the old per-host ProxyCommand.
  const py = path.join(proxyDirectory, 'route-proxy.py');
  if (/[\x00-\x1f\x7f%]/.test(py)) invalid('Proxy script path cannot contain SSH expansion or control characters');
  const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  const proxy = '/usr/bin/python3 ' + shellQuote(py);
  const options = ['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','PermitLocalCommand=no',
    '-o','ControlMaster=no','-o','ControlPath=none','-o','ProxyJump=none',
    '-o','HostKeyAlias='+binding.hostKeyAlias,'-o','ProxyCommand='+proxy];
  return {target:binding.target, options, env:{...env,[POLICY_ENV]:JSON.stringify(routes)}, expectedMachine:binding.machine, expectedNodeId:binding.nodeId};
}
module.exports={buildSshInvocation,validate,POLICY_ENV};
