'use strict';

const {parentPort, workerData} = require('node:worker_threads');
const {VaultHistoryLibrary} = require('./vault-history-library');

try {
  const library = new VaultHistoryLibrary({dataDir:workerData.dataDir});
  parentPort.postMessage({ok:true, ...library.search(workerData.search)});
} catch (error) {
  parentPort.postMessage({ok:false, code:error.code || 'VAULT_SEARCH_FAILED', message:'读取本机资料库失败'});
}
