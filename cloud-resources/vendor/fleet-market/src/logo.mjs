// 条目的 logo：一枚 64×64 的几何 SVG，随目录一起签名。
//
// 为什么是「一段内联 SVG 字符串」而不是「一个图片地址」：
//   1. 地址得再取一次网络，而取回来那张图和目录没有任何绑定关系 —— 换掉它不会有任何一处响。
//      内联在目录里，改动就动到签名覆盖的字节，验签当场失败。
//   2. 地址可以指向任意外部主机，等于给目录开了一个「向谁发请求」的口子；内联没有这个口子。
//
// 但它同时是**第三方内容**（社区源也能给自己条目带 logo），而且最终会被渲染进页面。
// 所以这里不是「收一个字符串」，是把 SVG 当不可信输入审：只放行几何图形与几何属性，
// 一个字符的脚本、一个外链、一个 url() 引用都不放。
//
// 为什么连 `<text>` 也不放：文字要靠客户端字体渲染，同一个 logo 在不同机器上会长得不一样
// （缺字体、字重不同、换行不同）。品牌标记长得不一样，比没有标记更糟。

export const LOGO_VIEWBOX = '0 0 64 64';
export const SVG_NS = 'http://www.w3.org/2000/svg';

// 尺寸上限：一枚 64×64 的几何标记，正常在 300–900 字节。2000 是给复杂图形的余量，
// 超过它多半不是「画得细」，而是把位图 base64 塞进来了（那样就不再是可审的矢量）。
const MAX_BYTES = 2000;
const MIN_BYTES = 80;
const MAX_ELEMENTS = 60;

// 只收几何：没有 `<style>`、没有 `<image>`、没有 `<use>`（引用外部 id）、没有 `<a>`。
const TAGS = new Set([
  'svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon',
  'defs', 'linearGradient', 'stop'
]);

// 只收「描述形状与颜色」的属性。`id` / `class` 都不需要（没有样式表、没有引用）。
const ATTRS = new Set([
  'xmlns', 'viewBox',
  'd', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'rx', 'ry',
  'points', 'x1', 'y1', 'x2', 'y2',
  'fill', 'fill-opacity', 'fill-rule', 'clip-rule',
  'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity',
  'opacity', 'transform',
  'offset', 'stop-color', 'stop-opacity'
]);

