'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const media=require('../renderer/openbot-history-media');
const viewer=require('../src/file-viewer');
const user=text=>({role:'user',text});
const card=(name,kind)=>({role:'bot',kind:'file-card',fileView:{name,kind}});

test('recognized media extensions stay in sync with the existing file viewer',()=>{
 for(const [extension,kind] of Object.entries(viewer.EXT_KIND)){
  assert.equal(media.kind({name:'owned.'+extension.toUpperCase()}),['video','image','audio'].includes(kind)?kind:null,extension);
 }
 assert.equal(media.kind({name:'unknown.pdf'}),null);
 assert.equal(media.kind({name:'clip.mp4.exe'}),null);
});
test('explicit kind and MIME metadata are read without URL or content fetching',()=>{
 assert.equal(media.kind({kind:'video',name:'owned.bin'}),'video');
 assert.equal(media.kind({mime:'image/png',name:'owned.bin'}),'image');
 assert.equal(media.kind({mimeType:'audio/ogg'}),'audio');
 assert.equal(media.kind({url:'https://example.invalid/video.mp4'}),null);
});
test('turns aggregate reply media separately and leave prose/URLs/unknown files gray',()=>{
 const bot={messages:[card('orphan.mp4'),user('讲讲视频 https://example.invalid/clip.mp4'),{role:'bot',text:'图片、音频和视频'},user('视频资料'),card('片段.MOV'),user('图片资料'),card('图.SVG'),user('音频资料'),card('录音.WAV'),user('文档'),card('notes.pdf')]};
 assert.deepEqual(media.segments(bot).map(s=>s.types),[['text'],['video'],['image'],['audio'],['text']]);
});
test('task result media resolves persisted files using taskId and legacy f_ IDs',()=>{
 const bot={files:[{name:'mix.opus',taskId:'one'},{name:'legacy.webp',id:'f_two',taskId:'legacy-other-id'}],messages:[user('音频'),{role:'bot',kind:'task',taskId:'one'},user('图片'),{role:'bot',kind:'task',taskId:'two'}]};
 assert.deepEqual(media.segments(bot).map(s=>s.types),[['audio'],['image']]);
});
test('mixed media is deduplicated, ordered, labeled and painted with discrete segments',()=>{
 const [s]=media.segments({messages:[user('混合资料'),card('a.wav'),card('b.png'),card('c.mp4'),card('d.MP4')]});
 assert.deepEqual(s.types,['video','image','audio']);assert.equal(s.label,'视频 · 图片 · 音频');assert.match(s.paint,/^linear-gradient/);
 for(const type of s.types)assert.ok(s.paint.includes('var(--ob-history-media-'+type+')'));
});
test('only explicit @references to known files count, never filenames or URLs alone',()=>{
 const files=[{name:'会议 录音.mp3'},{name:'clip.mp4'}];
 const messages=[user('clip.mp4 https://example.invalid/clip.mp4 alice@clip.mp4'),user('查看 @会议 录音.mp3。'),user('@clip.mp4.exe'),user('@clip.mp4')];
 assert.deepEqual(media.segments({files,messages}).map(s=>s.types),[['text'],['audio'],['text'],['video']]);
});
test('metadata refresh recomputes categories without mutating stored history or files',()=>{
 const bot={files:[],messages:[user('产物'),{role:'bot',kind:'task',taskId:'x'}]},before=JSON.stringify(bot);
 assert.equal(media.segments(bot)[0].label,'文字');assert.equal(JSON.stringify(bot),before);
 bot.files.push({taskId:'x',name:'output.mp4'});const refreshed=JSON.stringify(bot);
 assert.equal(media.segments(bot)[0].label,'视频');assert.equal(JSON.stringify(bot),refreshed);
});
test('empty/legacy records and deleted file references remain safe text',()=>{
 assert.deepEqual(media.segments(),[]);assert.deepEqual(media.segments({messages:[null,user('old @missing.png')]}).map(s=>s.types),[['text']]);
 assert.equal(media.kind(null),null);
});
