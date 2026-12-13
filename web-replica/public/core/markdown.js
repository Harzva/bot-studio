/**
 * XSS-safe Markdown to DOM DocumentFragment renderer.
 * Uses strictly document.createElement / document.createTextNode / textContent (ZERO innerHTML).
 */

function isSafeHref(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true;
  try {
    const parsed = new URL(trimmed, 'https://localhost');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch (_) {
    return false;
  }
}

function appendInlineNodes(parent, text) {
  const source = String(text || '');
  // Match inline code, markdown link, bold, italic, strikethrough, or bare https URL
  const tokenRe = /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|(https?:\/\/[^\s<>()]+)/g;
  let lastIndex = 0;
  let match;

  while ((match = tokenRe.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(source.slice(lastIndex, match.index)));
    }

    if (match[1]) {
      const code = document.createElement('code');
      code.textContent = match[1].slice(1, -1);
      parent.appendChild(code);
    } else if (match[2]) {
      const label = match[3];
      const href = match[4];
      if (isSafeHref(href)) {
        const a = document.createElement('a');
        a.href = href;
        a.textContent = label;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(match[2]));
      }
    } else if (match[5]) {
      const strong = document.createElement('strong');
      strong.textContent = match[6];
      parent.appendChild(strong);
    } else if (match[7]) {
      const em = document.createElement('em');
      em.textContent = match[8];
      parent.appendChild(em);
    } else if (match[9]) {
      const del = document.createElement('del');
      del.textContent = match[10];
      parent.appendChild(del);
    } else if (match[11]) {
      const url = match[11];
      if (isSafeHref(url)) {
        const a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(url));
      }
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < source.length) {
    parent.appendChild(document.createTextNode(source.slice(lastIndex)));
  }
}

function appendLinesWithBreaks(parent, lines) {
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) parent.appendChild(document.createElement('br'));
    appendInlineNodes(parent, lines[i]);
  }
}

export function renderMarkdownToFragment(text) {
  const frag = document.createDocumentFragment();
  const root = document.createElement('div');
  root.className = 'bs-markdown';

  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    frag.appendChild(root);
    return frag;
  }

  const lines = normalized.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      if (lang) code.dataset.lang = lang;
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      root.appendChild(pre);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      root.appendChild(document.createElement('hr'));
      i += 1;
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length);
      const h = document.createElement(`h${level}`);
      appendInlineNodes(h, headingMatch[2].trim());
      root.appendChild(h);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const bq = document.createElement('blockquote');
      appendLinesWithBreaks(bq, quoteLines);
      root.appendChild(bq);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineNodes(li, lines[i].replace(/^\s*[-*+]\s+/, ''));
        ul.appendChild(li);
        i += 1;
      }
      root.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineNodes(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
        ol.appendChild(li);
        i += 1;
      }
      root.appendChild(ol);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    appendLinesWithBreaks(p, paraLines);
    root.appendChild(p);
  }

  frag.appendChild(root);
  return frag;
}

export default renderMarkdownToFragment;
