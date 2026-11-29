/* The task header only reads this task's immediate context. The tree is fetched on disclosure. */
(function (root) {
  'use strict';

  function createView(options) {
    var tr = options.tr;
    var section = document.createElement('section');
    section.className = 'uw-delegation';
    section.hidden = true;
    section.setAttribute('aria-label', tr('当前任务的委派', 'Delegation for this task'));
    var query, key, revision, requestId = 0, treeRequest = 0, snapshot, signature, treeOpen = false;
    var summary, panel, treeToggle, pendingList, treeSignature, focusBeforeDetach;
    section.tabIndex = -1;
    function focusKey(container) {
      var active = document.activeElement;
      if (!active || !container?.contains(active)) return '';
      var attr = active.getAttributeNames().find(function (name) { return name.startsWith('data-ouw-delegation-'); });
      return attr && '[' + attr + '="' + CSS.escape(active.getAttribute(attr)) + '"]';
    }
    function restoreFocus(container, selector) {
      if (selector && document.activeElement === document.body) {
        (container.querySelector(selector) || treeToggle)?.focus({preventScroll:true});
      }
    }
    section.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      var more = event.target.closest('.uw-delegation-more[open]');
      if (more) {
        more.open = false;
        more.querySelector('summary').focus();
      } else if (pendingList && !pendingList.hidden && (pendingList.contains(event.target) || event.target.hasAttribute('data-ouw-delegation-pending'))) {
        var notice = summary.querySelector('[data-ouw-delegation-pending]');
        notice.click();
        notice.focus();
      } else if (treeOpen) {
        treeToggle.click();
        treeToggle.focus();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    });

    function element(tag, className, label) {
      var item = document.createElement(tag);
      if (className) item.className = className;
      if (label) item.textContent = label;
      return item;
    }
    function control(label, attr, value, onClick) {
      var item = element('button', 'uw-delegation-action', label);
      item.type = 'button';
      item.setAttribute(attr, value);
      item.addEventListener('click', onClick);
      return item;
    }
    function nodeName(node) { return node.botName || node.title || node.id; }
    function taskLink(node, attr, label) {
      var item = control(label || nodeName(node), attr, node.id, function () { options.open(node); });
      item.title = [node.title, node.botName].filter(Boolean).join(' · ');
      item.setAttribute('aria-label', tr('打开任务 ', 'Open task ') + item.title);
      return item;
    }

    function paintTree(nodes) {
      var nextSignature = JSON.stringify(nodes);
      if (nextSignature === treeSignature) return;
      var focus = focusKey(panel);
      var byId = new Map(nodes.map(function (node) { return [node.id, node]; }));
      var currentRoot = snapshot.root || snapshot.current;
      if (!byId.has(currentRoot.id)) throw new Error('Missing delegation root');
      panel.replaceChildren();
      treeSignature = nextSignature;
      var children = new Map();
      nodes.forEach(function (node) {
        if (!children.has(node.parentId)) children.set(node.parentId, []);
        children.get(node.parentId).push(node);
      });
      var list = element('ul', 'uw-delegation-branches');
      panel.appendChild(list);
      var stack = [{ node: byId.get(currentRoot.id), list: list }];
      var visited = new Set();
      while (stack.length) {
        var entry = stack.pop(), node = entry.node;
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        var row = element('li');
        row.dataset.ouwDelegationNode = node.id;
        var link = taskLink(node, 'data-ouw-delegation-open', node.title || nodeName(node));
        if (node.id === snapshot.current.id) link.setAttribute('aria-current', 'page');
        row.appendChild(link);
        if (node.botName && node.botName !== node.title) row.appendChild(element('span', 'uw-delegation-owner', node.botName));
        entry.list.appendChild(row);
        var next = children.get(node.id);
        if (next && next.length) {
          var childList = element('ul');
          row.appendChild(childList);
          for (var i = next.length - 1; i >= 0; i--) stack.push({ node: next[i], list: childList });
        }
      }
      restoreFocus(panel,focus);
    }
    function loadTree() {
      var ticket = ++treeRequest;
      var expected = query;
      if (!treeSignature) panel.textContent = tr('正在读取委派树…', 'Loading delegation tree…');
      return options.read(Object.assign({}, expected, { tree: true })).then(function (result) {
        if (ticket !== treeRequest || !treeOpen || expected !== query) return;
        if (!options.valid(result, expected)) throw new Error('Delegation tree unavailable');
        paintTree(Array.isArray(result.tree) ? result.tree : []);
      }).catch(function () {
        if (ticket !== treeRequest || expected !== query || !treeOpen) return;
        treeSignature = null;
        panel.textContent = tr('暂时无法读取委派树。', 'The delegation tree is unavailable.');
        panel.appendChild(control(tr('重试', 'Retry'), 'data-ouw-delegation-retry', '', loadTree));
      });
    }
    function render(result) {
      var focus = focusKey(section);
      var moreWasOpen = !!section.querySelector('.uw-delegation-more[open]');
      var pendingWasOpen = !!pendingList && !pendingList.hidden;
      pendingList = null;
      snapshot = result;
      var current = result.current;
      if (!current || !(result.parent || result.directCount || result.pending?.length)) {
        section.hidden = true;
        section.replaceChildren();
        delete section.dataset.ouwDelegationSummary;
        return;
      }
      section.hidden = false;
      section.dataset.ouwDelegationSummary = current.id;
      section.replaceChildren();
      summary = element('div', 'uw-delegation-summary');
      section.appendChild(summary);
      if (result.parent) {
        var parent = element('span', 'uw-delegation-neighbor');
        parent.append(element('span', '', tr('来自', 'From')), taskLink(result.parent, 'data-ouw-delegation-parent'));
        summary.appendChild(parent);
      }
      if (result.directCount) {
        var count = tr('直接派出 ' + result.directCount + ' 项', 'Directly delegated ' + result.directCount);
        if (result.descendantCount > result.directCount) {
          count += tr('（含下游共 ' + result.descendantCount + ' 项）', ' (' + result.descendantCount + ' including downstream tasks)');
        }
        var label = element('span', 'uw-delegation-count', count);
        label.dataset.ouwDelegationCount = '';
        summary.appendChild(label);
        var direct = result.directChildren || [];
        var targets = element('span', 'uw-delegation-neighbor');
        targets.setAttribute('aria-label', tr('派给', 'Delegated to'));
        var ownerCounts = new Map();
        direct.forEach(function (child) { ownerCounts.set(nodeName(child), (ownerCounts.get(nodeName(child)) || 0) + 1); });
        function childLabel(child, detailed) {
          var title = child.title, name = nodeName(child);
          return title && title !== name && (detailed || ownerCounts.get(name) > 1) ? name + ' · ' + title : name;
        }
        direct.slice(0, 2).forEach(function (child) { targets.appendChild(taskLink(child, 'data-ouw-delegation-child', childLabel(child, false))); });
        if (direct.length > 2) {
          var more = element('details', 'uw-delegation-more');
          more.open = moreWasOpen;
          var toggle = element('summary', '', tr('更多', 'More'));
          toggle.dataset.ouwDelegationChildrenToggle = '';
          more.appendChild(toggle);
          var links = element('div', 'uw-delegation-more-list');
          direct.slice(2).forEach(function (child) { links.appendChild(taskLink(child, 'data-ouw-delegation-child', childLabel(child, true))); });
          more.appendChild(links);
          targets.appendChild(more);
        }
        summary.appendChild(targets);
      }
      var pending = result.pending || [];
      if (pending.length) {
        var notice = control(pending.length === 1 && pending[0].id === current.id
          ? tr('本项待我确认', 'This task needs my confirmation')
          : tr(pending.length + ' 项待我确认', pending.length + ' awaiting my confirmation'), 'data-ouw-delegation-pending', '', function () {
            if (pending.length === 1) options.locate(pending[0]);
            else { pendingList.hidden = !pendingList.hidden; notice.setAttribute('aria-expanded', String(!pendingList.hidden)); }
          });
        summary.appendChild(notice);
        if (pending.length > 1) {
          notice.setAttribute('aria-expanded', String(pendingWasOpen));
          pendingList = element('div', 'uw-delegation-pending-list');
          pendingList.hidden = !pendingWasOpen;
          pending.forEach(function (node, index) {
            var label = [node.approvalTitle || tr('确认请求 ' + (index + 1), 'Request ' + (index + 1)), node.title, node.botName].filter(Boolean).join(' · ');
            pendingList.appendChild(control(label, 'data-ouw-delegation-locate', JSON.stringify([node.id, node.runId, node.approvalId]), function () { options.locate(node); }));
          });
          section.appendChild(pendingList);
        }
      }
      treeToggle = control(tr('委派树', 'Delegation tree'), 'data-ouw-delegation-tree-toggle', '', function () {
        treeOpen = !treeOpen;
        treeToggle.setAttribute('aria-expanded', String(treeOpen));
        if (treeOpen) {
          section.appendChild(panel);
          loadTree();
        } else {
          ++treeRequest;
          treeSignature = null;
          panel.remove();
          panel.replaceChildren();
        }
      });
      treeToggle.setAttribute('aria-expanded', String(treeOpen));
      summary.appendChild(treeToggle);
      if (!panel) panel = element('div', 'uw-delegation-tree');
      panel.dataset.ouwDelegationTree = '';
      if (treeOpen) { section.appendChild(panel); loadTree(); }
      restoreFocus(section,focus);
      options.ready?.(section,current.id);
    }
    function refresh() {
      if (!query) return;
      var expected = query, ticket = ++requestId;
      return options.read(expected).then(function (result) {
        if (ticket !== requestId || expected !== query) return;
        if (!options.valid(result, expected)) throw new Error('Delegation summary unavailable');
        var next = JSON.stringify([result.current, result.root, result.parent, result.directChildren,
          result.directCount, result.descendantCount, result.pending]);
        if (signature !== next) { signature = next; render(result); }
        else if (treeOpen) loadTree();
      }).catch(function () {
        if (ticket !== requestId || expected !== query || section.hidden) return;
        section.replaceChildren(control(tr('重新读取委派关系', 'Reload delegation'), 'data-ouw-delegation-retry', '', refresh));
        signature = null;
      });
    }
    return {
      rememberFocus: function () {
        var focused = focusKey(section);
        if (focused) focusBeforeDetach = focused;
      },
      attach: function (host, next, nextRevision) {
        var nextKey = JSON.stringify(next);
        if (nextKey !== key) {
          query = next; key = nextKey; signature = null; treeOpen = false; revision = null; ++treeRequest;
          panel = null; pendingList = null; treeSignature = null; focusBeforeDetach = null;
          section.hidden = true; section.replaceChildren(); delete section.dataset.ouwDelegationSummary;
        }
        if (host.firstElementChild !== section) host.prepend(section);
        if (!section.hidden) {
          restoreFocus(section,focusBeforeDetach);
          focusBeforeDetach=null;
          options.ready?.(section,section.dataset.ouwDelegationSummary);
        }
        if (revision !== nextRevision) { revision = nextRevision; refresh(); }
      },
      refresh: refresh
    };
  }
  root.OpenBotTaskDelegation = { createView: createView };
})(window);
