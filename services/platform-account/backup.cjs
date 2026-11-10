'use strict';

// SQLite online backup; run as the service user, with a private dedicated directory.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');

function privateStat(filename, directory) {
  const s = fs.lstatSync(filename);
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
      s.uid !== process.getuid() || (s.mode & 0o7777) !== (directory ? 0o700 : 0o600)) throw new Error('unsafe backup path');
  return s;
}
function distinct(sourceDir, backupDir) {
  const a = fs.realpathSync(sourceDir), b = fs.realpathSync(backupDir);
  if (a === b || b.startsWith(a + path.sep) || a.startsWith(b + path.sep)) throw new Error('backup directory must be separate');
}
async function run({ sourceDir, backupDir, keep = 48 } = {}) {
  if (!path.isAbsolute(sourceDir || '') || !path.isAbsolute(backupDir || '') || !Number.isSafeInteger(keep) || keep < 1 || keep > 10000) throw new Error('invalid backup configuration');
  privateStat(sourceDir,true); privateStat(backupDir,true); distinct(sourceDir,backupDir);
  const sourcePath = path.join(sourceDir,'platform-account.sqlite'); privateStat(sourcePath,false);
  const lock = path.join(backupDir,'.openbot-backup.lock'); fs.mkdirSync(lock,{mode:0o700});
  const suffix = randomBytes(8).toString('hex');
  const stamp = new Date().toISOString().replace(/[-:.]/g,'');
  const finalName = `openbot-${stamp}-${suffix}.sqlite`, partial = path.join(backupDir,`.${finalName}.partial`), final = path.join(backupDir,finalName);
  let source, check, partialInode;
  try {
    const fd = fs.openSync(partial, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,0o600);
    try { partialInode = fs.fstatSync(fd).ino; } finally { fs.closeSync(fd); }
    source = new DatabaseSync(sourcePath,{readOnly:true});
    await backup(source,partial); source.close(); source=null;
    const s = privateStat(partial,false); if (s.ino !== partialInode) throw new Error('backup file changed');
    check = new DatabaseSync(partial,{readOnly:true});
    const results=check.prepare('PRAGMA integrity_check').all();check.close();check=null;
    if (results.length !== 1 || Object.values(results[0])[0] !== 'ok') throw new Error('backup integrity check failed');
    const syncFd=fs.openSync(partial,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);try{fs.fsyncSync(syncFd)}finally{fs.closeSync(syncFd)}
    // link fails if the destination exists; no existing backup can be overwritten.
    fs.linkSync(partial,final);fs.unlinkSync(partial);partialInode=null;
    const directoryFd=fs.openSync(backupDir,fs.constants.O_RDONLY);try{fs.fsyncSync(directoryFd)}finally{fs.closeSync(directoryFd)}
    const owned=fs.readdirSync(backupDir).filter(n=>/^openbot-\d{8}T\d{9}Z-[a-f0-9]{16}\.sqlite$/.test(n)).sort().reverse();
    // Abort pruning rather than touching an unfamiliar or replaced matching entry.
    for(const name of owned) privateStat(path.join(backupDir,name),false);
    let removed=0;
    for(const name of owned.filter(name=>name!==finalName).slice(keep-1)) { fs.unlinkSync(path.join(backupDir,name)); removed++; }
    return { name:finalName, removed };
  } finally {
    if (check) check.close(); if (source) source.close();
    if (partialInode !== undefined && partialInode !== null) { try { const s=fs.lstatSync(partial); if(s.isFile()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&s.ino===partialInode)fs.unlinkSync(partial); } catch {} }
    fs.rmdirSync(lock);
  }
}
if (require.main === module) {
  const sourceDir=process.env.OPENBOT_ACCOUNT_DATA_DIR || '/var/lib/openbot-accounts';
  const backupDir=process.env.OPENBOT_ACCOUNT_BACKUP_DIR || '/var/lib/openbot-accounts-backup';
  const raw=process.env.OPENBOT_ACCOUNT_BACKUP_KEEP || '48';
  const keep=/^[1-9][0-9]{0,4}$/.test(raw)?Number(raw):NaN;
  run({sourceDir,backupDir,keep}).then(r=>process.stdout.write(`Backup verified: ${r.name}; pruned: ${r.removed}\n`),()=>{process.stderr.write('OpenBot account backup failed\n');process.exitCode=1});
}
module.exports = { run };
