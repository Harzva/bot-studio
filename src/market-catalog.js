'use strict';

// Host review, never permissions supplied by an untrusted marketplace index.
const INDEX = 'https://dshmarket.com/index.json';
const AWESOME = 'https://harzva.github.io/awesome-bot/catalogue.json';
const REVIEWED = Object.freeze([
  { packageName: 'dsh-unitverse', title: '单位换算', description: '长度、温度、速度等常用单位换算，支持中文单位名。', tool: 'convert',
    example: '请把 3 公里换算成米。', repository: 'https://github.com/runcat-tommy/dsh-unitverse', license: 'MIT',
    versions: {
      '1.1.3': 'sha512-uia1seUU78ZXTOFMJ3vb7szpuRmeoNArS9T/eBSP1Nsbs/94fBTPAay1uMtNN9E7FV8x90soODEp951H2+vmvQ==',
      '1.1.4': 'sha512-RiGajRfbF9wlqZHlMQ8P+dz10t++AC4/d5hHD8EmJQSl4SSTzOjaev2y+8WFKAb91Xl0qnFTn5t2ewV67Ghs2A=='
    } },
  { packageName: 'dsh-pace-calc', title: '跑步配速', description: '用距离和时间计算每公里配速与平均速度。', tool: 'pace_calc',
    example: '请计算跑 5 公里用 30 分钟的配速。', repository: 'https://github.com/uckkk/dsh-pace-calc', license: 'MIT',
    versions: { '0.1.1': 'sha512-4v/TNZBI9HlQPpfnpl3O6hxHDA39NMCJjKOwLH10llur6A1NqptPDDyE1+8SY3dsrUoihGGBHmbci5sw3mUNZg==' } }
]);
function reviewed(name, version) {
  const entry = REVIEWED.find(entry => entry.packageName === name);
  if (!entry || version !== undefined && !Object.hasOwn(entry.versions, version)) {
    throw Object.assign(new Error('此插件版本尚未通过 OpenBot 兼容审阅'), { code: 'MARKET_NOT_REVIEWED' });
  }
  return entry;
}
function pluginId(name, version) { reviewed(name, version); return 'market.' + name + '.' + version; }
function admission(name, version) {
  const entry = reviewed(name, version), id = pluginId(name, version);
  return { id, capabilities: [{ id: id + '.tool', title: entry.title, tools: [entry.tool] }] };
}
module.exports = { INDEX, AWESOME, REVIEWED, reviewed, pluginId, admission };
