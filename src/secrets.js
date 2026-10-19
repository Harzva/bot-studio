/**
 * 渠道凭据（Telegram Bot Token 等）
 *
 * 单独存 secrets.json（0600），不写进 bots.json：
 * bots.json 会被渲染层整体回存，Token 混在里面既容易被整包导出，也没法按文件权限保护。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');

class Secrets {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'secrets.json');
    this.data = this._read();
  }

  _read() {
    const result = readJson(this.file, {}, (j) => j && typeof j === 'object' && !Array.isArray(j));
    this.lastError = result.warning;
    return result.value;
  }

  _write() {
    try {
      writeJson(this.file, this.data);
      return true;
    } catch (e) {
      return false;
    }
  }

  get(botId, type) {
    if (!validBotId(botId) || type !== 'telegram') return '';
    const b = this.data[botId];
    return (b && b[type]) || '';
  }

  set(botId, type, token) {
    if (!validBotId(botId) || type !== 'telegram') return false;
    const before = this.data;
    this.data = { ...before, [botId]: { ...(before[botId] || {}), [type]: String(token || '') } };
    if (this._write()) return true;
    this.data = before;
    return false;
  }

  remove(botId, type) {
    if (!validBotId(botId) || type !== 'telegram') return false;
    const before = this.data;
    const b = this.data[botId];
    if (!b) return false;
    this.data = { ...before, [botId]: { ...b } };
    delete this.data[botId][type];
    if (!Object.keys(this.data[botId]).length) delete this.data[botId];
    if (this._write()) return true;
    this.data = before;
    return false;
  }

  /** 只给出「有没有配」与掩码，用于界面展示 */
  masked(botId) {
    const out = {};
    const b = this.data[botId] || {};
    Object.keys(b).forEach((k) => {
      const v = String(b[k] || '');
      out[k] = v ? (v.length <= 10 ? '••••' : v.slice(0, 4) + '••••' + v.slice(-4)) : '';
    });
    return out;
  }
}

module.exports = { Secrets };
