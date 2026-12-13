/* Small, keyboard-friendly actions for persisted chat messages. */
(function (root) {
  'use strict';

  function tr(zh, en) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh;
  }

  function requestIdFor(message) {
    if (!message || typeof message !== 'object') return '';
    var value = message.requestId || message.runId;
    if (typeof value !== 'string' || !value.trim()) return '';
    return value;
  }

  function speechAvailable() {
    var speech = root.OpenBotReplySpeech;
    if (!speech || typeof speech.available !== 'function') return false;
    try { return speech.available() === true; } catch (_) { return false; }
  }

  function speakable(message) {
    var speech = root.OpenBotReplySpeech;
    if (speech && typeof speech.readable === 'function') {
      try { return speech.readable(message) === true; } catch (_) { return false; }
    }
    if (!message || message.role !== 'bot' || message.error || message.streaming || message.stopped) return false;
    if (message.kind === 'task' || message.kind === 'error' || message.kind === 'tool') return false;
    return String(message.text == null ? '' : message.text).trim().length > 0;
  }

  function speakerIcon() {
    return '<svg class="chat-message-speak-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<path d="M4 10v4h3l4 3V7l-4 3H4Z"/><path d="M15 9a4 4 0 0 1 0 6"/><path d="M17.5 6.5a8 8 0 0 1 0 11"/></svg>';
  }

  function copyIcon() {
    return '<svg class="chat-message-quick-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  }

  function contextAddIcon() {
    return '<svg class="chat-message-quick-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7"/><path d="M18 14v6"/><path d="M15 17h6"/></svg>';
  }

  function shareBotIcon() {
    return '<svg class="chat-message-quick-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
      + '<path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>';
  }

  function markup(message, index, botId) {
    if (!message || (message.role !== 'user' && message.role !== 'bot' && message.role !== 'error')) return '';
    var hasRequestId = !!requestIdFor(message);
    var canRetry = message.errorCode !== 'CODEX_SETTINGS_UNAVAILABLE' &&
      (message.role === 'user' || message.role === 'error' || message.error === true || message.kind === 'error');
    var isError = message.role === 'error' || message.error === true || message.kind === 'error';
    var more = tr('更多消息操作', 'More message actions');
    var copy = tr('复制', 'Copy');
    var copyTurn = tr('复制本轮问答', 'Copy Q&A turn');
    var copyThread = tr('复制整段对话', 'Copy full conversation');
    var addCtx = tr('添加到上下文', 'Add to context');
    var addCtxShort = tr('+上下文', '+Context');
    var share = tr('分享', 'Share');
    var shareMenu = tr('分享给某个 Bot…', 'Share to Bot…');
    var shareThread = tr('分享整段对话给 Bot…', 'Share conversation to Bot…');
    var retryLabel = tr('填入重发', 'Edit & resend');
    var request = tr('复制请求 ID', 'Copy request ID');
    var canSpeak = message.role === 'bot' && speakable(message) && speechAvailable();
    var speak = tr('朗读', 'Read aloud');
    var menuId = 'chat-message-menu-' + String(index).replace(/[^a-zA-Z0-9_-]/g, '') + '-' + String(botId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return '<span class="chat-message-actions">'
      + (isError && canRetry ? '<button type="button" class="chat-message-retry" data-chat-action="retry" aria-label="' + retryLabel + '" title="' + retryLabel + '">' + retryLabel + '</button>' : '')
      + '<button type="button" class="chat-message-quick" data-chat-action="quick-copy" aria-label="' + copy + '" title="' + copy + '">' + copyIcon() + '<span>' + copy + '</span></button>'
      + '<button type="button" class="chat-message-quick" data-chat-action="add-to-context" aria-label="' + addCtx + '" title="' + addCtx + '">' + contextAddIcon() + '<span>' + addCtxShort + '</span></button>'
      + '<button type="button" class="chat-message-quick" data-chat-action="share-to-bot" aria-label="' + shareMenu + '" title="' + shareMenu + '">' + shareBotIcon() + '<span>' + share + '</span></button>'
      + (canSpeak ? '<button type="button" class="chat-message-speak" data-chat-action="speak" aria-label="' + speak + '" title="' + speak + '">' + speakerIcon() + '</button>' : '')
      + '<button type="button" class="chat-message-more" data-chat-action="toggle" aria-haspopup="menu" aria-expanded="false" aria-label="' + more + '" title="' + more + '" aria-controls="' + menuId + '">'
      + (root.OpenBotIcons ? root.OpenBotIcons.svg('more') : '<span aria-hidden="true">···</span>')
      + '</button><span class="chat-message-menu" id="' + menuId + '" role="menu" hidden>'
      + '<button type="button" role="menuitem" data-chat-action="copy">' + copy + '</button>'
      + '<button type="button" role="menuitem" data-chat-action="copy-turn">' + copyTurn + '</button>'
      + '<button type="button" role="menuitem" data-chat-action="copy-thread">' + copyThread + '</button>'
      + '<button type="button" role="menuitem" data-chat-action="menu-add-context">' + addCtx + '</button>'
      + '<button type="button" role="menuitem" data-chat-action="menu-share-bot">' + shareMenu + '</button>'
      + '<button type="button" role="menuitem" data-chat-action="share-thread-bot">' + shareThread + '</button>'
      + (canSpeak ? '<button type="button" role="menuitem" data-chat-action="speak">' + speak + '</button>' : '')
      + (canRetry ? '<button type="button" role="menuitem" data-chat-action="retry">' + retryLabel + '</button>' : '')
      + (hasRequestId ? '<button type="button" role="menuitem" data-chat-action="copy-request-id">' + request + '</button>' : '')
      + '</span></span>';
  }

  function init(container, options) {
    if (!container || container.__openBotMessageActionsBound) return;
    options = options || {};
    container.__openBotMessageActionsBound = true;
    var pendingRenderRestore = null;
    var lastMenuAction = '';
    var activeMenuSnapshot = null;

    function messageScope(message) {
      if (!message || typeof message !== 'object') return '';
      return ['sessionId','conversationId','threadId','chatId','sourceSessionId'].map(function(key){
        var value=message[key];
        return value == null ? '' : key + ':' + String(value);
      }).filter(Boolean).join('|');
    }

    function snapshotMessage(actions, action) {
      if (!actions) return null;
      var messageNode=actions.closest('.msg[data-chat-index][data-chat-bot-id]');
      var message=messageNode && typeof options.resolveMessage==='function' ? options.resolveMessage(messageNode) : null;
      if (!message || !message.id) return null;
      return {botId:String(messageNode.dataset.chatBotId||''),messageId:String(message.id),role:String(message.role||''),
        text:String(message.text==null?'':message.text),scope:messageScope(message),action:String(action||'copy')};
    }

    function captureOpenMenu(actions) {
      if (!actions) return null;
      var trigger=actions.querySelector('[data-chat-action="toggle"]');
      var menu=actions.querySelector('[role="menu"]');
      if (!trigger || trigger.getAttribute('aria-expanded')!=='true' || !menu || menu.hidden) return null;
      var active=document.activeElement;
      var activeAction=active && actions.contains(active) && active.dataset && active.dataset.chatAction;
      var snapshot=activeMenuSnapshot||snapshotMessage(actions,lastMenuAction);
      return snapshot?Object.assign({},snapshot,{action:String(activeAction||lastMenuAction||snapshot.action||'copy')}):null;
    }

    function restoreAfterRender() {
      var snapshot=pendingRenderRestore;
      if (!snapshot) return;
      var rows=container.querySelectorAll('.msg[data-chat-index][data-chat-bot-id]');
      for (var i=0;i<rows.length;i++) {
        var row=rows[i];
        if (String(row.dataset.chatBotId||'')!==snapshot.botId) continue;
        var message=typeof options.resolveMessage==='function' ? options.resolveMessage(row) : null;
        if (!message || String(message.id||'')!==snapshot.messageId || String(message.role||'')!==snapshot.role ||
            String(message.text==null?'':message.text)!==snapshot.text || messageScope(message)!==snapshot.scope) continue;
        var actions=row.querySelector('.chat-message-actions');
        if (!actions) continue;
        pendingRenderRestore=null;
        openActions(actions,false);
        var menu=actions.querySelector('[role="menu"]');
        var target=menu && Array.prototype.slice.call(menu.querySelectorAll('[role="menuitem"]')).find(function(item){
          return item.dataset.chatAction===snapshot.action;
        });
        if (target) { target.focus(); lastMenuAction=snapshot.action; }
        return;
      }
      // Changed text/id, switched Bot/session, or removed message: never reopen.
      pendingRenderRestore=null;
      activeMenuSnapshot=null;
    }

    var restoreScheduled=false;
    var observer=typeof root.MutationObserver==='function' ? new root.MutationObserver(function(records){
      if (!pendingRenderRestore) {
        records.forEach(function(record){
          Array.prototype.forEach.call(record.removedNodes,function(node){
            if (pendingRenderRestore || !node || node.nodeType!==1) return;
            var removed=node.matches('.chat-message-actions') ? [node] : Array.prototype.slice.call(node.querySelectorAll('.chat-message-actions'));
            for (var i=0;i<removed.length;i++) {
              var snapshot=captureOpenMenu(removed[i]);
              if (snapshot) { pendingRenderRestore=snapshot; break; }
            }
          });
        });
      }
      if (!pendingRenderRestore || restoreScheduled) return;
      restoreScheduled=true;
      root.setTimeout(function(){restoreScheduled=false;restoreAfterRender();},0);
    }) : null;
    if (observer) {
      observer.observe(container,{childList:true,subtree:true});
      container.__openBotMessageActionsObserver=observer;
    }

    function closeActions(actions, restoreFocus, preserveRenderRestore) {
      if (!actions) return;
      if (!preserveRenderRestore) {pendingRenderRestore=null;activeMenuSnapshot=null;}
      var trigger = actions.querySelector('[data-chat-action="toggle"]');
      var menu = actions.querySelector('[role="menu"]');
      if (menu) menu.hidden = true;
      if (menu) {
        ['left','right','top','bottom','width','min-width','max-width','max-height'].forEach(function(property){
          menu.style.removeProperty(property);
        });
      }
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      if (!preserveRenderRestore) lastMenuAction='';
      if (restoreFocus && trigger) trigger.focus();
    }

    function openActions(actions, focusLast) {
      if (!actions) return;
      container.querySelectorAll('.chat-message-actions').forEach(function (other) {
        if (other !== actions) closeActions(other, false);
      });
      var trigger = actions.querySelector('[data-chat-action="toggle"]');
      var menu = actions.querySelector('[role="menu"]');
      if (!trigger || !menu) return;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      var pane = container.getBoundingClientRect();
      var messageNode = actions.closest('.msg');
      var anchor = trigger.getBoundingClientRect();
      var originNode = menu.offsetParent || actions || messageNode || container;
      var origin = originNode.getBoundingClientRect();
      var width = Math.max(44, Math.min(288, pane.width - 16));
      var left = Math.max(pane.left + 8, Math.min(anchor.right - width, pane.right - width - 8));
      menu.style.width = width + 'px';
      menu.style.minWidth = Math.min(176, width) + 'px';
      menu.style.maxWidth = width + 'px';
      menu.style.left = (left - origin.left) + 'px';
      menu.style.right = 'auto';
      menu.style.maxHeight = '';
      menu.style.top = (anchor.bottom - origin.top + 4) + 'px';
      menu.style.bottom = 'auto';
      var above = anchor.top - pane.top - 4;
      var below = pane.bottom - anchor.bottom - 4;
      var aboveAnchor = menu.offsetHeight > below && above > below;
      menu.dataset.side = aboveAnchor ? 'above' : 'below';
      if (aboveAnchor) {
        menu.style.top = 'auto';
        menu.style.bottom = (origin.bottom - anchor.top + 4) + 'px';
      }
      menu.style.maxHeight = Math.max(44, aboveAnchor ? above : below) + 'px';
      var items = menu.querySelectorAll('[role="menuitem"]');
      items.forEach(function(item){ item.tabIndex = -1; });
      if (items.length) {
        var target=items[focusLast ? items.length - 1 : 0];
        lastMenuAction=target.dataset.chatAction||'';
        activeMenuSnapshot=snapshotMessage(actions,lastMenuAction);
        target.focus();
      }
    }

    container.addEventListener('click', function (event) {
      var control = event.target && event.target.closest ? event.target.closest('[data-chat-action]') : null;
      if (!control || !container.contains(control)) return;
      var action = control.dataset.chatAction;
      var actions = control.closest('.chat-message-actions');
      var fromMenu = control.getAttribute('role') === 'menuitem';
      if (action === 'speak') {
        event.preventDefault();
        var speakNode = control.closest('.msg[data-chat-index]');
        var speakMsg = speakNode && typeof options.resolveMessage === 'function' ? options.resolveMessage(speakNode) : null;
        closeActions(actions, fromMenu);
        if (!speakable(speakMsg) || !speechAvailable() || typeof options.onSpeak !== 'function') return;
        try {
          var result = options.onSpeak(speakMsg, speakNode);
          if (result && typeof result.catch === 'function') result.catch(function () {});
        } catch (_) {}
        return;
      }
      if (action === 'toggle') {
        event.preventDefault();
        if (control.getAttribute('aria-expanded') === 'true') closeActions(actions, false);
        else openActions(actions, false);
        return;
      }
      var messageNode = control.closest('.msg[data-chat-index]');
      var message = messageNode && typeof options.resolveMessage === 'function' ? options.resolveMessage(messageNode) : null;
      if (action === 'retry') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (message && typeof options.onRetry === 'function') options.onRetry(message, messageNode);
        return;
      }
      if (action === 'add-to-context' || action === 'menu-add-context') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (message && typeof options.onAddContext === 'function') options.onAddContext(message, messageNode);
        return;
      }
      if (action === 'share-to-bot' || action === 'menu-share-bot') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (message && typeof options.onShareBot === 'function') options.onShareBot(message, messageNode, 'message');
        return;
      }
      if (action === 'share-thread-bot') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (typeof options.onShareBot === 'function') options.onShareBot(message, messageNode, 'thread');
        return;
      }
      if (action === 'copy-turn') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (message && typeof options.onCopyTurn === 'function') options.onCopyTurn(message, messageNode);
        return;
      }
      if (action === 'copy-thread') {
        event.preventDefault();
        closeActions(actions, fromMenu);
        if (typeof options.onCopyThread === 'function') options.onCopyThread(message, messageNode);
        return;
      }
      if (action !== 'copy' && action !== 'quick-copy' && action !== 'copy-request-id') return;
      closeActions(actions, fromMenu);
      if (!message) return;
      var text = action === 'copy-request-id' ? requestIdFor(message) : String(message.text == null ? '' : message.text);
      if (action === 'copy-request-id' && !text) return;
      if (typeof options.onCopy === 'function') options.onCopy(text, action === 'copy-request-id' ? 'requestId' : 'text', message);
    });

    container.addEventListener('keydown', function (event) {
      var control = event.target && event.target.closest ? event.target.closest('[data-chat-action]') : null;
      if (!control || !container.contains(control)) return;
      var actions = control.closest('.chat-message-actions');
      var menu = actions && actions.querySelector('[role="menu"]');
      if (control.dataset.chatAction === 'toggle' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault(); openActions(actions, event.key === 'ArrowUp'); return;
      }
      if (!menu || menu.hidden) return;
      var items = Array.prototype.slice.call(menu.querySelectorAll('[role="menuitem"]'));
      var index = items.indexOf(control);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeActions(actions, true); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length) items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
      } else if (event.key === 'Home' && items.length) { event.preventDefault(); items[0].focus(); }
      else if (event.key === 'End' && items.length) { event.preventDefault(); items[items.length - 1].focus(); }
    });

    container.addEventListener('focusout', function (event) {
      var actions = event.target.closest('.chat-message-actions');
      if (actions && !actions.contains(event.relatedTarget)) {
        var snapshot=captureOpenMenu(actions);
        closeActions(actions,false,!!snapshot);
        if(snapshot){
          pendingRenderRestore=snapshot;
          root.setTimeout(function(){
            if(pendingRenderRestore!==snapshot)return;
            if(actions.isConnected)pendingRenderRestore=null;
            else restoreAfterRender();
          },0);
        }
      }
    });

    container.addEventListener('focusin',function(event){
      var item=event.target&&event.target.closest&&event.target.closest('.chat-message-menu [role="menuitem"]');
      if(item&&container.contains(item)){
        lastMenuAction=item.dataset.chatAction||'';
        if(activeMenuSnapshot)activeMenuSnapshot.action=lastMenuAction;
      }
    });

    root.document.addEventListener('pointerdown', function (event) {
      if (container.contains(event.target)) {
        var actions = event.target.closest && event.target.closest('.chat-message-actions');
        container.querySelectorAll('.chat-message-actions').forEach(function (other) {
          if (other !== actions) closeActions(other, false);
        });
        return;
      }
      container.querySelectorAll('.chat-message-actions').forEach(function (actions) { closeActions(actions, false); });
    });
  }

  root.OpenBotChatMessageActions = { markup: markup, init: init, requestIdFor: requestIdFor };
})(window);
