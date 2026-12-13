'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { svg } = require('../renderer/openbot-ai-characters');

const kinds = [
  'openai-spark', 'deepseek-whale', 'grok-saturn',
  'antigravity-spark', 'kimi-star', 'qwen-gem'
];

function definitionsAndReferences(markup) {
  const defined = [...markup.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  const referenced = [...markup.matchAll(/url\(#([^)]+)\)/g)].map(match => match[1]);
  return { defined, referenced };
}

test('repeated and mixed avatar SVG definitions stay unique and resolve locally', () => {
  const rendered = [
    ...kinds.map(id => ({ id, markup: svg(id, { state: 'idle', size: 24 }) })),
    ...kinds.map(id => ({ id, markup: svg(id, { state: 'done', size: 48 }) })),
  ];

  const allIds = rendered.flatMap(item => definitionsAndReferences(item.markup).defined);
  assert.equal(allIds.length, new Set(allIds).size);
  assert.equal(rendered.length * 1, allIds.length); // each definition-bearing avatar emits exactly one id

  for (const item of rendered) {
    const { defined, referenced } = definitionsAndReferences(item.markup);
    assert.equal(referenced.length > 0, true);
    for (const reference of referenced) assert.ok(defined.includes(reference));
  }

  const first = rendered[0].markup.match(/id="([^"]+)"/)[1];
  const sameKindAgain = svg(rendered[0].id).match(/id="([^"]+)"/)[1];
  assert.notEqual(first, sameKindAgain);
  assert.match(first, /^obai-\d+$/);
  assert.match(sameKindAgain, /^obai-\d+$/);
});
