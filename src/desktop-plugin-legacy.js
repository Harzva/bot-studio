'use strict';
const fs=require('node:fs'),path=require('node:path');
// Read metadata only. Never load legacy executable code or promote an unsigned
// receipt into the signed store. Existing settings/media stay in place.
function legacyDesktopPlugins(home){
  function json(relative){
    const file=path.join(home,relative);
    try{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>65536||fs.realpathSync(file)!==file)return null;return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
  }
  const result={},capture=json('desktop-capture-plugin/state.json'),terminal=json('superterminal/plugins/dsh-superterminal/settings.json');
  if(capture?.schema===1&&typeof capture.enabled==='boolean'&&/^[a-f0-9-]{36}$/.test(capture.bundleId||'')){
    const receipt=json('desktop-capture-plugin/bundles/'+capture.bundleId+'/receipt.json');
    if(receipt?.packageName==='@openbot/dsh-desktop-capture'&&typeof receipt.version==='string')result['desktop-capture']={version:receipt.version,enabledIntent:capture.enabled};
  }
  if(terminal?.installed===true&&typeof terminal.enabled==='boolean')result.superterminal={version:null,enabledIntent:terminal.enabled};
  return result;
}
module.exports={legacyDesktopPlugins};
