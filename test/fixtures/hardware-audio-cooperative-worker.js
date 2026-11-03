'use strict';
// A real Worker executing the production handler with entirely synthetic model,
// filesystem, codec and native boundaries. No model/recording/device is loaded.
const { parentPort, workerData } = require('node:worker_threads');
const Module = require('node:module'), crypto = require('node:crypto');
const mode = workerData.modelDir;
const control = new Int32Array(new SharedArrayBuffer(16));
let speech;
const block = stage => {
  parentPort.postMessage({ type: 'fixture-stage', stage, control: control.buffer });
  Atomics.wait(control, 0, 0, 5000); // Test failure cannot leave this fixture hung.
};
process.once('beforeExit', () => { Atomics.store(control, 2, speech ? (speech.every(v => v === 0) ? 1 : -1) : 1); });
const files = ['asr/model.int8.onnx','asr/tokens.txt','vad/silero_vad.onnx',
  'kws/encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws/decoder-epoch-13-avg-2-chunk-8-left-64.onnx',
  'kws/joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx','kws/tokens.txt','kws/en.phone'];
const fakeFs = {
  constants: { O_RDONLY: 0, O_NOFOLLOW: 0 },
  readFileSync(file) {
    if (mode === 'fixture:fatal') throw Error('AUDIO_MODELS_UNAVAILABLE');
    if (file.endsWith('manifest.json')) return JSON.stringify({ schema:'openbot.hardware-audio-models/1',
      files:files.map(path=>({path,bytes:0,sha256:crypto.createHash('sha256').update('').digest('hex')})) });
    if (file.endsWith('tokens.txt')) return 'synthetic 0';
    if (file.endsWith('en.phone')) return 'SYNTHETIC S';
    throw Error('Unexpected synthetic model read');
  },
  lstatSync:()=>({isFile:()=>true,isSymbolicLink:()=>false,size:0}), realpathSync:p=>p,
  openSync:()=>1, readSync:()=>0, closeSync(){}, writeFileSync(){}
};
class Opus { delete(){} }
Opus.Application={VOIP:1};
class OfflineRecognizer {
  constructor(){ if(mode === 'fixture:init-block')block('construct'); }
  createStream(){ return {acceptWaveform(value){speech=this.samples=value.samples;}}; }
  decode(){ if(mode === 'fixture:decode-block')block('decode'); }
  getResult(){ Atomics.add(control,1,1);return{text:'synthetic result'}; }
}
class Vad { reset(){} isDetected(){return false;} }
const load=Module._load;
Module._load=function(name,parent,isMain){
  if(parent?.filename.endsWith('/src/hardware-audio-worker.js')){
    if(name==='node:fs')return fakeFs;
    if(name==='opusscript')return Opus;
    if(name==='sherpa-onnx-node')return {OfflineRecognizer,Vad};
  }
  return load.call(this,name,parent,isMain);
};
require('../../src/hardware-audio-worker');
if(mode==='fixture:error')setImmediate(()=>{throw Error('Synthetic uncaught worker error');});
