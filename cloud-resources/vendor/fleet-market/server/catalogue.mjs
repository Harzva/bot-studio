// 真实目录的装载：每次装载都**重新验签**，并把结论放进内存缓存里，缓存只活 5 秒。
//
// 这里刻意不复用 preview/data.js：那是「生成出来的产物」，而服务要在每次请求上回答
// 「现在磁盘上这份内容还是不是那把钥匙签的」。产物没法回答这个问题 —— 它只能回答
// 「生成它的那一刻是什么」。所以服务直接读 templates/ bundles/ 与 registry/index.json。
//
// 三条不可退让：
//   · 目录签名不过 → 整个市场不提供服务（503），绝不把未验签的条目当成正品列出来；
//   · 单个版本验不过 → 只停用那一版，并说明原因，其余照常（一版坏了不该让市场下线）；
//   · 下载前按**目录里登记的摘要**重算一遍内容摘要 —— 缓存省的是流量，不是校验。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateManifest, integrityOf } from '../src/manifest.mjs';
import { validateRegistry, checkRegistrySignature, latestOf, newestOf } from '../src/registry.mjs';
import { verifyJson, describeSignatureCheck, keyIdOf } from '../src/sign.mjs';
import { signatureLifetime, describeLifetime } from '../src/lifetime.mjs';

const DEFAULT_TTL_MS = 5000;

async function pinnedKeysOf(root) {
  try {
    const pub = JSON.parse(await readFile(join(root, 'keys', 'official.public.json'), 'utf8'));
    if (pub.keyId && pub.publicKey && keyIdOf(pub.publicKey) === pub.keyId) return { [pub.keyId]: pub.publicKey };
    return null;
  } catch {
    return null;
  }
}

/**
 * 装载一份目录。返回的 snapshot 里每个版本都带 `status`：
 * `verified` / `unsigned` / `unverified-key` / `digest-mismatch` / `invalid`。
 * 只有 `verified` 能下载与「安装」。
 */
export async function readCatalogue(root, { now = () => Date.now() } = {}) {
  const registryPath = join(root, 'registry', 'index.json');
  let rawText, raw;
  try {
    rawText = await readFile(registryPath, 'utf8');
    raw = JSON.parse(rawText);
  } catch (error) {
    return { ok: false, code: 'registry-unreadable', detail: `${registryPath}：${error.message}` };
  }

  const checkedRegistry = validateRegistry(raw);
  if (!checkedRegistry.ok) {
    return { ok: false, code: 'registry-invalid', detail: checkedRegistry.errors.join('；') };
  }

  const pinned = await pinnedKeysOf(root);
  if (!pinned) {
    // 没有内置公钥就**不能**说这份目录是官方的。这时候提供内容等于让别人随便换一份目录。
    return { ok: false, code: 'no-pinned-key', detail: 'keys/official.public.json 缺失或 keyId 与公钥对不上' };
  }
  const registrySignature = checkRegistrySignature(raw, pinned);
  if (!registrySignature.ok) {
    return { ok: false, code: 'registry-untrusted', detail: describeSignatureCheck(registrySignature) };
  }

  const keys = checkedRegistry.value.keys || {};
  const entries = [];
  const manifests = new Map();
  const problems = [];

  for (const entry of checkedRegistry.value.entries) {
    const versions = [];
    for (const version of entry.versions) {
      const at = `${entry.id}@${version.version}`;
      let status = 'verified';
      let reason = '';
      let rawManifest = null;
      try {
        const text = await readFile(join(root, 'registry', version.url), 'utf8');
        rawManifest = JSON.parse(text);
      } catch (error) {
        status = 'invalid';
        reason = `内容读不出来：${error.message}`;
      }
      if (rawManifest) {
        // 顺序与 docs §7 一致：摘要 → 签名 → 格式。
        // 先算摘要是有道理的：内容被改过时，「与目录登记的摘要不符」比「签名不通过」
        // 更接近事实 —— 后者会让人以为钥匙出了问题，其实是这份内容被人动过。
        const computed = await integrityOf(rawManifest);
        if (computed !== version.integrity) {
          status = 'digest-mismatch';
          reason = `内容摘要 ${computed} 与目录登记的 ${version.integrity} 不符`;
        } else {
          const checked = validateManifest(rawManifest, version.url);
          if (!checked.ok) {
            status = 'invalid';
            reason = checked.errors.join('；');
          } else {
            const publicKey = version.signer ? keys[version.signer] : null;
            if (!publicKey) {
              status = 'unverified-key';
              reason = `签名用的 ${version.signer || '（未署名）'} 不在这份目录的公钥表里`;
            } else {
              const verified = verifyJson(rawManifest, publicKey);
              if (!verified.ok) {
                status = 'failed';
                reason = describeSignatureCheck(verified);
              } else {
                // 目录里的 integrity 是随目录一起签过名的，所以它是权威值；
                // 内容文件被改过（哪怕签名还在原处）都会在前面那条摘要比对上暴露。
                manifests.set(at, checked.value);
              }
            }
          }
        }
      }
      if (status !== 'verified') problems.push({ at, status, reason });
      versions.push({ ...version, status, reason });
    }
    entries.push({ ...entry, versions });
  }

  const lifetime = signatureLifetime(raw);
  const registryDigest = await integrityOf(raw);
  return {
    ok: true,
    at: now(),
    root,
    registry: checkedRegistry.value,
    rawRegistry: raw,
    registryDigest,
    registrySignature,
    lifetime: { ...lifetime, line: describeLifetime(lifetime) },
    entries,
    manifests,
    problems,
    // 能装的才计入：已下架（revoked）与验不过的都在 versions[].status 里
    installable: entries.reduce((total, entry) => total + entry.versions.filter((v) => v.status === 'verified' && v.revoked !== true).length, 0)
  };
}

