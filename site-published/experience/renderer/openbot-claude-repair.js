(function(root) {
  'use strict';
  // Every entry point resolves the current local Bot again. A task receipt or a
  // DOM attribute alone never grants permission to change a provider.
  let host, mounted, unsubscribe;
  const snapshots = new Map(), requests = new Map();
  const tr = (zh, en) => host.tr(zh, en);
  const node = (tag, className, text) => {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text) n.textContent = text;
    return n;
  };
  function button(name, text, act) {
    const b = node('button', 'ocr-' + name, text);
    b.type = 'button';
    b.addEventListener('click', act);
    return b;
  }
  function key(bot) {
    return JSON.stringify([bot.id,bot.createdAt,bot.agent?.id,bot.agent?.transport,bot.agent?.model,
      bot.executorBinding?.generation,bot.executorBinding?.revision,bot.model,bot.providerId,bot.executionLocation]);
  }
  function canUse(bot) {
    const binding = bot?.executorBinding;
    return !!(bot?.id && host?.bridge?.claudeRouteStatus && host.bridge.claudeRouteSelect &&
      bot.agent?.id === 'claude' && (!binding?.executorId || binding.executorId === 'agent:claude') &&
      (!binding?.transport || binding.transport==='cli') && (!bot.agent.transport || bot.agent.transport==='cli') &&
      !bot.temporary && !bot.orgSpaceId && !bot.workspaceBinding && !bot.workspaceInstanceId &&
      !bot.orgScoped && (!bot.spaceId || bot.spaceId === 'personal') && (!bot.executionLocation || bot.executionLocation === 'local'));
  }
  function describe(model) {
    if (!model || model === 'native') return tr('原连接', 'Original connection');
    const short = model.split('/').pop();
    return short.replace(/^claude-([a-z]+)-/, (_match, family) => 'Claude ' + family[0].toUpperCase() + family.slice(1) + ' ');
  }
  function issue(code) {
    switch(code) {
      case 'CLAUDE_TARGET': return tr('这个 Bot 已更换执行器。请重新选择。', 'This Bot changed executors. Select it again.');
      case 'CLAUDE_GATEWAY': return tr('请打开本机 Magpie 并启用网关，然后刷新。', 'Start the local Magpie gateway, then refresh.');
      case 'CLAUDE_ACCESS': return tr('请在 Magpie 里确认访问权限，然后刷新。', 'Check access in Magpie, then refresh.');
      case 'CLAUDE_MODEL': return tr('在 Magpie 中添加 OpenRouter 的 Claude 模型后刷新。', 'Add a Claude model from OpenRouter in Magpie and refresh.');
      case 'CLAUDE_CHANGED': return tr('连接配置已变化，请刷新后重新选择。', 'The connection changed. Refresh and choose again.');
      case 'CLAUDE_BUSY': return tr('等这个 Bot 的任务结束后再切换。', 'Wait for this Bot to finish its tasks before switching.');
      case 'CLAUDE_REVIEW': return tr('请先在聊天里核对上次任务的结果。', 'Review the previous result in chat first.');
      case 'CLAUDE_ROUTE_STORAGE': return tr('无法读取保存的连接，配置保持原样。', 'Could not read the saved connection. No changes made.');
      case 'CLAUDE_GATEWAY_PROTOCOL': return tr('Magpie 未通过接口检查，请确认所选模型可访问。', 'Magpie did not pass the connection check. Check model access.');
      default: return tr('暂时无法确认连接，请刷新查看。', 'Could not confirm the current connection. Refresh to check.');
    }
  }
  function saved(bot) {
    const snap = bot && snapshots.get(bot.id);
    return snap && snap.key === key(bot) ? snap.value : null;
  }
  function store(bot, value) {
    if (!value?.ok || value.botId !== bot.id || !Number.isSafeInteger(value.revision)) return false;
    const old = saved(bot);
    if (old && old.revision > value.revision) return false;
    // Keep only the local binding. Reachability is deliberately short-lived.
    snapshots.set(bot.id, {key:key(bot), value:{current:value.current, configured:value.configured,
      revision:value.revision, changed:value.configured && !value.current}});
    if (!old || old.revision !== value.revision || old.current !== value.current) host.changed(bot);
    return true;
  }
  async function refresh(bot, force) {
    if (!canUse(bot) || !host.bridge.claudeRouteCurrent || (!force && saved(bot))) return;
    const identity = key(bot), id = bot.id;
    if (!force && requests.get(id)?.key === identity) return;
    const task = {key:identity};
    requests.set(id,task);
    try {
      const result = await host.bridge.claudeRouteCurrent({botId:id});
      const fresh = host.readBot(id);
      if (task === requests.get(id) && canUse(fresh) && key(fresh) === identity) store(fresh,result);
    } catch {} finally { if (requests.get(id)===task) requests.delete(id); }
  }
  function open(botId, opener, options={}) {
    const bot = host?.readBot(botId);
    if (!canUse(bot) || mounted?.writing) return false;
    if (mounted) mounted.dialog.close();
    const identity = key(bot), state = {writing:false, generation:0};
    const dialog = state.dialog = node('dialog','ob-claude-repair');
    mounted = state;
    dialog.dataset.botId = botId;
    dialog.setAttribute('aria-labelledby','ocr-title');
    dialog.setAttribute('aria-describedby','ocr-note');
    const head = node('div','ocr-head');
    const logo = root.OpenBotAgentBrand?.createLogo(document,'claude',{className:'ob-agent-logo',size:24});
    if (logo) head.append(logo);
    const title = node('h2','',tr('Claude 连接','Claude connection'));
    title.id = 'ocr-title';
    const close = button('close','×',()=>dialog.close());
    close.setAttribute('aria-label',tr('关闭','Close'));
    head.append(title,close);
    const target = node('div','ocr-target');
    const current = node('span','ocr-current');
    target.append(root.OpenBotAgentBrand?.createBotAgentIdentity(document,{bot}) || bot.name || bot.id, current);
    const choices = node('fieldset','ocr-options');
    const note = node('div','ocr-note'); note.id='ocr-note';
    const feedback = node('div','ocr-feedback');
    feedback.setAttribute('role','status');
    feedback.setAttribute('aria-live','polite');
    const footer = node('div','ocr-footer');
    const again = button('refresh',tr('刷新','Refresh'),()=>load(false));
    const details = button('details',tr('查看诊断','Details'),()=>{
      dialog.close();
      host.diagnose(botId,opener);
    });
    details.hidden = !!options.inHealth || !host.diagnose;
    const apply = button('apply',tr('切换连接','Switch connection'),commit);
    footer.append(again);
    if (!details.hidden) footer.append(details);
    footer.append(apply);
    dialog.append(head,target,choices,note,feedback,footer);
    document.body.append(dialog);
    let listing, choice = '', reading = false, locked = false;
    const alive = () => mounted===state && dialog.open;
    const matches = () => {
      const fresh=host.readBot(botId);
      return canUse(fresh) && key(fresh)===identity;
    };
    function message(text,tone) {
      feedback.textContent=text;
      feedback.dataset.tone=tone||'';
    }
    function controls() {
      const busy = reading || state.writing;
      const restoring = choice==='native';
      dialog.setAttribute('aria-busy',String(busy));
      again.disabled=busy;
      details.disabled=state.writing;
      close.disabled=state.writing;
      choices.disabled=busy||locked;
      apply.disabled=busy||locked||!listing||!choice||(restoring?!listing.configured:choice===listing.current && !listing.issue);
      apply.textContent=state.writing ? tr('正在核对…','Checking…') : restoring && listing?.configured
        ? tr('恢复原连接','Restore original') : tr('切换连接','Switch connection');
      note.textContent=restoring && listing?.configured
        ? tr('只恢复这个 Bot 的原连接，上次任务不会自动重试。','Restore only this Bot’s original connection. No automatic retry.')
        : tr('切换后，这个 Bot 的新请求和附带上下文将经 Magpie 发往 OpenRouter，可能按用量计费。上次任务不会自动重试。','Future requests from this Bot and the included context will go through Magpie to OpenRouter. Usage charges may apply. No automatic retry.');
    }
    function option(value, label, description) {
      const line = node('label','ocr-option');
      const radio = node('input');
      radio.type='radio';radio.name='claude-connection';radio.value=value;
      radio.checked=value===choice;
      radio.addEventListener('change',()=>{
        choice=radio.value;
        if(feedback.dataset.tone==='success') message('');
        controls();
      });
      const copy = node('span','ocr-copy');
      copy.append(node('strong','',label),node('small','',description));
      line.append(radio,copy);
      choices.append(line);
    }
    function render(list) {
      listing=list;
      choice=list.configured ? list.models.includes(list.current) ? list.current : '' : 'native';
      current.textContent=list.configured ? list.current ? 'OpenRouter · '+describe(list.current)
        : tr('请重新选择连接','Select a connection') : tr('使用原连接','Using original connection');
      choices.replaceChildren(node('legend','',tr('选择连接','Choose a connection')));
      option('native',tr('Claude Code 原连接','Original Claude Code connection'),
        tr('沿用本机登录和配置','Use the existing sign-in and settings on this Mac'));
      for(const id of list.models) option(id,describe(id),'OpenRouter · Magpie');
      message(list.issue?issue(list.issue):'',list.issue?'error':'');
    }
    async function load(first) {
      if (state.writing) return;
      const generation = ++state.generation;
      locked=false; reading=true; listing=null; choice='';
      controls(); message(tr('正在读取本机模型…','Reading local models…'));
      try {
        const res=await host.bridge.claudeRouteStatus({botId});
        if(!alive() || state.generation!==generation)return;
        if(!res?.ok || !Array.isArray(res.models)) throw res;
        if(!matches() || !store(bot,res)) throw {code:'CLAUDE_CHANGED'};
        render(res);
      } catch(e) {
        if(!alive() || state.generation!==generation)return;
        choices.replaceChildren();current.textContent='';
        locked=true;message(issue(e?.code),'error');
      } finally {
        if(alive() && state.generation===generation){
          reading=false;controls();
          if(first && (document.activeElement===close || document.activeElement===dialog)) {
            (choices.querySelector('input:checked') || choices.querySelector('input') || again).focus();
          }
        }
      }
    }
    async function commit() {
      if(!alive() || apply.disabled || !listing || state.writing)return;
      const selected=choice;
      const input={botId,modelId:selected,selection:selected==='native'?listing.restore:listing.selection};
      state.writing=true;controls();message(tr('正在核对连接…','Checking the connection…'));
      try {
        if(!matches())throw {code:'CLAUDE_CHANGED'};
        const receipt=await host.bridge.claudeRouteSelect(input);
        if(!receipt?.ok)throw receipt;
        if(receipt.botId!==botId || receipt.modelId!==selected || !matches())throw {code:'CLAUDE_CHANGED'};
        const next=await host.bridge.claudeRouteCurrent({botId});
        if(!alive())return;
        if(!matches() || next?.revision!==receipt.revision || next?.current!==(selected==='native'?null:selected) ||
           !store(bot,next))throw {code:'CLAUDE_CHANGED'};
        render({...listing,...next});
        locked=true;
        message(selected==='native'?tr('已恢复原连接。','Original connection restored.'):
          tr('已保存，下次发送时使用。','Saved for your next message.'),'success');
      } catch(e) {
        if(!alive())return;
        locked=true;message(issue(e?.code),'error');
        void refresh(bot,true);
      } finally {
        state.writing=false;
        if(alive()) {
          controls();
          if(feedback.dataset.tone==='success'){
            apply.textContent=tr('完成','Done');apply.disabled=false;
            apply.removeEventListener('click',commit);
            apply.addEventListener('click',()=>dialog.close());
            again.remove();
            details.remove();
            apply.focus();
          } else again.focus();
        }
      }
    }
    dialog.addEventListener('keydown',e=>{if(e.key==='Escape')e.stopPropagation();});
    dialog.addEventListener('cancel',e=>{if(state.writing)e.preventDefault();});
    dialog.addEventListener('close',()=>{
      dialog.remove();
      if(mounted===state){
        mounted=null;
        if(opener?.isConnected && !opener.disabled)opener.focus({preventScroll:true});
      }
    },{once:true});
    dialog.showModal();
    close.focus();
    void load(true);
    return true;
  }
  function connect(config) {
    if(typeof unsubscribe==='function')unsubscribe();
    host=config;
    unsubscribe=host.bridge?.onClaudeRouteChanged?.(event=>{
      const bot=host.readBot(event.botId);
      if(canUse(bot)) void refresh(bot,true);
    });
  }
  root.OpenBotClaudeRepair=Object.freeze({connect,open,refresh,saved,canUse,describe,
    enabledFor:id=>canUse(host?.readBot(id))});
})(window);
