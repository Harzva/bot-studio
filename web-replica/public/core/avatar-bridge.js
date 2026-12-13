/**
 * Bridge over vendor /vendor/openbot/* avatar & brand modules.
 * Always produces colorful inline SVGs (NEVER retired black SVGs, NEVER 404 <img> paths).
 */

const SIZE_MAP = Object.freeze({
  sm: { cls: 'bs-avatar--sm', vendorSize: 'mini' },
  mini: { cls: 'bs-avatar--sm', vendorSize: 'mini' },
  md: { cls: 'bs-avatar--md', vendorSize: 'list' },
  list: { cls: 'bs-avatar--md', vendorSize: 'list' },
  header: { cls: 'bs-avatar--md', vendorSize: 'header' },
  lg: { cls: 'bs-avatar--lg', vendorSize: 'picker' },
  picker: { cls: 'bs-avatar--lg', vendorSize: 'picker' },
  xl: { cls: 'bs-avatar--xl', vendorSize: 'companion' },
  companion: { cls: 'bs-avatar--xl', vendorSize: 'companion' },
});

function hashString(input) {
  const s = String(input || 'bot');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function getFamilyCharacters() {
  const fam = typeof window !== 'undefined' ? window.OpenBotCharacters : null;
  if (!fam || !Array.isArray(fam.characters)) return [];
  return fam.characters;
}

export function listCharacters() {
  return getFamilyCharacters().map((c) => ({
    id: `pal-${c.id}`,
    key: c.id,
    name: c.name || c.id,
    desc: c.note || '',
    color: c.color || '#4c8bf5',
  }));
}

export function resolveAvatarId(avatarId, seed = '') {
  const chars = getFamilyCharacters();
  if (!chars.length) return String(avatarId || 'pal-capsule');
  const familySet = new Set(chars.map((c) => `pal-${c.id}`));

  const raw = String(avatarId || '').trim();
  if (familySet.has(raw)) return raw;
  if (raw && familySet.has(`pal-${raw}`)) return `pal-${raw}`;

  const avatarsApi = typeof window !== 'undefined' ? window.OpenBotAvatars : null;
  if (avatarsApi && typeof avatarsApi.displayFor === 'function' && raw) {
    const mapped = avatarsApi.displayFor(raw);
    if (familySet.has(mapped)) return mapped;
  }

  // Deterministic colorful companion fallback for agent-* / studio-* / unknown ids (zero broken <img>)
  const idx = hashString(raw || seed || 'openbot') % chars.length;
  return `pal-${chars[idx].id}`;
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fallbackInitialSvg(name, color = '#4c8bf5') {
  const letter = Array.from(String(name || 'B').trim())[0] || 'B';
  const safeLetter = escapeHtmlAttr(letter.toUpperCase());
  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : '#4c8bf5';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" aria-hidden="true">` +
    `<rect width="40" height="40" rx="20" fill="${safeColor}" fill-opacity="0.16"/>` +
    `<text x="20" y="25" text-anchor="middle" font-size="16" font-weight="600" fill="${safeColor}">${safeLetter}</text>` +
    `</svg>`
  );
}

export function renderAvatarHtml(avatarId, opts = {}) {
  const sizeSpec = SIZE_MAP[opts.size] || SIZE_MAP.md;
  const resolvedId = resolveAvatarId(avatarId, opts.seed || opts.name);
  const avatarsApi = typeof window !== 'undefined' ? window.OpenBotAvatars : null;
  const chars = getFamilyCharacters();
  const matched = chars.find((c) => `pal-${c.id}` === resolvedId);
  const tone = opts.tone || matched?.color || '#4c8bf5';

  let inner = '';
  if (avatarsApi && typeof avatarsApi.markup === 'function' && matched) {
    inner = avatarsApi.markup(resolvedId, tone, {
      size: sizeSpec.vendorSize,
      pose: opts.pose || 'idle',
      active: Boolean(opts.active),
      skin: 'vector',
      palette: 'auto',
    });
  } else if (typeof window !== 'undefined' && window.OpenBotCharacters && matched) {
    inner = window.OpenBotCharacters.svg(matched.id, {
      state: opts.pose || 'idle',
      withStyle: false,
    });
  } else {
    inner = fallbackInitialSvg(opts.name || avatarId, tone);
  }

  return `<span class="bs-avatar ${sizeSpec.cls}" data-avatar-id="${escapeHtmlAttr(resolvedId)}">${inner}</span>`;
}

export function renderAvatarElement(avatarId, opts = {}) {
  const html = renderAvatarHtml(avatarId, opts);
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const el = tpl.content.firstElementChild;
  if (el) return el;
  const fallback = document.createElement('span');
  fallback.className = 'bs-avatar bs-avatar--md';
  fallback.textContent = (String(opts.name || 'B')[0] || 'B').toUpperCase();
  return fallback;
}

export function renderBrandLogo(opts = {}) {
  const brand = typeof window !== 'undefined' ? window.OpenBotBrand : null;
  const variant = opts.variant || 'current';
  const tpl = document.createElement('template');
  if (brand && typeof brand.svg === 'function') {
    tpl.innerHTML = brand.svg(variant, true, opts.withEyes !== false);
    if (tpl.content.firstElementChild) {
      return tpl.content.firstElementChild;
    }
  }
  const span = document.createElement('span');
  span.className = 'ob-brand-fallback';
  span.textContent = 'BS';
  span.style.fontWeight = '700';
  span.style.fontSize = '13px';
  return span;
}

export const avatarBridge = Object.freeze({
  listCharacters,
  resolveAvatarId,
  renderAvatarHtml,
  renderAvatarElement,
  renderBrandLogo,
});

export default avatarBridge;
