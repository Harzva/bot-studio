/**
 * 文件查看窗口逻辑。内容一律经 openbot-view: 协议取（令牌在主进程），
 * 本文件不做任何路径拼接。Markdown/HTML 文本用 fetch 取回后本地渲染。
 */
'use strict';

(function () {
  function syncViewerTheme() {
    let theme = '';
    try { theme = new URLSearchParams(window.location.search).get('theme') || ''; } catch {}
    if (!theme) {
      try { theme = window.opener?.document?.documentElement?.getAttribute('data-theme') || ''; } catch {}
    }
    if (!theme) {
      try {
        for (const k of ['openbot.theme', 'openbot_theme', 'openbot-theme', 'theme']) {
          const v = localStorage.getItem(k);
          if (v === 'dark' || v === 'light') { theme = v; break; }
        }
      } catch {}
    }
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }
  syncViewerTheme();
  window.addEventListener('storage', syncViewerTheme);
  const tr = (zh, en) => window.OpenBotI18n ? window.OpenBotI18n.t(zh, en) : zh;
  if (window.OpenBotI18n) window.OpenBotI18n.localize(document);
  const $ = (sel) => document.querySelector(sel);
  const el = {
    icon: $('#fv-icon'), name: $('#fv-name'), meta: $('#fv-meta'),
    edit: $('#fv-edit'), toggle: $('#fv-toggle'), reveal: $('#fv-reveal'), system: $('#fv-system'),
    body: $('#fv-body'), foot: $('#fv-foot'), feedback: $('#fv-feedback')
  };
  const KIND_ICONS = { markdown: 'MD', html: '<>', image: 'IMG', video: '▶', audio: '♪', text: 'TXT', pdf: 'PDF', unknown: 'FILE' };
  const KIND_LABELS = { markdown: 'Markdown', html: tr("HTML（脚本不执行）", "HTML (scripts disabled)"), image: tr("图片", "Image"), video: tr("视频", "Video"), audio: tr("音频", "Audio"), text: tr("文本", "Text"), pdf: tr("PDF（不预览）", "PDF (no preview)"), unknown: tr("未知类型（不预览）", "Unknown type (no preview)") };
  const BIG_TEXT_BYTES = 1024 * 1024;

  let current = null;   // 主进程推送的 { viewUrl, resourceUri?, hostContext?, name, kind, mime, size, botName, ts }
  let showingSource = false;
  let editing = false;
  let editRev = '';
  let renderEpoch = 0;
  let pendingRead = null;

  function canEditItem(item) {
    return Boolean(
      item &&
      item.resourceUri &&
      item.hostContext?.resources?.write === true &&
      ['markdown', 'text', 'html'].includes(item.kind) &&
      item.size <= BIG_TEXT_BYTES &&
      window.openbotViewer &&
      typeof window.openbotViewer.readResource === 'function' &&
      typeof window.openbotViewer.writeResource === 'function'
    );
  }

  function setFeedback(text, tone = 'error') {
    if (!text) {
      el.feedback.textContent = '';
      el.feedback.removeAttribute('data-tone');
      return;
    }
    el.feedback.dataset.tone = tone;
    el.feedback.textContent = text;
  }

  function beginRender() {
    if (pendingRead) pendingRead.abort();
    pendingRead = new AbortController();
    return { item: current, epoch: ++renderEpoch, signal: pendingRead.signal };
  }

  function isCurrent(read) {
    return read.epoch === renderEpoch && read.item === current && !read.signal.aborted;
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function div(className, textContent) {
    const node = document.createElement('div');
    if (className) node.className = className;
    if (textContent != null) node.textContent = textContent;
    return node;
  }

  function pre(className, content) {
    const node = document.createElement('pre');
    node.className = className;
    node.textContent = String(content == null ? '' : content);
    return node;
  }

  async function fetchText(url, signal) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error('File preview request failed');
    return res.text();
  }

  function showReadError() {
    const panel = div('fv-placeholder fv-error');
    const message = div('', tr("无法读取文件。请确认文件仍可访问，或重试预览。", "Could not read the file. Check that it is still available or retry the preview."));
    message.setAttribute('role', 'alert');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'fv-btn';
    retry.textContent = tr("重试预览", "Retry preview");
    retry.addEventListener('click', () => {
      el.body.focus();
      render();
    });
    panel.append(message, retry);
    el.body.replaceChildren(panel);
  }

  function renderMedia(tagName, className, item) {
    const wrap = div('fv-media-wrap');
    const media = document.createElement(tagName);
    if (className) media.className = className;
    if (tagName === 'img') {
      media.alt = item.name || tr("图片预览", "Image preview");
    } else {
      media.controls = true;
    }
    media.addEventListener('error', () => {
      if (current !== item) return;
      const message = div('fv-placeholder fv-error', tr("无法预览此文件。请用「用系统应用打开」。", "This file could not be previewed. Choose Open in App to view it."));
      message.setAttribute('role', 'alert');
      wrap.replaceChildren(message);
    });
    media.src = item.viewUrl;
    wrap.appendChild(media);
    return wrap;
  }

  function renderHtmlPreview(item) {
    const wrap = div('fv-frame-wrap');
    const frame = document.createElement('iframe');
    frame.className = 'fv-frame';
    frame.title = item.name || tr("HTML 预览", "HTML preview");
    // sandbox 不含任何 token：脚本不执行、同源访问被禁止，静态渲染而已。
    frame.setAttribute('sandbox', '');
    frame.src = item.viewUrl;
    wrap.appendChild(frame);
    el.body.replaceChildren(wrap);
    el.foot.hidden = false;
    el.foot.textContent = tr("沙箱预览 · 脚本禁用 · 相对路径资源不加载", "Sandboxed preview · Scripts and relative resources are disabled");
  }

  function renderStatic(kind, content) {
    if (kind === 'markdown' && window.OpenBotMarkdown) {
      const wrap = div('fv-md');
      wrap.appendChild(window.OpenBotMarkdown.render(content));
      el.body.replaceChildren(wrap);
      return;
    }
    el.body.replaceChildren(pre('fv-text', content));
  }

  function setMode(toSource, kind) {
    showingSource = toSource;
    if (toSource) {
      el.toggle.textContent = kind === 'html' ? tr("看预览", "View Preview") : tr("看渲染", "View Preview");
      el.foot.hidden = true;
    } else {
      el.toggle.textContent = kind === 'html' ? tr("看源码", "View Source") : tr("看原文", "View Source");
    }
  }

  async function render() {
    if (!current) return;
    const read = beginRender();
    const item = read.item;
    editing = false;
    editRev = '';
    setMode(false, item.kind);
    el.body.replaceChildren();
    el.body.removeAttribute('aria-busy');
    el.foot.hidden = true;
    el.icon.textContent = KIND_ICONS[item.kind] || 'FILE';
    el.name.textContent = item.name;
    const parts = [KIND_LABELS[item.kind] || tr("文件", "file"), formatSize(item.size)];
    if (item.botName) parts.push(tr("来自 ", "From ") + item.botName);
    el.meta.textContent = parts.filter(Boolean).join(' · ');
    el.reveal.disabled = false;
    el.system.disabled = false;
    if (el.edit) {
      el.edit.hidden = !canEditItem(item);
      el.edit.removeAttribute('aria-busy');
    }

    // 大文本提示；PDF/未知类型不预览。
    el.toggle.hidden = true;
    if (item.kind === 'pdf' || item.kind === 'unknown') {
      el.body.appendChild(div('fv-note', tr("Bot Studio 不预览这类文件，用右上角「用系统应用打开」即可。", "This file type has no preview. Choose Open in App to view it.")));
      return;
    }
    if (item.size > BIG_TEXT_BYTES && ['markdown', 'html', 'text'].includes(item.kind)) {
      el.body.appendChild(div('fv-note', tr("文件超过 1 MB，查看器不载入；用右上角「用系统应用打开」。", "The file exceeds 1 MB. Choose Open in App to view it.")));
      return;
    }

    if (item.kind === 'image') { el.body.appendChild(renderMedia('img', 'fv-media', item)); return; }
    if (item.kind === 'video' || item.kind === 'audio') {
      el.body.appendChild(renderMedia(item.kind, null, item));
      return;
    }
    if (item.kind === 'html') {
      renderHtmlPreview(item);
      el.toggle.hidden = false;
      return;
    }
    el.body.setAttribute('aria-busy', 'true');
    el.body.appendChild(div('fv-placeholder', tr("正在读取文件预览…", "Loading file preview…")));
    try {
      const content = await fetchText(item.viewUrl, read.signal);
      if (!isCurrent(read)) return;
      el.body.removeAttribute('aria-busy');
      renderStatic(item.kind, content);
      el.toggle.hidden = item.kind !== 'markdown';
    } catch {
      if (!isCurrent(read)) return;
      el.body.removeAttribute('aria-busy');
      showReadError();
    }
  }

  function renderEditor(item, text, rev) {
    editing = true;
    editRev = rev;
    if (el.edit) el.edit.hidden = true;
    el.toggle.hidden = true;
    el.foot.hidden = true;
    const wrap = div('fv-editor-wrap');
    const bar = div('fv-editor-bar');
    const save = document.createElement('button');
    save.id = 'fv-save';
    save.type = 'button';
    save.className = 'fv-btn fv-btn-primary';
    save.textContent = tr('保存', 'Save');
    const cancel = document.createElement('button');
    cancel.id = 'fv-cancel';
    cancel.type = 'button';
    cancel.className = 'fv-btn';
    cancel.textContent = tr('取消', 'Cancel');
    const textarea = document.createElement('textarea');
    textarea.id = 'fv-editor';
    textarea.className = 'fv-editor';
    textarea.value = String(text ?? '');
    textarea.setAttribute('aria-label', item.name || tr('编辑文件', 'Edit file'));
    save.addEventListener('click', async () => {
      if (current !== item || !editing || save.disabled) return;
      save.disabled = cancel.disabled = true;
      save.setAttribute('aria-busy', 'true');
      setFeedback('');
      try {
        const res = await window.openbotViewer.writeResource({
          uri: item.resourceUri,
          text: textarea.value,
          expectedRev: editRev,
        });
        if (current !== item) return;
        if (!res?.ok) {
          setFeedback(
            res?.code === 'FILE_CONFLICT'
              ? tr('文件已被其他操作修改，请重新打开后再保存。', 'File changed elsewhere. Reopen before saving.')
              : res?.message || tr('保存失败，请重试。', 'Save failed. Try again.')
          );
          return;
        }
        current = { ...current, size: res.size };
        editing = false;
        editRev = '';
        await render();
        setFeedback(tr('已保存', 'Saved'), 'ok');
      } catch {
        if (current === item) setFeedback(tr('保存失败，请重试。', 'Save failed. Try again.'));
      } finally {
        save.disabled = cancel.disabled = false;
        save.removeAttribute('aria-busy');
      }
    });
    cancel.addEventListener('click', () => {
      if (current !== item) return;
      setFeedback('');
      render();
    });
    bar.append(save, cancel);
    wrap.append(bar, textarea);
    el.body.replaceChildren(wrap);
    textarea.focus();
  }

  if (el.edit) {
    el.edit.addEventListener('click', async () => {
      const item = current;
      if (!canEditItem(item) || editing || el.edit.hasAttribute('aria-busy')) return;
      const read = beginRender();
      el.edit.setAttribute('aria-busy', 'true');
      setFeedback('');
      try {
        const res = await window.openbotViewer.readResource(item.resourceUri, 'utf8');
        if (!isCurrent(read)) return;
        if (!res?.ok) {
          setFeedback(res?.message || tr('无法读取可编辑内容。', 'Could not load editable content.'));
          return;
        }
        renderEditor(item, res.text, res.rev);
      } catch {
        if (isCurrent(read)) setFeedback(tr('无法读取可编辑内容。', 'Could not load editable content.'));
      } finally {
        if (isCurrent(read)) el.edit.removeAttribute('aria-busy');
      }
    });
  }

  el.toggle.addEventListener('click', async () => {
    if (!current || el.toggle.hidden || el.toggle.hasAttribute('aria-busy')) return;
    const toSource = !showingSource;
    el.feedback.textContent = '';
    if (!toSource && current.kind === 'html') {
      renderHtmlPreview(current);
      setMode(false, current.kind);
      return;
    }
    const read = beginRender();
    el.toggle.setAttribute('aria-busy', 'true');
    try {
      const content = await fetchText(read.item.viewUrl, read.signal);
      if (!isCurrent(read)) return;
      if (toSource) {
        el.body.replaceChildren(pre('fv-source', content));
      } else {
        renderStatic(read.item.kind, content);
      }
      setMode(toSource, read.item.kind);
    } catch {
      if (isCurrent(read)) {
        el.feedback.textContent = tr("无法切换当前视图。请重试。", "Could not switch the view. Try again.");
      }
    } finally {
      if (isCurrent(read)) el.toggle.removeAttribute('aria-busy');
    }
  });

  async function runViewerAction(control, method, errorMessage) {
    const item = current;
    if (!item || !window.openbotViewer || control.hasAttribute('aria-busy')) return;
    control.setAttribute('aria-busy', 'true');
    el.feedback.textContent = '';
    try {
      const result = await window.openbotViewer[method]();
      if (!result?.ok && item === current) el.feedback.textContent = errorMessage;
    } catch {
      if (item === current) el.feedback.textContent = errorMessage;
    } finally {
      if (item === current) control.removeAttribute('aria-busy');
    }
  }

  el.reveal.addEventListener('click', () => runViewerAction(el.reveal, 'reveal', tr("无法在文件夹中显示此文件。请重试。", "Could not show the file in its folder. Try again.")));
  el.system.addEventListener('click', () => runViewerAction(el.system, 'systemOpen', tr("无法用系统应用打开此文件。请重试。", "Could not open the file in an app. Try again.")));
  window.addEventListener('pagehide', () => {
    renderEpoch++;
    if (pendingRead) pendingRead.abort();
  });

  if (window.openbotViewer) {
    window.openbotViewer.onOpen((payload) => {
      if (!payload || !payload.viewUrl) return;
      current = payload;
      setFeedback('');
      for (const control of [el.edit, el.toggle, el.reveal, el.system]) control?.removeAttribute('aria-busy');
      render();
    });
  }
})();
