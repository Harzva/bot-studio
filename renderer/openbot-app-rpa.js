(function (global) {
  'use strict';

  function mount(options = {}) {
    const root = options.root;
    const bridge = options.bridge;
    const tr = typeof options.tr === 'function' ? options.tr : (zh => zh);
    const toast = typeof options.toast === 'function' ? options.toast : () => {};
    const fillAndSendPrompt = typeof options.runPrompt === 'function' ? options.runPrompt : () => {};
    const prefillPrompt = typeof options.prefillPrompt === 'function' ? options.prefillPrompt : fillAndSendPrompt;

    let currentBot = null;
    let visible = false;
    let pickerOpen = false;
    let searchQuery = '';
    let installedApps = [];
    let localAgents = [];
    let catalogLoaded = false;
    let catalogLoading = false;
    let summary = null;
    let statusText = '';
    let statusError = false;
    let sysPermissions = null;
    let sysPermLoading = false;
    let inspectionByBundle = new Map();
    let renderEpoch = 0;

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function btn(label, className, onClick) {
      const button = el('button', className || 'app-rpa-btn', label);
      button.type = 'button';
      button.addEventListener('click', onClick);
      return button;
    }

    function setStatus(text, isError = false) {
      statusText = String(text || '');
      statusError = Boolean(isError);
      draw();
    }

    async function loadSummary(botId) {
      if (!botId || typeof bridge?.appRpaAction !== 'function') return;
      const epoch = ++renderEpoch;
      try {
        const res = await bridge.appRpaAction({ action: 'bot-summary', botId });
        if (epoch !== renderEpoch || !currentBot || String(currentBot.id) !== String(botId)) return;
        if (res && res.ok) {
          summary = res;
          draw();
        }
      } catch (_) {}
    }

    async function refreshSystemPermissions() {
      if (sysPermLoading || typeof bridge?.getSystemPermissions !== 'function') return;
      sysPermLoading = true;
      try {
        const res = await bridge.getSystemPermissions();
        if (res && res.ok !== false) {
          sysPermissions = res;
        }
      } catch (_) {}
      sysPermLoading = false;
      if (visible) draw();
    }

    async function ensureCatalog(force = false) {
      if ((catalogLoaded && !force) || catalogLoading || typeof bridge?.appRpaAction !== 'function') return;
      catalogLoading = true;
      try {
        const res = await bridge.appRpaAction({ action: 'list-apps' });
        if (res && res.ok) {
          installedApps = Array.isArray(res.apps) ? res.apps : [];
          localAgents = Array.isArray(res.localAgents) ? res.localAgents : [];
          if (!sysPermissions && typeof res.axPermission === 'boolean') {
            const ax = Boolean(res.axPermission);
            const post = typeof res.postEventPermission === 'boolean' ? res.postEventPermission : ax;
            const sc = Boolean(res.screenPermission);
            sysPermissions = {
              ok: true,
              supported: true,
              allCoreGranted: ax && post && sc,
              screenCaptureNeedsRestart: false,
              items: [
                { id: 'accessibility', granted: ax, needsRestart: false },
                { id: 'post_event', granted: post, needsRestart: false },
                { id: 'screen_capture', granted: sc, needsRestart: false },
              ],
            };
          }
          catalogLoaded = true;
        }
      } catch (_) {}
      catalogLoading = false;
      if (visible) draw();
    }

    async function bindApplication(bundleId, appName) {
      if (!currentBot || !bundleId || typeof bridge?.appRpaAction !== 'function') return;
      const botId = String(currentBot.id);
      setStatus(tr('正在绑定应用…', 'Binding application…'), false);
      try {
        const res = await bridge.appRpaAction({ action: 'bind', botId, bundleId, appName: appName || bundleId });
        if (!res || res.ok !== true) {
          setStatus(res?.message || tr('绑定失败，请稍后重试。', 'Failed to bind application.'), true);
          return;
        }
        pickerOpen = false;
        searchQuery = '';
        await loadSummary(botId);
        setStatus(tr(`已为当前 Bot 绑定「${appName || bundleId}」。`, `Bound ${appName || bundleId} to this Bot.`), false);
        toast(tr(`已绑定「${appName || bundleId}」`, `Bound ${appName || bundleId}`));
      } catch (err) {
        setStatus(err?.message || tr('绑定失败。', 'Bind failed.'), true);
      }
    }

    async function unbindApplication(bundleId, appName) {
      if (!currentBot || !bundleId || typeof bridge?.appRpaAction !== 'function') return;
      const botId = String(currentBot.id);
      setStatus(tr('正在解除绑定…', 'Removing binding…'), false);
      try {
        const res = await bridge.appRpaAction({ action: 'unbind', botId, bundleId });
        if (!res || res.ok !== true) {
          setStatus(res?.message || tr('解除绑定失败。', 'Failed to unbind application.'), true);
          return;
        }
        inspectionByBundle.delete(bundleId);
        await loadSummary(botId);
        setStatus(tr(`已解除绑定「${appName || bundleId}」。`, `Unbound ${appName || bundleId}.`), false);
      } catch (err) {
        setStatus(err?.message || tr('解除绑定失败。', 'Unbind failed.'), true);
      }
    }

    async function inspectApplication(bundleId, appName) {
      if (!currentBot || !bundleId || typeof bridge?.appRpaAction !== 'function') return;
      const botId = String(currentBot.id);
      setStatus(tr(`正在探测「${appName || bundleId}」窗口与界面…`, `Inspecting ${appName || bundleId}…`), false);
      try {
        const res = await bridge.appRpaAction({ action: 'inspect', botId, bundleId, launchIfStopped: false });
        if (!res || res.ok !== true) {
          setStatus(res?.message || tr('界面探测未完成。', 'Inspection failed.'), true);
          return;
        }
        const winTitles = (res.windows || []).map(w => w.title).filter(Boolean);
        const ocrTexts = (res.ocrLines || []).map(l => l.text).filter(Boolean);
        const infoLines = [
          res.running
            ? tr(`运行中（PID ${res.pid || '-'}），窗口 ${(res.windows || []).length} 个，控件 ${(res.axElements || []).length} 个`,
                `Running (PID ${res.pid || '-'}), ${(res.windows || []).length} windows, ${(res.axElements || []).length} controls`)
            : tr('当前未运行（绑定后可在任务中自动唤起）', 'Not running now (can be launched automatically when invoked)'),
          (res.urlSchemes || []).length ? `URL Schemes: ${res.urlSchemes.join(', ')}` : '',
          winTitles.length ? tr('窗口标题：', 'Windows: ') + winTitles.slice(0, 3).join(' / ') : '',
          ocrTexts.length ? tr('界面文字采样：', 'Screen text: ') + ocrTexts.slice(0, 8).join(' · ') : ''
        ].filter(Boolean).join('\n');
        inspectionByBundle.set(bundleId, infoLines);
        setStatus(tr(`「${appName || bundleId}」界面状态已更新。`, `Updated snapshot for ${appName || bundleId}.`), false);
      } catch (err) {
        setStatus(err?.message || tr('探测失败。', 'Inspection failed.'), true);
      }
    }

    async function runBoundAction(bundleId, actionItem, appName) {
      if (!currentBot || !bundleId || typeof bridge?.appRpaAction !== 'function') return;
      const botId = String(currentBot.id);
      const requiredParams = (actionItem.params || []).filter(p => p.required);
      if (requiredParams.length) {
        const paramHints = requiredParams.map(p => `${p.name}（${p.description || tr('请填写具体值', 'value')}）`).join('、');
        prefillPrompt(
          tr(
            `请使用你绑定的「${appName || bundleId}」专属能力执行动作「${actionItem.title || actionItem.actionId}」（actionId=${actionItem.actionId}），需要参数：${paramHints}：`,
            `Use bound app ${appName || bundleId} action "${actionItem.title || actionItem.actionId}" (actionId=${actionItem.actionId}) with ${paramHints}: `
          )
        );
        return;
      }

      setStatus(tr(`正在执行「${actionItem.title || actionItem.actionId}」…`, `Running ${actionItem.actionId}…`), false);
      try {
        const res = await bridge.appRpaAction({
          action: 'run-action',
          botId,
          bundleId,
          actionId: actionItem.actionId,
          params: {}
        });
        if (!res || res.ok !== true) {
          setStatus(res?.message || tr('动作未能直接完成，可在对话中让 Bot 处理。', 'Action did not finish.'), true);
          return;
        }
        const summaryNote = res.classification?.state
          ? tr(`状态：${res.classification.state}`, `State: ${res.classification.state}`)
          : (res.message || tr('执行成功', 'Succeeded'));
        setStatus(`「${actionItem.title || actionItem.actionId}」：${summaryNote}`, false);
        await inspectApplication(bundleId, appName).catch(() => {});
      } catch (err) {
        setStatus(err?.message || tr('执行失败。', 'Execution failed.'), true);
      }
    }

    async function deleteCustomPlaybook(bundleId, actionId) {
      if (!currentBot || !bundleId || !actionId || typeof bridge?.appRpaAction !== 'function') return;
      const botId = String(currentBot.id);
      try {
        const res = await bridge.appRpaAction({ action: 'delete-action', botId, bundleId, actionId });
        if (!res || res.ok !== true) {
          setStatus(res?.message || tr('删除剧本失败。', 'Delete failed.'), true);
          return;
        }
        await loadSummary(botId);
        setStatus(tr(`已删除自定义剧本「${actionId}」。`, `Removed playbook "${actionId}".`), false);
      } catch (err) {
        setStatus(err?.message || tr('删除失败。', 'Delete failed.'), true);
      }
    }

    function renderPicker() {
      const box = el('div', 'app-rpa-picker');
      const head = el('div', 'app-rpa-picker-head');
      const input = el('input', 'app-rpa-search');
      input.type = 'search';
      input.placeholder = tr('搜索本机应用（如 腾讯会议、计算器、微信、备忘录）…', 'Search macOS apps…');
      input.value = searchQuery;
      input.addEventListener('input', () => {
        searchQuery = input.value;
        renderPickerList(list);
      });
      const closeBtn = btn(tr('收起', 'Close'), 'app-rpa-btn', () => {
        pickerOpen = false;
        draw();
      });
      head.append(input, closeBtn);

      const list = el('div', 'app-rpa-picker-list');
      renderPickerList(list);
      box.append(head, list);
      return box;
    }

    function renderPickerList(listNode) {
      listNode.replaceChildren();
      if (catalogLoading && !installedApps.length) {
        listNode.append(el('p', 'app-rpa-status', tr('正在读取本机已安装应用列表…', 'Loading installed macOS apps…')));
        return;
      }
      const q = searchQuery.trim().toLowerCase();
      const boundSet = new Set((summary?.bindings || []).map(b => b.bundleId));
      const matched = installedApps.filter(app => {
        if (!q) return true;
        return String(app.name || '').toLowerCase().includes(q) || String(app.bundleId || '').toLowerCase().includes(q);
      });
      if (!matched.length) {
        listNode.append(el('p', 'app-rpa-status', tr('没有找到匹配的本机应用。', 'No matching applications found.')));
        return;
      }
      matched.slice(0, 40).forEach(app => {
        const row = el('div', 'app-rpa-picker-row');
        const info = el('div', 'app-rpa-picker-info');
        info.append(
          el('span', 'app-rpa-picker-name', app.name + (app.running ? tr(' · 运行中', ' · Running') : '')),
          el('span', 'app-rpa-picker-id', app.bundleId)
        );
        const already = boundSet.has(app.bundleId);
        const actionBtn = btn(
          already ? tr('已绑定', 'Bound') : tr('绑定给此 Bot', 'Bind'),
          already ? 'app-rpa-btn' : 'app-rpa-btn app-rpa-btn--primary',
          () => bindApplication(app.bundleId, app.name)
        );
        actionBtn.disabled = already;
        row.append(info, actionBtn);
        listNode.append(row);
      });
    }

    function draw() {
      if (!root) return;
      const remoteBot = currentBot && (['node', 'remote'].includes(currentBot.executionLocation));
      if (!visible || !currentBot || remoteBot) {
        root.hidden = true;
        return;
      }
      root.hidden = false;
      const scrollFocusId = document.activeElement && root.contains(document.activeElement)
        ? document.activeElement.className
        : '';

      const shell = el('div', 'app-rpa-shell');
      const head = el('div', 'app-rpa-head');
      const titleBox = el('div');
      titleBox.append(
        el('h3', 'app-rpa-title', tr('应用专精 · App Use', 'App Use (RPA)')),
        el(
          'p',
          'app-rpa-subtitle',
          tr(
            '为当前 Bot 绑定专属桌面应用；即使尚无现成剧本，Bot 也可探测界面并自动沉淀动作，且可调用本机其他智能体协同。',
            'Bind dedicated desktop apps to this Bot, learn new playbooks on unseen apps, or delegate to local CLI agents.'
          )
        )
      );
      const addBtn = btn(pickerOpen ? tr('关闭列表', 'Close list') : tr('+ 绑定应用', '+ Bind app'), 'app-rpa-btn app-rpa-btn--primary', () => {
        pickerOpen = !pickerOpen;
        if (pickerOpen) ensureCatalog();
        draw();
      });
      head.append(titleBox, addBtn);
      shell.append(head);

      if (window.OpenBotSystemPermissions && sysPermissions && sysPermissions.supported !== false) {
        const permHost = el('div', 'app-rpa-sysperm');
        window.OpenBotSystemPermissions.renderCompactBanner(permHost, sysPermissions, {
          tr,
          bridge,
          hideWhenAllGranted: true,
          allowRepair: true,
          onRefresh: refreshSystemPermissions,
          onOpenSettings: () => {
            if (typeof window.OpenBotOpenSystemPermissionsSettings === 'function') {
              window.OpenBotOpenSystemPermissionsSettings();
            }
          },
        });
        if (!permHost.hidden) {
          shell.append(permHost);
        }
      }

      if (statusText) {
        const st = el('p', 'app-rpa-status', statusText);
        st.setAttribute('role', 'status');
        if (statusError) st.dataset.error = 'true';
        shell.append(st);
      }

      if (pickerOpen) {
        shell.append(renderPicker());
      }

      const bindings = Array.isArray(summary?.bindings) ? summary.bindings : [];
      if (!bindings.length) {
        const empty = el('div', 'app-rpa-empty');
        empty.append(
          el(
            'p',
            '',
            tr(
              '当前 Bot 尚未绑定任何专属应用（这完全不影响它正常创建、对话和完成通用任务）。如需要让它专精操作桌面软件，可在此直接绑定。',
              'No apps bound yet (this Bot works normally without bindings). Bind an app whenever you want repeatable desktop workflows.'
            )
          )
        );
        const quickRow = el('div', 'app-rpa-quick-row');
        const tencentInstalled = installedApps.find(a => a.bundleId === 'com.tencent.meeting');
        if (tencentInstalled || !catalogLoaded) {
          quickRow.append(
            btn(tr('快捷绑定：腾讯会议', 'Quick bind: Tencent Meeting'), 'app-rpa-btn app-rpa-btn--primary', () =>
              bindApplication('com.tencent.meeting', tr('腾讯会议', 'Tencent Meeting'))
            )
          );
        }
        quickRow.append(
          btn(tr('浏览全部本机应用…', 'Browse macOS apps…'), 'app-rpa-btn', () => {
            pickerOpen = true;
            ensureCatalog();
            draw();
          })
        );
        empty.append(quickRow);
        shell.append(empty);
      } else {
        const cards = el('div', 'app-rpa-cards');
        bindings.forEach(b => {
          const card = el('article', 'app-rpa-card');
          const cHead = el('div', 'app-rpa-card-head');
          const meta = el('div', 'app-rpa-card-meta');
          const titleRow = el('div', 'app-rpa-card-title-row');
          titleRow.append(el('span', 'app-rpa-card-title', b.appName || b.bundleId));
          if (b.hasBuiltinPack) {
            titleRow.append(el('span', 'app-rpa-badge app-rpa-badge--builtin', tr('内置专精包', 'Built-in pack')));
          } else {
            titleRow.append(el('span', 'app-rpa-badge', tr('泛化自学习', 'Generalizable RPA')));
          }
          if (b.source === 'app-use-binding') {
            titleRow.append(el('span', 'app-rpa-badge', tr('同步自安全绑定', 'Synced binding')));
          }
          meta.append(titleRow, el('span', 'app-rpa-picker-id', b.bundleId));

          const toolbar = el('div', 'app-rpa-card-toolbar');
          toolbar.append(
            btn(tr('探测窗口', 'Inspect'), 'app-rpa-btn', () => inspectApplication(b.bundleId, b.appName)),
            btn(tr('让 Bot 学习新动作', 'Learn action'), 'app-rpa-btn', () => {
              prefillPrompt(
                tr(
                  `请先用 app_rpa_inspect 查看已绑定的「${b.appName || b.bundleId}」（${b.bundleId}）当前界面，然后调用 app_rpa_synthesize 为我学习并保存一个可重复执行的动作：`,
                  `Inspect bound app "${b.appName || b.bundleId}" (${b.bundleId}) with app_rpa_inspect, then synthesize and save a reusable action via app_rpa_synthesize: `
                )
              );
            })
          );
          if (b.source !== 'app-use-binding') {
            toolbar.append(
              btn(tr('解绑', 'Unbind'), 'app-rpa-btn app-rpa-btn--danger', () => unbindApplication(b.bundleId, b.appName))
            );
          }

          cHead.append(meta, toolbar);
          card.append(cHead);

          const actions = Array.isArray(b.actions) ? b.actions : [];
          if (actions.length) {
            actions.forEach(act => {
              const row = el('div', 'app-rpa-action-item');
              const copy = el('div', 'app-rpa-action-copy');
              const prefix = act.source === 'custom' ? tr('[沉淀剧本] ', '[Learned] ') : tr('[内置] ', '[Built-in] ');
              copy.append(
                el('span', 'app-rpa-action-title', prefix + (act.title || act.actionId)),
                el('span', 'app-rpa-action-desc', act.description || act.actionId)
              );
              const actBtns = el('div', 'app-rpa-actions-row');
              const needsParams = (act.params || []).some(p => p.required);
              actBtns.append(
                btn(
                  needsParams ? tr('去对话执行', 'Run in chat') : tr('立即执行', 'Run now'),
                  'app-rpa-btn app-rpa-btn--primary',
                  () => runBoundAction(b.bundleId, act, b.appName)
                )
              );
              if (act.source === 'custom') {
                actBtns.append(
                  btn(tr('删除', 'Delete'), 'app-rpa-btn app-rpa-btn--danger', () => deleteCustomPlaybook(b.bundleId, act.actionId))
                );
              }
              row.append(copy, actBtns);
              card.append(row);
            });
          }

          const inspectText = inspectionByBundle.get(b.bundleId);
          if (inspectText) {
            card.append(el('div', 'app-rpa-inspect-box', inspectText));
          }

          cards.append(card);
        });
        shell.append(cards);
      }

      const footer = el('div', 'app-rpa-footer');
      const fHead = el('div', 'app-rpa-footer-head');
      fHead.append(
        el('span', '', tr('本机可用智能体协同', 'Local CLI Agents')),
        btn(tr('让 Bot 调用本机智能体', 'Delegate in chat'), 'app-rpa-btn', () => {
          prefillPrompt(
            tr(
              '请先用 local_agent_list 查看本机已安装的命令行智能体，再调用最合适的一个帮我完成：',
              'Inspect installed local agents via local_agent_list, then run the most suitable one via local_agent_run to help with: '
            )
          );
        })
      );
      const chips = el('div', 'app-rpa-agents-chips');
      const cliAgents = localAgents.filter(a => a.supportsCli);
      if (!catalogLoaded) {
        chips.append(el('span', 'app-rpa-status', tr('正在探测本机已安装智能体…', 'Scanning local CLI agents…')));
      } else if (!cliAgents.length) {
        chips.append(el('span', 'app-rpa-status', tr('未检测到已安装的命令行智能体（如 Codex / Gemini / Claude）。', 'No local CLI agents detected.')));
      } else {
        cliAgents.forEach(a => {
          const label = a.version ? `${a.name} · ${a.version}` : a.name;
          chips.append(el('span', 'app-rpa-agent-chip', label));
        });
      }
      footer.append(fHead, chips);
      shell.append(footer);

      root.replaceChildren(shell);
      if (pickerOpen && scrollFocusId === 'app-rpa-search') {
        const nextSearch = root.querySelector('.app-rpa-search');
        if (nextSearch) {
          nextSearch.focus();
          nextSearch.setSelectionRange(searchQuery.length, searchQuery.length);
        }
      }
    }

    const unsubscribeChanged = typeof bridge?.onAppRpaChanged === 'function'
      ? bridge.onAppRpaChanged(event => {
          if (!visible || !currentBot) return;
          if (!event || !event.botId || String(event.botId) === String(currentBot.id)) {
            if (event?.summary) {
              summary = event.summary;
              draw();
            } else {
              loadSummary(String(currentBot.id));
            }
          }
        })
      : null;

    const unsubscribePermissions = typeof bridge?.onSystemPermissionsChanged === 'function'
      ? bridge.onSystemPermissionsChanged(snapshot => {
          sysPermissions = snapshot;
          if (visible) draw();
        })
      : null;

    return {
      render(bot, show) {
        const prevId = currentBot ? String(currentBot.id) : '';
        const nextId = bot ? String(bot.id) : '';
        currentBot = bot || null;
        visible = Boolean(show && bot && !['node', 'remote'].includes(bot.executionLocation));
        if (!visible) {
          if (root) root.hidden = true;
          return;
        }
        if (nextId !== prevId) {
          summary = null;
          pickerOpen = false;
          searchQuery = '';
          statusText = '';
          statusError = false;
          inspectionByBundle.clear();
          loadSummary(nextId);
        }
        if (!catalogLoaded && !catalogLoading) {
          ensureCatalog();
        }
        if (!sysPermLoading) {
          refreshSystemPermissions();
        }
        draw();
      },
      dispose() {
        if (typeof unsubscribeChanged === 'function') unsubscribeChanged();
        if (typeof unsubscribePermissions === 'function') unsubscribePermissions();
        if (root) {
          root.replaceChildren();
          root.hidden = true;
        }
      }
    };
  }

  global.OpenBotAppRpa = { mount };
})(window);
