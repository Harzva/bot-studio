'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const Brand = require(path.join(ROOT, 'renderer/openbot-agent-brand.js'));

function fakeElement(tagName) {
  const attrs = Object.create(null);
  const classes = new Set();
  const events = Object.create(null);
  const children = [];
  const element = {
    tagName: String(tagName).toUpperCase(),
    attrs,
    children,
    dataset: {},
    style: { setProperty(name, value) { this[name] = value; } },
    hidden: false,
    width: 0,
    height: 0,
    src: '',
    set className(value) { classes.clear(); String(value || '').split(/\s+/).filter(Boolean).forEach(value => classes.add(value)); },
    get className() { return [...classes].join(' '); },
    classList: { add: value => classes.add(value), contains: value => classes.has(value) },
    setAttribute(name, value) {
      attrs[String(name)] = String(value);
      if (String(name).startsWith('data-')) this.dataset[String(name).slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    },
    getAttribute(name) { return attrs[String(name)] || null; },
    removeAttribute(name) { delete attrs[String(name)]; },
    appendChild(child) { children.push(child); child.parentNode = this; return child; },
    addEventListener(name, fn) { events[name] = fn; },
    fire(name) { if (events[name]) events[name](); },
    get firstChild() { return children[0] || null; },
    set innerHTML(value) { this._innerHTML = String(value); if (value) this.appendChild(fakeElement('svg')); },
    get innerHTML() { return this._innerHTML || ''; }
  };
  return element;
}

function fakeDocument() {
  return {
    createElement: fakeElement,
    createElementNS(_ns, tagName) { return fakeElement(tagName); }
  };
}

test('shared brand IDs resolve only to manifest-backed product marks', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'renderer/assets/agent-logos/manifest.json'), 'utf8'));
  const registered = new Set(manifest.sources.map(source => source.brandId));
  for (const id of Brand.brands) {
    assert.ok(registered.has(id), `${id} must be present in the provenance manifest`);
    const paths = Brand.assetPaths(id);
    assert.ok(paths.light.startsWith('assets/agent-logos/'), `${id} must resolve to a product mark`);
    assert.ok(fs.existsSync(path.join(ROOT, 'renderer', paths.light)), `${id} asset must exist`);
    assert.equal(paths.dark, paths.light, 'registered static marks use the same source in both themes');
  }
  assert.equal(Brand.brandId('agent:codex'), 'codex');
  assert.equal(Brand.brandId('codex-cli'), 'codex');
  assert.equal(Brand.brandId('grok-bot'), 'grok');
  assert.equal(Brand.brandId('local'), 'legacy');
  assert.equal(Brand.brandId('agent:openai'), 'openai');
  assert.equal(Brand.brandId('agent:workbuddy'), 'workbuddy');
  assert.equal(Brand.brandId('agent:hermes'), 'hermes');
  assert.equal(Brand.brandId('agent:openclaw'), 'openclaw');
  for (const unlicensed of ['zcode']) {
    assert.equal(Brand.brandId(unlicensed), 'generic', `${unlicensed} must not borrow Bot avatar artwork`);
    assert.ok(!Brand.assetPaths(unlicensed).light.includes('agent-hud/'));
  }
});

test('shared logo component has a neutral image fallback and keeps accessible branding', () => {
  const doc = fakeDocument();
  const logo = Brand.createLogo(doc, 'agent:codex', { size: 14, label: 'Codex' });
  assert.equal(logo.getAttribute('role'), 'img');
  assert.equal(logo.getAttribute('aria-label'), 'Codex');
  assert.equal(logo.dataset.brand, 'codex');
  const image = logo.children[0].children[0];
  assert.equal(image.src, 'assets/agent-logos/codex.svg');
  image.fire('error');
  assert.equal(image.src, 'assets/agent-logos/generic.svg');
  assert.ok(image.style.content.includes(image.src));
  assert.ok(!image.style.content.includes('codex.svg'));
  image.fire('error');
  assert.equal(image.hidden, true);
  assert.ok(!image.style.content);
  assert.ok(logo.classList.contains('is-fallback'));
  const fallback = logo.children[1];
  assert.equal(fallback.getAttribute('class'), 'ob-agent-brand-fallback');
});

test('repeated brand paints and client marks have exactly the same local source as the accessible image', () => {
  const doc = fakeDocument();
  const check = image => {
    assert.match(image.src, /^assets\/(?:[\w-]+\/)?[\w-]+\.(?:png|svg)$/);
    assert.equal(String(image.style.content).replace(/['"]/g, ''), 'url(' + image.src + ')');
  };
  for (const id of Brand.brands) check(Brand.createLogo(doc, id).children[0].children[0]);
  for (const id of ['weixin', 'chatbox', 'mcp', 'studio']) check(Brand.createClientMark(doc, id).children[0]);
  for (const name of ['__proto__', 'constructor', 'unknown-model', 'https://example.invalid/icon.svg']) {
    const mark = Brand.createClientMark(doc, name);
    assert.equal(mark.dataset.brand, 'generic');
    const image = mark.children[0].children[0];
    check(image);
    assert.equal(image.src, 'assets/agent-logos/generic.svg');
  }
});

test('shared identity component shows Bot avatar, Bot name, and executor mark together', () => {
  const identity = Brand.createBotAgentIdentity(fakeDocument(), {
    bot: { id: 'bot-a', name: 'BOT A', avatar: 'owl', color: '#5b8cff' },
    executorId: 'agent:codex',
    avatars: { markup: () => '<svg></svg>' }
  });
  assert.equal(identity.children.length, 3);
  assert.equal(identity.children[0].className, 'ob-agent-bot-avatar');
  assert.equal(identity.children[1].textContent, 'BOT A');
  assert.equal(identity.children[2].dataset.brand, 'codex');
});

test('project collaboration delegates executor marks to the shared brand API', () => {
  const source = fs.readFileSync(path.join(ROOT, 'renderer/openbot-project-collaboration.js'), 'utf8');
  assert.match(source, /helper\.createLogo\(root\.document, labelText/);
  assert.doesNotMatch(source, /AGENT_LOGO_MAP|agent-hud\//);
});
