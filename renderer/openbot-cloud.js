(function(root){
'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
// Compatibility labels for system-owned cloud checks, plan changes/resources, and stop receipt.
// This is scoped to these product fields; unknown values and server diagnostics stay unchanged.
function cloudLabel(value){
  if(value==='SSH 与主机服务网络一致')return tr(value,'SSH and host services use the same network');
  if(value==='至少 512 MiB 当前可用内存')return tr(value,'At least 512 MiB of currently available memory');
  if(value==='至少 10 GiB 可用磁盘')return tr(value,'At least 10 GiB of free disk space');
  var copy=[["Debian 12+ 或 Ubuntu 22.04+","Debian 12+ or Ubuntu 22.04+"],["已安装 Node.js 22.19.0+ 与 npm","Node.js 22.19.0+ and npm installed"],["原生安装工具（apt-get、runuser、flock）","Native installation tools (apt-get, runuser, flock)"],["x86_64 或 ARM64 处理器","x86_64 or ARM64 processor"],["systemd 服务管理","systemd service management"],["管理员权限（root 或免密 sudo）","Administrator access (root or passwordless sudo)"],["没有已有或未完成的 Bot Studio 安装","No existing or incomplete Bot Studio installation"],["专用 openbot 用户（UID/GID 10001）","Dedicated openbot user (UID/GID 10001)"],["共享系统软件与工作目录，每个 Bot 独立虚拟桌面和浏览器资料","Shared system software and work directories; each Bot has its own virtual desktop and browser profile"],["原生 Node 服务与一个桌面管理服务，浏览器按需启动","Native Node service and one desktop manager service; browsers start on demand"],["仅服务器 127.0.0.1:4718；本机通过 SSH 隧道连接","Server listens on 127.0.0.1:4718 only; connect locally through an SSH tunnel"],["所有 Bot 共享主机资源；实际并发取决于可用内存与任务负载","All Bots share host resources; actual concurrency depends on available memory and workload"],["已请求停止；已发生的安装保留，请重新检查服务器，不会自动重试","Stop requested. Installation changes are retained. Check the server again; no automatic retry."]];
  for(var i=0;i<copy.length;i++)if(value===copy[i][0])return tr(copy[i][0],copy[i][1]);
  return value;
}
var bridge, advanced, mask, inspection, plan, review, opener;
var step = 'choose';
var listeners = false;
var choiceRequest = 0;
var addressEdited = false;
var activeOperation = null;
var backgroundDeployment = false;
var $ = function (id) { return document.getElementById(id); };

var phases = {
  upload: tr('上传已校验的节点源码', 'Uploading verified node source'),
  verify: tr('校验服务器上的源码', 'Verifying source on the server'),
  image: tr('安装共享桌面与浏览器组件', 'Installing shared desktop and browser components'),
  configure: tr('保存所选 Bot 与模型配置', 'Saving selected Bots and model configuration'),
  service: tr('启动常驻节点服务', 'Starting persistent node service'),
  ready: tr('节点已启动', 'Node started'),
  review: tr('部署已停止，等待核查', 'Deployment stopped; review required'),
  'tunnel-disconnected': tr('SSH 隧道已断开，请重新连接', 'SSH tunnel disconnected. Reconnect to continue.')
};

function status(text, error) {
  $('cloud-status').textContent = text;
  $('cloud-status').classList.toggle('error', !!error);
}

function visible(target) {
  return !!(target && target.isConnected && target.getClientRects().length &&
    (!target.checkVisibility || target.checkVisibility()));
}

function show(name) {
  step = name;
  mask.querySelectorAll('[data-cloud-step]').forEach(function (panel) {
    panel.hidden = panel.dataset.cloudStep !== name;
  });
  if (mask.classList.contains('hidden')) return;
  var heading = mask.querySelector('[data-cloud-step="' + name + '"] h4') || $('cloud-title');
  heading.tabIndex = -1;
  heading.focus();
}

function allowsStop(operation) {
  return !!(operation && (operation.kind === 'inspect' || operation.kind === 'deploy') && typeof bridge?.cloudCancel === 'function');
}

function syncStop() {
  var stop = $('cloud-stop');
  stop.hidden = !allowsStop(activeOperation);
  stop.disabled = !!(activeOperation && (activeOperation.stopping || activeOperation.stopRequested));
}

function setBusy(value) {
  mask.setAttribute('aria-busy', String(value));
  mask.querySelectorAll('[data-cloud-action],input,select').forEach(function (control) {
    if (value) {
      control.dataset.cloudDisabled = String(control.disabled);
      control.disabled = true;
    } else if (control.hasAttribute('data-cloud-disabled')) {
      control.disabled = control.dataset.cloudDisabled === 'true';
      delete control.dataset.cloudDisabled;
    }
  });
  syncStop();
}

function checked(name) {
  return Array.from(mask.querySelectorAll('input[name="' + name + '"]:checked')).map(function (control) {
    return control.value;
  });
}

function textList(id, values) {
  var list = $(id);
  list.replaceChildren();
  values.forEach(function (text) {
    var item = document.createElement('li');
    item.textContent = text;
    list.appendChild(item);
  });
}

function bots(id, items, name, remote) {
  var box = $(id);
  box.replaceChildren();
  items.forEach(function (bot) {
    var row = document.createElement('label');
    row.className = 'cloud-bot-row';
    var available = bot.available && (!remote || bot.toolsEnabled === true);
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.name = name;
    input.value = bot.id;
    input.disabled = !available;
    input.checked = !!remote && available;
    var copy = document.createElement('span');
    var title = document.createElement('strong');
    title.textContent = bot.name;
    var note = document.createElement('span');
    if (available) {
      note.textContent = bot.model ? [bot.model, bot.harness].filter(Boolean).join(' · ') :
        tr('使用节点自己的模型与浏览器', "Uses the node's own models and browser");
    } else {
      note.textContent = tr('先配置模型并开启工具', 'Configure a model and enable tools first');
    }
    copy.append(title, note);
    row.append(input, copy);
    box.appendChild(row);
  });
  if (!items.length) {
    var empty = document.createElement('p');
    empty.textContent = remote
      ? tr('节点未提供可连接的 Bot。', 'The node did not offer any Bots to connect.')
      : tr('还没有可用的 Bot。先在本机为执行 Bot 配置模型并开启工具。', 'No Bots available. Configure a model and enable tools for an execution Bot locally first.');
    box.appendChild(empty);
  }
}

function result(value) {
  if (!value || value.ok === false) {
    var error = new Error(value?.message || tr('操作没有完成', 'Operation did not complete'));
    error.code = value?.code;
    throw error;
  }
  return value;
}

function syncReviewSelection() {
  if (step === 'connect-review' && !activeOperation) {
    $('cloud-finish-connect').disabled = !checked('cloud-remote-bot').length;
  }
}

async function operation(kind, action, recover) {
  if (activeOperation) return;
  activeOperation = { kind: kind, stopping: false, stopRequested: false };
  setBusy(true);
  try {
    await action();
  } catch (error) {
    if (recover) recover(error);
    status(error.message || tr('操作没有完成', 'Operation did not complete'), true);
  } finally {
    activeOperation = null;
    setBusy(false);
    syncReviewSelection();
  }
}

async function requestStop() {
  var operation = activeOperation;
  if (!allowsStop(operation) || operation.stopping || operation.stopRequested) return;
  operation.stopping = true;
  syncStop();
  status(tr('正在请求停止…', 'Requesting a stop…'));
  try {
    var reply = result(await bridge.cloudCancel());
    if (activeOperation !== operation) return;
    operation.stopRequested = true;
    if (operation.kind === 'inspect') status(tr('已请求停止环境检查。', 'A stop was requested for the environment check.'));
    else status(cloudLabel(reply.message) || tr('已请求停止；请核查服务器状态。', 'Stop requested. Check the server status.'));
  } catch (error) {
    if (activeOperation === operation) status(error.message, true);
  } finally {
    operation.stopping = false;
    if (activeOperation === operation) syncStop();
  }
}

function resetInspection() {
  inspection = null;
  plan = null;
  $('cloud-checks').replaceChildren();
  $('cloud-deploy-options').hidden = true;
  $('cloud-copy-models').checked = false;
}

function displayReview(value) {
  review = result(value);
  $('cloud-found-host').textContent = review.host.name;
  $('cloud-found-url').textContent = review.url;
  bots('cloud-remote-bots', review.bots, 'cloud-remote-bot', true);
  $('cloud-access-token').value = '';
  show('connect-review');
  status(tr('已验证节点身份。选择要在本机显示的云端 Bot，再建立执行会话。', 'Node identity verified. Select cloud Bots to display locally, then connect an execution session.'));
}

async function open() {
  if (!mask || !mask.classList.contains('hidden')) return;
  var active = document.activeElement;
  opener = active?.closest('#ob-sidebar-account-menu') ? $('ob-sidebar-account-trigger') : active;
  mask.classList.remove('hidden');
  if (activeOperation || backgroundDeployment) {
    backgroundDeployment = false;
    show(step);
    return;
  }
  var request = ++choiceRequest;
  var address = $('cloud-node-address');
  var token = $('cloud-access-token');
  addressEdited = false;
  address.value = '';
  token.value = '';
  token.placeholder = tr('节点访问令牌', 'Node access token');
  resetInspection();
  $('cloud-local-bots').replaceChildren();
  show('choose');
  status('');
  if (typeof bridge?.cloudChoices !== 'function') {
    status(tr('连接云端需要 Bot Studio 桌面版。', 'Connect cloud requires the Bot Studio desktop app.'), true);
    return;
  }
  try {
    var info = result(await bridge.cloudChoices());
    if (request !== choiceRequest) return;
    var savedNode = info.savedNode;
    if (!addressEdited) {
      address.value = savedNode?.url || '';
      token.placeholder = savedNode?.hasToken ? tr('已保存；同一节点可留空', 'Saved; leave blank for the same node') :
        tr('节点访问令牌', 'Node access token');
    }
    bots('cloud-local-bots', info.bots || [], 'cloud-local-bot', false);
    if (!activeOperation && step === 'choose' && (info.jobs || []).slice(-1)[0]?.status === 'interrupted') {
      status(tr('上次部署已中断，请先检查服务器；不会自动重试。', 'The previous deployment was interrupted. Check the server first; it will not retry automatically.'));
    }
  } catch (error) {
    if (request === choiceRequest && !activeOperation) status(error.message, true);
  }
}

function close() {
  if (mask.classList.contains('hidden')) return;
  choiceRequest++;
  backgroundDeployment = activeOperation?.kind === 'deploy';
  $('cloud-access-token').value = '';
  mask.classList.add('hidden');
  var target = opener;
  opener = null;
  if (!visible(target)) {
    var jarvis = document.body?.dataset.jarvisMode === 'true';
    target = $(jarvis ? 'btn-more' : 'btn-cloud');
  }
  if (!visible(target)) target = $('ob-sidebar-account-trigger');
  if (visible(target)) target.focus({ preventScroll: true });
}

function init(options) {
  bridge = options.bridge;
  advanced = options.onAdvanced;
  mask = $('cloud-mask');
  if (!mask || listeners) return;
  listeners = true;

  $('cloud-existing').onclick = function () { show('existing'); status(''); };
  $('cloud-new').onclick = function () { show('server'); status(''); };
  mask.querySelectorAll('[data-cloud-back]').forEach(function (button) {
    button.onclick = function () {
      if (!activeOperation) { show(button.dataset.cloudBack); status(''); }
    };
  });
  $('cloud-close').onclick = close;
  $('cloud-done').onclick = close;
  mask.addEventListener('click', function (event) { if (event.target === mask) close(); });
  $('cloud-advanced').onclick = function () {
    if (activeOperation) return;
    close();
    advanced();
  };

  $('cloud-use-ssh').onchange = function () {
    $('cloud-ssh-existing').hidden = !this.checked;
    $('cloud-direct-address').hidden = this.checked;
    review = null;
  };
  $('cloud-node-address').oninput = function () {
    addressEdited = true;
    $('cloud-access-token').placeholder = tr('节点访问令牌', 'Node access token');
  };
  $('cloud-server-target').oninput = function () {
    if (!inspection && !plan) return;
    resetInspection();
    status(tr('服务器已变更。请重新检查环境。', 'The server changed. Check its environment again.'));
  };
  $('cloud-remote-bots').addEventListener('change', syncReviewSelection);

  $('cloud-test-existing').onclick = function () {
    operation('review', async function () {
      status(tr('正在核对节点身份…', 'Verifying node identity…'));
      var request = { url: $('cloud-node-address').value.trim(), token: $('cloud-access-token').value.trim() };
      if ($('cloud-use-ssh').checked) {
        var portText = $('cloud-existing-remote-port').value.trim();
        var remotePort = Number(portText);
        if (!/^[0-9]+$/.test(portText) || !Number.isSafeInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
          throw Error(tr('请输入 1 到 65535 之间的整数节点服务端口。', 'Enter an integer node service port from 1 to 65535.'));
        }
        status(tr('正在建立本机 SSH 隧道…', 'Creating local SSH tunnel…'));
        var tunnel = result(await bridge.cloudTunnel({ target: $('cloud-existing-target').value.trim(), remotePort }));
        request.url = tunnel.url;
      }
      displayReview(await bridge.cloudReview(request));
    });
  };

  $('cloud-check-server').onclick = function () {
    operation('inspect', async function () {
      resetInspection();
      status(tr('正在通过 SSH 检查环境，不修改服务器…', 'Checking the environment over SSH without changing the server…'));
      var value = result(await bridge.cloudInspect({ target: $('cloud-server-target').value.trim() }));
      inspection = value;
      textList('cloud-checks', value.checks.map(function (check) {
        return (check.ok ? tr('通过：', 'Passed: ') : tr('需处理：', 'Action needed: ')) + cloudLabel(check.name);
      }));
      $('cloud-deploy-options').hidden = !value.ready;
      if (value.ready) {
        status(tr('环境检查通过。选择执行 Bot，并确认配置复制范围。', 'Environment checks passed. Choose execution Bots and confirm which configuration to copy.'));
      } else if (value.facts.existingNode) {
        status(tr('检测到已有或未完成的 Bot Studio 安装，请使用“连接已有节点”或先人工核查。', 'An existing or incomplete Bot Studio installation was detected. Use “Connect existing node” or inspect it manually first.'), true);
      } else {
        status(tr('环境尚未就绪。请先处理上面的检查项；不会自动安装依赖或替换已有服务。', 'The environment is not ready. Resolve the checks above first. Dependencies and existing services will not be installed or replaced automatically.'), true);
      }
    });
  };

  $('cloud-prepare').onclick = function () {
    operation('prepare', async function () {
      if (!inspection) throw Error(tr('请先检查服务器环境', 'Check the server environment first'));
      plan = result(await bridge.cloudPrepare({
        inspectionId: inspection.id,
        botIds: checked('cloud-local-bot'),
        copyModels: $('cloud-copy-models').checked
      }));
      $('cloud-plan-host').textContent = plan.hostname + tr('（', ' (') + plan.target + tr('）', ')');
      textList('cloud-plan-bots', plan.bots.map(function (bot) { return bot.name + ' · ' + bot.model + ' · ' + bot.harness; }));
      textList('cloud-plan-changes', plan.changes.map(cloudLabel));
      $('cloud-plan-resources').textContent = cloudLabel(plan.resources);
      show('deploy-review');
      status('');
    });
  };

  $('cloud-start-deploy').onclick = function () {
    operation('deploy', async function () {
      show('progress');
      status(phases.upload);
      displayReview(await bridge.cloudDeploy({ planId: plan.id }));
    }, function () {
      resetInspection();
      show('server');
    });
  };

  $('cloud-finish-connect').onclick = function () {
    operation('finish', async function () {
      status(tr('正在保存连接并建立执行会话…', 'Saving connection and starting an execution session…'));
      var value = result(await bridge.cloudFinish({ reviewId: review.id, botIds: checked('cloud-remote-bot') }));
      $('cloud-ready-host').textContent = value.host.name || 'Bot Studio Node';
      $('cloud-ready-count').textContent = String(value.bots.length);
      show('ready');
      status(tr('执行会话已连接。任务逐次授权，接管与停止仍使用原有控制。', 'Execution session connected. Each task requires approval. Use the existing controls to take over or stop.'));
    }, function (error) {
      if (!['REVIEW_EXPIRED', 'TUNNEL_DISCONNECTED', 'HOST_CHANGED'].includes(error.code)) return;
      var deployed = review?.deployed;
      review = null;
      show(deployed ? 'choose' : 'existing');
    });
  };

  $('cloud-stop').onclick = requestStop;
  if (bridge?.onCloudProgress) bridge.onCloudProgress(function (event) {
    if (step === 'progress' && activeOperation?.kind === 'deploy' && !activeOperation.stopping && !activeOperation.stopRequested) {
      status(phases[event.phase] || tr('正在部署…', 'Deploying…'));
    }
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !mask.classList.contains('hidden')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    }
  }, true);
}

async function openExisting() {
  if (activeOperation) throw Error(tr('连接向导正在进行，请先完成当前操作。', 'The connection wizard is busy. Finish the current action first.'));
  var opening = open();
  var request = choiceRequest;
  show('existing');
  await opening;
  return request === choiceRequest;
}

root.OpenBotCloud = { init, open, openExisting, close };
})(window);
