'use strict';

/**
 * 渠道适配层（connector）的注册表。
 *
 * 目的：把「一个可以收发消息的地方」收敛成同一套接口，channel-hub 只认接口、不认平台：
 * 换渠道不改调度逻辑，加渠道不加分支（也不必再复制一遍轮询）。
 *
 * 现状（别夸大）：
 * - 群机器人 webhook 一族（企业微信 / 钉钉 / 飞书 / 通用）：**只能发**。
 * - Telegram：收发双向，走本接口（`start({ onMessage })` 内部长轮询）。
 * - 企业微信应用 / 钉钉企业内部应用 / 飞书自建应用：只登记、未实现，`create()` 明确报错。
 */

const webhook = require('./webhook');
const telegram = require('./telegram');

/**
 * 连接器契约（每个适配器都要满足，也是 docs/connectors.md 的内容）：
 *
 *   {
 *     id, label,
 *     capabilities: { inbound, outbound, media },
 *     fields: [{ key, label, required, secret?, hint? }]
 *     validate() -> { ok, errors }
 *     probe()    -> { ok, code?, message, name?, id? }        // 只查身份，不发消息
 *     send({ text, to? }) -> { ok, code?, message, parts?, sentParts? }
 *     typing(to?) -> Promise<boolean>                        // 可选：状态类请求
 *     start({ onMessage, getOffset?, onError?, onRecover?, onTick? })
 *                -> { ok, code?, message }                   // 只有 inbound 才有意义
 *     stop()  -> Promise<void>
 *     status()-> { state, inbound, outbound, target, lastError? }
 *   }
 *
 * 约定：
 * - 所有失败都带 code（便于界面按类型给一步可做的动作），message 一律中文、不含凭据。
 * - `inbound=false` 的连接器必须让 `start()` 明确失败，不能假装连上。
 * - `send()` 的 `to`：能收的渠道（Telegram）必须给（会话 id）；只能发的渠道忽略它。
 * - 「先记账再执行」的收件回执与 offset 推进归调用方（channel-hub），连接器只做传输。
 */
const CONTRACT = Object.freeze({
  methods: ['validate', 'probe', 'send', 'start', 'stop', 'status'],
  optional: ['typing'],
  capabilities: ['inbound', 'outbound', 'media'],
});

/**
 * 工厂统一签名 `(id, config, options)`：注册表只按 id 分发，各实现自己决定
 * 参数形状（Telegram 只要 `{token}`，webhook 只要 `{url}`）。
 */
const FACTORIES = {
  telegram: (id, config, options) => telegram.create(config, options),
  wecom: webhook.create,
  dingtalk: webhook.create,
  feishu: webhook.create,
  generic: webhook.create,
};

/** 只登记、没实现的：界面上要能看见缺口，但不能假装能用。 */
const PLANNED = [
  { id: 'wecom-app', label: '企业微信应用消息', capabilities: { inbound: true, outbound: true, media: true },
    implemented: false, viaContract: false,
    note: '需要企业管理员建应用、配置可信 IP' },
  { id: 'dingtalk-app', label: '钉钉企业内部应用', capabilities: { inbound: true, outbound: true, media: true },
    implemented: false, viaContract: false,
    note: '需要应用凭证与回调公网地址' },
  { id: 'feishu-app', label: '飞书自建应用', capabilities: { inbound: true, outbound: true, media: true },
    implemented: false, viaContract: false,
    note: '需要应用凭证与事件订阅地址' },
];

function definitions() {
  return [telegram.define()].concat(webhook.definitions());
}

function list() {
  const all = definitions();
  const ready = Object.keys(FACTORIES).map((id) => {
    const item = all.find((entry) => entry.id === id) || { id, label: id, capabilities: { inbound: false, outbound: true, media: false } };
    return { ...item, implemented: true, viaContract: true };
  });
  return ready.concat(PLANNED.map((item) => ({ ...item, fields: [] })));
}

function get(id) {
  return list().find((item) => item.id === id) || null;
}

function validate(id, config) {
  if (id === 'telegram') return telegram.validate(config);
  if (webhook.PLATFORMS[id]) return webhook.validate(id, config);
  if (!FACTORIES[id]) {
    return { ok: false, errors: { platform: '这个连接器还没接通（' + id + '），暂时只能存配置' } };
  }
  return { ok: false, errors: { platform: '不支持的连接器：' + id } };
}

function create(id, config, options) {
  const factory = FACTORIES[id];
  if (!factory) {
    const error = new Error('这个连接器还没接通：' + id + '（接口已留，实现待补）');
    error.code = 'E_CONNECTOR_NOT_IMPLEMENTED';
    throw error;
  }
  return factory(id, config, options);
}

module.exports = { CONTRACT, definitions, list, get, validate, create };
