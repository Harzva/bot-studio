#!/usr/bin/env node
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { toNodeHandler } from 'better-auth/node';
import { createIdentityService } from './index.mjs';
import { createSMTPDelivery } from './smtp.mjs';
import { createAgentlyDelivery } from './agently.mjs';
import { loadSSOConfig } from './sso-config.mjs';

const { values } = parseArgs({ options: {
  host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '4319' },
  data: { type: 'string', default: './identity-data' },
} });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
let identity, delivery;
try {
  const provider = process.env.MAIL_PROVIDER || 'smtp';
  if (!['smtp','agently'].includes(provider)) throw new Error('Invalid mail provider');
  delivery = provider === 'agently' ? createAgentlyDelivery() : createSMTPDelivery();
  const hostURL = values.host.includes(':') ? `[${values.host}]` : values.host;
  const baseURL = process.env.BETTER_AUTH_URL || `http://${hostURL}:${port}`;
  const trustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  identity = await createIdentityService({ dir: resolve(values.data), baseURL,
    secret: process.env.BETTER_AUTH_SECRET, sendOTP: delivery.sendOTP, trustedOrigins,
    ssoProviders: loadSSOConfig(process.env.OPENBOT_SSO_CONFIG) });
  const server = createServer(toNodeHandler(identity));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.listen(port, values.host, () => console.log(`OpenBot identity listening on ${values.host}:${port}`));
  const stop = () => { const cleaned = delivery.close(); server.close(async () => { await cleaned; identity.close(); process.exit(0); }); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.on('error', () => { console.error('Identity HTTP server failed'); stop(); });
} catch {
  identity?.close(); delivery?.close();
  console.error('Identity startup failed: check private secret, mail provider, SSO configuration, URL and data directory');
  process.exitCode = 1;
}
