'use strict';

const fs = require('node:fs');
const path = require('node:path');

function invalid() {
  return Object.assign(new Error('任务执行实例目录无效'), { code: 'INVALID_TASK_INSTANCE' });
}

function checkDirectory(target) {
  let stat;
  try { stat = fs.lstatSync(target); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
}

function instanceIdOf(task) {
  if (!task || typeof task.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(task.id) ||
      task.instanceId !== undefined && task.instanceId !== task.id) throw invalid();
  return task.id;
}

function directory(rootDir, collection, instanceId, create) {
  instanceIdOf({ id: instanceId });
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || path.resolve(rootDir) === path.parse(rootDir).root) throw invalid();
  if (create) fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  // A host-selected root may use the OS's canonical aliases; descendants may
  // never redirect one instance into another instance or an account home.
  const root = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  let result = root;
  for (const name of [collection, instanceId]) {
    result = path.join(result, name);
    if (create) {
      try { fs.mkdirSync(result, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    checkDirectory(result);
  }
  return result;
}

/** Private execution files, unrelated to the Bot's identity or authorization. */
function taskInstanceDirectory({ rootDir, task, create = false } = {}) {
  const root = directory(rootDir, 'task-instances', instanceIdOf(task), create);
  const cwd = path.join(root, 'workspace');
  if (create) {
    try { fs.mkdirSync(cwd, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  checkDirectory(cwd);
  return cwd;
}

function dshInstanceDirectory({ rootDir, instanceId, create = false } = {}) {
  return directory(rootDir, 'executions', instanceId, create);
}

module.exports = { instanceIdOf, taskInstanceDirectory, dshInstanceDirectory };
