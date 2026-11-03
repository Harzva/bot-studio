'use strict';

// Electron display bounds and pointer coordinates are device-independent pixels.
// Keep placement normalized so scale, resolution and monitor removal can change
// without persisting a physical-pixel position that is no longer on screen.
const EDGES = ['top', 'right', 'bottom', 'left'];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const vertical = edge => edge === 'left' || edge === 'right';
function areas(displays) {
  const valid = (displays || []).filter(d => d && d.workArea &&
    ['x', 'y', 'width', 'height'].every(k => Number.isFinite(d.workArea[k])) && d.workArea.width > 0 && d.workArea.height > 0);
  return valid.length ? valid : [{id: 'fallback', workArea: {x: 0, y: 0, width: 1280, height: 800}}];
}
function normalizePlacement(value = {}) {
  return {edge: EDGES.includes(value.edge) ? value.edge : 'bottom',
    displayId: typeof value.displayId === 'string' && value.displayId.length <= 80 ? value.displayId : '',
    offset: Number.isFinite(value.offset) ? clamp(value.offset, 0, 1) : 0.5};
}
function displayForPoint(point, displays) {
  const distance = d => { const a = d.workArea;
    return Math.hypot(point.x - clamp(point.x, a.x, a.x + a.width), point.y - clamp(point.y, a.y, a.y + a.height)); };
  return areas(displays).reduce((best, d) => distance(d) < distance(best) ? d : best);
}
function metrics(area, edge, count, expanded = false) {
  const isVertical = vertical(edge), total = Math.max(1, Number.isSafeInteger(count) ? count : 1);
  const capacity = Math.max(1, Math.min(8, total, Math.floor(isVertical ? (area.height - 148) / 68 : (area.width - 24) / 80)));
  const compact = isVertical ? {width: 176, height: 148 + capacity * 68} : {width: Math.max(288, 24 + capacity * 80), height: 156};
  return {width: Math.min(area.width, expanded ? Math.max(expanded === 'inbox' ? 460 : 320, compact.width) : compact.width),
    height: Math.min(area.height, expanded ? (expanded === 'inbox' ? 540 : isVertical ? 456 : 354) : compact.height), capacity};
}
function layout(placement, displays, count, expanded = false) {
  const p = normalizePlacement(placement), all = areas(displays);
  const display = all.find(d => String(d.id) === p.displayId) || all[0], a = display.workArea;
  const size = metrics(a, p.edge, count, expanded);
  let x = a.x + Math.round((a.width - size.width) * p.offset), y = a.y + Math.round((a.height - size.height) * p.offset);
  if (p.edge === 'top') y = a.y;
  if (p.edge === 'bottom') y = a.y + a.height - size.height;
  if (p.edge === 'left') x = a.x;
  if (p.edge === 'right') x = a.x + a.width - size.width;
  return {...p, displayId: String(display.id), orientation: vertical(p.edge) ? 'vertical' : 'horizontal',
    capacity: size.capacity, bounds: {x: Math.round(x), y: Math.round(y), width: Math.round(size.width), height: Math.round(size.height)}};
}
function pointPlacement(point, displays, count, {edge = 'bottom', grabFraction = 0.5} = {}) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || Math.abs(point.x) > 1e7 || Math.abs(point.y) > 1e7) throw new TypeError('Invalid BotBar pointer');
  const display = displayForPoint(point, displays), a = display.workArea;
  const distances = {top: Math.abs(point.y - a.y), right: Math.abs(point.x - a.x - a.width),
    bottom: Math.abs(point.y - a.y - a.height), left: Math.abs(point.x - a.x)};
  let nearest = EDGES.includes(edge) ? edge : 'bottom';
  // A small corner hysteresis avoids alternating orientations on equal distances.
  for (const candidate of EDGES) if (distances[candidate] + 6 < distances[nearest]) nearest = candidate;
  const size = metrics(a, nearest, count), isVertical = vertical(nearest);
  const run = isVertical ? size.height : size.width, length = isVertical ? a.height : a.width;
  const coordinate = isVertical ? point.y - a.y : point.x - a.x;
  return {edge: nearest, displayId: String(display.id), offset: length > run ? clamp((coordinate - run * clamp(grabFraction, 0, 1)) / (length - run), 0, 1) : 0};
}
module.exports = {EDGES, vertical, areas, normalizePlacement, metrics, layout, pointPlacement};
