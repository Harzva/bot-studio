'use strict';

// Electron gives virtual ASAR and physical unpacked paths separate module-cache
// identities. Forward every virtual load to the one configured physical module.
const physicalFile = __filename.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked');
if (physicalFile !== __filename) {
  module.exports = require(physicalFile);
} else {

const path = require('node:path');
const { defaultRelease, engineDirectory, verifyInstalledSync } = require('./office-runtime-integrity');
const { physicalLocation, explicitOrDefaultRoot } = require('./office-runtime-paths');
let configuredRoot;

// Main and the patched kit must load this exact physical module. A dedicated
// subprocess receives only the explicit component home, never a global search
// path or NODE_OPTIONS hook. Direct CLI use can select the ordinary profile
// through the same pure path calculation as bin/openbot-office.cjs.
function configureOfficeRuntime(root) {
  const previous = configuredRoot;
  configuredRoot = root === undefined ? undefined : physicalLocation(root);
  return previous;
}

function resolveEnginePackage(name) {
  if (name !== defaultRelease.name || process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw Object.assign(new Error('This Bot Studio Office component does not support the requested platform.'), { code: 'OFFICE_RUNTIME_UNSUPPORTED' });
  }
  try {
    const root = physicalLocation(configuredRoot || explicitOrDefaultRoot());
    const engine = engineDirectory(root);
    physicalLocation(engine);
    const checked = verifyInstalledSync(root);
    if (!checked.ok) throw Object.assign(new Error(checked.errors.slice(0, 3).join('; ')), { code: checked.state === 'missing' ? 'ENOENT' : 'OFFICE_RUNTIME_INTEGRITY' });
    return path.join(engine, 'package.json');
  } catch (cause) {
    const missing = cause.code === 'ENOENT';
    throw Object.assign(new Error(missing
      ? 'Office 文档组件尚未安装。请在设置 → 应用 → Office 文档组件中下载，或导入离线安装包。 / Office engine is not installed. Open Settings → Apps → Office documents to download or import its offline package.'
      : 'Office 文档组件未通过校验，原文件已保留。请在设置 → 应用 → Office 文档组件中查看恢复提示。 / Office engine verification failed; existing files are preserved. Open Settings → Apps → Office documents for recovery details.', { cause }), {
      code: missing ? 'OFFICE_RUNTIME_REQUIRED' : 'OFFICE_RUNTIME_INVALID'
    });
  }
}

module.exports = { configureOfficeRuntime, resolveEnginePackage };

}
