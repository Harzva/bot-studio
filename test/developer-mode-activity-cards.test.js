'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const htmlPath = path.join(__dirname, '../renderer/index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

function compileVisibilityFn() {
  const match = html.match(/function aguiActivityVisible\(entry\)\{[\s\S]*?\n\}/);
  assert(match, 'aguiActivityVisible function must exist in renderer/index.html');
  return state => new Function('state', match[0] + '\nreturn aguiActivityVisible;')(state);
}

test('generic activity cards are hidden unless developerMode is enabled', () => {
  const makeVisible = compileVisibilityFn();
  const hiddenState = makeVisible({ developerMode: false, showProgress: true, showToolDetails: true });
  assert.equal(hiddenState({ activityType: 'generic' }), false);
  assert.equal(hiddenState({}), false);

  const devState = makeVisible({ developerMode: true, showProgress: false, showToolDetails: false });
  assert.equal(devState({ activityType: 'generic' }), true);
  assert.equal(devState({}), true);
});

test('user_input and file_diff activity cards stay visible regardless of toggles, and null is hidden', () => {
  const makeVisible = compileVisibilityFn();
  for (const developerMode of [false, true]) {
    for (const showProgress of [false, true]) {
      for (const showToolDetails of [false, true]) {
        const visible = makeVisible({ developerMode, showProgress, showToolDetails });
        assert.equal(visible({ activityType: 'user_input' }), true);
        assert.equal(visible({ activityType: 'file_diff' }), true);
        assert.equal(visible(null), false);
      }
    }
  }
});

test('renderer wires the developer mode setting switch and aguiActivityVisible filter', () => {
  assert.match(html, /id="set-developer-mode"/);
  assert.match(html, /\.filter\(aguiActivityVisible\)/);
});
