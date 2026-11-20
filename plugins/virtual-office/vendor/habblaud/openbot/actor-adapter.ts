type OfficeAgent = {
  id: string;
  openbot?: {
    avatar?: string;
    color?: string;
    status?: string;
    light?: string;
  };
};

type CharacterLike = {
  id: string;
  info: OfficeAgent;
  x: number;
  y: number;
  alpha: number;
  animT: number;
  pose: string;
  dir: string;
  seated: boolean;
  mode: string;
};

type OpenBotAvatarApi = {
  defaultForId?(id: string): string;
  displayFor?(id: string): string;
  meta?: Record<string, { tone?: string }>;
};

type OpenBotCharacterApi = {
  svg(id: string, options?: Record<string, unknown>): string;
};

type AvatarImage = HTMLImageElement & { __obReady?: boolean; __obFailed?: boolean };

const imageCaches = new WeakMap<HTMLCanvasElement, Map<string, AvatarImage>>();
const actorsByCanvas = new WeakMap<HTMLCanvasElement, Set<string>>();

function safeColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function avatarState(status: string | undefined, mode: string): string {
  if (status === 'waiting' || mode === 'wait') return 'peeking';
  if (status === 'working' || status === 'thinking' || mode === 'work' || mode === 'shell') return 'thinking';
  if (status === 'done') return 'done';
  if (status === 'error' || status === 'interrupted') return 'rest';
  return 'idle';
}

function svgFor(agent: OfficeAgent, state: string, reducedMotion: boolean): string | null {
  const avatars = (window as unknown as { OpenBotAvatars?: OpenBotAvatarApi }).OpenBotAvatars;
  const characters = (window as unknown as { OpenBotCharacters?: OpenBotCharacterApi }).OpenBotCharacters;
  if (!avatars || !characters || typeof characters.svg !== 'function') return null;
  const raw = agent.openbot?.avatar || avatars.defaultForId?.(agent.id) || 'orbit';
  const display = avatars.displayFor?.(raw) || raw;
  const characterId = display.startsWith('pal-') ? display.slice(4) : display;
  const phase = -((agent.id.split('').reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 13) * 0.41);
  try {
    return characters.svg(characterId, {
      state,
      size: 52,
      phase,
      motion: reducedMotion ? 'off' : 'auto',
      withStyle: true
    });
  } catch {
    return null;
  }
}

function svgImage(canvas: HTMLCanvasElement, agent: OfficeAgent, state: string): AvatarImage | null {
  let cache = imageCaches.get(canvas);
  if (!cache) {
    cache = new Map();
    imageCaches.set(canvas, cache);
  }
  const reducedMotion = canvas.dataset.reducedMotion === 'true';
  const avatar = agent.openbot?.avatar || agent.id;
  const agentAvatars = (window as unknown as { OpenBotAgentAvatars?: { ids: readonly string[] } }).OpenBotAgentAvatars;
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
  const raster = agentAvatars?.ids.includes(avatar) ? `assets/agent-hud/${avatar.slice(6)}-${dark ? 'dark' : 'light'}.png` : null;
  const key = [avatar, state, reducedMotion ? 'off' : 'auto', dark ? 'dark' : 'light'].join('\u001f');
  const cached = cache.get(key);
  if (cached) return cached;
  const svg = raster ? null : svgFor(agent, state, reducedMotion);
  if (!raster && !svg) return null;
  const image = document.createElement('img') as AvatarImage;
  image.decoding = 'async';
  image.setAttribute('alt', '');
  image.onload = () => {
    image.__obReady = true;
    canvas.dispatchEvent(new Event('habblaud-avatar-ready'));
  };
  image.onerror = () => {
    image.__obFailed = true;
    canvas.dispatchEvent(new Event('habblaud-avatar-ready'));
  };
  image.setAttribute('src', raster || `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg!)}`);
  cache.set(key, image);
  return image;
}

/** Called once at the start of an upstream paint so the canvas exposes only live, drawn actors. */
export function beginOpenBotFrame(canvas: HTMLCanvasElement): void {
  actorsByCanvas.set(canvas, new Set());
  canvas.dataset.officeActorRenderer = 'openbot-svg';
  canvas.dataset.officeActorIds = '';
  canvas.dataset.officeAvatarCount = '0';
}