/** 带 TTL 的读取器。缓存里放的是「刚验过的结论」，5 秒后失效 —— 改了内容不重启也能看到。 */
export function createCatalogue({ root, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  let cached = null;
  let loading = null;
  let loads = 0;

  async function snapshot() {
    if (cached && now() - cached.at < ttlMs) return cached;
    // 并发请求只装载一次：22 个版本各验一次签名，没必要在同一个瞬间做十遍。
    if (loading) return loading;
    loading = readCatalogue(root, { now })
      .then((result) => {
        loads++;
        cached = result;
        return result;
      })
      .finally(() => { loading = null; });
    return loading;
  }

  return {
    snapshot,
    get loads() { return loads; },
    invalidate() { cached = null; },

    /** 找条目。id 里带斜杠（`openbot/writer`），所以按原样比对，不做路径解析。 */
    async entry(id) {
      const snap = await snapshot();
      if (!snap.ok) return null;
      return snap.entries.find((item) => item.id === id) || null;
    },

    /** 详情页看哪一版：默认「会装的那一版」（跳过被撤回的），没有就退到目录里最高的那一版。 */
    async pick(id, wanted = null) {
      const snap = await snapshot();
      if (!snap.ok) return null;
      const entry = snap.entries.find((item) => item.id === id);
      if (!entry) return null;
      const version = wanted
        ? entry.versions.find((item) => item.version === wanted) || null
        : entry.versions.find((item) => item.version === latestOf(entry)) || entry.versions.find((item) => item.version === newestOf(entry)) || null;
      if (!version) return { entry, version: null, manifest: null };
      return { entry, version, manifest: snap.manifests.get(`${entry.id}@${version.version}`) || null };
    },

    /**
     * 取一份可下载的产物：重新读盘 → 重算摘要 → 与目录登记值比对。
     * 只有全部对上才交出去。这是「下载到的是市场承诺的那一份」唯一的保证点。
     */
    async artifact(id, version) {
      const snap = await snapshot();
      if (!snap.ok) return { ok: false, reason: 'catalogue-unavailable' };
      const entry = snap.entries.find((item) => item.id === id);
      if (!entry) return { ok: false, reason: 'no-entry' };
      const record = entry.versions.find((item) => item.version === version);
      if (!record) return { ok: false, reason: 'no-version' };
      if (record.revoked === true) return { ok: false, reason: 'revoked' };
      if (record.status !== 'verified') return { ok: false, reason: 'unverified', detail: record.reason };
      let text, raw;
      try {
        text = await readFile(join(root, 'registry', record.url), 'utf8');
        raw = JSON.parse(text);
      } catch (error) {
        return { ok: false, reason: 'unreadable', detail: error.message };
      }
      const computed = await integrityOf(raw);
      if (computed !== record.integrity) {
        // 装载之后文件被改了。这时候缓存里的结论已经过期，必须作废并如实报出。
        cached = null;
        return { ok: false, reason: 'changed-on-disk', detail: `现在的内容是 ${computed}，目录登记的是 ${record.integrity}` };
      }
      return {
        ok: true,
        text,
        integrity: computed,
        id,
        version,
        name: entry.name,
        kind: entry.kind,
        filename: `${id.split('/').pop()}-${version}.json`
      };
    },

    async logo(id) {
      const snap = await snapshot();
      if (!snap.ok) return null;
      const entry = snap.entries.find((item) => item.id === id);
      return entry && typeof entry.logo === 'string' && entry.logo ? entry.logo : null;
    }
  };
}
