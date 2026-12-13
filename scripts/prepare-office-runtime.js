'use strict';

const path = require('node:path');
const { prepareSnapshot } = require('../src/office-runtime-packaging');

console.log(JSON.stringify(prepareSnapshot(path.resolve(__dirname, '..'))));