function recordActor(canvas: HTMLCanvasElement, id: string): void {
  let actors = actorsByCanvas.get(canvas);
  if (!actors) {
    beginOpenBotFrame(canvas);
    actors = actorsByCanvas.get(canvas)!;
  }
  actors.add(id);
  canvas.dataset.officeActorIds = Array.from(actors).sort().join(',');
  canvas.dataset.officeAvatarCount = String(actors.size);
}

function fallback(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, agent: OfficeAgent, x: number, y: number): void {
  const avatars = (window as unknown as { OpenBotAvatars?: OpenBotAvatarApi }).OpenBotAvatars;
  const raw = agent.openbot?.avatar || avatars?.defaultForId?.(agent.id) || 'orbit';
  const display = avatars?.displayFor?.(raw) || raw;
  const tone = safeColor(avatars?.meta?.[display]?.tone || agent.openbot?.color, '#54bff3');
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = tone;
  ctx.beginPath();
  ctx.ellipse(x, y - 16, 10, 11, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(x - 3, y - 18, 1.8, 0, Math.PI * 2);
  ctx.arc(x + 3, y - 18, 1.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#25252b';
  ctx.beginPath();
  ctx.arc(x - 3, y - 18, 0.8, 0, Math.PI * 2);
  ctx.arc(x + 3, y - 18, 0.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawServiceLight(ctx: CanvasRenderingContext2D, agent: OfficeAgent, x: number, y: number): void {
  const light = agent.openbot?.light;
  const colors: Record<string, string> = { on: '#52d59a', dim: '#e6b95c', off: '#46505b', unknown: '#9aa2ac' };
  const color = colors[light || 'unknown'] || colors.unknown;
  const cx = x + 12;
  const cy = y - 6;
  ctx.save();
  ctx.globalAlpha = 1;
  // A dark bezel keeps this service indicator distinct from the room's simulated day/night lights.
  ctx.fillStyle = 'rgba(18, 23, 31, .88)';
  ctx.beginPath();
  ctx.roundRect(cx - 5.5, cy - 5.5, 11, 11, 3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,.68)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  if (light === 'off') {
    ctx.fillStyle = color;
    ctx.arc(cx, cy, 2.8, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.arc(cx, cy, 3.1, 0, Math.PI * 2);
    ctx.fill();
  }
  if (!light || light === 'unknown') {
    ctx.strokeStyle = '#10151d';
    ctx.lineWidth = 1.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - 1.2, cy);
    ctx.lineTo(cx + 1.2, cy);
    ctx.stroke();
  }
  ctx.restore();
}

/** Paints route lights after ambient room shading so they never inherit simulated day/night. */
export function drawOpenBotServiceLights(
  ctx: CanvasRenderingContext2D,
  characters: Iterable<CharacterLike>,
  heads: Map<string, { x: number; feetY: number; visible: boolean }>
): void {
  for (const ch of characters) {
    if (!ch.info?.openbot) continue;
    const head = heads.get(ch.id);
    if (head?.visible) drawServiceLight(ctx, ch.info, head.x, head.feetY);
  }
}

/** Draws the real OpenBot SVG identity at the upstream character's pathfinding position. */
export function drawOpenBotActor(
  ctx: CanvasRenderingContext2D,
  ch: CharacterLike,
  x: number,
  y: number
): { bx: number; by: number; bw: number; bh: number; y: number } | null {
  const agent = ch.info;
  if (!agent || !agent.openbot) return null;
  const canvas = ctx.canvas;
  recordActor(canvas, agent.id);
  const state = avatarState(agent.openbot.status, ch.mode);
  const image = svgImage(canvas, agent, state);
  const walking = ch.pose === 'walk' || ch.pose === 'run';
  const reducedMotion = canvas.dataset.reducedMotion === 'true';
  const bob = walking && !reducedMotion ? Math.sin(ch.animT / 95) * 1.15 : 0;
  const left = ch.dir === 'left';
  const width = ch.seated ? 28 : 31;
  const height = ch.seated ? 28 : 31;
  const top = y - height + bob;

  if (image?.complete && image.naturalWidth > 0) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    if (left) {
      ctx.translate(x, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(image, -width / 2, top, width, height);
    } else {
      ctx.drawImage(image, x - width / 2, top, width, height);
    }
    ctx.restore();
  } else if (image?.__obFailed || !image || !image.complete) {
    fallback(canvas, ctx, agent, x, y - bob);
  }

  return { bx: x - width / 2, by: top, bw: width, bh: height, y: top };
}
