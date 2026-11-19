/* OpenBot · Theme Skin Registry & DSH Plugin Hub.
 * Manages standardized character series packs conforming to openbot.skin-pack/1 (and 1.1 multi-skin extensions).
 * Supports Character x Material (vector/clay/felt/pixel) x Palette (auto/moss/indigo/lilac/apricot/graphite) resolution.
 * Browser: OpenBotSkinRegistry.listSkinPacks()
 * Node: require('./openbot-skin-registry.js')
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotSkinRegistry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const tr = (zh, en, params) => {
    const i18n = typeof window === 'object' && window.OpenBotI18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(zh, en, params) : zh;
  };

  const SCHEMA_VERSION = 'openbot.skin-pack/1';
  const SUPPORTED_SCHEMAS = new Set(['openbot.skin-pack/1', 'openbot.skin-pack/1.1']);

  const MATERIALS = Object.freeze([
    { id: 'vector', name: tr('矢量', 'Vector'), icon: '✨', desc: tr('轻量可换色矢量 · 支持视线跟随', 'Lightweight recolorable SVG with gaze tracking') },
    { id: 'clay', name: tr('软陶', 'Clay'), icon: '🏺', desc: tr('高清手作软陶 · 微立体手办质感', 'Handcrafted clay figurine with soft studio shading') },
    { id: 'felt', name: tr('羊毛毡', 'Felt'), icon: '🧶', desc: tr('高清暖绒羊毛毡 · 治愈手作肌理', 'Warm needle-felted wool texture') },
    { id: 'pixel', name: tr('像素', 'Pixel'), icon: '👾', desc: tr('复古极客像素 · 8-bit 怀旧风', 'Retro geek pixel art style') }
  ]);
  const MATERIAL_BY_ID = new Map(MATERIALS.map(m => [m.id, m]));

  const PALETTES = Object.freeze([
    { id: 'auto', name: tr('原色', 'Default'), hex: null, swatch: 'conic-gradient(from 45deg, #8FBA4B 0deg 72deg, #54BFF3 72deg 144deg, #A38AF7 144deg 216deg, #EBA562 216deg 288deg, #66748A 288deg 360deg)' },
    { id: 'moss', name: tr('苔绿', 'Moss'), body: '#8FBA4B', deep: '#193F2A', soft: '#DDF2A5', hex: '#8FBA4B', hue: 84, swatch: '#8FBA4B' },
    { id: 'indigo', name: tr('极客蓝', 'Indigo'), body: '#4A8CFF', deep: '#15346D', soft: '#A8CCFF', hex: '#4A8CFF', hue: 218, swatch: '#4A8CFF' },
    { id: 'lilac', name: tr('丁香紫', 'Lilac'), body: '#A38AF7', deep: '#452E82', soft: '#D8CCFF', hex: '#A38AF7', hue: 254, swatch: '#A38AF7' },
    { id: 'apricot', name: tr('暖杏橙', 'Apricot'), body: '#EBA562', deep: '#6E3E16', soft: '#FAD8B2', hex: '#EBA562', hue: 29, swatch: '#EBA562' },
    { id: 'graphite', name: tr('墨灰', 'Graphite'), body: '#66748A', deep: '#1E2430', soft: '#C6D0E0', hex: '#66748A', saturate: 0.16, swatch: '#66748A' }
  ]);
  const PALETTE_BY_ID = new Map(PALETTES.map(p => [p.id, p]));

  const OPTIONAL_MATERIALS = Object.freeze(['clay', 'felt']);
  const STUDIO_ROLE_MATERIALS = Object.freeze([...OPTIONAL_MATERIALS, 'pixel']);
  const STUDIO_ROLES = new Set(['studio-kb', 'studio-support', 'studio-acceptance']);
  const STUDIO_LETTERS = new Set(['studio-b', 'studio-o1', 'studio-t1', 'studio-s', 'studio-t2', 'studio-u', 'studio-d', 'studio-i', 'studio-o2']);
  const COMPANION_MATERIAL_IDS = new Set([
    'antigravity-spark', 'banana', 'blueberry', 'bolt', 'broccoli', 'bubble', 'capsule', 'carrot',
    'cat-calico', 'cat-ginger', 'cat-tuxedo', 'chili', 'clawd', 'cloud', 'clover', 'curl',
    'deepseek-whale', 'dog-corgi', 'dog-shiba', 'eggplant', 'fold', 'garlic', 'ghost', 'grok-saturn',
    'ink', 'jelly', 'kimi-star', 'lemon', 'mochi', 'moon', 'mushroom', 'opcat', 'openai-spark',
    'peach', 'pear', 'peas', 'peek', 'pineapple', 'pumpkin', 'qwen-gem', 'seed', 'sprout',
    'strawberry', 'tuantuan', 'watermelon'
  ]);
  const AGENT_MATERIAL_IDS = new Set([
    'agent-antigravity', 'agent-claude', 'agent-codebuddy', 'agent-copilot', 'agent-cursor',
    'agent-deepseek', 'agent-devin', 'agent-glm', 'agent-grok', 'agent-grok-bot', 'agent-hermes',
    'agent-kimi', 'agent-openai', 'agent-openclaw', 'agent-opencode', 'agent-pi', 'agent-qoder',
    'agent-qwen', 'agent-workbuddy', 'agent-zcode'
  ]);

  const BUILTIN_PACKS = [
    {
      id: 'openbot.skin.cats',
      seriesId: 'cats',
      name: tr('官方猫咪系列 (OpCat 家族)', 'Cat Series (OpCat Family)'),
      version: '1.0.0',
      badge: '🐱',
      category: 'animals',
      official: true,
      featured: true,
      description: tr('“标志即桌宠，桌宠即标志”；包含极客蓝白、元气暖橘、黑客黑猫、奶盖三花。专为程序员设计的终极陪伴，自带揣手手与抓Bug物理。',
        'Official OpCat family featuring Cyber Blue, Tangerine Ginger, Obsidian Tuxedo and Calico Mochi with cat loafing and bug hunter mechanics.'),
      author: { name: 'OpenBot Studio', url: 'https://openbot.harzva.online' },
      characters: ['opcat', 'cat-ginger', 'cat-tuxedo', 'cat-calico'],
      defaultCharacterId: 'opcat',
      tags: ['cat', 'opcat', 'mascot', 'cyber', 'kawaii']
    },
    {
      id: 'openbot.skin.bot-studio',
      seriesId: 'bot-studio',
      name: tr('Bot Studio 官方家族 (多材质)', 'Bot Studio Official Family'),
      version: '1.1.0',
      badge: '🐍',
      category: 'brand',
      official: true,
      featured: true,
      license: 'CC-BY-4.0',
      description: tr('Bot Studio 官方开源品牌与角色家族：三大职能角色 + B-O-T-S-T-U-D-I-O 九字母；支持极简矢量、手作软陶、暖绒羊毛毡与五色品牌色板自由切换。',
        'Official open-source Bot Studio brand & role pack: 3 functional roles + 9 B-O-T-S-T-U-D-I-O letters with Vector, Clay, Felt & 5-palette switching.'),
      author: { name: 'Bot Studio Open Assets', url: 'https://github.com/Harzva/openbot/tree/bot-studio-assets' },
      characters: ['studio-kb', 'studio-support', 'studio-acceptance', 'studio-b', 'studio-o1', 'studio-t1', 'studio-s', 'studio-t2', 'studio-u', 'studio-d', 'studio-i', 'studio-o2'],
      defaultCharacterId: 'studio-kb',
      tags: ['bot-studio', 'snake', 'roles', 'letters', 'clay', 'felt', 'open-source']
    },
    {
      id: 'openbot.skin.ai-pals',
      seriesId: 'ai-pals',
      name: tr('AI 明星伙伴系列 (Clawd 家族)', 'AI Model Pals (Clawd & Friends)'),
      version: '1.0.0',
      badge: '🤖',
      category: 'ai',
      official: true,
      featured: true,
      description: tr('汇聚全球主流 AI 模型专属形象：主打 Claude 原版像素桌宠 Clawd（珊瑚橙软萌体，具备打字/思考/跳舞等18套原版动画）、ChatGPT 智慧光环、DeepSeek 湛蓝小鲸鱼、Grok 星环机器人、Antigravity 四芒星、Kimi 极客紫星与 Qwen 水晶灵石。',
        'All-star AI companion pack: Anthropic Claude official Clawd pixel mascot with 18 animations, ChatGPT wisdom halo, DeepSeek blue whale, Grok Saturn robot, Antigravity star, Kimi star and Qwen gem.'),
      author: { name: 'OpenBot Studio × OpenSource Community', url: 'https://github.com/jazzenchen/agent-hud-open' },
      characters: ['clawd', 'openai-spark', 'deepseek-whale', 'grok-saturn', 'antigravity-spark', 'kimi-star', 'qwen-gem'],
      defaultCharacterId: 'clawd',
      tags: ['claude', 'clawd', 'chatgpt', 'deepseek', 'grok', 'antigravity', 'kimi', 'qwen', 'pixel', 'mascot'],
      attribution: tr('致敬 Anthropic PBC (Clawd 像素精灵)、OpenAI、DeepSeek、xAI、Google DeepMind、Moonshot AI 与阿里巴巴通义，资源规范提取自开源仓库 jazzenchen/agent-hud-open。',
        'Attribution: Anthropic PBC (Clawd pixel sprites), OpenAI, DeepSeek, xAI, Google DeepMind, Moonshot AI, and Alibaba Qwen; extracted via jazzenchen/agent-hud-open.')
    },
    {
      id: 'openbot.skin.dogs',
      seriesId: 'dogs',
      name: tr('忠诚狗狗系列 (OpDog 家族)', 'Dog Series (OpDog Family)'),
      version: '1.0.0',
      badge: '🐕',
      category: 'animals',
      official: true,
      featured: false,
      description: tr('元气满满、摇尾应援的小伙伴；包含呆萌柴犬与短腿柯基，活泼热情，守护每一个自动化与长时构建任务。',
        'Loyal canine companions featuring Golden Shiba and Peach Corgi to cheer and watch over tasks.'),
      author: { name: 'OpenBot Studio', url: 'https://openbot.harzva.online' },
      characters: ['dog-shiba', 'dog-corgi'],
      defaultCharacterId: 'dog-shiba',
      tags: ['dog', 'corgi', 'shiba', 'cheer', 'companion']
    },
    {
      id: 'openbot.skin.shapes',
      seriesId: 'shapes',
      name: tr('极简几何系列 (原生经典)', 'Shape Series (Original Classics)'),
      version: '1.0.0',
      badge: '🔷',
      category: 'geometry',
      official: true,
      featured: false,
      description: tr('12 个原生极简几何角色（门门、芽芽、团团、啵啵、糯糯等），纯粹克制，高对比度，专注沉浸工作流。',
        '12 original geometric minimal characters (Peek, Sprout, TuanTuan, Capsule, Mochi, etc.) for focused coding.'),
      author: { name: 'OpenBot Studio', url: 'https://openbot.harzva.online' },
      characters: ['peek', 'sprout', 'tuantuan', 'bubble', 'fold', 'mochi', 'ghost', 'moon', 'curl', 'clover', 'seed', 'capsule'],
      defaultCharacterId: 'capsule',
      tags: ['minimal', 'geometry', 'classic']
    },
    {
      id: 'openbot.skin.fruits',
      seriesId: 'fruits',
      name: tr('鲜美果蔬系列 (果蔬乐园)', 'Produce Series (Fruit & Veggie)'),
      version: '1.0.0',
      badge: '🍓',
      category: 'produce',
      official: true,
      featured: false,
      description: tr('20 个鲜艳多汁的角色（草莓、桃子、香蕉、柠檬、蓝莓、闪闪、冻冻等），萌趣活泼，日常任务轻松愉快。',
        '20 vibrant and juicy characters (Strawberry, Peach, Banana, Lemon, Blueberry, Bolt, Jelly, etc.).'),
      author: { name: 'OpenBot Studio', url: 'https://openbot.harzva.online' },
      characters: ['strawberry', 'peach', 'banana', 'lemon', 'pear', 'watermelon', 'pineapple', 'blueberry', 'eggplant', 'chili', 'carrot', 'mushroom', 'peas', 'broccoli', 'garlic', 'pumpkin', 'cloud', 'bolt', 'jelly', 'ink'],
      defaultCharacterId: 'strawberry',
      tags: ['fruit', 'vegetable', 'nature', 'colorful']
    },
    {
      id: 'openbot.skin.agents',
      seriesId: 'agents',
      name: tr('Agent 执行器徽章 (双材质)', 'Agent Executor Badges (Clay & Felt)'),
      version: '1.0.0',
      badge: '⚡',
      category: 'agents',
      official: true,
      featured: false,
      description: tr('20 个主流 Agent 与 CLI 执行器专属角色（Claude / Codex / DeepSeek / Gemini / Kimi / Qwen / OpenCode 等），支持矢量图标、软陶与羊毛毡切换。',
        '20 Agent & CLI executor avatars supporting Vector, Clay, and Felt skins.'),
      author: { name: 'OpenBot Studio', url: 'https://openbot.harzva.online' },
      characters: [
        'agent-claude', 'agent-openai', 'agent-deepseek', 'agent-antigravity', 'agent-kimi', 'agent-qwen',
        'agent-grok', 'agent-grok-bot', 'agent-cursor', 'agent-opencode', 'agent-pi', 'agent-glm',
        'agent-zcode', 'agent-codebuddy', 'agent-workbuddy', 'agent-copilot', 'agent-devin',
        'agent-hermes', 'agent-openclaw', 'agent-qoder'
      ],
      defaultCharacterId: 'agent-claude',
      tags: ['agents', 'cli', 'clay', 'felt']
    }
  ];

  let customPacks = [];
  let materialPacks = new Map();
  let materialPackRevision = 0;

  function updateMaterialPackStatus(status) {
    if (!Array.isArray(status)) return;
    materialPackRevision++;
    const next = new Map(status.filter(pack =>
      pack && OPTIONAL_MATERIALS.includes(pack.id) && /^[a-f0-9]{64}$/.test(pack.sha256) &&
      Number.isSafeInteger(pack.bytes) && pack.bytes > 0
    ).map(({ id, sha256, bytes, installed }) => [id, { id, sha256, bytes, installed: installed === true }]));
    const changed = OPTIONAL_MATERIALS.some(id => {
      const prev = materialPacks.get(id), current = next.get(id);
      return prev?.installed !== current?.installed || prev?.sha256 !== current?.sha256;
    });
    materialPacks = next;
    if (changed && root.document) root.dispatchEvent(new root.Event('openbot-skin-materials-changed'));
  }

  function materialPackStatus() {
    return OPTIONAL_MATERIALS.map(id => ({ id, installed: false, ...materialPacks.get(id) }));
  }

  function isMaterialInstalled(id) {
    return !OPTIONAL_MATERIALS.includes(id) || materialPacks.get(id)?.installed === true;
  }

  const materialBridge = root.openbotSkinMaterials;
  if (materialBridge) {
    materialBridge.onChanged?.(updateMaterialPackStatus);
    async function refreshMaterialPacks() {
      const revision = materialPackRevision;
      try {
        const current = await materialBridge.status();
        if (materialPackRevision === revision) updateMaterialPackStatus(current);
      } catch (_) {
        // The vector portrait remains available while the host is unavailable.
      }
    }
    if (root.document?.readyState === 'loading') {
      root.addEventListener('DOMContentLoaded', refreshMaterialPacks, { once: true });
    } else {
      refreshMaterialPacks();
    }
  }

  function listSkinPacks() {
    return BUILTIN_PACKS.concat(customPacks);
  }

  function getSkinPack(idOrSeries) {
    return listSkinPacks().find(p => p.id === idOrSeries || p.seriesId === idOrSeries) || null;
  }

  function getSeriesForCharacter(charId) {
    const raw = String(charId || '');
    const cleanId = raw.startsWith('pal-') ? raw.slice(4) : raw;
    for (const pack of listSkinPacks()) {
      if (pack.characters.includes(cleanId) || pack.characters.includes(raw)) return pack.seriesId;
    }
    return 'shapes';
  }

  function normalizeCharKey(charId) {
    const raw = String(charId || '').trim();
    if (raw.startsWith('pal-')) return raw.slice(4);
    return raw;
  }

  function normalizeMaterial(material) {
    const raw = String(material || '').trim().toLowerCase();
    if (!raw) return 'vector';
    if (MATERIAL_BY_ID.has(raw)) return raw;
    if (/^[a-z0-9_.-]{1,32}$/.test(raw)) return raw;
    return 'vector';
  }

  function normalizePalette(palette) {
    const raw = String(palette || '').trim().toLowerCase();
    if (!raw || raw === 'auto') return 'auto';
    if (PALETTE_BY_ID.has(raw)) return raw;
    if (/^#[0-9a-f]{6}$/i.test(raw)) return raw;
    return 'auto';
  }

  function getOfficialMaterialsFor(charId) {
    const key = normalizeCharKey(charId);
    if (STUDIO_ROLES.has(key)) return STUDIO_ROLE_MATERIALS;
    if (STUDIO_LETTERS.has(key) || COMPANION_MATERIAL_IDS.has(key) || AGENT_MATERIAL_IDS.has(key)) {
      return OPTIONAL_MATERIALS;
    }
    return [];
  }

  function getAvailableMaterials(charId, pack) {
    const key = normalizeCharKey(charId);
    const seen = new Set(['vector']);
    const list = [MATERIAL_BY_ID.get('vector')];
    const addMat = id => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      list.push(MATERIAL_BY_ID.get(id) || { id, name: id, icon: '🎨', desc: '' });
    };

    for (const m of getOfficialMaterialsFor(key)) addMat(m);

    const packsToScan = pack ? [pack].concat(customPacks) : customPacks;
    for (const p of packsToScan) {
      if (!p) continue;
      if (p.material && p.characters && (p.characters.includes(key) || p.characters.includes(charId))) {
        addMat(normalizeMaterial(p.material));
      }
      const cSkins = (p.characterSkins && (p.characterSkins[key] || p.characterSkins[charId])) || null;
      if (cSkins && typeof cSkins === 'object') {
        for (const matKey of Object.keys(cSkins)) addMat(normalizeMaterial(matKey));
      }
    }
    return list;
  }

  function resolveFromPack(p, key, charId, mat, tier) {
    if (!p) return null;
    const cSkins = (p.characterSkins && (p.characterSkins[key] || p.characterSkins[charId])) || null;
    if (cSkins && cSkins[mat]) {
      const uri = typeof cSkins[mat] === 'string' ? cSkins[mat] : cSkins[mat][tier] || cSkins[mat].src || cSkins[mat]['192'];
      const safe = sanitizeAssetUri(uri);
      if (safe) return safe;
    }
    if (p.material && normalizeMaterial(p.material) === mat && p.characterAssets) {
      const raw = p.characterAssets[key] || p.characterAssets[charId];
      const safe = sanitizeAssetUri(raw);
      if (safe) return safe;
    }
    return null;
  }

  function resolveMaterialAsset(charId, material, sizeTier, pack) {
    const mat = normalizeMaterial(material);
    if (mat === 'vector') return null;
    const key = normalizeCharKey(charId);
    const tier = sizeTier === 'small' || sizeTier === '64' || sizeTier === 64 ? '64' : '192';

    const fromPack = resolveFromPack(pack, key, charId, mat, tier);
    if (fromPack) return fromPack;

    if (getOfficialMaterialsFor(key).includes(mat)) {
      if (mat === 'pixel') return `assets/skin-materials/pixel/${key}-${tier}.webp`;
      const material = materialPacks.get(mat);
      if (material?.installed) return `openbot-skin://materials/${mat}/${material.sha256}/${key}-${tier}.webp`;
    }

    for (const p of customPacks) {
      if (p === pack) continue;
      const fromCustom = resolveFromPack(p, key, charId, mat, tier);
      if (fromCustom) return fromCustom;
    }
    return null;
  }

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
    const n = parseInt(clean, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgbToHue(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max === min) return null;
    const d = max - min;
    let h = 0;
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
    return h;
  }

  function darkenHex(hex, factor) {
    const rgb = hexToRgb(hex);
    if (!rgb) return '#1E2430';
    const scale = v => Math.max(0, Math.min(255, Math.round(v * factor))).toString(16).padStart(2, '0');
    return '#' + scale(rgb.r) + scale(rgb.g) + scale(rgb.b);
  }

  function lightenHex(hex, factor) {
    const rgb = hexToRgb(hex);
    if (!rgb) return '#F5F7FA';
    const mix = v => Math.max(0, Math.min(255, Math.round(v + (255 - v) * factor))).toString(16).padStart(2, '0');
    return '#' + mix(rgb.r) + mix(rgb.g) + mix(rgb.b);
  }

  function resolvePaletteColors(paletteId, baseHex) {
    const pal = normalizePalette(paletteId);
    if (pal === 'auto') return null;
    const preset = PALETTE_BY_ID.get(pal);
    if (preset && preset.body) {
      return { id: preset.id, body: preset.body, deep: preset.deep, soft: preset.soft, hex: preset.hex };
    }
    if (/^#[0-9a-f]{6}$/i.test(pal)) {
      return { id: pal, body: pal, deep: darkenHex(pal, 0.45), soft: lightenHex(pal, 0.48), hex: pal };
    }
    return baseHex ? { id: 'auto', body: baseHex, deep: darkenHex(baseHex, 0.45), soft: lightenHex(baseHex, 0.48), hex: baseHex } : null;
  }

  function computePaletteFilter(paletteId, baseHex) {
    const pal = normalizePalette(paletteId);
    if (pal === 'auto') return '';
    const preset = PALETTE_BY_ID.get(pal);
    if (preset && preset.id === 'graphite') {
      return 'saturate(0.16) contrast(1.06)';
    }
    const targetHex = preset ? preset.hex : (/^#[0-9a-f]{6}$/i.test(pal) ? pal : null);
    if (!targetHex) return '';
    const targetRgb = hexToRgb(targetHex);
    const targetHue = targetRgb ? rgbToHue(targetRgb.r, targetRgb.g, targetRgb.b) : null;
    const baseRgb = hexToRgb(baseHex || '#8FBA4B');
    const baseHue = baseRgb ? rgbToHue(baseRgb.r, baseRgb.g, baseRgb.b) : 84;
    if (targetHue === null) return 'saturate(0.2)';
    const delta = baseHue === null ? targetHue : ((targetHue - baseHue + 540) % 360 - 180);
    if (Math.abs(delta) < 4) return '';
    return `hue-rotate(${Math.round(delta)}deg) saturate(1.05)`;
  }

  const MAX_ASSET_URI_LEN = 262144;

  function decodeSvgBase64(b64) {
    try {
      if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
      if (typeof atob === 'function') return atob(b64);
    } catch (_) {
      return null;
    }
    return '';
  }

  function sanitizeAssetUri(uri) {
    if (typeof uri !== 'string') return null;
    const trimmed = uri.trim();
    if (!trimmed || trimmed.length > MAX_ASSET_URI_LEN) return null;
    if (/[\r\n\0"'<>\\]/.test(trimmed)) return null;
    if (!trimmed.includes('..') && !trimmed.includes('//') && /^assets\/[a-z0-9/_.-]+\.(?:svg|png|webp|gif)$/i.test(trimmed)) {
      return trimmed;
    }
    const match = trimmed.match(/^data:image\/(png|webp|jpeg|gif|svg\+xml);base64,([a-z0-9+/=]+)$/i);
    if (!match) return null;
    if (match[1].toLowerCase() === 'svg+xml') {
      const decoded = decodeSvgBase64(match[2]);
      if (decoded === null || /(?:<script|<foreignObject|javascript:|on[a-z]+\s*=)/i.test(decoded)) {
        return null;
      }
    }
    return trimmed;
  }

  function normalizeCustomAssets(rawAssets, charIds) {
    if (!rawAssets || typeof rawAssets !== 'object' || Array.isArray(rawAssets)) return undefined;
    const allowedIds = new Set(charIds);
    const out = {};
    for (const [id, uri] of Object.entries(rawAssets)) {
      if (!allowedIds.has(id)) continue;
      const safe = sanitizeAssetUri(uri);
      if (safe) out[id] = safe;
    }
    return out;
  }

  function normalizeCustomSkins(rawSkins, charIds) {
    if (!rawSkins || typeof rawSkins !== 'object' || Array.isArray(rawSkins)) return undefined;
    const allowedIds = new Set(charIds);
    const out = {};
    for (const [id, mats] of Object.entries(rawSkins)) {
      if (!allowedIds.has(id) || !mats || typeof mats !== 'object' || Array.isArray(mats)) continue;
      const matOut = {};
      for (const [mat, val] of Object.entries(mats)) {
        const cleanMat = normalizeMaterial(mat);
        if (typeof val === 'string') {
          const safe = sanitizeAssetUri(val);
          if (safe) matOut[cleanMat] = safe;
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          const tiers = {};
          for (const [tierKey, tierUri] of Object.entries(val)) {
            if (!['64', '192', 'src'].includes(tierKey)) continue;
            const safe = sanitizeAssetUri(tierUri);
            if (safe) tiers[tierKey] = safe;
          }
          if (Object.keys(tiers).length) matOut[cleanMat] = tiers;
        }
      }
      if (Object.keys(matOut).length) out[id] = matOut;
    }
    return Object.keys(out).length ? out : undefined;
  }

  function normalizeCustomMeta(rawMeta, charIds) {
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
    const allowedIds = new Set(charIds);
    const out = {};
    for (const [id, item] of Object.entries(rawMeta)) {
      if (!allowedIds.has(id) || !item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = { id };
      if (typeof item.name === 'string' && item.name.trim()) entry.name = item.name.trim().slice(0, 80);
      if (typeof item.note === 'string' && item.note.trim()) entry.note = item.note.trim().slice(0, 200);
      if (typeof item.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(item.color.trim())) entry.color = item.color.trim();
      out[id] = entry;
    }
    return out;
  }

  function validateSkinManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return { ok: false, error: tr('清单必须是非空 JSON 对象', 'Manifest must be a non-empty JSON object') };
    }
    if (!SUPPORTED_SCHEMAS.has(manifest.schemaVersion)) {
      return { ok: false, error: tr('无效规范版本，必须为 ' + SCHEMA_VERSION, 'Invalid schemaVersion, expected ' + SCHEMA_VERSION) };
    }
    if (typeof manifest.id !== 'string' || !/^[a-z0-9_.-]+$/.test(manifest.id)) {
      return { ok: false, error: tr('无效包 ID (仅限小写字母/数字/连字符)', 'Invalid package id') };
    }
    if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
      return { ok: false, error: tr('缺少名称字段 (name)', 'Missing name field') };
    }
    if (typeof manifest.seriesId !== 'string' || !/^[a-z0-9_.-]+$/i.test(manifest.seriesId)) {
      return { ok: false, error: tr('无效系列标识 (seriesId)', 'Invalid seriesId') };
    }
    if (manifest.badge !== undefined && typeof manifest.badge !== 'string') {
      return { ok: false, error: tr('徽标必须为文本 (badge)', 'Badge must be text') };
    }
    if (!Array.isArray(manifest.characters) || manifest.characters.length === 0) {
      return { ok: false, error: tr('皮肤包必须包含至少一个角色', 'Skin pack must contain at least one character') };
    }
    if (!manifest.characters.every(id => typeof id === 'string' && /^[a-z0-9_.-]+$/i.test(id))) {
      return { ok: false, error: tr('角色标识必须为文本标识符', 'Character ids must be text identifiers') };
    }
    if (manifest.characterAssets !== undefined) {
      if (!manifest.characterAssets || typeof manifest.characterAssets !== 'object' || Array.isArray(manifest.characterAssets)) {
        return { ok: false, error: tr('角色资源 (characterAssets) 必须为对象', 'characterAssets must be an object') };
      }
      for (const [id, uri] of Object.entries(manifest.characterAssets)) {
        if (!/^[a-z0-9_.-]+$/i.test(id) || !sanitizeAssetUri(uri)) {
          return { ok: false, error: tr('角色资源 (characterAssets) 包含不安全或无效的图片地址', 'characterAssets contains unsafe or invalid image URI') };
        }
      }
    }
    if (manifest.characterSkins !== undefined) {
      if (!manifest.characterSkins || typeof manifest.characterSkins !== 'object' || Array.isArray(manifest.characterSkins)) {
        return { ok: false, error: tr('角色多材质映射 (characterSkins) 必须为对象', 'characterSkins must be an object') };
      }
      for (const [id, mats] of Object.entries(manifest.characterSkins)) {
        if (!/^[a-z0-9_.-]+$/i.test(id) || !mats || typeof mats !== 'object' || Array.isArray(mats)) {
          return { ok: false, error: tr('characterSkins 格式无效', 'Invalid characterSkins entry') };
        }
        for (const val of Object.values(mats)) {
          if (typeof val === 'string') {
            if (!sanitizeAssetUri(val)) return { ok: false, error: tr('characterSkins 包含不安全资源', 'Unsafe characterSkins URI') };
          } else if (val && typeof val === 'object' && !Array.isArray(val)) {
            for (const uri of Object.values(val)) {
              if (!sanitizeAssetUri(uri)) return { ok: false, error: tr('characterSkins 包含不安全资源', 'Unsafe characterSkins URI') };
            }
          } else {
            return { ok: false, error: tr('characterSkins 材质条目无效', 'Invalid characterSkins material value') };
          }
        }
      }
    }
    if (manifest.characterMeta !== undefined && (!manifest.characterMeta || typeof manifest.characterMeta !== 'object' || Array.isArray(manifest.characterMeta))) {
      return { ok: false, error: tr('角色元数据 (characterMeta) 必须为对象', 'characterMeta must be an object') };
    }
    return { ok: true, manifest };
  }

  function registerCustomSkinPack(manifest) {
    const val = validateSkinManifest(manifest);
    if (!val.ok) throw new Error(val.error);
    const normalized = { ...manifest };
    if (manifest.material !== undefined) normalized.material = normalizeMaterial(manifest.material);
    if (manifest.fallback !== undefined) normalized.fallback = normalizeMaterial(manifest.fallback);
    if (manifest.characterAssets !== undefined) {
      normalized.characterAssets = normalizeCustomAssets(manifest.characterAssets, manifest.characters);
    }
    if (manifest.characterSkins !== undefined) {
      normalized.characterSkins = normalizeCustomSkins(manifest.characterSkins, manifest.characters);
    }
    if (manifest.characterMeta !== undefined) {
      normalized.characterMeta = normalizeCustomMeta(manifest.characterMeta, manifest.characters);
    }
    const existingIndex = customPacks.findIndex(p => p.id === normalized.id);
    if (existingIndex >= 0) {
      customPacks[existingIndex] = normalized;
    } else {
      customPacks.push(normalized);
    }
    return true;
  }

  function getActiveSeries() {
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem('openbot:active-skin-series');
        if (stored && getSkinPack(stored)) return stored;
      }
    } catch (_) {}
    return 'cats';
  }

  function setActiveSeries(seriesId) {
    const pack = getSkinPack(seriesId);
    if (!pack) return false;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('openbot:active-skin-series', pack.seriesId);
      }
    } catch (_) {}
    return true;
  }

  return Object.freeze({
    SCHEMA_VERSION,
    MATERIALS,
    PALETTES,
    listSkinPacks,
    getSkinPack,
    getSeriesForCharacter,
    normalizeCharKey,
    normalizeMaterial,
    normalizePalette,
    getAvailableMaterials,
    isMaterialInstalled,
    materialPackStatus,
    updateMaterialPackStatus,
    resolveMaterialAsset,
    resolvePaletteColors,
    computePaletteFilter,
    sanitizeAssetUri,
    validateSkinManifest,
    registerCustomSkinPack,
    getActiveSeries,
    setActiveSeries
  });
});
