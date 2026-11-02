#!/usr/bin/env node
// Connection guidance reads the profile without account/trust changes or model
// calls. Only an explicit --qr-out creates a new local presentation file.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { createPreviewApi } from './preview-verification-api.mjs';
import connectionQr from '../src/preview-connection-qr.js';

const messages = {
  OPTIONS_INVALID: '用法：--home PRIVATE_PREVIEW_HOME [--ca PUBLIC_CA_FILE] [--json] [--qr-out /ABSOLUTE/phone-connect.html]',
  QR_URL_INVALID: '连接地址不适合生成手机扫码入口，请先完成连接检查。',
  QR_UNAVAILABLE: 'USB 回环地址不能作为同 Wi-Fi 扫码入口，请改用 Mac 的 HTTPS 局域网地址。',
  QR_GENERATION_FAILED: '无法生成本地二维码，请使用连接检查提供的地址。',
  QR_TEMPLATE_INVALID: '本地扫码页面模板不可用，请核对当前源码。',
  QR_OUTPUT_INVALID: '二维码页面需要现有目录中的绝对 .html 文件路径。',
  QR_OUTPUT_EXISTS: '二维码页面文件已存在，请选择另一个文件名；不会覆盖原文件。',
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
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
function expectedSessionResponse(response, origin) {
  const body = response.body;
  if (!record(body)) return false;
  if (response.status === 401) return body.ok === false && body.code === 'HUB_UNAUTHORIZED';
  return response.status === 200 && body.ok === true && identifier(body.hubId) && body.issuer === origin &&
    record(body.user) && identifier(body.user.id) && identifier(body.deviceId);
}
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
    if (error instanceof SyntaxError || error.message === 'Hub returned invalid JSON') fail('HUB_RESPONSE_UNEXPECTED');
    fail(/CERT|VERIFY|SELF_SIGNED|ISSUER|TLS|SSL/.test(error.code || '') ? 'TLS_VERIFICATION_FAILED' : 'HUB_UNREACHABLE');
  }
  if (!expectedSessionResponse(response, api.origin)) fail('HUB_RESPONSE_UNEXPECTED');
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
  else lines.push('手机与 Mac 需处于可互通的同一局域网，Mac 可以连接网线；访客 Wi-Fi、校园网可能阻止互访。');
  lines.push(value.pairingRequired ? '当前需要配对：打开手机高级设置，发起配对，再由已有授权设备批准。' : '连接检查有效；请在手机高级设置确认自己的设备授权。',
    '本检查不安装系统信任，不证明手机已信任 CA 或已通过 Wi-Fi 验收。');
  return lines.join('\n');
}
async function main() {
  const args = process.argv.slice(2), options = {}; let json = false;
  try {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--json' && !json) { json = true; continue; }
      if (!['--home', '--ca', '--qr-out'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(options, args[i].slice(2))) fail('OPTIONS_INVALID');
      options[args[i].slice(2)] = args[++i];
    }
    const value = await inspectPreviewConnection({ home: options.home, caFile: options.ca });
    const qrFile = options['qr-out'] ? connectionQr.writeConnectionQrPage(value, options['qr-out']) : null;
    if (json) console.log(JSON.stringify(qrFile ? { ...value, qrFile } : value));
    else {
      let guide = formatConnectionGuide(value);
      if (connectionQr.connectionQrAvailable(value)) guide += '\n\n手机相机扫码打开连接页：\n' + connectionQr.createConnectionQr(value).terminal;
      if (qrFile) guide += '\n二维码页面：' + pathToFileURL(qrFile).href;
      console.log(guide);
    }
  } catch (error) {
    const code = messages[error.code] ? error.code : 'HUB_UNREACHABLE';
    const value = { ok: false, code, message: messages[code] };
    if (json || args.includes('--json')) console.log(JSON.stringify(value));
    else console.error(value.message);
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
