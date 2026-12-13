'use strict';
const fs = require('fs'), path = require('path');
const { VENDOR_LAYOUT, inventoryVendor } = require('../src/cloud-vendor-layout');
const root = path.resolve(__dirname, '..'), target = path.join(root, 'cloud-resources');
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const layout = inventoryVendor(root, json('package.json'), json('package-lock.json'));
fs.mkdirSync(target, { recursive: true });
for (const [source, name] of [['package.json','npm-package.json'],['package-lock.json','npm-lock.json']]) fs.copyFileSync(path.join(root, source), path.join(target, name));
// The desktop package already includes vendor/. Retire the obsolete copy.
fs.rmSync(path.join(target,'vendor'),{recursive:true,force:true});
for (const name of ['node','desktop']) {
  fs.rmSync(path.join(target,name),{recursive:true,force:true});
  fs.cpSync(path.join(root, 'deploy', name), path.join(target, name), { recursive: true, filter: source => !source.includes('__pycache__') && !source.endsWith('.pyc') });
}
fs.writeFileSync(path.join(target, VENDOR_LAYOUT), JSON.stringify(layout, null, 2) + '\n');
console.log('Cloud installer resources synchronized from package lock and deploy sources.');
