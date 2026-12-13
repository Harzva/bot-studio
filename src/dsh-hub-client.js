'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');

const HUB = 'https://dsh.fish';
const REGISTRY = 'https://registry.npmjs.org/';
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._~-]*\x2f)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;
const COMMIT = /^[a-f0-9]{40}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });

function artifactId(value) {
  if (typeof value !== 'string' || !/^(?:@[a-z0-9_.-]+\x2f)?[a-z0-9][a-z0-9._:-]{0,199}$/i.test(value) ||
      value.length > 220 || value.includes('..')) throw fail('DSH_HUB_INVALID', '无效的 dsh.fish 插件标识。');
  return value;
}

function identity(id) {
  id = artifactId(id);
  return { id: 'hub-' + createHash('sha256').update(id).digest('hex').slice(0, 40),
    indexUrl: HUB + '/api/v1/artifacts/' + encodeURIComponent(id) + '/install-plan' };
}

function entryArtifact(entry) {
  if (entry?.resolved !== true || typeof entry.source?.indexUrl !== 'string') return null;
  try {
    const match = /^https:\/\/dsh\.fish\/api\/v1\/artifacts\/([^/]+)\/install-plan$/.exec(entry.source.indexUrl);
    if (!match) return null;
    const id = artifactId(decodeURIComponent(match[1]));
    const expected = identity(id);
    return expected.id === entry.id && expected.indexUrl === entry.source.indexUrl ? id : null;
  } catch (_) { return null; }
}

async function readJson(fetchImpl, url, signal, maxBytes = 512 * 1024) {
  const timeout = AbortSignal.timeout(15000);
  const effective = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    effective.throwIfAborted();
    const response = await fetchImpl(url, { signal: effective, redirect: 'error', credentials: 'omit',
      headers: { accept: 'application/json' } });
    if (!response.ok) throw fail(response.status === 404 ? 'DSH_HUB_NOT_FOUND' : 'DSH_HUB_HTTP', 'dsh.fish 插件资料请求未成功。');
    if (Number(response.headers.get('content-length')) > maxBytes || !response.body) throw fail('DSH_HUB_RESPONSE', '插件目录资料超过限制。');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      effective.throwIfAborted();
      size += chunk.byteLength;
      if (size > maxBytes) throw fail('DSH_HUB_RESPONSE', '插件目录资料超过限制。');
      chunks.push(Buffer.from(chunk));
    }
    effective.throwIfAborted();
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('DSH_HUB_RESPONSE', '插件目录资料格式无效。');
    return value;
  } catch (error) {
    if (signal?.aborted) throw fail('ABORTED', '插件目录操作已取消。');
    if (timeout.aborted) throw fail('DSH_HUB_TIMEOUT', '插件目录请求超时。');
    if (/^DSH_HUB_/.test(error?.code || '')) throw error;
    throw fail('DSH_HUB_HTTP', '无法读取 dsh.fish 或已固定来源的插件资料。');
  }
}

