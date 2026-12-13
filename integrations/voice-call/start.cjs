#!/usr/bin/env node
'use strict';
const path = require('node:path');
const os = require('node:os');
const { createHost } = require('./host.cjs');
const { startServer } = require('./server.cjs');
const sourceHome = process.env.BOTSTUDIO_VOICE_SOURCE_HOME || process.env.OPENBOT_VOICE_SOURCE_HOME || path.join(os.homedir(), 'Library/Application Support/openbot');
const stateHome = process.env.BOTSTUDIO_VOICE_HOME || process.env.OPENBOT_VOICE_HOME || path.join(os.homedir(), 'Library/Application Support/OpenBot Voice');
const port = Number(process.env.BOTSTUDIO_VOICE_PORT || process.env.OPENBOT_VOICE_PORT || 4838);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('INVALID_PORT');
const host = createHost({ sourceHome, stateHome });
if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ bots: host.bots(), primaryId: host.primaryId(), sourceHome, stateHome, port }, null, 2));
} else {
  startServer({ host, stateHome, port }).then(service => {
    console.log('本机配置页（含临时管理凭据，请勿转发）：\n' + service.adminUrl);
    let closing = false;
    const stop = () => { if (!closing) { closing = true; service.close().then(() => process.exit(0), () => process.exit(1)); } };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  }).catch(() => { console.error('语音服务启动失败，请检查端口、只读来源及独立私有目录。'); process.exitCode = 1; });
}
