'use strict';

// 规则基准策略（不调用模型）。只消费引擎传入的只读投影 api，
// 与模型 BOT 的信息面一致：棋盘公开、机会牌堆顺序不可见。
function pick(s, actions, api) {
  const roll = actions.find(action => action.type === 'roll');
  if (roll) return roll.id;
  const buy = actions.find(action => action.type === 'buy');
  if (buy) {
    const tile = api.M.tileByIndex[buy.tile];
    const inGroup = api.M.PROPERTIES.filter(t => t.group === tile.group);
    const owned = inGroup.filter(t => api.owners[t.index] === s.current).length;
    // 便宜地块或凑同色组的地块更愿意买，但始终保留安全现金垫。
    const wantsGroup = owned > 0 || inGroup.length === 3;
    const buffer = tile.price <= api.M.tileByIndex[1].price * 1.5 ? 150 : 320;
    if (api.cash - tile.price >= buffer && (wantsGroup || tile.price <= 260)) return buy.id;
    return (actions.find(action => action.type === 'pass') || actions[0]).id;
  }
  const upgrade = actions.find(action => action.type === 'upgrade');
  if (upgrade) {
    const tile = api.M.tileByIndex[upgrade.tile];
    const complete = api.groupComplete(tile.group);
    // 组内集齐后租金翻倍，升级回报更高，现金垫可以放宽。
    const buffer = complete ? 180 : 300;
    if (api.cash - api.upgradeCost(tile.price) >= buffer) return upgrade.id;
  }
  return (actions.find(action => action.type === 'pass') || actions[0]).id;
}
module.exports = { pick };
