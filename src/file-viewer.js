/**
 * 文件查看器：类型识别、空间路径解析、以及与 opaque-file-broker 统一的视图句柄门面。
 *
 * 纯逻辑模块，不接触 Electron；底层能力与令牌存储统一收口到 src/opaque-file-broker.js，
 * 渲染层永远拿不到真实路径 —— 只使用同一令牌签发的 openbot-view:// 与 openbot-file:// 句柄。
 */
'use strict';

const {
  OPAQUE_FILE_SCHEME,
  VIEW_SCHEME,
  KINDS,
  EXT_KIND,
  IMPORT_LIMITS,
  TEXT_IMPORT_EXT,
  MEDIA_IMPORT_EXT,
  extOf,
  sniffKind,
  importKindForFile,
  resolveSpaceFile,
  openSpaceFile,
  createTokenStore,
  buildUri,
  parseUri,
  buildViewUrl,
  parseViewUrl,
  createOpaqueFileBroker,
} = require('./opaque-file-broker');

/**
 * Issue one unified capability handle on the shared broker returning both `uri` (`openbot-file://`)
 * and `viewUrl` (`openbot-view://`) backed by the same underlying token.
 */
function issueViewerHandle(broker, { viewId = 'file-viewer', botId, name, writable = false } = {}) {
  if (!broker || typeof broker.issue !== 'function') {
    throw new Error('需要有效的 OpaqueFileBroker 实例');
  }
  return broker.issue({ viewId, botId, name, writable });
}

/**
 * Resolve and open an `openbot-view://` or `openbot-file://` handle into a pinned descriptor (`fd`)
 * through the unified broker without minting duplicate viewer tokens.
 */
function resolveViewerStream(broker, urlOrUri, { viewId } = {}) {
  if (!broker) {
    throw new Error('需要有效的 OpaqueFileBroker 实例');
  }
  const target = String(urlOrUri || '');
  if (target.startsWith(`${VIEW_SCHEME}:`)) {
    return broker.resolveViewStream(target, { viewId });
  }
  return broker.openStream(target, { viewId });
}

module.exports = {
  OPAQUE_FILE_SCHEME,
  VIEW_SCHEME,
  KINDS,
  EXT_KIND,
  IMPORT_LIMITS,
  TEXT_IMPORT_EXT,
  MEDIA_IMPORT_EXT,
  extOf,
  sniffKind,
  importKindForFile,
  resolveSpaceFile,
  openSpaceFile,
  createTokenStore,
  buildUri,
  parseUri,
  buildViewUrl,
  parseViewUrl,
  createOpaqueFileBroker,
  issueViewerHandle,
  resolveViewerStream,
};
