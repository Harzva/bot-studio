'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const markdown = require('../renderer/openbot-markdown');

class FakeNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.className = '';
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  get textContent() {
    return this._text !== undefined
      ? this._text
      : this.children.map(child => child.textContent || '').join('');
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
}

global.document = {
  createDocumentFragment: () => new FakeNode('#fragment'),
  createElement: tagName => new FakeNode(tagName),
  createTextNode: text => ({ nodeType: 3, textContent: String(text) })
};

function collect(node, tagName, output = []) {
  if (node.tagName === tagName) output.push(node);
  for (const child of node.children || []) collect(child, tagName, output);
  return output;
}

function collectClass(node, className, output = []) {
  if (String(node.className || '').split(/\s+/).includes(className)) output.push(node);
  for (const child of node.children || []) collectClass(child, className, output);
  return output;
}

test('keeps literal cron stars while rendering emphasis', () => {
  const tree = markdown.render('schedule 54 8 * * 1-5\n\n* * * * *\n\n**Applied** and *ready*', { links: true });
  assert.match(tree.textContent, /schedule 54 8 \* \* 1-5/);
  assert.match(tree.textContent, /\* \* \* \* \*/);
  assert.equal(collect(tree, 'strong').length, 1);
  assert.equal(collect(tree, 'em').length, 1);
  assert.equal(collect(tree, 'li').length, 0);
  assert.doesNotMatch(tree.textContent, /\*\*/);
});

test('renders safe links and labels unsupported agent links', () => {
  const tree = markdown.render('[Site](https://example.com) [Gate](sand-workflow:wechat-gate) [Mail](mailto:test@example.com)', { links: true });
  const links = collect(tree, 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://example.com');
  assert.match(tree.textContent, /Site/);
  assert.match(tree.textContent, /Gate/);
  assert.match(tree.textContent, /Mail/);
  assert.doesNotMatch(tree.textContent, /sand-workflow|\]\(/);
});

test('renders headings, tasks, tables, and code without raw markup', () => {
  const source = '### Heading\n\n- [x] Done\n- [ ] Todo\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n`code`\n\n```js\nconst ok = true;\n```';
  const tree = markdown.render(source, {});
  assert.equal(collectClass(tree, 'md-h3').length, 1);
  assert.equal(collect(tree, 'input').length, 2);
  assert.equal(collect(tree, 'table').length, 1);
  assert.equal(collect(tree, 'code').length, 2);
  assert.equal(collect(tree, 'pre').length, 1);
  assert.doesNotMatch(tree.textContent, /(?:^|\n)#{1,6}\s|```|\|\s*A\s*\|/);
});
