#!/usr/bin/env node
'use strict';
const path = require('node:path');
const { inspectArchive, verifyArchive, restoreWorkspaceArchive } = require('../src/unified-workspace-recovery');
async function main(argv) {
  const [command,...rest]=argv, options={};
  if(!['inspect','verify','restore','backup'].includes(command))throw Object.assign(new Error('Usage: unified-workspace-recovery <inspect|verify|restore|backup> --archive <absolute path> [--destination <new absolute path>]. Backup is callable only through the host write-fence API.'),{code:'USAGE'});
  for(let index=0;index<rest.length;index+=2){const key=rest[index],value=rest[index+1];if(!['--archive','--destination'].includes(key)||!value||options[key])throw Object.assign(new Error('Unknown, missing or duplicate option.'),{code:'USAGE'});if(!path.isAbsolute(value))throw Object.assign(new Error('Paths must be absolute.'),{code:'UNSAFE_PATH'});options[key]=value;}
  if(command==='backup')throw Object.assign(new Error('Use createWorkspaceArchive from the host while its withWriteFence lease is held. Standalone CLI flags cannot prove that original writers are fenced.'),{code:'HOST_WRITE_FENCE_REQUIRED'});
  const archiveDirectory=options['--archive'];if(!archiveDirectory)throw Object.assign(new Error('--archive is required.'),{code:'USAGE'});
  if(command==='inspect')return inspectArchive({archiveDirectory});
  if(command==='verify')return verifyArchive({archiveDirectory});
  if(!options['--destination'])throw Object.assign(new Error('--destination is required and must not exist.'),{code:'USAGE'});
  const result=await restoreWorkspaceArchive({archiveDirectory,destination:options['--destination']});
  return {restored:result.restored,archiveId:result.archiveId,rootCount:result.roots.length};
}
if(require.main===module)main(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result,null,2)+'\n')).catch(error=>{process.stderr.write(JSON.stringify({ok:false,code:error.code||'RECOVERY_FAILED',message:error.message})+'\n');process.exitCode=1;});
module.exports={main};
