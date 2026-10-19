#!/usr/bin/env node
// Read-only connection guidance. No account credentials, trust changes or model calls.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { createPreviewApi } from './preview-verification-api.mjs';

const messages = {
  OPTIONS_INVALID: '用法：--home PRIVATE_PREVIEW_HOME [--ca PUBLIC_CA_FILE] [--json]',
  RECEIPT_INVALID: '预览记录无效或不是当前用户的独立私有资料，请检查开发启动流程。',
  PREVIEW_RESTART_REQUIRED: '这是旧版预览记录，请用当前开发启动器重启同一资料后再检查。',
  ORIGIN_INVALID: '连接地址必须是明确的预览 IPv4；远程 HTTP、泛监听和带凭据地址不受支持。',
  TLS_METADATA_INVALID: 'HTTPS 证书记录无效或已过期，请核对原开发证书，不要绕过证书错误。',
  CA_REQUIRED: 'HTTPS 检查需要 --ca 指定该预览的公钥 CA（PEM 或 DER），不会自动安装信任。',
  CA_INVALID: '公钥 CA 无效、已过期或与预览记录不一致。',
  TLS_VERIFICATION_FAILED: '证书链或地址验证失败，请核对 CA、证书 SAN 与完整连接地址。',
  HUB_UNREACHABLE: '无法连接预览 Hub，请确认 Mac 服务、网络和端口。',
  HUB_RESPONSE_UNEXPECTED: 'Hub 没有返回预期的设备会话检查状态，请核对开发服务。'
};
const fail = code => { throw Object.assign(new Error(messages[code]), { code }); };
const fingerprint = value => typeof value === 'string' && /^(?:[0-9a-f]{64}|(?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.test(value);
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
function readReceipt(home) {
  let fd;
  try {
    const dir = fs.lstatSync(home);
    if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o777) !== 0o700 ||
        (process.getuid && dir.uid !== process.getuid())) fail('RECEIPT_INVALID');
    fd = fs.openSync(path.join(home, 'receipt.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 32768 ||
        (process.getuid && stat.uid !== process.getuid())) fail('RECEIPT_INVALID');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!value || Array.isArray(value) || value.ok !== true || value.mode !== 'openbot-android-preview' ||
        value.existingAppShared !== false || typeof value.modelCallsEnabled !== 'boolean' ||
        typeof value.home !== 'string' || path.resolve(value.home) !== fs.realpathSync(home)) fail('RECEIPT_INVALID');
    return value;
  } catch (error) {
    if (messages[error.code]) throw error;
    fail('RECEIPT_INVALID');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export async function inspectPreviewConnection({ home, caFile } = {}) {
  if (typeof home !== 'string' || !home) fail('OPTIONS_INVALID');
  const receipt = readReceipt(path.resolve(home));
  if (typeof receipt.hubHost !== 'string') fail('PREVIEW_RESTART_REQUIRED');
  let url;
  try { url = new URL(receipt.hubUrl); } catch { fail('ORIGIN_INVALID'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      net.isIP(url.hostname) !== 4 || url.hostname !== receipt.hubHost || Number(url.hostname.split('.')[0]) === 0 ||
      Number(url.hostname.split('.')[0]) >= 224 || !url.port || Number(url.port) < 1024 ||
      !['http:', 'https:'].includes(url.protocol)) fail('ORIGIN_INVALID');
  if (url.protocol === 'http:' && (url.hostname !== '127.0.0.1' || receipt.tls !== null || caFile)) fail('ORIGIN_INVALID');
  if (url.protocol === 'https:') {
    const tls = receipt.tls;
    if (!tls || tls.host !== url.hostname || tls.subjectAltName !== 'IP Address:' + url.hostname ||
        !fingerprint(tls.fingerprint256) || !fingerprint(tls.caFingerprint256) ||
        typeof tls.caSubject !== 'string' || !tls.caSubject || tls.caSubject.length > 160 || /[\u0000-\u001f\u007f]/.test(tls.caSubject) ||
        !validDate(tls.validFrom) || !validDate(tls.validTo) || !validDate(tls.caValidTo) ||
        Date.parse(tls.validFrom) > Date.now() || Date.parse(tls.validFrom) >= Date.parse(tls.validTo) ||
        Date.parse(tls.validTo) <= Date.now() || Date.parse(tls.validTo) > Date.parse(tls.caValidTo))
      fail('TLS_METADATA_INVALID');
    if (!caFile) fail('CA_REQUIRED');
  }
  let api;
  try { api = createPreviewApi(receipt, caFile); } catch { fail('CA_INVALID'); }
  let response;
  try { response = await api.request('/api/hub/me'); }
  catch (error) {
    fail(/CERT|VERIFY|SELF_SIGNED|ISSUER|TLS|SSL/.test(error.code || '') ? 'TLS_VERIFICATION_FAILED' : 'HUB_UNREACHABLE');
  }
  if (![200, 401].includes(response.status)) fail('HUB_RESPONSE_UNEXPECTED');
  const secure = url.protocol === 'https:';
  return { ok: true, url: api.origin, transport: secure ? 'HTTPS' : 'USB-loopback-HTTP', reachable: true,
    httpStatus: response.status, pairingRequired: response.status === 401, usbRequired: url.hostname === '127.0.0.1',
    accountScope: 'independent-preview-home', modelEnabled: receipt.modelCallsEnabled,
    phoneTrustVerified: false, wifiVerified: false,
    ...(secure ? { caFile: path.resolve(caFile), tls: { caSubject: receipt.tls.caSubject,
      shortCaFingerprint: receipt.tls.caFingerprint256.replaceAll(':', '').slice(0, 16).toUpperCase(),
      validTo: new Date(receipt.tls.validTo).toISOString(), caValidTo: new Date(receipt.tls.caValidTo).toISOString() } } : {}),
    phoneCaFilename: 'OpenBot-CA.cer', phoneCaName: 'OpenBot CA',
    caSettings: '设置 → 安全 → 加密与凭据（或更多安全设置）→ 从存储安装 → CA 证书；不要选 WLAN / VPN 和应用。',
    next: '在手机填写完整 URL；HTTPS 先由本人确认安装公钥 CA，再从高级设置完成设备配对。' };
}
export function formatConnectionGuide(value) {
  const lines = ['手机连接地址：' + value.url, 'Mac 已实际响应 /api/hub/me；这不代表某台手机已配对。',
    '账号：独立联调资料，不自动同步已安装 Mac App 或其他预览账号。',
    'Mac 模型配置：' + (value.modelEnabled ? '已显式启用（本检查不调用模型）' : '未启用')];
  if (value.tls) lines.push('手机安装文件：' + value.phoneCaFilename + '（DER 公钥 CA）', '手机自填名称：' + value.phoneCaName,
    'CA 主题：' + value.tls.caSubject, 'CA SHA-256 前16位：' + value.tls.shortCaFingerprint,
    '服务证书有效至：' + value.tls.validTo, 'CA 有效至：' + value.tls.caValidTo, value.caSettings);
  if (value.usbRequired) lines.push('这是 USB 回环入口，需要 ADB reverse；不能用这个地址宣称同 Wi-Fi 连接。');
  lines.push(value.pairingRequired ? '当前需要配对：打开手机高级设置，发起配对，再由已有授权设备批准。' : '连接检查有效；请在手机高级设置确认自己的设备授权。',
    '本检查不安装系统信任，不证明手机已信任 CA 或已通过 Wi-Fi 验收。');
  return lines.join('\n');
}
async function main() {
  const args = process.argv.slice(2), options = {}; let json = false;
  try {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--json' && !json) { json = true; continue; }
      if (!['--home', '--ca'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(options, args[i].slice(2))) fail('OPTIONS_INVALID');
      options[args[i].slice(2)] = args[++i];
    }
    const value = await inspectPreviewConnection({ home: options.home, caFile: options.ca });
    console.log(json ? JSON.stringify(value) : formatConnectionGuide(value));
  } catch (error) {
    const code = messages[error.code] ? error.code : 'HUB_UNREACHABLE';
    const value = { ok: false, code, message: messages[code] };
    if (json || args.includes('--json')) console.log(JSON.stringify(value));
    else console.error(value.message);
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
