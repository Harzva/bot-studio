/**
 * OpenBot Markdown 子集渲染器（桌面文件查看器用）。
 *
 * 从 integrations/android-preview/web/app.js 的 renderMarkdown 移植：
 * 围栏代码、1-3 级标题、引用、无序/有序列表、分隔线、**粗体**、`行内代码`，
 * 另补最小表格支持。所有节点用 createTextNode/setAttribute 构造，
 * **任何地方都不用 innerHTML** —— 文件内容不当作可信 HTML。
 * 链接故意不渲染成可点的 <a>：先不把文件里的地址变成跳出应用的入口。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotMarkdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MD_FENCE = /^\s*```(.*)$/;
  const MD_HEADING = /^\s*(#{1,3})\s+(.*)$/;
  const MD_QUOTE = /^\s*>\s?(.*)$/;
  const MD_BULLET = /^\s*[-*+]\s+(.*)$/;
  const MD_ORDERED = /^\s*\d+[.)]\s+(.*)$/;
  const MD_RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const MD_TABLE_ROW = /^\s*\|.*\|\s*$/;
  const MD_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

  const text = (value) => String(value == null ? '' : value);

  function appendInline(parent, source) {
    const pattern = /\*\*([^*]+)\*\*|`([^`]+)`/g;
    let cursor = 0;
    for (const match of source.matchAll(pattern)) {
      if (match.index > cursor) parent.appendChild(document.createTextNode(source.slice(cursor, match.index)));
      if (match[1] !== undefined) {
        const strong = document.createElement('strong');
        strong.textContent = match[1];
        parent.appendChild(strong);
      } else {
        const code = document.createElement('code');
        code.className = 'md-code';
        code.textContent = match[2];
        parent.appendChild(code);
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < source.length) parent.appendChild(document.createTextNode(source.slice(cursor)));
  }

  function splitRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  }

  function appendTable(fragment, lines, start) {
    const head = splitRow(lines[start]);
    let index = start + 1;
    if (index >= lines.length || !MD_TABLE_SEP.test(lines[index])) return null;
    index += 1;
    const table = document.createElement('table');
    table.className = 'md-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const cell of head) {
      const th = document.createElement('th');
      appendInline(th, cell);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    while (index < lines.length && MD_TABLE_ROW.test(lines[index])) {
      const cells = splitRow(lines[index]);
      const tr = document.createElement('tr');
      for (let i = 0; i < head.length; i++) {
        const td = document.createElement('td');
        if (cells[i] !== undefined) appendInline(td, cells[i]);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
      index += 1;
    }
    table.appendChild(tbody);
    fragment.appendChild(table);
    return index;
  }

  function render(source) {
    const fragment = document.createDocumentFragment();
    const lines = text(source).split(/\r?\n/);
    let index = 0;
    let paragraph = [];

    const flushParagraph = () => {
      if (!paragraph.length) return;
      const node = document.createElement('p');
      node.className = 'md-p';
      appendInline(node, paragraph.join('\n'));
      fragment.appendChild(node);
      paragraph = [];
    };

    while (index < lines.length) {
      const line = lines[index];

      const fence = line.match(MD_FENCE);
      if (fence) {
        flushParagraph();
        const body = [];
        index += 1;
        while (index < lines.length && !MD_FENCE.test(lines[index])) {
          body.push(lines[index]);
          index += 1;
        }
        // 没有收尾围栏时 index 已经到末尾，这里多走一格也没关系。
        index += 1;
        const pre = document.createElement('pre');
        pre.className = 'md-pre';
        const code = document.createElement('code');
        const language = fence[1].trim();
        if (language) code.dataset.lang = language;
        code.textContent = body.join('\n');
        pre.appendChild(code);
        fragment.appendChild(pre);
        continue;
      }

      if (MD_TABLE_ROW.test(line)) {
        const consumed = appendTable(fragment, lines, index);
        if (consumed !== null) {
          flushParagraph();
          index = consumed;
          continue;
        }
      }

      if (!line.trim()) {
        flushParagraph();
        index += 1;
        continue;
      }

      if (MD_RULE.test(line)) {
        flushParagraph();
        const rule = document.createElement('hr');
        rule.className = 'md-rule';
        fragment.appendChild(rule);
        index += 1;
        continue;
      }

      const heading = line.match(MD_HEADING);
      if (heading) {
        flushParagraph();
        const node = document.createElement('p');
        node.className = 'md-heading md-h' + heading[1].length;
        node.setAttribute('role', 'heading');
        node.setAttribute('aria-level', String(heading[1].length));
        appendInline(node, heading[2]);
        fragment.appendChild(node);
        index += 1;
        continue;
      }

      const bullet = line.match(MD_BULLET);
      const ordered = line.match(MD_ORDERED);
      if (bullet || ordered) {
        flushParagraph();
        const tag = bullet ? 'ul' : 'ol';
        const pattern = bullet ? MD_BULLET : MD_ORDERED;
        const list = document.createElement(tag);
        list.className = 'md-list';
        while (index < lines.length) {
          const item = lines[index].match(pattern);
          if (!item) break;
          const li = document.createElement('li');
          appendInline(li, item[1]);
          list.appendChild(li);
          index += 1;
        }
        fragment.appendChild(list);
        continue;
      }

      const quote = line.match(MD_QUOTE);
      if (quote) {
        flushParagraph();
        const node = document.createElement('blockquote');
        node.className = 'md-quote';
        const inner = [];
        while (index < lines.length) {
          const item = lines[index].match(MD_QUOTE);
          if (!item) break;
          inner.push(item[1]);
          index += 1;
        }
        appendInline(node, inner.join('\n'));
        fragment.appendChild(node);
        continue;
      }

      paragraph.push(line);
      index += 1;
    }

    flushParagraph();
    return fragment;
  }

  return { render, appendInline };
});
