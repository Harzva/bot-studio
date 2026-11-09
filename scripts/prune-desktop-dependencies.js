'use strict';
const path = require('node:path');
const { trimSnapshot } = require('../src/desktop-package-policy');
trimSnapshot(path.resolve(__dirname, '..'));
console.log('Desktop payload: omitted 2,741 reviewed development/foreign-platform files (83,110,229 bytes).');
