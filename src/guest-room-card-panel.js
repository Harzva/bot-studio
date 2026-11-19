'use strict';

const cardPanelCss = `
  .room-card-panel{--card-felt:#eef4ee;--card-rule:#cedbcf;--card-ink:#294336;--card-paper:#fff;--card-card-ink:#242a26;--card-red:#a8373d;margin-bottom:1.15rem;padding-bottom:1rem;border-bottom:1px solid var(--line)}
  @media(prefers-color-scheme:dark){.room-card-panel{--card-felt:#27362d;--card-rule:#465c4e;--card-ink:#e0eee3;--card-paper:#e8eee8;--card-card-ink:#222924;--card-red:#9b3239}}
  .card-head,.card-seat,.card-outcome,.card-actions,.card-replay-list li{display:flex;align-items:center;gap:.55rem}
  .card-head,.card-seat,.card-replay-list li{justify-content:space-between}
  .card-head{margin-bottom:.45rem}
  .card-stage,.card-seat-meta,.card-detail,.card-feedback,.card-hand-title,.card-replay-list{font-size:.84rem;color:var(--muted)}
  .card-seats,.card-scores,.card-replay-list,.card-hand{margin:0;padding:0;list-style:none}
  .card-seats{padding:0 .7rem;border:1px solid var(--card-rule);border-radius:7px;background:var(--card-felt);color:var(--card-ink)}
  .card-seat{min-height:2.55rem;padding-block:.23rem}
  .card-seat+.card-seat{border-top:1px solid var(--card-rule)}
  .card-seat-title{min-width:0;overflow-wrap:anywhere}
  .card-seat-title strong{font-size:.93rem;font-weight:630}
  .card-seat-meta{flex:none;color:inherit;text-align:right}
  .card-seat[data-current=true] strong,.card-seat[data-self=true] strong{font-weight:720}
  .card-seat[data-current=true] .card-seat-meta{font-weight:650}
  .card-detail,.card-hand-title{margin:.58rem 0 .27rem}
  .card-hand{display:flex;flex-wrap:wrap;gap:.24rem}
  .card-hand li{flex:0 0 auto;display:grid;align-content:center;justify-items:center;width:1.9rem;min-height:2.42rem;border:1px solid var(--card-rule);border-radius:4px;background:var(--card-paper);color:var(--card-card-ink);font-size:.81rem;font-weight:600;line-height:1.12}
  .card-hand li[data-red=true]{color:var(--card-red)}
  .card-suit{font-size:.66rem}
  .card-outcome{align-items:flex-start;flex-wrap:wrap;margin:.55rem 0;color:var(--card-ink)}
  .card-scores{display:flex;flex-wrap:wrap;gap:.12rem .9rem;font-size:.84rem;overflow-wrap:anywhere}
  .card-actions{flex-wrap:wrap;margin-top:.52rem}
  .card-action-form{display:flex;min-width:0;flex:1 1 100%;flex-wrap:wrap;align-items:center;gap:.4rem}
  .card-action-select{flex:1 1 12rem;min-width:0;max-width:100%;min-height:2.4rem;padding:.26rem .45rem;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--text);font:inherit}
  .card-action-select:focus-visible,.card-replay summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
  .room-card-panel button{min-height:2.4rem;padding:.28rem .64rem;font-size:.86rem;font-weight:560}
  .card-actions button{white-space:normal;overflow-wrap:anywhere}
  .room-card-panel button.card-subtle{border-color:var(--line);background:var(--surface);color:var(--text)}
  .room-card-panel button.card-light{min-height:1.9rem;padding:.17rem .42rem;border-color:transparent;background:transparent;color:var(--card-ink)}
  .room-card-panel button.card-light:hover{border-color:var(--card-rule)}
  .room-card-panel button:disabled,.room-card-panel .card-action-select:disabled{opacity:.62;cursor:default}
  .card-feedback:empty{display:none}
  .card-feedback{margin-top:.46rem;overflow-wrap:anywhere}
  .card-feedback[data-error=true]{color:var(--error)}
  .card-replay{margin:.52rem 0 0}
  .card-replay summary{width:fit-content;font-size:.86rem;cursor:pointer}
  .card-replay-list{margin-top:.45rem;max-height:13rem;overflow:auto;overscroll-behavior:contain}
  .card-replay-list li{align-items:baseline;padding:.26rem 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
  .card-replay-list li span:first-child{min-width:0;color:var(--text)}
  .card-replay-list li span:last-child{text-align:right}
`;

