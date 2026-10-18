/**
 * 渠道凭据（Telegram Bot Token、群机器人 Webhook 地址等）
 *
 * 单独存 secrets.json（0600），不写进 bots.json：
 * bots.json 会被渲染层整体回存，Token 混在里面既容易被整包导出，也没法按文件权限保护。
 *
 * `webhook` 也放这里，因为群机器人地址本身就是凭据（key 常在 URL 的 query 里），
 * 泄露地址等于把「往那个群发消息」的权力交出去。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');

/** 允许保存的凭据类型。故意用白名单：多一种凭据要显式加，避免任意字段写进来。 */
const TYPES = new Set(['telegram', 'webhook']);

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
    if (!validBotId(botId) || !TYPES.has(type)) return '';
    const b = this.data[botId];
    return (b && b[type]) || '';
  }

  set(botId, type, token) {
    if (!validBotId(botId) || !TYPES.has(type)) return false;
    const before = this.data;
    this.data = { ...before, [botId]: { ...(before[botId] || {}), [type]: String(token || '') } };
    if (this._write()) return true;
    this.data = before;
    return false;
  }

  remove(botId, type) {
    if (!validBotId(botId) || !TYPES.has(type)) return false;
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
