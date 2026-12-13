'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { promisify } = require('node:util');
const { copyWorkflowGraph } = require('./desktop-plugin-n8n-drafts');

const run = promisify(execFile);
const MAX_WORKFLOW_BYTES = 5 * 1024 * 1024;
const MAX_DIFF = 24000;
const GRAPH = 'workflow.json';
const SOURCE = 'source.json';
const REPO_ID = /^[a-f0-9]{24}$/;
const VERSION_ID = /^[a-f0-9]{40}$/;

function fail(message, code = 'N8N_REPOSITORY') {
  throw Object.assign(new Error(message), { code });
}

async function git(directory, args, context) {
  context.guard();
  try {
    const { stdout } = await run('/usr/bin/git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
      '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
      '-c', 'user.name=Bot Studio', '-c', 'user.email=n8n-workflows@bot-studio.local',
      ...args,
    ], {
      cwd: directory, signal: context.signal, timeout: 10000, maxBuffer: 2 * MAX_WORKFLOW_BYTES + 1024 * 1024,
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    context.guard();
    return stdout;
  } catch (error) {
    context.guard();
    if (error.code === 'ENOENT' || error.code === 69) fail('请在本机安装 Git 后再使用工作流项目。');
    fail('Git 操作未完成，请在本地项目目录检查 Git 状态。');
  }
}

async function readFile(file, maxBytes) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) fail('工作流项目文件超过大小限制或格式不正确。');
    const buffer = Buffer.alloc(stat.size + 1);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (result.bytesRead !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      fail('文件在读取期间发生了变化，请重试。');
    }
    return buffer.subarray(0, stat.size).toString('utf8');
  } finally {
    await handle.close();
  }
}

function decodeWorkflow(raw) {
  if (Buffer.byteLength(raw) > MAX_WORKFLOW_BYTES) fail('工作流文件超过 5 MB。');
  try {
    const workflow = JSON.parse(raw);
    return copyWorkflowGraph({ name: workflow.name, workflow });
  } catch {
    fail('请修复 workflow.json 中的工作流格式，再保存版本。');
  }
}

function createN8nRepositories({ root, openFolder }) {
  async function ensureRoot() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.mode & 0o077 || await realpath(root) !== resolve(root)) {
      fail('本地工作流项目需要一个真实的私有目录。');
    }
  }

  async function lookup(id) {
    if (typeof id !== 'string' || !REPO_ID.test(id)) fail('请选择本地工作流项目。');
    await ensureRoot();
    const directory = join(root, id);
    if (!(await lstat(directory)).isDirectory() || !(await lstat(join(directory, '.git'))).isDirectory()) {
      fail('本地工作流项目目录不可用。');
    }
    const repository = JSON.parse(await readFile(join(directory, SOURCE), 8192));
    if (repository.id !== id || !['workflow', 'template'].includes(repository.kind) ||
        ['name', 'sourceLabel', 'createdAt'].some(key => typeof repository[key] !== 'string' || repository[key].length > 400)) {
      fail('本地工作流的来源记录无效。');
    }
    const { name, kind, sourceLabel, createdAt } = repository;
    return { directory, repository: { id, name, kind, sourceLabel, createdAt } };
  }

  async function find(id) {
    try { return await lookup(id); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  async function fork({ kind, name, sourceLabel, sourceKey, workflow }, context) {
    await ensureRoot();
    const id = createHash('sha256').update(kind).update('\0').update(sourceKey).digest('hex').slice(0, 24);
    const existing = await find(id);
    if (existing) return { repository: existing.repository };
    const graph = copyWorkflowGraph({ name, workflow });
    const bytes = JSON.stringify(graph, null, 2) + '\n';
    if (Buffer.byteLength(bytes) > MAX_WORKFLOW_BYTES) fail('工作流文件超过 5 MB。');
    const repository = { id, name: graph.name, kind, sourceLabel, createdAt: new Date().toISOString() };
    const staging = await mkdtemp(join(root, '.fork-'));
    try {
      await writeFile(join(staging, GRAPH), bytes, { flag: 'wx', mode: 0o600 });
      await writeFile(join(staging, SOURCE), JSON.stringify(repository, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await git(staging, ['init', '--initial-branch=main', '--object-format=sha1', '--template='], context);
      await git(staging, ['add', '--', GRAPH, SOURCE], context);
      await git(staging, ['commit', '-m', 'Import n8n workflow'], context);
      context.guard();
      try { await rename(staging, join(root, id)); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        return { repository: (await lookup(id)).repository };
      }
      return { repository };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function list(context) {
    await ensureRoot();
    const entries = await readdir(root, { withFileTypes: true });
    const repositories = [];
    for (const entry of entries) {
      context.guard();
      if (!entry.isDirectory() || !REPO_ID.test(entry.name)) continue;
      const result = await find(entry.name);
      if (result) repositories.push(result.repository);
    }
    context.guard();
    return { repositories: repositories.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  }

  async function checkLocalConfig(directory, context) {
    const config = join(directory, '.git', 'config');
    if (!(await lstat(config)).isFile()) fail('本地 Git 配置文件不可用。');
    const keys = await git(directory, ['config', '--file', config, '--no-includes', '--null', '--name-only', '--list'], context);
    if (keys.split('\0').some(key => /^(?:include\.|includeif\.|filter\.|core\.worktree$|extensions\.worktreeconfig$)/i.test(key))) {
      fail('本地 Git 配置包含外部过滤器或工作目录设置。');
    }
  }

  async function readDetails(project, context) {
    const { directory, repository } = project;
    await checkLocalConfig(directory, context);
    const [log, diff] = await Promise.all([
      git(directory, ['log', '-16', '-z', '--format=%H%x00%s%x00%cI', 'HEAD'], context),
      git(directory, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', GRAPH], context),
    ]);
    const parts = log.split('\0');
    const versions = [];
    for (let i = 0; i + 2 < parts.length; i += 3) {
      if (!VERSION_ID.test(parts[i])) fail('本地 Git 版本记录无效。');
      versions.push({ id: parts[i], subject: parts[i + 1].slice(0, 160), createdAt: parts[i + 2] });
    }
    return { repository, versions, dirty: diff.length > 0, diff: diff.slice(0, MAX_DIFF), diffTruncated: diff.length > MAX_DIFF };
  }

  async function commit(id, message, context) {
    const project = await lookup(id);
    const initial = await readDetails(project, context);
    if (!initial.dirty) return initial;
    const { directory } = project;
    decodeWorkflow(await readFile(join(directory, GRAPH), MAX_WORKFLOW_BYTES));
    await git(directory, ['commit', '--only', '-m', message, '--', GRAPH], context);
    return readDetails(project, context);
  }

  async function version(id, sha, context) {
    if (typeof sha !== 'string' || !VERSION_ID.test(sha)) fail('请选择已保存的工作流版本。');
    const project = await lookup(id);
    await checkLocalConfig(project.directory, context);
    await git(project.directory, ['merge-base', '--is-ancestor', sha, 'HEAD'], context);
    const raw = await git(project.directory, ['show', sha + ':' + GRAPH], context);
    return { workflow: decodeWorkflow(raw), repository: project.repository, sha };
  }

  async function reveal(id, context) {
    const { directory } = await lookup(id);
    context.guard();
    if (await openFolder(directory)) fail('无法打开本地工作流项目目录。');
    return {};
  }

  return { fork, list, commit, version, reveal, async details(id, context) { return readDetails(await lookup(id), context); } };
}

module.exports = { createN8nRepositories };