const cardPanelScript = String.raw`
  function createGuestCardPanel({ container, request, roomId, member, operationId: nextOperation }) {
    const build = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    container.classList.add('room-card-panel');
    container.setAttribute('aria-label', '斗地主牌桌');

    const status = build('p', 'card-feedback');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    const content = build('div');
    container.replaceChildren(content, status);

    const phaseLabels = { bid: '叫分', play: '出牌', finished: '已结束' };
    const roleLabels = { landlord: '地主', farmer: '农民' };
    const suits = { '♠': '黑桃', '♥': '红桃', '♣': '梅花', '♦': '方块' };
    let game = null;
    let stamp = '';
    let active = true;
    let busy = false;
    let fetching = false;
    let pollError = false;
    let retry;

    function feedback(text, error = false) {
      if (status.textContent === text && status.dataset.error === String(error)) return;
      status.textContent = text;
      status.dataset.error = String(error);
    }

    function failure(error) {
      if (error?.status === 401 || error?.code === 'room_unavailable') {
        clear();
        return;
      }
      const messages = {
        game_seat_occupied: '这个座位刚被选中，请选其他座位。',
        game_state_changed: '牌桌已更新，请按当前回合操作。',
        game_illegal_action: '这手牌已经不能出，请重新选择。',
        game_agent_unavailable: '请先在房间里绑定自己的 Bot。',
        game_seat_denied: '现在无法操作这个座位。'
      };
      feedback((Object.hasOwn(messages, error?.code) && messages[error.code]) || '连接牌桌失败，请重试。', true);
    }

    function setBusy(value) {
      busy = value;
      for (const control of content.querySelectorAll('[data-card-command]')) control.disabled = value;
      const submit = content.querySelector('[data-card-submit]');
      if (submit) submit.disabled = value || !content.querySelector('.card-action-select').value;
    }

    function activeFocus() {
      const node = document.activeElement;
      return content.contains(node) ? node.dataset.cardFocus : undefined;
    }

    function returnFocus(key) {
      const focus = [...content.querySelectorAll('[data-card-focus]')].find(node => node.dataset.cardFocus === key);
      if (focus instanceof HTMLElement && !focus.disabled) focus.focus({ preventScroll:true });
    }

    function button(label, style, key, action) {
      const node = build('button', style, label);
      node.type = 'button';
      node.dataset.cardCommand = '';
      node.dataset.cardFocus = key;
      node.disabled = busy;
      node.addEventListener('click', action);
      return node;
    }

    function ownerSeat(next) {
      return next?.seats.find(seat => seat.memberId === member.id);
    }

    function cardFace(text) {
      const tile = build('li');
      const suit = suits[text[0]];
      if (!suit) {
        tile.textContent = text;
        tile.dataset.red = String(text === '大王');
        return tile;
      }
      tile.dataset.red = String(text[0] === '♥' || text[0] === '♦');
      const label = build('span', 'sr-only', suit + text.slice(1));
      const rank = build('span', null, text.slice(1));
      const glyph = build('span', 'card-suit', text[0]);
      rank.setAttribute('aria-hidden', 'true');
      glyph.setAttribute('aria-hidden', 'true');
      tile.append(label, rank, glyph);
      return tile;
    }

    function seatsView(next) {
      const list = build('ul', 'card-seats');
      list.setAttribute('aria-label', '牌桌座位');
      for (const seat of next.seats) {
        const row = build('li', 'card-seat');
        row.dataset.current = String(next.status === 'active' && next.observation?.currentBotId === seat.memberId && !!seat.memberId);
        row.dataset.self = String(seat.memberId === member.id);
        const own = seat.memberId === member.id;
        const player = next.observation?.players.find(value => value.botId === seat.memberId);
        const name = build('p', 'card-seat-title');
        const title = seat.displayName || (seat.memberId ? '已离开' : '空位');
        name.append(build('strong', null, title + (own ? '（你）' : '')));
        row.append(name);

        if (next.status === 'lobby' && member.permissions.send && (!seat.memberId || own)) {
          const label = own ? '离开座位' : '入座';
          const select = button(label, 'card-light', 'seat-' + seat.index, () => {
            void change('game/seat', { seatIndex: own ? null : seat.index });
          });
          if (!own) select.setAttribute('aria-label', '加入第 ' + (seat.index + 1) + ' 个座位');
          row.append(select);
        } else {
          const detail = [
            player && roleLabels[player.role],
            player && Number.isSafeInteger(player.count) ? player.count + ' 张' : null,
            seat.controller === 'agent' && seat.active ? 'AI 托管' : null,
            row.dataset.current === 'true' ? '当前回合' : null
          ].filter(Boolean);
          if (detail.length) row.append(build('span', 'card-seat-meta', detail.join(' · ')));
        }
        list.append(row);
      }
      return list;
    }

    function move(selected) {
      if (!selected || !game?.mySeat || !game.observation) return;
      void change('game/move', { actionId:selected.id, turn:game.observation.turn, controllerEpoch:game.mySeat.controllerEpoch });
    }

    function actionsView(next) {
      const actions = build('div', 'card-actions');
      if (next.actions.length > 4) {
        const form = build('form', 'card-action-form');
        const select = build('select', 'card-action-select');
        select.setAttribute('aria-label', '选择要出的牌');
        select.dataset.cardCommand = '';
        select.dataset.cardFocus = 'move-select';
        select.disabled = busy;
        const placeholder = build('option', null, '选择要出的牌');
        placeholder.value = '';
        select.append(placeholder);
        for (const available of next.actions.filter(value => value.type !== 'pass')) {
          const option = build('option', null, available.label);
          option.value = available.id;
          select.append(option);
        }
        const submit = build('button', null, '出牌');
        submit.type = 'submit';
        submit.dataset.cardSubmit = '';
        submit.dataset.cardFocus = 'move-submit';
        submit.disabled = true;
        select.addEventListener('change', () => { submit.disabled = !select.value || busy; });
        form.addEventListener('submit', event => {
          event.preventDefault();
          move(next.actions.find(value => value.id === select.value));
        });
        form.append(select, submit);
        actions.append(form);
        const pass = next.actions.find(value => value.type === 'pass');
        if (pass) actions.append(button(pass.label, 'card-subtle', 'action-pass', () => move(pass)));
      } else {
        for (const available of next.actions) {
          actions.append(button(available.label, available.type === 'play' ? null : 'card-subtle',
            'action-' + available.id, () => move(available)));
        }
      }

      const recent = next.mySeat;
      if (next.status === 'active' && recent && (recent.controller === 'agent' || recent.agentAvailable)) {
        const toHuman = recent.controller === 'agent';
        actions.append(button(toHuman ? '接回控制' : 'AI 托管', 'card-subtle', 'control', () => {
          void change('game/control', { mode:toHuman ? 'human' : 'agent', expectedEpoch:recent.controllerEpoch });
        }));
      }
      return actions;
    }

    function resultView(next) {
      const result = next.observation?.result;
      if (!result || next.status !== 'finished') return null;
      const winnerNames = result.winnerBotIds.map(id => next.seats.find(seat => seat.memberId === id)?.displayName).filter(Boolean);
      const outcome = build('div');
      outcome.append(build('p', 'card-outcome', winnerNames.length ? winnerNames.join('、') + ' 获胜' : '牌局已结束'));
      const scores = build('ul', 'card-scores');
      scores.setAttribute('aria-label', '本局得分');
      for (const seat of next.seats) {
        const score = result.scores[seat.memberId];
        if (!seat.displayName || typeof score !== 'number') continue;
        scores.append(build('li', null, seat.displayName + ' ' + (score > 0 ? '+' : '') + score));
      }
      outcome.append(scores);
      return outcome;
    }

    function replayView(next) {
      const details = build('details', 'card-replay');
      details.append(build('summary', null, '查看回放'));
      const panel = build('div');
      details.append(panel);
      let loaded = false;
      let loading = false;
      details.addEventListener('toggle', async () => {
        if (!details.open || loaded || loading) return;
        loading = true;
        panel.replaceChildren(build('p', 'card-detail', '正在加载回放…'));
        try {
          const result = await request('game/replay', { roomId, gameId:next.id });
          if (!active || game?.id !== next.id || !details.isConnected) return;
          const list = build('ol', 'card-replay-list');
          for (const entry of result.events) {
            const name = next.seats.find(seat => seat.memberId === entry.memberId)?.displayName || '玩家';
            const item = build('li');
            item.append(build('span', null, name + (entry.controller === 'agent' ? '（托管）' : '')),
              build('span', null, entry.label));
            list.append(item);
          }
          panel.replaceChildren(list.childElementCount ? list : build('p', 'card-detail', '入场后没有可回看的动作。'));
          loaded = true;
        } catch (error) {
          if (!active || game?.id !== next.id) return;
          if (error?.status === 401 || error?.code === 'room_unavailable') clear();
          else panel.replaceChildren(build('p', 'card-detail', '回放暂时无法加载，关闭后重试。'));
        } finally {
          loading = false;
        }
      });
      return details;
    }

    function render(next) {
      if (next && next.id === game?.id && next.revision < game.revision) return;
      const key = next === null ? 'lobby-empty' : JSON.stringify([
        next.id, next.revision, next.mySeat?.agentAvailable, next.seats.map(seat => [seat.active, seat.displayName])
      ]);
      if (key === stamp) return;
      stamp = key;
      const previousGameId = game?.id;
      game = next;
      const focus = activeFocus();
      const previousChoice = content.querySelector('.card-action-select')?.value;
      const oldTurn = content.dataset.turn;
      const heading = build('div', 'card-head');
      heading.append(build('h2', null, '斗地主'));

      if (!next) {
        content.replaceChildren(heading, build('p', 'card-detail', '等待房主建桌。'));
        return;
      }
      const stage = next.status === 'lobby' ? '等待开局' : next.status === 'canceled' ? '牌局已结束' :
        phaseLabels[next.observation?.phase] || '';
      heading.append(build('span', 'card-stage', stage));
      content.replaceChildren(heading, seatsView(next));

      const last = next.observation?.lastPlay;
      if (next.status === 'active' && last) {
        const player = next.seats.find(seat => seat.memberId === last.botId)?.displayName || '玩家';
        content.append(build('p', 'card-detail', player + '上次出牌 ' + last.cards.join(' ')));
      }

      const own = ownerSeat(next);
      const hand = next.observation?.players.find(player => player.botId === own?.memberId)?.hand;
      if (next.status === 'active' && Array.isArray(hand)) {
        content.append(build('p', 'card-hand-title', '手牌'));
        const cards = build('ul', 'card-hand');
        cards.setAttribute('aria-label', '你的手牌');
        cards.append(...hand.map(cardFace));
        content.append(cards);
      }
      const outcome = resultView(next);
      if (outcome) content.append(outcome);
      if (next.status === 'active' && next.mySeat?.controller === 'agent') {
        content.append(build('p', 'card-detail', next.mySeat.agentAvailable ?
          '你的 Bot 正在托管这个座位。' : '你的 Bot 已断开，可以接回控制。'));
      }
      const actions = actionsView(next);
      if (actions.childElementCount) content.append(actions);
      if (next.status === 'finished' || next.status === 'canceled') content.append(replayView(next));

      const turn = String(next.observation?.turn ?? '');
      content.dataset.turn = turn;
      const select = content.querySelector('.card-action-select');
      if (select && previousChoice && previousGameId === next.id && turn === oldTurn &&
          [...select.options].some(option => option.value === previousChoice)) {
        select.value = previousChoice;
        select.dispatchEvent(new Event('change'));
      }
      if (focus) returnFocus(focus);
    }

    async function refresh() {
      if (!active || busy || fetching) return;
      fetching = true;
      try {
        const result = await request('game/view', { roomId });
        if (active && !busy) {
          render(result.game || null);
          if (pollError) feedback('');
          pollError = false;
        }
      } catch (error) {
        if (active && !busy) {
          pollError = true;
          failure(error);
        }
      } finally {
        fetching = false;
      }
    }

    async function change(route, intent) {
      if (!game || !active || busy) return;
      const focus = activeFocus();
      const key = JSON.stringify([game.id, route, intent]);
      const input = { roomId, gameId:game.id, ...intent, operationId:retry?.key === key ? retry.id : nextOperation() };
      retry = { key, id:input.operationId };
      pollError = false;
      feedback('');
      setBusy(true);
      let refreshAfter = false;
      try {
        const result = await request(route, input);
        if (!active) return;
        retry = undefined;
        if (result.game) render(result.game);
        else refreshAfter = true;
      } catch (error) {
        if (!active) return;
        if (error?.status && error.status < 500) retry = undefined;
        refreshAfter = error?.status === 409;
        failure(error);
      } finally {
        if (active) {
          setBusy(false);
          if (refreshAfter) await refresh();
          if (focus) returnFocus(focus);
        }
      }
    }

    function clear() {
      active = false;
      retry = undefined;
      game = null;
      container.replaceChildren();
      container.hidden = true;
    }

    return { refresh, clear };
  }
`;

module.exports = { cardPanelScript, cardPanelCss };