// 这些子串一旦出现就整份拒绝。列的是**攻击面**，不是「不推荐」：
// `<script>` / `on*=` 是脚本；`href`（含 `xlink:href`）是外链与 `javascript:` 的载体；
// `url(` 是 `clip-path` / `filter` / `mask` 引用外部资源的入口；
// `<style>` / `style=` 能把上面几条重新拼出来；`<!` / `<?` 是注释与处理指令的起手。
const BANNED = [
  [/<script/i, '不能包含 <script>'],
  [/<style/i, '不能包含 <style>'],
  [/\sstyle\s*=/i, '不能包含 style 属性（样式能把外链重新拼出来）'],
  [/<foreignObject/i, '不能包含 <foreignObject>'],
  [/<image/i, '不能包含 <image>（位图要另走资源引用，不进 logo）'],
  [/<use/i, '不能包含 <use>（引用别的 id 等于引用看不到的东西）'],
  [/<text/i, '不能包含 <text>（字体不同会长得不一样）'],
  [/<tspan/i, '不能包含 <tspan>'],
  [/<a[\s>]/i, '不能包含 <a>'],
  [/href/i, '不能包含 href / xlink:href（外链）'],
  [/xlink/i, '不能包含 xlink'],
  [/url\s*\(/i, '不能包含 url( )（外部引用）'],
  [/javascript:/i, '不能包含 javascript:'],
  [/data:/i, '不能包含 data: 地址（要画什么就写图形）'],
  [/<!\[CDATA\[/, '不能包含 CDATA'],
  [/<!--/, '不能包含注释（注释里能藏东西，也没有非留不可的理由）'],
  [/<\?/, '不能包含处理指令']
];

// 事件属性：`on` + 字母。`on` 开头的合法 SVG 属性一个都没有。
const EVENT_ATTR = /\son[a-z]+\s*=/i;

/**
 * 审核一枚 logo。
 * @param {unknown} input 目录里的 `logo` 字段
 * @param {string} path 报错时用的路径（`registry.entries[3].logo`）
 * @returns {{ok:boolean, errors:string[], value:string|null}}
 */
export function validateLogo(input, path = 'logo') {
  const errors = [];
  if (typeof input !== 'string') {
    return { ok: false, errors: [`${path}：必须是 SVG 字符串`], value: null };
  }
  const text = input.trim();
  if (text.length < MIN_BYTES) {
    return { ok: false, errors: [`${path}：太短（${text.length} 字节），不是一枚完整的 SVG`], value: null };
  }
  if (text.length > MAX_BYTES) {
    return { ok: false, errors: [`${path}：太长（${text.length} 字节，上限 ${MAX_BYTES}）—— 画得细不等于要塞位图，矢量重画一遍`], value: null };
  }

  for (const [pattern, why] of BANNED) {
    if (pattern.test(text)) errors.push(`${path}：${why}`);
  }
  if (EVENT_ATTR.test(text)) errors.push(`${path}：不能包含 on* 事件属性`);

  if (!/^<svg[\s>]/.test(text)) errors.push(`${path}：必须以 <svg 开头`);
  if (!/<\/svg>$/.test(text)) errors.push(`${path}：必须以 </svg> 结尾`);
  if (!text.includes(`xmlns="${SVG_NS}"`)) {
    errors.push(`${path}：必须有 xmlns="${SVG_NS}"（缺了它渲染端不认这是一张 SVG）`);
  }
  if (!text.includes(`viewBox="${LOGO_VIEWBOX}"`)) {
    errors.push(`${path}：viewBox 必须是 "${LOGO_VIEWBOX}"（尺寸由渲染端决定，logo 不自带大小）`);
  }

  // 逐个开标签查：标签名在白名单里，属性名也在白名单里。
  // 不用完整 XML 解析器：这里不需要树，只需要「有没有不该出现的名字」，
  // 而正则扫描对「未闭合标签」这类畸形输入只会更宽松 —— 所以再加一条 element 计数上限。
  const tags = [...text.matchAll(/<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)];
  if (tags.length === 0) errors.push(`${path}：没有可识别的图形`);
  if (tags.length > MAX_ELEMENTS) errors.push(`${path}：元素太多（${tags.length} 个，上限 ${MAX_ELEMENTS}）`);
  for (const tag of tags) {
    const name = tag[1];
    if (!TAGS.has(name)) {
      errors.push(`${path}：不允许 <${name}>（只收几何图形：${[...TAGS].join(' / ')}）`);
      continue;
    }
    for (const attr of tag[2].matchAll(/([a-zA-Z_:][-\w:.]*)\s*=/g)) {
      if (!ATTRS.has(attr[1])) errors.push(`${path}：<${name}> 上不允许属性 ${attr[1]}`);
    }
  }

  // 根元素不能自带 width/height：那会让「多大」由作者决定，界面上大小不一。
  const root = tags.find((t) => t[1] === 'svg');
  if (root) {
    for (const attr of root[2].matchAll(/([a-zA-Z_:][-\w:.]*)\s*=/g)) {
      if (attr[1] === 'width' || attr[1] === 'height') {
        errors.push(`${path}：<svg> 上不能写 width / height（大小由渲染端决定）`);
      }
    }
  }

  if (errors.length) return { ok: false, errors, value: null };
  return { ok: true, errors: [], value: text };
}

/** 只问「这一枚能不能用」，不关心为什么 —— 给渲染侧一个不抛错的入口。 */
export function isUsableLogo(input) {
  return validateLogo(input).ok;
}