function createDshHubClient({ fetchImpl = globalThis.fetch, modulePath = path.join(__dirname, '..', 'vendor', 'dsh-fish-hub', 'lib', 'install.js') } = {}) {
  if (typeof fetchImpl !== 'function') throw fail('DSH_HUB_UNAVAILABLE', '插件目录网络入口不可用。');
  let upstream;
  const clientFor = async signal => {
    // Hub 0.5.1 uses an overridable JS method (declared private in TS). Pin
    // and exercise this seam so the ordinary client never reads a login token.
    upstream ??= import(pathToFileURL(modulePath).href);
    const { HubClient } = await upstream;
    const client = new HubClient(HUB);
    if (typeof client.request !== 'function') throw fail('DSH_HUB_UNAVAILABLE', '当前版本的 Hub 匿名传输不兼容。');
    Object.defineProperty(client, 'request', { value: (requestPath, init) => {
      if (typeof requestPath !== 'string' || !/^\/api\/v1\/artifacts(?:\/[^/?]+(?:\/install-plan)?)?(?:\?.*)?$/.test(requestPath) ||
          init?.method && init.method !== 'GET') throw fail('DSH_HUB_ROUTE', 'Hub 仅开放匿名插件目录查询。');
      const url = new URL(requestPath, HUB);
      const records = url.searchParams.getAll('record');
      if (url.origin !== HUB || records.length && (!url.pathname.endsWith('/install-plan') ||
          records.length !== 1 || records[0] !== 'false')) throw fail('DSH_HUB_ROUTE', 'Hub 目录请求超出匿名范围。');
      return readJson(fetchImpl, url.href, signal);
    } });
    return client;
  };
  return Object.freeze({
    async search(args, signal) { return (await clientFor(signal)).search(args); },
    async detail(id, locale, signal) { return (await clientFor(signal)).detail(artifactId(id), locale); },
    async plan(id, signal) {
      const plan = await (await clientFor(signal)).installPlan({ artifactId: artifactId(id), profile: 'openbot', record: false });
      if (plan.artifactId !== id || plan.profile !== 'openbot' || !Array.isArray(plan.steps)) {
        throw fail('DSH_HUB_PLAN_INVALID', '安装计划与目标插件不一致。');
      }
      return plan;
    },
    async resolve(id, plan, signal) {
      const idInfo = identity(id);
      if (plan?.artifactId !== id || plan.kind !== 'bundle' || plan.profile !== 'openbot' || plan.steps?.length !== 1) {
        throw fail('DSH_HUB_UNSUPPORTED_PLAN', '当前只支持由单一包提供工具的 DSH Bundle。');
      }
      const step = plan.steps[0];
      if (step?.type !== 'add-package' || step.profile !== 'openbot' || step.requiresBuildAllowance !== false ||
          typeof step.spec !== 'string' || step.spec.length > 320 ||
          Object.keys(step).some(key => !['type', 'profile', 'spec', 'requiresBuildAllowance'].includes(key))) {
        throw fail('DSH_HUB_UNSUPPORTED_PLAN', '此安装计划需要额外操作或构建脚本，未执行。');
      }
      let manifest, source, integrity;
      const git = /^github:([a-z\d][a-z\d-]{0,38})\/([a-z\d_][a-z\d_.-]{0,99})(?:#(?:([a-f\d]{40})(?:&path:([a-z\d_./-]+))?|path:([a-z\d_./-]+)))?$/i.exec(step.spec);
      if (git) {
        const [, owner, repository, ref, pinnedPath, plainPath] = git;
        const repo = repository.replace(/\.git$/i, '');
        const subdir = pinnedPath || plainPath;
        const commit = plan.scannedAtCommit;
        if (!repo || repo.includes('..') || !COMMIT.test(commit || '') || ref && ref !== commit ||
            subdir && subdir.split('/').some(part => !/^[a-z\d_][a-z\d_.-]*$/i.test(part))) {
          throw fail('DSH_HUB_UNPINNED', 'Git 插件没有可核对的固定提交或包目录。');
        }
        manifest = await readJson(fetchImpl, 'https://raw.githubusercontent.com/' + [owner, repo, commit, ...(subdir ? subdir.split('/') : []), 'package.json'].map(encodeURIComponent).join('/'), signal, 256 * 1024);
        source = { type: 'git', url: 'https://github.com/' + owner + '/' + repo, commit, ...(subdir ? { path: subdir } : {}) };
      } else {
        const at = step.spec.lastIndexOf('@');
        const name = at > 0 ? step.spec.slice(0, at) : step.spec;
        const selected = at > 0 ? step.spec.slice(at + 1) : 'latest';
        if (!PACKAGE.test(name) || name.length > 214 || at > 0 && !VERSION.test(selected)) {
          throw fail('DSH_HUB_UNSUPPORTED_PLAN', '插件必须来自公开 npm 包或带固定提交的 GitHub 仓库。');
        }
        manifest = await readJson(fetchImpl, REGISTRY + encodeURIComponent(name) + '/' + encodeURIComponent(selected), signal);
        integrity = manifest.dist?.integrity;
        if (manifest.name !== name || at > 0 && manifest.version !== selected || typeof integrity !== 'string' ||
            !/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
          throw fail('DSH_HUB_SOURCE_CHANGED', 'npm 插件身份、版本或完整性值不匹配。');
        }
        source = { type: 'npm', registry: REGISTRY };
      }
      const { name: packageName, version } = manifest;
      if (!PACKAGE.test(packageName || '') || packageName.length > 214 || !VERSION.test(version || '') ||
          version.length > 120 || typeof manifest.dsh?.bundle?.patch !== 'string' || !manifest.dsh.bundle.patch) {
        throw fail('DSH_HUB_UNSUPPORTED_PLAN', '固定来源未声明可加载的 DSH Bundle 和确切版本。');
      }
      const dsh = manifest.engines?.dsh || manifest.peerDependencies?.['@deepseek-ai/dsh-tools'];
      if (dsh !== undefined && (typeof dsh !== 'string' || dsh.length > 200)) {
        throw fail('DSH_HUB_PLAN_INVALID', '插件 DSH 版本要求无效。');
      }
      const indexDocument = { format: 1, title: 'dsh.fish resolved bundle', plugins: [{ name: packageName,
        versions: [{ version, publishTimestamp: 1, source, ...(dsh ? { engines: { dsh } } : {}) }] }] };
      return { ...idInfo, packageName, version, indexDocument, source, ...(integrity ? { integrity } : {}) };
    }
  });
}

module.exports = { HUB, artifactId, identity, entryArtifact, createDshHubClient };
