'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../renderer/openbot-task-command-scene.js');

function fixture(width, height, reducedMotion = false) {
  const sizes = [];
  const frameQueue = new Map();
  const listeners = new Map();
  const drawCalls = [];
  let frameId = 0;
  let observer;
  const listen = scope => (type, fn) => listeners.set(`${scope}:${type}`, fn);
  const remove = scope => type => listeners.delete(`${scope}:${type}`);
  const motion = {matches: reducedMotion, addEventListener: listen('media'), removeEventListener: remove('media')};
  const win = {
    devicePixelRatio: 2, matchMedia: () => motion, addEventListener: listen('window'), removeEventListener: remove('window'),
    requestAnimationFrame(fn) { const id = ++frameId; frameQueue.set(id, fn); return id; },
    cancelAnimationFrame(id) { frameQueue.delete(id); },
    ResizeObserver: class {
      constructor(fn) { observer = fn; }
      observe() {}
      disconnect() { observer = null; }
    }
  };
  const doc = {
    defaultView: win, hidden: false, createElement: () => ({getContext: () => ({fillRect() {}, drawImage() {}})}),
    addEventListener: listen('doc'), removeEventListener: remove('doc')
  };
  const ctx = {drawImage(...args) { drawCalls.push(args); }};
  const canvas = {ownerDocument: doc, clientWidth: width, clientHeight: height, getContext: () => ctx};
  const scene = create(canvas, {onLayout: value => sizes.push(value)});
  return {
    canvas, ctx, doc, drawCalls, frameQueue, listeners, motion, scene, sizes,
    layout() { return sizes.at(-1); },
    resize(w, h) { canvas.clientWidth = w; canvas.clientHeight = h; observer(); },
    frame(at) { const frames = Array.from(frameQueue.values()); frameQueue.clear(); frames.forEach(fn => fn(at)); },
    watching() { return !!observer; }
  };
}
const bot = (id, extra = {}) => ({id, color: '#6699aa', avatar: 'orbit', ...extra});
const task = (id, extra = {}) => ({id, stage: 'queued', participants: [], ...extra});

function assertAnchorsInView({tasks, bots}, w, h) {
  for (const task of tasks) {
    assert.ok(task.x >= 0 && task.x + task.width <= w && task.y >= 0 && task.y + task.height + 40 <= h, `task ${task.id} has room for its label`);
    if (task.result) assert.ok(task.result.x >= 0 && task.result.x <= w && task.result.y >= 0 && task.result.y <= h);
  }
  for (const bot of bots) assert.ok(bot.x >= 17 && bot.x <= w - 17 && bot.y >= 18 && bot.y <= h - 18, `Bot ${bot.id} has room for its hit area`);
}

test('overview maintains task slots on reorder, limits visible tasks and puts one working Bot at its actual assignment', () => {
  const f = fixture(1050, 500);
  const tasks = [task('a', {hasResult: true, participants: [bot('shared'), bot('a-peer')]}),
    task('b', {stage: 'running', participants: [bot('shared', {working: true}), bot('b-peer')]}),
    ...['c', 'd', 'e', 'f', 'g'].map(id => task(id, {participants: [bot(id + '-lead'), bot(id + '-peer')]}))];
  f.scene.update({tasks});
  assert.equal(f.canvas.width, 2100);
  assert.equal(f.canvas.height, 1000);
  assert.equal(f.ctx.imageSmoothingEnabled, false);
  assert.deepEqual(f.layout().tasks.map(anchor => anchor.id), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(f.layout().bots.filter(anchor => anchor.id === 'shared').map(anchor => anchor.taskId), ['b']);
  assertAnchorsInView(f.layout(), 1050, 500);
  const before = f.layout();
  f.scene.update({tasks: tasks.slice().reverse()});
  assert.deepEqual(f.layout(), before);
  f.resize(550, 360);
  assert.deepEqual(f.layout().tasks.map(anchor => anchor.id), ['a', 'b', 'c', 'd']);
  assertAnchorsInView(f.layout(), 550, 360);
  f.resize(325, 320);
  assert.deepEqual(f.layout().tasks.map(anchor => anchor.id), ['a', 'b']);
  assertAnchorsInView(f.layout(), 325, 320);
  f.scene.update({tasks: tasks.filter(t => t.id !== 'a')});
  assert.equal(f.layout().tasks[0].id, 'g');
  assert.equal(f.layout().tasks[1].id, 'b');
  f.scene.destroy();
});

test('focus gives eight real peers separate hit targets and exposes only visible peers at narrow sizes', () => {
  const f = fixture(650, 490);
  const participants = Array.from({length: 10}, (_, i) => bot('peer' + i));
  participants.unshift(participants[0]);
  const tasks = [task('task', {hasResult: true, participants})];
  const validate = (w, h, expected) => {
    const {tasks: anchors, bots} = f.layout();
    assert.equal(anchors.length, 1);
    assert.ok(anchors[0].result);
    assert.equal(bots.length, expected);
    assert.equal(new Set(bots.map(b => b.id)).size, bots.length);
    assertAnchorsInView(f.layout(), w, h);
    for (const a of bots) for (const b of bots) {
      if (a === b) continue;
      assert.ok(Math.abs(a.x - b.x) >= 34 || Math.abs(a.y - b.y) >= 36, `${a.id} and ${b.id} have separate hit targets`);
    }
  };
  f.scene.update({tasks, selectedId: 'task'});
  validate(650, 490, 8);
  f.resize(325, 320);
  validate(325, 320, 6);
  f.scene.update({tasks: [], selectedId: null});
  assert.deepEqual(f.layout(), {tasks: [], bots: []});
  f.scene.destroy();
});

test('only fresh visible task events animate; reduced motion and destroy stop frames and observers', () => {
  const f = fixture(650, 490);
  const taskId = 't';
  const tasks = [task(taskId, {participants: [bot('a', {working: true}), bot('b')]})];
  const handoff = {id: 'one', type: 'handoff', taskId, fromId: 'a', toId: 'b'};
  const accepted = {id: 'two', type: 'accepted', taskId, fromId: 'a', toId: 'b'};
  f.scene.update({tasks, selectedId: taskId});
  assert.equal(f.frameQueue.size, 0, 'working pose does not start a scene loop');
  f.scene.update({tasks, selectedId: taskId, event: handoff});
  assert.equal(f.frameQueue.size, 1);
  const draws = f.drawCalls.length;
  f.frame(0);
  assert.equal(f.drawCalls.length, draws + 1);
  f.frame(700);
  assert.equal(f.frameQueue.size, 0);
  f.scene.update({tasks, selectedId: taskId, event: handoff});
  assert.equal(f.frameQueue.size, 0);
  f.scene.update({tasks, selectedId: taskId, event: accepted});
  assert.equal(f.frameQueue.size, 1);
  f.motion.matches = true;
  f.listeners.get('media:change')();
  assert.equal(f.frameQueue.size, 0);
  f.scene.update({tasks, selectedId: taskId, event: {...accepted, id: 'three'}});
  assert.equal(f.frameQueue.size, 0);
  f.scene.destroy();
  assert.equal(f.frameQueue.size, 0);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.watching(), false);
});
