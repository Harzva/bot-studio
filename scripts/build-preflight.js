'use strict';
/**
 * 打包前的空间预检。
 *
 * 为什么要有这一步：磁盘写到 100% 时 hdiutil 仍然会「成功」吐出一个 dmg，
 * 结构看起来正常（trailer 的 koly 块在、imageinfo 能读），但数据流是坏的 ——
 * verify 与 convert 都报 `资源暂时不可用`（EAGAIN）。这类产物最难发现：
 * 大小、文件名、sha256 全都有，只是打不开。所以宁可在开工前就拒绝打包。
 *
 * 判定是纯函数（evaluate），磁盘读数在 CLI 里做，方便单测。
 */

const DEFAULT_REQUIRED_BYTES = 3 * 1024 * 1024 * 1024; // .app 380MB + 快照 105MB + dmg 158MB + 余量

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.abs(bytes), unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  const sign = bytes < 0 ? '-' : '';
  return sign + (value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)) + units[unit];
}

/**
 * @param {{availableBytes:number, requiredBytes?:number}} input
 * @returns {{ok:boolean, known:boolean, availableBytes:number, requiredBytes:number,
 *            shortfallBytes:number, message:string, hint:string}}
 */
function evaluate(input) {
  const availableBytes = input && input.availableBytes;
  const requiredBytes = (input && Number.isFinite(input.requiredBytes))
    ? input.requiredBytes : DEFAULT_REQUIRED_BYTES;
  const known = Number.isFinite(availableBytes);

  // 读不到可用空间时放行但明说，不让一个探测失败把打包彻底堵死。
  if (!known) {
    return {
      ok: true, known: false, availableBytes: NaN, requiredBytes, shortfallBytes: 0,
      message: '无法读到可用磁盘空间，跳过预检（产物完整性仍由 release-check 校验）',
      hint: '',
    };
  }

  const shortfallBytes = Math.max(0, requiredBytes - availableBytes);
  const ok = shortfallBytes === 0;
  return {
    ok, known: true, availableBytes, requiredBytes, shortfallBytes,
    message: ok
      ? '可用空间 ' + formatBytes(availableBytes) + '（打包至少需要 ' + formatBytes(requiredBytes) + '）'
      : '可用空间不足：只剩 ' + formatBytes(availableBytes) + '，还差 ' + formatBytes(shortfallBytes)
        + '（打包至少需要 ' + formatBytes(requiredBytes) + '）',
    hint: ok
      ? ''
      : '磁盘写满时 hdiutil 仍会产出「看起来正常、实际打不开」的 dmg（verify/convert 报 EAGAIN）。'
        + '清理旧构建残留后再打包：rm -rf "${TMPDIR:-/tmp}"/grokbot-build-* "${TMPDIR:-/tmp}"/openbot-src.* '
        + '"${TMPDIR:-/tmp}"/grokbot-dmg-stage-*（保留最近一次构建的 grokbot-build-*，冒烟脚本还要用它里面的 .app）',
  };
}

function checkPath(dir) {
  const fs = require('fs');
  try {
    const stats = fs.statfsSync(dir);
    return evaluate({ availableBytes: stats.bavail * stats.bsize });
  } catch (e) {
    return evaluate({ availableBytes: NaN });
  }
}

if (require.main === module) {
  const dir = process.argv[2] || process.cwd();
  const required = Number(process.env.OPENBOT_BUILD_MIN_FREE || 0);
  const probed = checkPath(dir);
  const verdict = evaluate({
    availableBytes: probed.availableBytes,
    requiredBytes: required > 0 ? required : probed.requiredBytes,
  });
  console.log((verdict.ok ? '空间预检通过：' : '空间预检失败：') + verdict.message);
  if (!verdict.ok) {
    console.error(verdict.hint);
    process.exit(1);
  }
}

module.exports = { evaluate, checkPath, formatBytes, DEFAULT_REQUIRED_BYTES };
