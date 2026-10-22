/**
 * 应用里真实存在的角色 id —— 模板的 `bot.avatar` 只能用这里的值。
 *
 * 这份清单不是我们发明的，是从应用（0.0.13）里两处抄下来的：
 *   1. `renderer/openbot-avatars.js` 的 `LEGACY_IDS`（7 个经典角色，不带前缀）
 *   2. `renderer/openbot-characters.js` 的 `characters`（32 个：12 个原创 + 20 个水果蔬菜），
 *      渲染层统一加 `'pal-'` 前缀（`FAMILY_IDS=family.characters.map(c=>'pal-'+c.id)`）
 *
 * 为什么要这张表：应用侧 `normalize()` 遇到认不出的 id 会**静默换成 `orbit`（环环）**。
 * 于是模板里写 `blueberry`、装完显示的是环环，没有任何一处报错 —— 作者以为自己选了角色，
 * 用户看到的是另一个角色，谁都没发现。发布时校验是唯一能在「装之前」拦住它的地方。
 *
 * 应用加角色时这张表要跟着改；`test/market.test.mjs` 里有一条防漂移测试，会在同级
 * `grok-bot-desktop/renderer` 存在时重新算一遍并对比（不在时带原因 SKIP，不会静默通过）。
 */
export const AVATAR_IDS = [
  // 经典角色（不带前缀）
  'orbit', 'sprout', 'pebble', 'wink', 'luma', 'nook', 'peek',
  // 家族角色（`pal-` + characters 里的 id）
  'pal-peek', 'pal-sprout', 'pal-tuantuan', 'pal-bubble', 'pal-fold', 'pal-mochi', 'pal-ghost', 'pal-moon',
  'pal-curl', 'pal-clover', 'pal-seed', 'pal-capsule', 'pal-strawberry', 'pal-peach', 'pal-banana', 'pal-lemon',
  'pal-pear', 'pal-watermelon', 'pal-pineapple', 'pal-blueberry', 'pal-eggplant', 'pal-chili', 'pal-carrot', 'pal-mushroom',
  'pal-peas', 'pal-broccoli', 'pal-garlic', 'pal-pumpkin', 'pal-cloud', 'pal-bolt', 'pal-jelly', 'pal-ink'
];

const AVATAR_SET = new Set(AVATAR_IDS);

export function isKnownAvatar(id) {
  return typeof id === 'string' && AVATAR_SET.has(id);
}

/** 给作者看的可选值：按前缀分组，太长时给一组示例而不是全部倒出来。 */
export function describeAvatars() {
  const legacy = AVATAR_IDS.filter((id) => !id.startsWith('pal-'));
  const family = AVATAR_IDS.filter((id) => id.startsWith('pal-'));
  return `经典角色 ${legacy.join(' / ')}；家族角色要带 pal- 前缀，如 ${family.slice(0, 4).join(' / ')} …（共 ${AVATAR_IDS.length} 个）`;
}
