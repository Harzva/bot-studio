'use strict';
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..'), target = path.join(root, 'cloud-resources');
fs.mkdirSync(target, { recursive: true });
for (const [source, name] of [['package.json','npm-package.json'],['package-lock.json','npm-lock.json']]) fs.copyFileSync(path.join(root, source), path.join(target, name));
for (const name of ['node','desktop']) {
  fs.rmSync(path.join(target,name),{recursive:true,force:true});
  fs.cpSync(path.join(root, 'deploy', name), path.join(target, name), { recursive: true, filter: source => !source.includes('__pycache__') && !source.endsWith('.pyc') });
}
console.log('Cloud installer resources synchronized from package lock and deploy sources.');
