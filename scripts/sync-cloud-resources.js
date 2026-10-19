'use strict';
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..'), target = path.join(root, 'cloud-resources');
fs.mkdirSync(target, { recursive: true });
for (const [source, name] of [['package.json','npm-package.json'],['package-lock.json','npm-lock.json']]) fs.copyFileSync(path.join(root, source), path.join(target, name));
// Preserve file:vendor package portability in the installer snapshot. Never
// substitute a developer checkout or a symlink for the reviewed archive.
fs.rmSync(path.join(target,'vendor'),{recursive:true,force:true});
fs.cpSync(path.join(root,'vendor'),path.join(target,'vendor'),{recursive:true,dereference:false,filter:source=>{
  if(fs.lstatSync(source).isSymbolicLink())throw new Error('Bundled runtime archives cannot be symbolic links');
  return true;
}});
for (const name of ['node','desktop']) {
  fs.rmSync(path.join(target,name),{recursive:true,force:true});
  fs.cpSync(path.join(root, 'deploy', name), path.join(target, name), { recursive: true, filter: source => !source.includes('__pycache__') && !source.endsWith('.pyc') });
}
console.log('Cloud installer resources synchronized from package lock and deploy sources.');
