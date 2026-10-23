'use strict';
const path = require('node:path');
const { patchNodePty } = require('../src/node-pty-asar-compat');
console.log(JSON.stringify(patchNodePty(path.resolve(__dirname, '..'))));
