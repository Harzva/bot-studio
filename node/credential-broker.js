#!/usr/bin/env node
'use strict';
// Standalone entry point: no model, channel, desktop, browser or legacy KeyStore API.
const fs = require('node:fs');
const path = require('node:path');
const { AppAuthorizationService } = require('../src/app-authorizations');
const { createGithubProvider } = require('../src/app-connection-github');
const { OpenBaoCredentialProvider } = require('../src/credential-provider-openbao');
const { openCredentialBrokerAuthority } = require('../src/credential-broker-authority');
const { openCredentialBrokerServer } = require('../src/credential-broker-server');

const invalid = () => Object.assign(new Error('Credential broker configuration is unavailable.'), { code: 'BROKER_CONFIGURATION' });
function readPrivate(file) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd), after = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o077) || st.size < 1 || st.size > 16384 ||
        st.dev !== after.dev || st.ino !== after.ino) throw invalid();
    const data = fs.readFileSync(fd, 'utf8').trim();
    if (!data || /[\r\n\0]/.test(data) || fs.fstatSync(fd).size !== st.size) throw invalid();
    return data;
  } catch (_) { throw invalid(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function configuration(file) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || ![0,process.getuid()].includes(st.uid) || (st.mode & 0o022) || st.size > 32768) throw invalid();
    const c = JSON.parse(fs.readFileSync(fd,'utf8'));
    const keys = ['home','adminSocket','runtimeHost','runtimePort','baoAddress','mount','ownerId','tokenFile','metadataPassphraseFile','adminTokenFile','githubClientId'];
    if (!c || Array.isArray(c) || Object.keys(c).length !== keys.length || Object.keys(c).some(k => !keys.includes(k))) throw invalid();
    for (const k of ['home','adminSocket','tokenFile','metadataPassphraseFile','adminTokenFile']) if (typeof c[k] !== 'string' || !path.isAbsolute(c[k])) throw invalid();
    if (!['127.0.0.1','::1','10.203.0.1'].includes(c.runtimeHost) || !Number.isInteger(c.runtimePort) || c.runtimePort < 1024 || c.runtimePort > 65535 ||
        typeof c.githubClientId !== 'string' || c.githubClientId.length > 128) throw invalid();
    return c;
  } catch (_) { throw invalid(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
async function startCredentialBroker(configFile) {
  const c = configuration(configFile), passphrase = readPrivate(c.metadataPassphraseFile), adminToken = readPrivate(c.adminTokenFile);
  if (!/^[a-f0-9]{64}$/.test(adminToken)) throw invalid();
  // Official Agent renews this private token sink. Never cache it across requests.
  const credentialProvider = new OpenBaoCredentialProvider({ address: c.baoAddress, mount: c.mount, ownerId: c.ownerId,
    tokenProvider: async () => readPrivate(c.tokenFile) });
  const github = createGithubProvider({ clientId: c.githubClientId, publicOnly: true });
  const authority = await openCredentialBrokerAuthority({ home: c.home, passphrase, createService: ({getBot}) =>
    new AppAuthorizationService({ dir: path.join(c.home,'authorizations'), passphrase, getBot,
      providers: {github}, credentialProvider }) });
  try {
    // A configured address or running Agent is not evidence of usable storage.
    // No listener is published until the scoped authenticated probe succeeds.
    await credentialProvider.probe();
    if (!(await authority.status()).ready) throw invalid();
    return await openCredentialBrokerServer({ authority, adminToken, adminSocket: c.adminSocket,
      runtimeHost: c.runtimeHost, runtimePort: c.runtimePort, maxConcurrent: 1 });
  } catch (_) { await authority.close(); throw invalid(); }
}
if (require.main === module) {
  let server, closing;
  const stop = () => {
    if (!closing) closing = Promise.resolve(server?.close()).catch(() => { process.stderr.write('Credential broker shutdown requires inspection.\n'); process.exitCode = 1; });
    return closing;
  };
  if (process.argv.length !== 4 || process.argv[2] !== '--config') {
    process.stderr.write('Usage: node credential-broker.js --config /absolute/config.json\n'); process.exitCode = 2;
  } else startCredentialBroker(process.argv[3]).then(s => {
    server = s; process.once('SIGINT', stop); process.once('SIGTERM', stop);
    process.stdout.write('Credential broker private listeners ready.\n');
  }).catch(() => { process.stderr.write('Credential broker startup refused.\n'); process.exitCode = 1; });
}
module.exports = { startCredentialBroker, readPrivate, configuration };
