'use strict';
// Round-specific pure admission, shared with synthetic guard tests. No IO.
const assert=require('node:assert/strict');
const reviewed=Object.freeze({version:'0.2.0',packageName:'@openbot/dsh-desktop-capture',assetSha256:'7e6175638dd9a6bed6fd1df4ddf7a81ece5d580d3d4d9d38dd91d16e1c2386b9',assetBytes:225317,bundleSha256:'58eb399dad9bf1484874260ad686764969067655ddccee71210dad09a74dcaa2',recordingHelperSha256:'207f285511ac3be9ae0e3cbea0d9ccb577e7a8a16fa85abd64bcf5354e342d21'});
function assertInstalledRoomCapture({status,catalog,receipt,manifest,recordingHelperSha256,downloaded,officeMode=false}){
 if(officeMode){assert.equal(catalog.version,reviewed.version,'Review a changed Office capture catalog before admitting it');assert.equal(catalog.packageName,reviewed.packageName);assert.equal(catalog.asset.sha256,reviewed.assetSha256);assert.equal(catalog.asset.bytes,reviewed.assetBytes);assert.equal(catalog.bundleSha256,reviewed.bundleSha256);assert.equal(catalog.helper.sha256,reviewed.recordingHelperSha256);assert.equal(catalog.asset.url,'https://github.com/Harzva/dsh-desktop-capture/releases/download/v0.2.0/openbot-dsh-desktop-capture-0.2.0.tgz');}
 assert.equal(status.state,'installed');assert.equal(status.installed,true);assert.equal(status.enabled,false);assert.equal(status.version,catalog.version);
 assert.equal(receipt.packageName,catalog.packageName);assert.equal(receipt.version,catalog.version);assert.equal(receipt.bundleSha256,catalog.bundleSha256);
 assert.equal(manifest.name,catalog.packageName);assert.equal(manifest.version,catalog.version);assert.equal(manifest.exports?.['./host'],'./host.cjs');
 assert.equal(catalog.helper.relativePath,'native/recording-helper');assert.equal(recordingHelperSha256,catalog.helper.sha256);
 if(downloaded)assert.equal(status.bytes,catalog.asset.bytes,'Actual completed download byte count must match the catalog');
 return true;
}
module.exports={reviewed,assertInstalledRoomCapture};
