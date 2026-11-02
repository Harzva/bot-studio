'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function fail(code, message) { return Object.assign(new Error(message), { code }); }

class Store {
  constructor(dir) { this.dir = path.resolve(dir); this.file = path.join(this.dir, 'workspace.json'); }
  read() {
    let value;
    try { value = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw fail('INVALID_STATE', '工作空间资料无法读取；保留原文件，未重建覆盖'); }
    if (value?.schema !== 'openbot.agent-workspace/1' || !Array.isArray(value.bots) || !Array.isArray(value.agents) || !Array.isArray(value.pools)) {
      throw fail('INVALID_STATE', '工作空间格式不兼容');
    }
    return value;
  }
  lock(name) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, name + '.lock');
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw fail('BUSY', '工作空间正被使用；若上次异常退出，请确认旧进程已结束后清理锁文件'); throw error; }
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    const inode = fs.fstatSync(fd).ino;
    return () => {
      try { if (fs.statSync(file).ino === inode) fs.unlinkSync(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      finally { fs.closeSync(fd); }
    };
  }
  update(fn) {
    const unlock = this.lock('write');
    let temp;
    try {
      const next = fn(this.read());
      temp = path.join(this.dir, '.workspace-' + crypto.randomUUID());
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(next, null, 2) + '\n'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.file);
      return structuredClone(next);
    } finally {
      if (temp && fs.existsSync(temp)) fs.unlinkSync(temp);
      unlock();
    }
  }
}
module.exports = { Store, fail };
