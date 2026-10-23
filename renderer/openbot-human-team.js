(function (root) {
  'use strict';

  var bridge = null;
  var initialized = false;
  var open = false;
  var lifeEpoch = 0;
  var statusEpoch = 0;
  var stateEpoch = 0;
  var messageEpoch = 0;
  var catalogEpoch = 0;
  var ssoProvidersEpoch = 0;
  var ssoFlowEpoch = 0;
  var pollTimer = null;
  var ssoPollTimer = null;
  var ssoStartPromise = null;
  var focusBefore = null;
  var composing = false;
  var actionBusy = false;
  var stateLoading = false;
  var messageLoading = false;
  var selectedTeamId = '';
  var selectedRoomId = '';
  var activePane = 'team';
  var connectionOpen = false;
  var statusTone = '';
  var statusMessage = '';
  var invitePreview = null;
  var createdInvite = null;
  var proposals = [];
  var proposalDrafts = Object.create(null);
  var messagesRoomId = '';
  var catalogProjects = [];
  var catalogBots = [];
  var catalogLoaded = false;
  var catalogLoading = false;
  var catalogError = '';
  var ssoProviderKey = null;
  var ssoProviders = [];
  var ssoProvidersLoaded = false;
  var ssoProvidersLoading = false;
  var ssoProvidersError = '';
  var ssoStarting = false;
  var ssoCancelling = false;
  var ssoFlow = null;
  var localBotList = [];
  var localBotsLoaded = false;
  var localBotsError = '';
  var mentionMemberId = '';
  var draft = Object.create(null);
  var model = { status: null, state: null, messages: null };
  var dom = Object.create(null);

  function tr(zh, en) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function' ? root.OpenBotI18n.t(zh, en) : zh;
  }
  function value(input, fallback) {
    return input === undefined || input === null ? (fallback === undefined ? '' : String(fallback)) : String(input);
  }
  function esc(input) {
    return value(input).replace(/[&<>"']/g, function (character) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character];
    });
  }
  function make(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function operationId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'human-team-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function safeError(error) {
    var code = error && typeof error.code === 'string' ? error.code : '';
    if (!/^HT_[A-Z0-9_]{1,64}$/.test(code) && error && typeof error.message === 'string' && /^HT_[A-Z0-9_]{1,64}$/.test(error.message)) code = error.message;
    var messages = {
      ZW_SOURCE_CHANGED: tr('资料已变化，请重新预览后再确认。', 'The record changed. Preview it again before confirming.'),
      ZW_PREVIEW_STALE: tr('预览已过期，请重新预览。', 'This preview expired. Preview the record again.'),
      ZW_FORBIDDEN: tr('当前账号已不在这个团队或没有权限，请刷新团队信息。', 'Your account is no longer a member or lacks access. Refresh the team.'),
      ZW_DEVICE_REVOKED: tr('这台设备的同步权限已被撤销，请联系团队管理员。', 'Sync access for this device was revoked. Contact your team admin.'),
      ZW_CANCELLED: tr('收集已暂停或登录状态已变化。', 'Collection paused or your sign-in changed.'),
      ZW_NO_VISIBLE_MESSAGES: tr('这条会话没有可收集的用户或助手文字。', 'This conversation has no collectable user or assistant text.'),
      ZW_OUTBOX_FULL: tr('本机同步队列已满，请先处理现有记录。', 'The local sync queue is full. Resolve existing records first.'),
      HT_AUTH_REQUIRED: tr('登录状态已失效，请重新验证邮箱登录。', 'Your sign-in expired. Verify your email and sign in again.'),
      HT_CLIENT_AUTH_REQUIRED: tr('登录状态已失效，请重新验证邮箱登录。', 'Your sign-in expired. Verify your email and sign in again.'),
      HT_INVITE_USED: tr('这个邀请码已经使用，请向管理员申请新的邀请。', 'This invite code has already been used. Ask the admin for a new invite.'),
      HT_INVITE_INVALID: tr('邀请码已失效，请核对代码或联系管理员重新邀请。', 'This invite code has expired or is invalid. Check it or ask the admin for a new invite.'),
      HT_FORBIDDEN: tr('当前账号没有执行此操作或访问此内容的权限。', 'Your account is not allowed to perform this action or access this content.'),
      HT_STALE_REVISION: tr('团队信息已变化，请刷新后重新检查再试。', 'The team changed. Refresh, review the latest details, then try again.'),
      HT_CLIENT_NETWORK: tr('无法连接团队服务，请检查网络和服务地址后重试。', 'Could not reach the team service. Check the network and service addresses, then try again.'),
      HT_MAIL_UNAVAILABLE: tr('验证码邮件未能发送，请稍后重试或联系团队管理员检查发信服务。', 'The verification email could not be sent. Try again later or ask the team admin to check mail delivery.'),
      HT_SSO_UNAVAILABLE: tr('公司单点登录暂时不可用，请重试或使用邮箱登录。', 'Company sign-in is temporarily unavailable. Retry or use email sign-in.'),
      HT_SSO_EXPIRED: tr('公司登录请求已过期，请重新开始。', 'The company sign-in request expired. Start again.'),
      HT_SSO_CANCELLED: tr('公司登录已取消。', 'Company sign-in was cancelled.'),
      HT_SSO_DENIED: tr('公司账号未获准登录此团队。', 'The company account was not approved for this team.'),
      HT_SSO_PENDING: tr('请在浏览器中完成公司登录。', 'Complete company sign-in in the browser.'),
      HT_SSO_BROWSER_FAILED: tr('无法打开公司登录浏览器，请重试或使用邮箱登录。', 'The company sign-in browser could not be opened. Retry or use email sign-in.'),
      HT_IDENTITY_UNAVAILABLE: tr('身份服务暂时无法连接，请检查网络后重试。', 'The identity service is unavailable. Check the network and try again.'),
      HT_CLIENT_NOT_CONFIGURED: tr('请先配置身份服务和团队节点地址。', 'Configure both the identity service and team node addresses first.'),
      HT_EXECUTOR_UNAVAILABLE: tr('所选成员的本机执行器当前不可用，群聊 AI 代班未启动；部门建议会独立使用主脑的私密调用。', 'The selected member’s local executor is unavailable, so group AI did not start. Department suggestions use a separate private call to the main Bot.'),
      HT_PROPOSAL_STALE: tr('这条建议已过期，请重新生成后再创建。', 'This suggestion is stale. Generate it again before creating the workspace.'),
      HT_PROPOSAL_INVALID: tr('未能生成可核对的建议，请调整目标后重试。', 'The suggestion could not be verified. Adjust the goal and try again.'),
      HT_AI_GRANT_UNAVAILABLE: tr('AI 代班授权当前不可用，没有启动任务。', 'The AI delegate grant is unavailable. No run was started.'),
      HT_AI_GRANT_REVOKED: tr('AI 代班授权已撤回，相关任务已停止。', 'The AI delegate grant was revoked and the run stopped.'),
      HT_AI_BUDGET: tr('这条消息已达到可启动的代班数量上限。', 'This message has reached the limit for AI delegates.'),
      HT_AI_DISABLED: tr('目标成员尚未授权 AI 代班，请先取得其授权。', 'The selected member has not authorized an AI delegate.'),
      HT_TAKEBACK_REQUIRED: tr('请先接回真人操作，再发送群消息。', 'Take back control before sending a human group message.'),
      HT_CLIENT_SIGN_OUT_REQUIRED: tr('请先退出团队账号，再修改服务地址。', 'Sign out before changing the service addresses.'),
      HT_SIGNOUT_REQUIRED: tr('请先退出团队账号，再启动或调整本机节点。', 'Sign out before starting or changing the local node.'),
      HT_NODE_IN_USE: tr('本机节点正在使用其他身份服务；请重启应用后再更换。', 'The local node is using another identity service. Restart the app before changing it.'),
      HT_CLIENT_HTTPS_REQUIRED: tr('远程服务地址必须使用 HTTPS；本机服务可使用 HTTP。', 'Remote service addresses must use HTTPS. Local services may use HTTP.'),
      HT_CLIENT_INVALID_URL: tr('服务地址无效，请检查 URL 后重试。', 'The service address is invalid. Check the URL and try again.'),
      HT_INVALID_URL: tr('服务地址无效，请检查 URL 后重试。', 'The service address is invalid. Check the URL and try again.'),
      HT_LAST_ADMIN: tr('请先完成管理员转让，再移除该成员。', 'Transfer admin first before removing this member.'),
      HT_TRANSFER_INVALID: tr('管理员转让已取消或过期，请重新发起。', 'This admin transfer was cancelled or expired. Start a new transfer.'),
      HT_NOT_FOUND: tr('团队内容已变化或不存在，请刷新后重试。', 'This team item changed or no longer exists. Refresh and try again.'),
      HT_CLIENT_SESSION_CHANGED: tr('登录状态已变化，请重新读取团队信息后继续。', 'Your sign-in changed. Reload the team state before continuing.'),
      HT_LIMIT: tr('已达到团队服务的数量上限。', 'The team service has reached an item limit.'),
      HT_INVALID_INPUT: tr('部分信息无效，请检查输入后重试。', 'Some input is invalid. Review it and try again.')
    };
    return messages[code] || tr('团队操作未完成，请检查连接、权限和输入后重试。', 'The team action did not complete. Check the connection, access and input, then try again.');
  }
  function call(action, input) {
    if (!bridge || typeof bridge.humanTeam !== 'function') {
      return Promise.reject(new Error(tr('真人团队服务尚未连接。请关闭后重试。', 'The human team service is not connected. Close this window and try again.')));
    }
    var result;
    try { result = bridge.humanTeam(action, input || {}); }
    catch (error) { return Promise.reject(error); }
    return Promise.resolve(result).then(function (response) {
      if (!response || response.ok === false) {
        if (dom.overlay) dom.overlay.dataset.lastErrorCode = response && /^HT_[A-Z0-9_]{1,64}$/.test(response.code || '') ? response.code : 'HT_UNAVAILABLE';
        var error = new Error(response && (response.message || response.error) || tr('团队服务请求失败。', 'The team service request failed.'));
        if (response && response.code) error.code = response.code;
        throw error;
      }
      return response;
    });
  }
  function live(ticket) { return open && ticket === lifeEpoch; }
  function setStatus(message, tone) {
    statusMessage = value(message);
    statusTone = tone || '';
    if (!dom.status) return;
    dom.status.textContent = statusMessage;
    dom.status.dataset.tone = statusTone;
    dom.status.hidden = !statusMessage;
  }
  function updateHeader() {
    if (!dom.account || !dom.signOut) return;
    var account = model.state && model.state.account;
    var user = model.status && model.status.user;
    var current = account || user;
    dom.account.textContent = current ? [current.name, current.email].filter(Boolean).join(' · ') : '';
    dom.account.hidden = !current;
    dom.signOut.hidden = !(model.status && model.status.signedIn);
  }
  function currentState() { return model.state || { account: null, teams: [], departments: [], members: [], rooms: [], transfers: [] }; }
  function teams() { return Array.isArray(currentState().teams) ? currentState().teams : []; }
  function departments() { return Array.isArray(currentState().departments) ? currentState().departments : []; }
  function members() { return Array.isArray(currentState().members) ? currentState().members : []; }
  function rooms() { return Array.isArray(currentState().rooms) ? currentState().rooms : []; }
  function transfers() { return Array.isArray(currentState().transfers) ? currentState().transfers : []; }
  function account() { return currentState().account || (model.status && model.status.user) || null; }
  function teamById(teamId) { return teams().filter(function (team) { return team.id === teamId; })[0] || null; }
  function selectedTeam() { return teamById(selectedTeamId); }
  function teamMember(teamId, memberId) { return members().filter(function (member) { return member.teamId === teamId && member.id === memberId; })[0] || null; }
  function myMember(teamId) {
    var current = account();
    return current ? members().filter(function (member) { return member.teamId === teamId && member.accountId === current.id; })[0] || null : null;
  }
  function ownTeamMembership() {
    var current = account();
    return current && selectedTeamId ? members().filter(function (member) { return member.teamId === selectedTeamId && member.accountId === current.id; })[0] || null : null;
  }
  function canUseCompanyData(team) {
    return !!(open && model.status && model.status.signedIn && model.state && team && team.id === selectedTeamId && myMember(team.id));
  }
  function companyDataContext() {
    var team = selectedTeam();
    if (!canUseCompanyData(team)) return null;
    var current = account();
    return {
      sessionId: lifeEpoch,
      accountId: current && current.id || '',
      teamId: team.id,
      teamName: team.name,
      departments: teamDepartments(team.id).map(function (department) { return { id: department.id, name: department.name }; }),
      call: call,
      errorText: safeError
    };
  }
  function teamDepartments(teamId) { return departments().filter(function (department) { return department.teamId === teamId; }); }
  function teamRooms(teamId) { return rooms().filter(function (room) { return room.teamId === teamId; }).sort(function (a, b) { return Number(!!a.departmentId) - Number(!!b.departmentId); }); }
  function roomForDepartment(departmentId) { return rooms().filter(function (room) { return room.departmentId === departmentId; })[0] || null; }
  function selectedRoom() { return rooms().filter(function (room) { return room.id === selectedRoomId; })[0] || null; }
  function isAdmin(team) { var current = account(); return !!(team && current && team.adminId === current.id); }
  function setDefaultRoom(teamId) {
    var list = teamRooms(teamId);
    if (!list.some(function (room) { return room.id === selectedRoomId; })) selectedRoomId = list.length ? list[0].id : '';
  }
  function formatDate(input) {
    var date = new Date(input);
    if (!Number.isFinite(date.getTime())) return value(input);
    var locale = root.OpenBotI18n && root.OpenBotI18n.locale === 'en' ? 'en-US' : 'zh-CN';
    try { return date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (_) { return date.toLocaleString(locale); }
  }
  function formatTime(input) {
    var date = new Date(input);
    if (!Number.isFinite(date.getTime())) return '';
    try { return date.toLocaleTimeString(root.OpenBotI18n && root.OpenBotI18n.locale === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' }); }
    catch (_) { return date.toLocaleTimeString(); }
  }
  function inputValue(key, fallback) { return Object.prototype.hasOwnProperty.call(draft, key) ? draft[key] : (fallback || ''); }
  function htmlRefs(refs) {
    if (!Array.isArray(refs) || !refs.length) return '<span class="ht-muted">' + esc(tr('尚未关联', 'None linked')) + '</span>';
    return refs.map(function (ref) { return '<span class="ht-ref">' + esc(ref.name || ref.id) + '</span>'; }).join('');
  }
  function relationNames(member) {
    var ids = Array.isArray(member.departmentIds) ? member.departmentIds : [];
    var names = departments().filter(function (department) { return ids.indexOf(department.id) >= 0; }).map(function (department) { return department.name; });
    return names.length ? names.join(' · ') : tr('仅团队总群', 'Team group only');
  }
  function captureFocus() {
    if (!dom.content) return null;
    var active = root.document.activeElement;
    if (!active || !dom.content.contains(active)) return null;
    var selection = null;
    try { selection = { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection }; } catch (_) { selection = null; }
    return { key: active.getAttribute('data-focus-key'), id: active.id, selection: selection };
  }
  function restoreFocus(snapshot) {
    if (!snapshot || !dom.content) return;
    var target = null;
    if (snapshot.key) {
      target = Array.prototype.filter.call(dom.content.querySelectorAll('[data-focus-key]'), function (node) { return node.getAttribute('data-focus-key') === snapshot.key; })[0] || null;
    }
    if (!target && snapshot.id) target = root.document.getElementById(snapshot.id);
    if (!target || typeof target.focus !== 'function') return;
    try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    if (snapshot.selection && typeof target.setSelectionRange === 'function') {
      try { target.setSelectionRange(snapshot.selection.start, snapshot.selection.end, snapshot.selection.direction); } catch (_) { /* Selects and buttons do not expose text selection. */ }
    }
  }
  function focusables() {
    if (!dom.dialog) return [];
    return Array.prototype.filter.call(dom.dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'), function (node) {
      return !node.hidden && node.offsetParent !== null;
    });
  }
  function setBusy(busy) {
    actionBusy = !!busy;
    if (dom.content) dom.content.setAttribute('aria-busy', String(actionBusy));
    Array.prototype.forEach.call(dom.content ? dom.content.querySelectorAll('[data-submit]') : [], function (button) { button.disabled = actionBusy; });
  }
  function connectionMarkup() {
    var status = model.status || {};
    var identity = inputValue('identityURL', status.identityURL || '');
    var node = inputValue('nodeURL', status.nodeURL || '');
    var summary = status.configured
      ? tr('服务地址已配置', 'Service addresses configured')
      : tr('尚未配置团队服务地址', 'Team service addresses are not configured');
    return '<div class="ht-service-row">' +
      '<span class="ht-service-state">' + esc(summary) + '</span>' +
      '<details class="ht-connection"' + (connectionOpen ? ' open' : '') + ' data-connection-details data-detail-key="connection">' +
        '<summary>' + esc(tr('连接设置', 'Connection settings')) + '</summary>' +
        '<form class="ht-connection-form" data-form="configure">' +
          '<label class="ht-field"><span>' + esc(tr('身份服务 URL', 'Identity service URL')) + '</span><input type="url" name="identityURL" autocomplete="url" required maxlength="2048" data-focus-key="identity-url" value="' + esc(identity) + '"></label>' +
          '<label class="ht-field"><span>' + esc(tr('团队节点 URL', 'Team node URL')) + '</span><input type="url" name="nodeURL" autocomplete="url" required maxlength="2048" data-focus-key="node-url" value="' + esc(node) + '"></label>' +
          '<div class="ht-local-node"><p class="ht-help">' + esc(tr('本机节点只保存团队数据在这台 Mac 上。其他设备请填写团队管理员提供的服务地址。', 'The local node stores team data on this Mac. On other devices, enter the service address provided by the team admin.')) + '</p>' + (status.signedIn ? '<p class="ht-help">' + esc(tr('启动本机节点前请先退出团队账号。', 'Sign out before starting the local node.')) + '</p>' : '') + '<button class="ht-button ht-quiet" type="button" data-action="start-local-node" data-focus-key="start-local-node"' + (status.signedIn ? ' disabled' : '') + '>' + esc(tr('在这台 Mac 保存团队数据', 'Store team data on this Mac')) + '</button></div>' +
          '<button class="ht-button" type="submit" data-submit>' + esc(tr('保存地址', 'Save addresses')) + '</button>' +
        '</form>' +
      '</details>' +
    '</div>';
  }
  function closeConnectionSettings() {
    connectionOpen = false;
    var details = dom.content && dom.content.querySelector('[data-connection-details]');
    if (details) details.open = false;
  }
  function clearSSOPollTimer() {
    if (ssoPollTimer) { root.clearTimeout(ssoPollTimer); ssoPollTimer = null; }
  }
  function resetSSOProviders() {
    ssoProvidersEpoch++;
    ssoProviderKey = null;
    ssoProviders = [];
    ssoProvidersLoaded = false;
    ssoProvidersLoading = false;
    ssoProvidersError = '';
  }
  function loadSSOProviders(ticket, retry) {
    if (!live(ticket) || !model.status || !model.status.configured || model.status.signedIn) return Promise.resolve(null);
    if (ssoProvidersLoading || (ssoProvidersLoaded && !retry)) return Promise.resolve(null);
    var request = ++ssoProvidersEpoch;
    var configKey = ssoProviderKey;
    ssoProvidersLoading = true;
    ssoProvidersError = '';
    render();
    return call('ssoProviders', {}).then(function (response) {
      if (!live(ticket) || request !== ssoProvidersEpoch || configKey !== ssoProviderKey) return response;
      ssoProviders = (Array.isArray(response.providers) ? response.providers : []).filter(function (provider) {
        return provider && typeof provider.id === 'string' && provider.id.trim() && typeof provider.name === 'string' && provider.name.trim();
      }).slice(0, 8).map(function (provider) { return { id: provider.id, name: provider.name }; });
      ssoProvidersLoaded = true;
      ssoProvidersError = '';
      return response;
    }).catch(function (error) {
      if (live(ticket) && request === ssoProvidersEpoch && configKey === ssoProviderKey) {
        ssoProviders = [];
        ssoProvidersLoaded = true;
        ssoProvidersError = safeError(error);
      }
      return null;
    }).finally(function () {
      if (request === ssoProvidersEpoch && configKey === ssoProviderKey) {
        ssoProvidersLoading = false;
        if (live(ticket)) render();
      }
    });
  }
  function syncSSOProviders(ticket, status) {
    var nextKey = status && status.configured && !status.signedIn
      ? value(status.identityURL) + '\u0000' + value(status.nodeURL)
      : '';
    if (nextKey !== ssoProviderKey) {
      ssoProvidersEpoch++;
      ssoProviderKey = nextKey;
      ssoProviders = [];
      ssoProvidersLoaded = false;
      ssoProvidersLoading = false;
      ssoProvidersError = '';
    }
    if (nextKey && !ssoProvidersLoaded && !ssoProvidersLoading) loadSSOProviders(ticket, false);
  }
  function ssoMarkup() {
    if (!ssoProvidersLoading && !ssoProvidersError && !ssoProviders.length && !ssoStarting && !ssoCancelling && !ssoFlow) return '';
    var providers = ssoProviders.map(function (provider, index) {
      return '<button class="ht-button ht-sso-provider" type="button" data-sso-provider="' + esc(provider.id) + '" data-focus-key="sso-provider-' + index + '" aria-label="' + esc(tr('使用 ' + provider.name + ' 登录', 'Continue with ' + provider.name)) + '">' + esc(provider.name) + '</button>';
    }).join('');
    var state = '';
    if (ssoProvidersLoading) state = '<p class="ht-help" role="status">' + esc(tr('正在读取公司登录方式…', 'Loading company sign-in options…')) + '</p>';
    else if (ssoProvidersError) state = '<div class="ht-sso-error" role="alert"><p class="ht-error-copy">' + esc(ssoProvidersError) + '</p><button class="ht-button ht-quiet" type="button" data-action="retry-sso-providers" data-focus-key="retry-sso-providers">' + esc(tr('重试', 'Retry')) + '</button></div>';
    var pending = '';
    if (ssoStarting || ssoCancelling) {
      pending = '<p class="ht-help" role="status">' + esc(ssoCancelling ? tr('正在取消公司登录…', 'Cancelling company sign-in…') : tr('正在打开公司登录…', 'Opening company sign-in…')) + '</p>';
    } else if (ssoFlow) {
      pending = '<div class="ht-sso-pending" aria-live="polite"><p class="ht-help">' + esc(tr('请在浏览器中完成登录，并输入此应用显示的 6 位确认码。', 'Finish sign-in in the browser and enter the six-digit confirmation code shown in this app.')) + '</p><output class="ht-sso-code" aria-label="' + esc(tr('应用中的确认码', 'Confirmation code shown in this app')) + '">' + esc(ssoFlow.confirmationCode) + '</output><button class="ht-button ht-quiet" type="button" data-action="cancel-sso" data-focus-key="cancel-sso">' + esc(tr('取消公司登录', 'Cancel company sign-in')) + '</button></div>';
    }
    return '<section class="ht-sso" aria-labelledby="ht-sso-title" aria-busy="' + String(ssoProvidersLoading || ssoStarting || ssoCancelling) + '"><h3 id="ht-sso-title">' + esc(tr('公司单点登录', 'Company single sign-on')) + '</h3>' +
      (providers ? '<div class="ht-sso-providers">' + providers + '</div>' : '') + state + pending + '</section>';
  }
  function isCurrentSSO(ticket, request) { return live(ticket) && request === ssoFlowEpoch; }
  function scheduleSSOPoll(ticket, request) {
    clearSSOPollTimer();
    ssoPollTimer = root.setTimeout(function () {
      ssoPollTimer = null;
      pollSSO(ticket, request);
    }, 2000);
  }
  function finishSSO(status, ticket, request) {
    if (!isCurrentSSO(ticket, request)) return Promise.resolve(status);
    clearSSOPollTimer();
    ssoFlow = null;
    ssoStarting = false;
    ssoFlowEpoch++;
    model.status = status;
    model.state = null;
    model.messages = null;
    messagesRoomId = '';
    updateHeader();
    setStatus(tr('公司账号已登录。', 'Company account signed in.'), 'ok');
    render();
    return refreshAll(ticket, true);
  }
  function pollSSO(ticket, request) {
    if (!isCurrentSSO(ticket, request) || !ssoFlow) return Promise.resolve(null);
    return call('pollSSO', {}).then(function (response) {
      if (!isCurrentSSO(ticket, request)) return response;
      if (response.pending === true) { scheduleSSOPoll(ticket, request); return response; }
      if (response.configured && response.signedIn && response.user) return finishSSO(response, ticket, request);
      var error = new Error('HT_SSO_UNAVAILABLE');
      error.code = 'HT_SSO_UNAVAILABLE';
      throw error;
    }).catch(function (error) {
      if (!isCurrentSSO(ticket, request)) return null;
      var code = error && (error.code || error.message);
      if (code === 'HT_SSO_PENDING') { scheduleSSOPoll(ticket, request); return null; }
      clearSSOPollTimer();
      ssoFlow = null;
      ssoStarting = false;
      ssoFlowEpoch++;
      setStatus(safeError(error), 'error');
      render();
      return null;
    });
  }
  function startSSO(providerId) {
    if (!open || actionBusy || ssoStarting || ssoCancelling || ssoFlow) return Promise.resolve(null);
    var ticket = lifeEpoch;
    var request = ++ssoFlowEpoch;
    ssoStarting = true;
    setStatus('', '');
    render();
    var startPromise = call('startSSO', { providerId: providerId }).then(function (response) {
      if (!isCurrentSSO(ticket, request)) return response;
      var code = value(response.confirmationCode);
      if (response.pending !== true || !/^\d{6}$/.test(code)) {
        var error = new Error('HT_SSO_UNAVAILABLE');
        error.code = 'HT_SSO_UNAVAILABLE';
        throw error;
      }
      ssoStarting = false;
      ssoFlow = { providerId: providerId, confirmationCode: code, expiresAt: value(response.expiresAt) };
      render();
      var cancel = dom.content && dom.content.querySelector('[data-action="cancel-sso"]');
      if (cancel) cancel.focus();
      scheduleSSOPoll(ticket, request);
      return response;
    }).catch(function (error) {
      if (isCurrentSSO(ticket, request)) {
        ssoStarting = false;
        ssoFlow = null;
        ssoFlowEpoch++;
        setStatus(safeError(error), 'error');
        render();
      }
      return null;
    });
    ssoStartPromise = startPromise;
    startPromise.then(function () { if (ssoStartPromise === startPromise) ssoStartPromise = null; });
    return startPromise;
  }
  function cancelSSOFlow(options) {
    options = options || {};
    var hadWork = !!(ssoFlow || ssoStarting || ssoStartPromise);
    if (!hadWork) return Promise.resolve(null);
    var ticket = lifeEpoch;
    var request = ++ssoFlowEpoch;
    var startPromise = ssoStartPromise;
    clearSSOPollTimer();
    ssoFlow = null;
    ssoStarting = false;
    ssoCancelling = true;
    if (options.render !== false && live(ticket)) render();
    var cancel = function () { return call('cancelSSO', {}); };
    var pending = startPromise ? Promise.resolve(startPromise).catch(function () {}).then(cancel) : cancel();
    return pending.then(function (response) {
      if (request === ssoFlowEpoch) {
        ssoCancelling = false;
        if (live(ticket) && options.message) setStatus(options.message, 'ok');
        if (live(ticket) && options.render !== false) {
          render();
          if (options.focusAfter) {
            var focusTarget = dom.content && (dom.content.querySelector('[data-sso-provider]') || dom.content.querySelector('[data-focus-key="auth-email"]'));
            if (focusTarget) focusTarget.focus();
          }
        }
      }
      return response;
    }).catch(function (error) {
      if (request === ssoFlowEpoch) {
        ssoCancelling = false;
        if (live(ticket)) {
          setStatus(safeError(error), 'error');
          if (options.render !== false) render();
        }
      }
      throw error;
    });
  }
  function authMarkup() {
    var status = model.status || {};
    var configured = !!status.configured;
    var email = inputValue('email');
    var codeReady = !!(email && draft.otpSentEmail === email);
    return '<section class="ht-auth">' +
      '<div class="ht-auth-copy"><h2>' + esc(configured ? tr('登录团队账号', 'Sign in to your team') : tr('先配置团队服务', 'Configure the team service first')) + '</h2>' +
        '<p>' + esc(configured ? tr('登录账号决定你的团队成员身份。这里不会按邮箱域名推断团队权限。', 'Your verified account determines team membership. Team access is never inferred from an email domain.') : tr('服务地址由你或团队部署者提供；首次使用不会填入示例地址。', 'Use addresses supplied by your team or service operator. No example addresses are prefilled.')) + '</p>' +
      '</div>' +
      (configured ? '<div class="ht-auth-methods">' + ssoMarkup() + '<form class="ht-auth-form" data-form="auth">' +
        '<label class="ht-field"><span>' + esc(tr('邮箱', 'Email')) + '</span><input name="email" type="email" inputmode="email" autocomplete="email" required maxlength="254" data-focus-key="auth-email" value="' + esc(email) + '"></label>' +
        (codeReady ? '<label class="ht-field"><span>' + esc(tr('邮箱验证码', 'Email code')) + '</span><input name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="12" data-focus-key="auth-otp" value="' + esc(inputValue('otp')) + '"></label>' +
          '<label class="ht-field"><span>' + esc(tr('显示名称（可选）', 'Display name (optional)')) + '</span><input name="name" type="text" autocomplete="name" maxlength="120" data-focus-key="auth-name" value="' + esc(inputValue('name')) + '"></label>' +
          '<p class="ht-help">' + esc(tr('验证码已发送到此邮箱。', 'A verification code was sent to this email.')) + '</p>' : '') +
        '<div class="ht-form-actions"><button class="ht-button ht-primary" type="submit" data-auth-submit="' + (codeReady ? 'signIn' : 'sendCode') + '" data-focus-key="auth-submit" data-submit>' + esc(codeReady ? tr('验证并登录', 'Verify and sign in') : tr('发送验证码', 'Send code')) + '</button>' +
          (codeReady ? '<button class="ht-button ht-quiet" type="button" data-action="resend-code" data-focus-key="auth-resend">' + esc(tr('重新发送', 'Send again')) + '</button>' : '') +
        '</div>' +
      '</form></div>' : '<p class="ht-help">' + esc(tr('展开“连接设置”填写两项服务地址，然后保存。', 'Open Connection settings, enter both service addresses, and save.')) + '</p>') +
    '</section>';
  }
  function renderMain() {
    if (!model.status) return '<div class="ht-loading" role="status">' + esc(tr('正在检查团队服务…', 'Checking the team service…')) + '</div>';
    var main = '';
    if (!model.status.signedIn) {
      main = authMarkup();
    } else if (!model.state) {
      main = '<div class="ht-loading" role="status">' + esc(stateLoading ? tr('正在读取团队状态…', 'Loading team state…') : tr('团队状态尚未读取。', 'Team state has not loaded.')) +
        (!stateLoading ? '<button type="button" class="ht-button ht-quiet" data-action="retry-state" data-focus-key="retry-state">' + esc(tr('重试', 'Retry')) + '</button>' : '') + '</div>';
    } else {
      main = renderTeamApp();
    }
    return connectionMarkup() + main;
  }
  function renderTeamApp() {
    var teamList = teams();
    if (!selectedTeamId || !teamById(selectedTeamId)) selectedTeamId = teamList.length ? teamList[0].id : '';
    setDefaultRoom(selectedTeamId);
    if (!teamList.length) {
      return '<div class="ht-empty-start"><h2>' + esc(tr('还没有加入团队', 'No team yet')) + '</h2>' +
        '<p>' + esc(tr('创建一个团队会同时建立独立的团队总群。部门工作空间可以稍后添加。', 'Creating a team also creates its separate team-wide group. Department workspaces can be added later.')) + '</p>' +
        '<form class="ht-inline-form ht-create-team" data-form="create-team"><label class="ht-field"><span>' + esc(tr('团队名称', 'Team name')) + '</span><input name="name" required maxlength="120" autocomplete="organization" data-focus-key="create-team-name" value="' + esc(inputValue('createTeamName')) + '"></label><button class="ht-button ht-primary" type="submit" data-submit>' + esc(tr('创建团队', 'Create team')) + '</button></form>' +
        renderInviteAccept() + '</div>';
    }
    var team = selectedTeam();
    if (activePane === 'collection' && !canUseCompanyData(team)) activePane = 'team';
    var adminText = isAdmin(team) ? tr('管理员', 'Admin') : tr('成员', 'Member');
    return '<div class="ht-team-app" data-active-pane="' + esc(activePane) + '">' +
      '<div class="ht-team-toolbar"><label class="ht-team-picker"><span>' + esc(tr('当前团队', 'Current team')) + '</span><select data-change="team" data-focus-key="team-picker">' + teamList.map(function (item) { return '<option value="' + esc(item.id) + '"' + (item.id === selectedTeamId ? ' selected' : '') + '>' + esc(item.name) + '</option>'; }).join('') + '</select></label>' +
        '<span class="ht-role-label">' + esc(adminText) + '</span>' +
        '<details class="ht-new-team" data-detail-key="new-team"><summary>' + esc(tr('创建团队', 'Create team')) + '</summary><form class="ht-new-team-form" data-form="create-team"><label class="ht-field"><span>' + esc(tr('团队名称', 'Team name')) + '</span><input name="name" required maxlength="120" autocomplete="organization" data-focus-key="create-team-name" value="' + esc(inputValue('createTeamName')) + '"></label><button class="ht-button ht-primary" type="submit" data-submit>' + esc(tr('创建', 'Create')) + '</button></form></details>' +
      '</div>' +
      '<div class="ht-layout"><nav class="ht-nav" aria-label="' + esc(tr('团队页面', 'Team pages')) + '">' +
        paneButton('team', tr('团队与部门', 'Team and departments')) + paneButton('members', tr('成员与邀请', 'Members and invites')) + paneButton('chat', tr('群聊', 'Group chat')) +
        (canUseCompanyData(team) ? paneButton('collection', tr('团队资料', 'Team records')) : '') +
      '</nav><section class="ht-pane" aria-live="polite">' + renderPane(team) + '</section></div>' +
      '</div>';
  }
  function paneButton(pane, label) {
    return '<button type="button" class="ht-nav-button" data-pane="' + pane + '" aria-current="' + (activePane === pane ? 'page' : 'false') + '" data-focus-key="pane-' + pane + '">' + esc(label) + '</button>';
  }
  function renderPane(team) {
    if (activePane === 'members') return renderMembersPane(team);
    if (activePane === 'chat') return renderChatPane(team);
    if (activePane === 'collection') return '<div class="ht-pane-content"><div class="ht-company-data-mount" data-company-data-mount></div></div>';
    return renderTeamPane(team);
  }
  function renderTeamPane(team) {
    var deptList = teamDepartments(team.id);
    var roomList = teamRooms(team.id);
    var totalRoom = roomList.filter(function (room) { return !room.departmentId; })[0] || null;
    var canManage = isAdmin(team);
    var localSection = '<details class="ht-advanced" data-detail-key="local-bots"><summary>' + esc(tr('本机 Bot 绑定', 'Bind a local Bot')) + '</summary>' + renderLocalBots() + '</details>';
    var management = canManage ?
      '<section class="ht-section ht-suggest"><h3>' + esc(tr('按目标生成部门建议', 'Suggest departments from a goal')) + '</h3>' +
        '<p class="ht-help">' + esc(tr('提交给主脑的输入仅含目标、团队名称、工程和 BOT 名称；创建前由你确认。', 'The main Bot receives only the goal, team, project and Bot names; you review suggestions before creating them.')) + '</p>' +
        '<form class="ht-goal-form" data-form="recommend"><label class="ht-field"><span>' + esc(tr('团队当前目标', 'Current team goal')) + '</span><textarea name="goal" rows="2" maxlength="3000" required data-focus-key="team-goal" placeholder="' + esc(tr('例如：我们要共同完成什么工作？', 'For example, what work does this team need to complete?')) + '">' + esc(inputValue('recommendGoal')) + '</textarea></label><button class="ht-button" type="submit" data-submit>' + esc(tr('生成建议', 'Generate suggestions')) + '</button></form>' +
        (proposals.length ? '<p class="ht-help">' + esc(tr('审核建议及成员后按原方案创建；自定义名称或引用请使用手动创建。', 'Review the suggestion and members before applying it. Use manual creation for custom names or references.')) + '</p><div class="ht-proposals">' + proposals.map(renderProposal).join('') + '</div>' : '') +
      '</section>' +
      '<details class="ht-advanced" data-detail-key="manual-department"><summary>' + esc(tr('手动新建部门', 'Create a department manually')) + '</summary>' + renderManualDepartment(team) + '</details>' :
      '<p class="ht-help">' + esc(tr('部门工作空间由团队管理员创建和管理。', 'Department workspaces are created and managed by a team admin.')) + '</p>';
    return '<div class="ht-pane-content">' +
      '<div class="ht-pane-heading"><div><h2>' + esc(team.name) + '</h2><p>' + esc(tr('团队总群与部门工作空间分开管理。', 'The team group and department workspaces have separate membership.')) + '</p></div></div>' +
      '<section class="ht-section"><h3>' + esc(tr('团队总群', 'Team-wide group')) + '</h3>' +
        (totalRoom ? '<button class="ht-room-link" type="button" data-open-room="' + esc(totalRoom.id) + '" data-focus-key="team-room">' + esc(totalRoom.name) + '<span>' + esc(tr('全团队成员', 'All team members')) + '</span></button>' : '<p class="ht-muted">' + esc(tr('总群状态尚未返回；请刷新团队状态。', 'The team-wide group is missing from the returned state. Refresh the team state.')) + '</p>') +
      '</section>' +
      '<section class="ht-section"><div class="ht-section-head"><h3>' + esc(tr('部门工作空间', 'Department workspaces')) + '</h3><span class="ht-count">' + deptList.length + '</span></div>' +
        (deptList.length ? '<div class="ht-list">' + deptList.map(renderDepartmentRow).join('') + '</div>' : '<p class="ht-empty-line">' + esc(canManage ? tr('还没有部门工作空间。', 'No department workspaces yet.') : tr('目前没有可访问的部门工作空间。', 'No department workspaces are available to you yet.')) + '</p>') +
      '</section>' +
      management +
      localSection +
      '</div>';
  }
  function renderDepartmentRow(department) {
    var depMembers = members().filter(function (member) { return member.teamId === department.teamId && Array.isArray(member.departmentIds) && member.departmentIds.indexOf(department.id) >= 0; });
    var room = roomForDepartment(department.id);
    return '<article class="ht-list-row"><div class="ht-list-main"><h4>' + esc(department.name) + '</h4><p>' + esc(tr('项目', 'Projects')) + ' · ' + htmlRefs(department.projectRefs) + '</p><p>' + esc(tr('BOT', 'Bots')) + ' · ' + htmlRefs(department.botRefs) + '</p><p>' + esc(tr('成员', 'Members')) + ' · ' + (depMembers.length ? depMembers.map(function (member) { return esc(member.name); }).join('、') : esc(tr('暂无成员', 'No members'))) + '</p></div>' +
      '<div class="ht-list-end">' + (room ? '<button type="button" class="ht-button ht-quiet" data-open-room="' + esc(room.id) + '" data-focus-key="dept-room-' + esc(department.id) + '">' + esc(tr('打开部门群', 'Open department group')) + '</button>' : '<span class="ht-muted">' + esc(tr('未创建部门群', 'No department group')) + '</span>') + '</div></article>';
  }
  function renderProposal(proposal, index) {
    var roster = members().filter(function (member) { return member.teamId === selectedTeamId; });
    var owner = ownTeamMembership();
    var edits = proposalDrafts[index] || {};
    var chosenMembers = Array.isArray(edits.memberIds) ? edits.memberIds : [];
    return '<article class="ht-proposal"><div class="ht-proposal-copy"><h4>' + esc(value(proposal.name)) + '</h4>' +
      '<p>' + esc(value(proposal.reason, tr('建议依据尚未提供。', 'No reason was returned.'))) + '</p>' +
      '<div class="ht-ref-line"><strong>' + esc(tr('项目', 'Projects')) + '</strong><span>' + htmlRefs(proposal.projectRefs) + '</span></div>' +
      '<div class="ht-ref-line"><strong>' + esc(tr('BOT', 'Bots')) + '</strong><span>' + htmlRefs(proposal.botRefs) + '</span></div>' +
      '</div><fieldset class="ht-member-choice"><legend>' + esc(tr('部门成员', 'Department members')) + '</legend>' + roster.map(function (member) {
        var current = owner && member.id === owner.id;
        return '<label class="ht-check"><input type="checkbox" name="proposalMember" value="' + esc(member.id) + '" data-proposal-members="' + index + '"' + (current || chosenMembers.indexOf(member.id) >= 0 ? ' checked' : '') + (current ? ' disabled' : '') + '><span>' + esc(member.name) + (current ? ' · ' + esc(tr('你', 'you')) : '') + '</span></label>';
      }).join('') +
      '<button type="button" class="ht-button ht-primary" data-apply-proposal="' + index + '" data-focus-key="apply-proposal-' + index + '">' + esc(tr('创建此工作空间', 'Create this workspace')) + '</button></fieldset></article>';
  }
  function renderManualDepartment(team) {
    var roster = members().filter(function (member) { return member.teamId === team.id; });
    var owner = myMember(team.id);
    var chosenMembers = Array.isArray(draft.departmentMembers) ? draft.departmentMembers : [];
    return '<form class="ht-manual-form" data-form="create-department">' +
      '<label class="ht-field"><span>' + esc(tr('部门名称', 'Department name')) + '</span><input name="name" required maxlength="120" data-focus-key="department-name" value="' + esc(inputValue('departmentName')) + '"></label>' +
      '<fieldset class="ht-member-choice"><legend>' + esc(tr('部门成员', 'Department members')) + '</legend>' + roster.map(function (member) {
        var current = owner && member.id === owner.id;
        return '<label class="ht-check"><input type="checkbox" name="memberIds" value="' + esc(member.id) + '"' + (current || chosenMembers.indexOf(member.id) >= 0 ? ' checked' : '') + (current ? ' disabled' : '') + '><span>' + esc(member.name) + (current ? ' · ' + esc(tr('你', 'you')) : '') + '</span></label>';
      }).join('') + '</fieldset>' +
      renderCatalogControl() +
      renderCatalogPicker('project', catalogProjects, Array.isArray(draft.departmentProjectIds) ? draft.departmentProjectIds : []) +
      renderCatalogPicker('bot', catalogBots, Array.isArray(draft.departmentBotIds) ? draft.departmentBotIds : []) +
      '<label class="ht-check ht-create-room"><input name="createGroup" type="checkbox" value="true"' + (draft.createGroup ? ' checked' : '') + '><span>' + esc(tr('同时创建部门群聊（可选）', 'Create a department group (optional)')) + '</span></label>' +
      '<button class="ht-button ht-primary" type="submit" data-submit>' + esc(tr('创建部门', 'Create department')) + '</button>' +
    '</form>';
  }
  function renderCatalogPicker(kind, rows, selectedIds) {
    var project = kind === 'project';
    var field = project ? 'projectRefIds' : 'botRefIds';
    var title = project ? tr('关联本机工程（可选）', 'Link local projects (optional)') : tr('关联 BOT（可选）', 'Link Bots (optional)');
    var empty = project ? tr('目前没有可关联的工程。请先在 OpenBot 主界面创建工程，再重新读取。', 'No projects are available. Create a project in the OpenBot workspace, then reload this list.') : tr('目前没有可关联的 BOT。请先在 OpenBot 中创建或配置 BOT，再重新读取。', 'No Bots are available. Create or configure a Bot in OpenBot, then reload this list.');
    var choices = !catalogLoaded ? '<p class="ht-muted">' + esc(tr('读取名称列表后即可选择。', 'Load the names to choose from this list.')) + '</p>' : rows.length ? '<div class="ht-catalog-items">' + rows.map(function (row) {
      return '<label class="ht-check"><input type="checkbox" name="' + field + '" value="' + esc(row.id) + '" data-catalog-ref="' + kind + '"' + (selectedIds.indexOf(row.id) >= 0 ? ' checked' : '') + '><span>' + esc(row.name) + '</span></label>';
    }).join('') + '</div>' : '<p class="ht-muted">' + esc(empty) + '</p>';
    return '<fieldset class="ht-member-choice ht-catalog-choice"><legend>' + esc(title) + '</legend>' + choices + '</fieldset>';
  }
  function renderCatalogControl() {
    return '<div class="ht-catalog-control"><p class="ht-help">' + esc(tr('按需读取现有工程与 BOT 名称用于关联。', 'Load existing project and Bot names on demand for linking.')) + '</p>' +
      (catalogError ? '<p class="ht-error-copy">' + esc(catalogError) + '</p>' : catalogLoading ? '<p class="ht-muted" role="status">' + esc(tr('正在读取名称列表…', 'Loading names…')) + '</p>' : '') +
      '<button type="button" class="ht-button ht-quiet" data-action="load-catalog" data-focus-key="load-catalog"' + (catalogLoading ? ' disabled' : '') + '>' + esc(catalogLoaded ? tr('重新读取本机工程与 BOT', 'Reload local projects and Bots') : tr('读取本机工程与 BOT', 'Load local projects and Bots')) + '</button></div>';
  }
  function selectedCatalogRefs(rows, selectedIds) {
    var refs = [];
    for (var index = 0; index < selectedIds.length; index++) {
      var row = rows.filter(function (item) { return item.id === selectedIds[index]; })[0];
      if (!row) return null;
      refs.push({ id: row.id, name: row.name });
    }
    return refs;
  }
  function renderLocalBots() {
    if (!localBotsLoaded && !localBotsError) {
      return '<div class="ht-local-bots"><p class="ht-help">' + esc(tr('按需读取当前设备上的 Bot 列表。', 'Load Bots from this device when needed.')) + '</p><button type="button" class="ht-button ht-quiet" data-action="load-local-bots" data-focus-key="local-bot-load">' + esc(tr('读取列表', 'Load list')) + '</button></div>';
    }
    if (localBotsError) return '<div class="ht-local-bots"><p class="ht-error-copy">' + esc(localBotsError) + '</p><button type="button" class="ht-button ht-quiet" data-action="load-local-bots" data-focus-key="local-bot-retry">' + esc(tr('重试', 'Retry')) + '</button></div>';
    if (!localBotList.length) return '<p class="ht-help">' + esc(tr('当前设备没有可绑定的本机 Bot。', 'No local Bot is available on this device.')) + '</p>';
    return '<div class="ht-local-bots"><p class="ht-help">' + esc(tr('绑定只作用于你自己的成员身份，不会自动共享 Bot 凭据或私人记忆。', 'Binding applies to your own membership. It does not share Bot credentials or private memory.')) + '</p>' +
      '<label class="ht-field"><span>' + esc(tr('本机 Bot', 'Local Bot')) + '</span><select data-change="local-bot" data-focus-key="local-bot-select"><option value="">' + esc(tr('选择 Bot', 'Choose a Bot')) + '</option>' + localBotList.map(function (bot) { return '<option value="' + esc(bot.id) + '"' + (bot.id === model.localBoundBotId ? ' selected' : '') + '>' + esc(bot.name) + '</option>'; }).join('') + '</select></label>' +
      '<button type="button" class="ht-button ht-quiet" data-action="bind-local-bot" data-focus-key="bind-local-bot">' + esc(tr('绑定到本人', 'Bind to me')) + '</button></div>';
  }
  function renderInviteAccept() {
    var preview = invitePreview;
    return '<section class="ht-section ht-invite-accept"><h3>' + esc(tr('使用邀请码加入团队', 'Join a team with an invite code')) + '</h3>' +
      '<form class="ht-invite-form" data-form="preview-invite"><label class="ht-field"><span>' + esc(tr('邀请码', 'Invite code')) + '</span><input name="code" required maxlength="200" autocomplete="off" data-focus-key="invite-code" value="' + esc(inputValue('inviteCode')) + '"></label><button class="ht-button" type="submit" data-submit>' + esc(tr('预览邀请', 'Preview invite')) + '</button></form>' +
      (preview ? '<div class="ht-invite-preview"><h4>' + esc(preview.teamName) + '</h4><p>' + esc(tr('邀请人', 'Invited by')) + ' · ' + esc(preview.inviterName) + '</p><p>' + esc(tr('获得团队总群权限，并加入以下部门：', 'You will get access to the team group and these departments:')) + ' ' + esc((preview.departments || []).map(function (department) { return department.name; }).join('、') || tr('无额外部门', 'No additional departments')) + '</p>' + (preview.expiresAt ? '<p class="ht-muted">' + esc(tr('有效期至', 'Expires')) + ' · ' + esc(formatDate(preview.expiresAt)) + '</p>' : '') + '<button type="button" class="ht-button ht-primary" data-action="accept-invite" data-focus-key="accept-invite">' + esc(tr('接受邀请', 'Accept invite')) + '</button></div>' : '') +
      '</section>';
  }
  function renderMembersPane(team) {
    var roster = members().filter(function (member) { return member.teamId === team.id; });
    var admin = isAdmin(team);
    var current = account();
    var teamTransfers = transfers().filter(function (transfer) { return transfer.teamId === team.id; });
    return '<div class="ht-pane-content"><div class="ht-pane-heading"><div><h2>' + esc(tr('成员与邀请', 'Members and invites')) + '</h2><p>' + esc(tr('团队成员资格与部门成员资格分开记录。', 'Team and department membership are managed separately.')) + '</p></div></div>' +
      '<section class="ht-section"><div class="ht-section-head"><h3>' + esc(tr('团队成员', 'Team members')) + '</h3><span class="ht-count">' + roster.length + '</span></div>' +
        (roster.length ? '<div class="ht-list">' + roster.map(function (member) {
          var self = current && member.accountId === current.id;
          var role = member.role === 'admin' ? tr('管理员', 'Admin') : tr('成员', 'Member');
          return '<article class="ht-list-row"><div class="ht-list-main"><h4>' + esc(member.name) + (self ? ' <span class="ht-muted">(' + esc(tr('你', 'you')) + ')</span>' : '') + '</h4><p>' + esc(role) + ' · ' + esc(relationNames(member)) + '</p></div><div class="ht-list-end">' + (admin && !self ? '<button type="button" class="ht-button ht-danger" data-remove-member="' + esc(member.id) + '" data-focus-key="remove-member-' + esc(member.id) + '">' + esc(tr('移除', 'Remove')) + '</button>' : '') + '</div></article>';
        }).join('') + '</div>' : '<p class="ht-empty-line">' + esc(tr('没有可显示的成员。', 'No members to show.')) + '</p>') +
      '</section>' +
      (admin ? '<section class="ht-section"><h3>' + esc(tr('邀请成员', 'Invite members')) + '</h3>' +
        '<p class="ht-help">' + esc(tr('持码者先验证自己的邮箱，再预览并接受邀请。邀请码会授予团队总群和下方所选部门权限。', 'The recipient verifies their own email, then previews and accepts the invite. The code grants access to the team group and the selected departments.')) + '</p>' +
        '<form class="ht-invite-form" data-form="create-invite"><fieldset class="ht-member-choice"><legend>' + esc(tr('允许加入的部门', 'Departments to include')) + '</legend>' + teamDepartments(team.id).map(function (department) { return '<label class="ht-check"><input type="checkbox" name="departmentIds" value="' + esc(department.id) + '"' + (Array.isArray(draft.inviteDepartments) && draft.inviteDepartments.indexOf(department.id) >= 0 ? ' checked' : '') + '><span>' + esc(department.name) + '</span></label>'; }).join('') + (teamDepartments(team.id).length ? '' : '<p class="ht-muted">' + esc(tr('目前没有部门。邀请仍可加入团队总群。', 'There are no departments yet. The invite still grants access to the team group.')) + '</p>') + '</fieldset><button class="ht-button ht-primary" type="submit" data-submit>' + esc(tr('生成邀请码', 'Create invite code')) + '</button></form>' +
        (createdInvite && createdInvite.teamId === team.id ? '<div class="ht-created-code"><label class="ht-field"><span>' + esc(tr('一次性邀请码', 'Invite code')) + '</span><input readonly value="' + esc(createdInvite.code) + '" data-focus-key="created-invite-code"></label><p>' + esc(tr('有效期至', 'Expires')) + ' · ' + esc(formatDate(createdInvite.expiresAt)) + '</p></div>' : '') +
      '</section>' : '') +
      (admin ? renderTransferAdmin(team, teamTransfers, roster) : renderIncomingTransfers(team, teamTransfers)) +
      renderInviteAccept() +
    '</div>';
  }
  function renderTransferAdmin(team, teamTransfers, roster) {
    var current = account();
    var pending = teamTransfers.filter(function (transfer) { return transfer.status === 'pending'; });
    var targets = roster.filter(function (member) { return !current || member.accountId !== current.id; });
    return '<section class="ht-section"><h3>' + esc(tr('管理员转让', 'Transfer admin')) + '</h3>' +
      '<p class="ht-help">' + esc(tr('发起后仍由你管理团队，目标接受后才生效。', 'You remain admin until the target accepts the transfer.')) + '</p>' +
      (targets.length ? '<form class="ht-transfer-form" data-form="transfer-admin"><label class="ht-field"><span>' + esc(tr('转让给', 'Transfer to')) + '</span><select name="targetMemberId" required data-focus-key="transfer-target"><option value="">' + esc(tr('选择当前成员', 'Choose a current member')) + '</option>' + targets.map(function (member) { return '<option value="' + esc(member.id) + '"' + (draft.transferTarget === member.id ? ' selected' : '') + '>' + esc(member.name) + '</option>'; }).join('') + '</select></label><button class="ht-button" type="submit" data-submit>' + esc(tr('发起转让', 'Request transfer')) + '</button></form>' : '<p class="ht-muted">' + esc(tr('需要另一位有效成员才能转让管理员。', 'Another active member is required before you can transfer admin.')) + '</p>') +
      renderTransferRows(team, pending) +
      '</section>';
  }
  function renderIncomingTransfers(team, teamTransfers) {
    var current = account();
    var incoming = teamTransfers.filter(function (transfer) { return transfer.targetAccountId === (current && current.id) && transfer.status === 'pending'; });
    return '<section class="ht-section"><h3>' + esc(tr('管理员转让', 'Admin transfer')) + '</h3>' + (incoming.length ? renderTransferRows(team, incoming) : '<p class="ht-muted">' + esc(tr('目前没有待接受的转让。', 'No transfer is waiting for your acceptance.')) + '</p>') + '</section>';
  }
  function renderTransferRows(team, list) {
    var current = account();
    if (!list.length) return '<p class="ht-muted">' + esc(tr('目前没有待处理的转让。', 'No pending transfer.')) + '</p>';
    return '<div class="ht-transfer-list">' + list.map(function (transfer) {
      var targetName = (members().filter(function (member) { return member.teamId === team.id && member.accountId === transfer.targetAccountId; })[0] || {}).name || tr('成员', 'Member');
      var sender = (members().filter(function (member) { return member.teamId === team.id && member.accountId === transfer.createdBy; })[0] || {}).name || tr('管理员', 'Admin');
      var isTarget = current && transfer.targetAccountId === current.id;
      var isInitiator = current && transfer.createdBy === current.id && team.adminId === current.id;
      return '<article class="ht-list-row"><div class="ht-list-main"><h4>' + esc(isTarget ? tr('你收到管理员转让', 'Admin transfer for you') : sender + ' → ' + targetName) + '</h4><p>' + esc(tr('状态', 'Status')) + ' · ' + esc(value(transfer.status)) + (transfer.expiresAt ? ' · ' + esc(formatDate(transfer.expiresAt)) : '') + '</p></div><div class="ht-list-end">' +
        (isTarget ? '<button type="button" class="ht-button ht-primary" data-accept-transfer="' + esc(transfer.id) + '" data-focus-key="accept-transfer-' + esc(transfer.id) + '">' + esc(tr('接受转让', 'Accept transfer')) + '</button>' : '') +
        (isTarget || isInitiator ? '<button type="button" class="ht-button ht-quiet" data-cancel-transfer="' + esc(transfer.id) + '" data-focus-key="cancel-transfer-' + esc(transfer.id) + '">' + esc(tr('取消', 'Cancel')) + '</button>' : '') +
        '</div></article>';
    }).join('') + '</div>';
  }
  function actorLabel(message) {
    if (message.actorType === 'ai_delegate') return tr('AI代班', 'AI delegate');
    if (message.actorType === 'workspace_bot') return tr('工作空间 BOT', 'Workspace Bot');
    if (message.actorType === 'human') return tr('真人', 'Human');
    return tr('来源未识别', 'Unknown source');
  }
  function runStatusLabel(status) {
    if (status === 'running') return tr('运行中', 'Running');
    if (status === 'done') return tr('已完成', 'Done');
    if (status === 'cancelled') return tr('已取消', 'Cancelled');
    if (status === 'failed' || status === 'executor_unavailable' || status === 'grant_unavailable' || status === 'grant_revoked' || status === 'busy' || status === 'invalid') return tr('失败', 'Failed');
    return tr('状态未知', 'Unknown status');
  }
  function presenceLabel(member) {
    var presence = member.presence === 'online' ? tr('真人在线', 'Human online') : member.presence === 'offline' ? tr('真人离线', 'Human offline') : tr('在线状态未知', 'Presence unknown');
    var mode = member.mode || {};
    if (mode.enabled && mode.available) return presence + ' · ' + tr('AI代班已授权，可执行', 'AI delegate authorized and available');
    if (mode.enabled) return presence + ' · ' + tr('AI代班已授权，等待设备', 'AI delegate authorized, waiting for a device');
    return presence + ' · ' + tr('AI代班关闭', 'AI delegate off');
  }
  function compactPresenceLabel(member) {
    var presence = member.presence === 'online' ? tr('真人在线', 'Human online') : member.presence === 'offline' ? tr('真人离线', 'Human offline') : tr('真人状态未知', 'Human presence unknown');
    var mode = member.mode || {};
    var delegate = mode.enabled ? (mode.available ? tr('AI代班可用', 'AI delegate available') : tr('AI代班等待设备', 'AI delegate waiting')) : tr('AI代班关闭', 'AI delegate off');
    return value(member.name) + ' · ' + presence + ' · ' + delegate;
  }
  function currentRoomMember() {
    var current = account();
    var list = model.messages && messagesRoomId === selectedRoomId && Array.isArray(model.messages.members) ? model.messages.members : [];
    return current ? list.filter(function (member) { return member.accountId === current.id; })[0] || null : null;
  }
  function renderChatPane(team) {
    var roomList = teamRooms(team.id);
    var activeRoom = selectedRoom();
    if (!activeRoom || activeRoom.teamId !== team.id) activeRoom = roomList[0] || null;
    if (activeRoom && activeRoom.id !== selectedRoomId) selectedRoomId = activeRoom.id;
    var currentRoom = selectedRoomId && activeRoom && activeRoom.id === selectedRoomId ? activeRoom : null;
    var messageModel = model.messages && messagesRoomId === selectedRoomId ? model.messages : null;
    var myRoomMember = currentRoomMember();
    var myMode = messageModel && messageModel.mode ? messageModel.mode : (myRoomMember && myRoomMember.mode) || { enabled: false, available: false };
    var authorized = messageModel && Array.isArray(messageModel.members) ? messageModel.members.filter(function (member) { return member.mode && member.mode.enabled && member.botId; }) : [];
    var selectedTarget = authorized.filter(function (member) { return member.id === mentionMemberId && member.mode.available; })[0] || null;
    var ownMemberId = ownTeamMembership() && ownTeamMembership().id;
    var currentList = messageModel && Array.isArray(messageModel.members) ? messageModel.members : [];
    var timeline = messageModel && Array.isArray(messageModel.messages) ? messageModel.messages : [];
    var runs = messageModel && Array.isArray(messageModel.runs) ? messageModel.runs : [];
    var statuses = currentList.length ? '<details class="ht-room-members-disclosure" data-detail-key="room-members" aria-label="' + esc(tr('群成员状态', 'Group member status')) + '"><summary>' + esc(currentList.map(compactPresenceLabel).join(' / ')) + '</summary><div class="ht-room-members">' + currentList.map(function (member) {
      var canDisable = isAdmin(team) && member.id !== ownMemberId && member.mode && member.mode.enabled;
      return '<div class="ht-room-member"><div><strong>' + esc(member.name) + '</strong><span>' + esc(presenceLabel(member)) + '</span></div>' + (canDisable ? '<button type="button" class="ht-button ht-quiet" data-disable-takeover="' + esc(member.id) + '" data-focus-key="disable-takeover-' + esc(member.id) + '">' + esc(tr('关闭其代班', 'Disable delegate')) + '</button>' : '') + '</div>';
    }).join('') + '</div></details>' : '<p class="ht-muted">' + esc(tr('读取群成员状态中…', 'Loading group member status…')) + '</p>';
    var controls = myRoomMember ? '<div class="ht-takeover"><div><strong>' + esc(tr('本人 AI 代班', 'My AI delegate')) + '</strong><span>' + esc(myMode.enabled ? (myMode.available ? tr('已授权，可用', 'Authorized and available') : tr('已授权，等待设备', 'Authorized, waiting for a device')) : tr('已关闭', 'Off')) + '</span></div><button type="button" class="ht-button ' + (myMode.enabled ? 'ht-quiet' : '') + '" data-toggle-takeover="' + (!myMode.enabled) + '" data-focus-key="toggle-takeover">' + esc(myMode.enabled ? tr('关闭代班', 'Turn off delegate') : tr('授权本群代班', 'Authorize for this group')) + '</button></div>' : '<p class="ht-muted">' + esc(tr('当前账号不在此群的成员范围内。', 'Your account is not a member of this group.')) + '</p>';
    var messages = timeline.length ? timeline.map(function (message) {
      return '<article class="ht-message"><div class="ht-message-meta"><strong>' + esc(message.actorName || tr('未知成员', 'Unknown member')) + '</strong><span>' + esc(actorLabel(message)) + '</span><time>' + esc(formatTime(message.ts)) + '</time></div><p>' + esc(message.text) + '</p></article>';
    }).join('') : '<p class="ht-chat-empty">' + esc(messageLoading ? tr('正在读取群聊…', 'Loading messages…') : tr('还没有群消息。真人消息不会触发模型。', 'No group messages yet. Human messages do not start a model.')) + '</p>';
    var runLines = runs.length ? '<div class="ht-runs"><strong>' + esc(tr('代班任务', 'Delegate runs')) + '</strong>' + runs.map(function (run) { return '<p>' + esc(runStatusLabel(run.status)) + '</p>'; }).join('') + '</div>' : '';
    return '<div class="ht-chat-layout"><nav class="ht-room-list" aria-label="' + esc(tr('群聊列表', 'Group list')) + '"><h3>' + esc(tr('群聊', 'Groups')) + '</h3>' + (roomList.length ? roomList.map(function (room) {
      return '<button type="button" data-room="' + esc(room.id) + '" aria-current="' + (room.id === selectedRoomId ? 'true' : 'false') + '" data-focus-key="room-' + esc(room.id) + '"><strong>' + esc(room.name) + '</strong><span>' + esc(room.departmentId ? tr('部门群', 'Department group') : tr('团队总群', 'Team-wide group')) + '</span></button>';
    }).join('') : '<p class="ht-muted">' + esc(tr('没有可访问的群聊。', 'No accessible groups.')) + '</p>') + '</nav>' +
      '<section class="ht-chat-view">' + (currentRoom ? '<header class="ht-chat-header"><div><h2>' + esc(currentRoom.name) + '</h2><p>' + esc(currentRoom.departmentId ? tr('仅限部门成员', 'Department members only') : tr('团队成员', 'Team members')) + '</p></div></header>' + statuses + controls +
        '<div class="ht-messages" role="log" aria-label="' + esc(tr('群聊消息', 'Group messages')) + '" aria-live="polite">' + messages + '</div>' + runLines +
        '<form class="ht-composer" data-form="send-message"><label class="ht-field"><span>' + esc(tr('群消息', 'Group message')) + '</span><textarea name="text" rows="2" maxlength="32000" data-focus-key="group-message" placeholder="' + esc(tr('在群里说点什么…', 'Message this group…')) + '">' + esc(inputValue('message-' + currentRoom.id)) + '</textarea></label>' +
          '<div class="ht-composer-actions"><label class="ht-mention"><span>' + esc(tr('明确 @AI 代班', 'Explicitly @ an AI delegate')) + '</span><select name="targetMemberId" data-change="mention" data-focus-key="mention-target"><option value="">' + esc(tr('不 @ 成员', 'No mention')) + '</option>' + authorized.map(function (member) { return '<option value="' + esc(member.id) + '"' + (member.id === mentionMemberId ? ' selected' : '') + (member.mode.available ? '' : ' disabled') + '>' + esc(member.name + (member.mode.available ? '' : ' · ' + tr('等待设备', 'waiting for device'))) + '</option>'; }).join('') + '</select></label>' +
            '<button class="ht-button ht-primary" type="submit" data-submit>' + esc(myMode.enabled ? tr('接回并发送', 'Take back and send') : selectedTarget ? tr('发送并 @ 代班', 'Send and @ delegate') : tr('发送', 'Send')) + '</button></div>' +
          '<p class="ht-help">' + esc(myMode.enabled ? tr('发送时会先关闭你在本群的代班，再保存真人消息。', 'Sending first turns off your delegate in this group, then saves your human message.') : tr('只有已授权且设备可用的成员可以被明确 @。', 'Only an authorized member with an available device can be explicitly @ mentioned.')) + '</p>' +
        '</form>' : '<div class="ht-chat-empty"><p>' + esc(tr('请选择一个群聊。', 'Choose a group.')) + '</p></div>') +
      '</section></div>';
  }
  function render() {
    if (!open || !dom.content) return;
    var focus = captureFocus();
    var mainScroll = activePane === 'chat' ? 0 : dom.content.scrollTop;
    var messagesNode = dom.content.querySelector('.ht-messages');
    var messagesScroll = messagesNode ? messagesNode.scrollTop : 0;
    var nearBottom = messagesNode ? messagesNode.scrollHeight - messagesNode.clientHeight - messagesNode.scrollTop < 48 : true;
    var detailsState = Object.create(null);
    Array.prototype.forEach.call(dom.content.querySelectorAll('details[data-detail-key]'), function (details) {
      detailsState[details.dataset.detailKey] = details.open;
    });
    dom.content.innerHTML = renderMain();
    dom.content.dataset.pane = activePane;
    if (root.OpenBotCompanyData && typeof root.OpenBotCompanyData.mount === 'function') {
      var companyDataMount = dom.content.querySelector('[data-company-data-mount]');
      root.OpenBotCompanyData.mount(companyDataMount, companyDataMount ? companyDataContext() : null);
    }
    Array.prototype.forEach.call(dom.content.querySelectorAll('details[data-detail-key]'), function (details) {
      if (Object.prototype.hasOwnProperty.call(detailsState, details.dataset.detailKey)) details.open = detailsState[details.dataset.detailKey];
    });
    if (statusMessage) setStatus(statusMessage, statusTone);
    updateHeader();
    restoreFocus(focus);
    Array.prototype.forEach.call(dom.content.querySelectorAll('[data-submit]'), function (button) { button.disabled = actionBusy; });
    if (activePane === 'chat') dom.content.scrollTop = 0;
    else if (dom.content.scrollHeight >= mainScroll) dom.content.scrollTop = mainScroll;
    var nextMessages = dom.content.querySelector('.ht-messages');
    if (nextMessages && nearBottom) nextMessages.scrollTop = nextMessages.scrollHeight;
    else if (nextMessages) nextMessages.scrollTop = messagesScroll;
    if (dom.content) dom.content.setAttribute('aria-busy', String(actionBusy || stateLoading || messageLoading));
  }
  function ensureDialog() {
    if (dom.overlay) return;
    var overlay = root.document.createElement('div');
    overlay.id = 'human-team-dialog';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = '<section class="ht-window" role="dialog" aria-modal="true" aria-labelledby="ht-title" aria-describedby="ht-subtitle" tabindex="-1">' +
      '<header class="ht-header"><div class="ht-heading"><h1 id="ht-title">真人团队</h1><p id="ht-subtitle">团队、部门工作空间与群聊</p></div><div class="ht-header-actions"><span class="ht-account" hidden></span><button type="button" class="ht-button ht-sign-out" hidden>退出登录</button><button type="button" class="ht-close" aria-label="关闭真人团队" title="关闭">×</button></div></header>' +
      '<div class="ht-status" role="status" aria-live="polite" hidden></div><main class="ht-content"></main></section>';
    root.document.body.appendChild(overlay);
    dom.overlay = overlay;
    dom.dialog = overlay.querySelector('.ht-window');
    dom.content = overlay.querySelector('.ht-content');
    dom.status = overlay.querySelector('.ht-status');
    dom.account = overlay.querySelector('.ht-account');
    dom.signOut = overlay.querySelector('.ht-sign-out');
    dom.close = overlay.querySelector('.ht-close');
    dom.dialog.querySelector('#ht-title').textContent = tr('真人团队', 'Human team');
    dom.dialog.querySelector('#ht-subtitle').textContent = tr('团队、部门工作空间与群聊', 'Teams, department workspaces and groups');
    dom.close.setAttribute('aria-label', tr('关闭真人团队', 'Close human team'));
    dom.close.title = tr('关闭', 'Close');
    dom.signOut.textContent = tr('退出登录', 'Sign out');
    dom.close.addEventListener('click', closeDialog);
    dom.signOut.addEventListener('click', signOut);
    overlay.addEventListener('click', function (event) { if (event.target === overlay) closeDialog(); });
    dom.content.addEventListener('click', handleClick);
    dom.content.addEventListener('change', handleChange);
    dom.content.addEventListener('input', handleInput);
    dom.content.addEventListener('submit', handleSubmit);
    dom.content.addEventListener('compositionstart', function () { composing = true; });
    dom.content.addEventListener('compositionend', function () { composing = false; });
    root.document.addEventListener('keydown', handleKeydown, true);
    dom.content.addEventListener('toggle', function (event) {
      if (event.target && event.target.matches('[data-connection-details]')) connectionOpen = event.target.open;
    }, true);
  }
  function refreshStatus(ticket) {
    var request = ++statusEpoch;
    return call('status').then(function (status) {
      if (!live(ticket) || request !== statusEpoch) return status;
      var previousStatus = JSON.stringify(model.status);
      var wasSignedIn = !!(model.status && model.status.signedIn);
      model.status = status;
      syncSSOProviders(ticket, status);
      if (!status.signedIn) {
        model.state = null;
        model.messages = null;
        messagesRoomId = '';
      }
      updateHeader();
      if ((!status.signedIn && wasSignedIn !== !!status.signedIn) || (model.state && previousStatus !== JSON.stringify(status))) render();
      return status;
    });
  }
  function refreshState(ticket, options) {
    var request = ++stateEpoch;
    options = options || {};
    if (!model.status || !model.status.signedIn) return Promise.resolve(null);
    stateLoading = true;
    if (!model.state) render();
    if (dom.content) dom.content.setAttribute('aria-busy', 'true');
    return call('state').then(function (next) {
      if (!live(ticket) || request !== stateEpoch) return next;
      var before = JSON.stringify(model.state);
      model.state = next;
      if (!teams().some(function (team) { return team.id === selectedTeamId; })) selectedTeamId = teams()[0] ? teams()[0].id : '';
      setDefaultRoom(selectedTeamId);
      updateHeader();
      stateLoading = false;
      if (before !== JSON.stringify(next) || options.force) render();
      return next;
    }).catch(function (error) {
      if (live(ticket) && request === stateEpoch) {
        stateLoading = false;
        setStatus(tr('无法读取团队状态：', 'Could not load team state: ') + safeError(error), 'error');
        render();
      }
      throw error;
    }).finally(function () { if (live(ticket) && request === stateEpoch && dom.content) dom.content.setAttribute('aria-busy', String(actionBusy || stateLoading || messageLoading)); });
  }
  function refreshMessages(roomId, ticket, options) {
    var room = roomId || selectedRoomId;
    if (!room || !model.status || !model.status.signedIn || !open || activePane !== 'chat') return Promise.resolve(null);
    var request = ++messageEpoch;
    options = options || {};
    messageLoading = true;
    if (dom.content) dom.content.setAttribute('aria-busy', 'true');
    return call('messages', { roomId: room }).then(function (next) {
      if (!live(ticket) || request !== messageEpoch || selectedRoomId !== room) return next;
      var before = messagesRoomId === room ? JSON.stringify(model.messages) : '';
      model.messages = next;
      messagesRoomId = room;
      messageLoading = false;
      if (before !== JSON.stringify(next) || options.force) render();
      return next;
    }).catch(function (error) {
      if (live(ticket) && request === messageEpoch && selectedRoomId === room) {
        messageLoading = false;
        setStatus(tr('无法读取群聊：', 'Could not load group messages: ') + safeError(error), 'error');
        render();
      }
      throw error;
    }).finally(function () { if (live(ticket) && request === messageEpoch && dom.content) dom.content.setAttribute('aria-busy', String(actionBusy || stateLoading || messageLoading)); });
  }
  function refreshAll(ticket, force) {
    return refreshStatus(ticket).then(function (status) {
      if (!live(ticket)) return status;
      if (!status.signedIn) { render(); return status; }
      return refreshState(ticket, { force: force }).then(function () {
        if (activePane === 'chat' && selectedRoomId) return refreshMessages(selectedRoomId, ticket, { force: force });
        return null;
      });
    }).catch(function (error) {
      if (live(ticket)) {
        setStatus(tr('团队服务不可用：', 'Team service unavailable: ') + safeError(error), 'error');
        render();
      }
      return null;
    });
  }
  function poll() {
    if (!open || root.document.hidden || actionBusy) return;
    var ticket = lifeEpoch;
    refreshAll(ticket, false);
  }
  function loadLocalBots() {
    var ticket = lifeEpoch;
    localBotsError = '';
    render();
    call('localBots').then(function (response) {
      if (!live(ticket)) return;
      localBotList = Array.isArray(response.bots) ? response.bots : [];
      model.localBoundBotId = response.boundBotId || '';
      localBotsLoaded = true;
      localBotsError = '';
      render();
    }).catch(function (error) {
      if (!live(ticket)) return;
      localBotsError = safeError(error);
      render();
    });
  }
  function loadCatalog() {
    if (!open || catalogLoading) return Promise.resolve(null);
    var ticket = lifeEpoch;
    var request = ++catalogEpoch;
    catalogLoading = true;
    catalogError = '';
    render();
    return call('catalog').then(function (response) {
      if (!live(ticket) || request !== catalogEpoch) return response;
      catalogProjects = Array.isArray(response.projects) ? response.projects.filter(function (item) { return item && typeof item.id === 'string' && typeof item.name === 'string' && item.name.trim(); }) : [];
      catalogBots = Array.isArray(response.bots) ? response.bots.filter(function (item) { return item && typeof item.id === 'string' && typeof item.name === 'string' && item.name.trim(); }) : [];
      catalogLoaded = true;
      catalogError = '';
      setStatus(tr('本机名称列表已更新。', 'Local project and Bot names were refreshed.'), 'ok');
      return response;
    }).catch(function (error) {
      if (live(ticket) && request === catalogEpoch) {
        catalogError = safeError(error);
        setStatus(catalogError, 'error');
      }
      return null;
    }).finally(function () {
      if (request === catalogEpoch) {
        catalogLoading = false;
        if (live(ticket)) render();
      }
    });
  }
  function mutate(action, payload, success, after) {
    if (actionBusy) return Promise.resolve(null);
    var ticket = lifeEpoch;
    setBusy(true);
    return call(action, payload).then(function (response) {
      if (!live(ticket)) return response;
      if (typeof after === 'function') after(response);
      if (success) setStatus(success, 'ok');
      return refreshState(ticket, { force: true }).then(function () {
        if (activePane === 'chat' && selectedRoomId) return refreshMessages(selectedRoomId, ticket, { force: true }).then(function () { return response; });
        return response;
      });
    }).catch(function (error) {
      if (live(ticket)) {
        setStatus(safeError(error), 'error');
        if (typeof after === 'function' && after.onError) after.onError(error);
        render();
      }
      return null;
    }).finally(function () { if (live(ticket)) setBusy(false); });
  }
  function sendCode() {
    closeConnectionSettings();
    var email = inputValue('email').trim();
    if (!email) { setStatus(tr('请输入邮箱。', 'Enter an email address.'), 'error'); return Promise.resolve(); }
    var ticket = lifeEpoch;
    setBusy(true);
    return cancelSSOFlow({ render: true }).then(function () {
      if (!live(ticket)) return null;
      return call('sendCode', { email: email });
    }).then(function (response) {
      if (!live(ticket)) return;
      draft.otpSentEmail = email;
      draft.otp = '';
      setStatus(tr('验证码已发送。请查看邮箱。', 'The code was sent. Check your email.'), 'ok');
      render();
      var otp = dom.content.querySelector('[name="otp"]');
      if (otp) otp.focus();
    }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
  }
  function signIn(form) {
    closeConnectionSettings();
    var data = new root.FormData(form);
    var email = value(data.get('email')).trim();
    var otp = value(data.get('otp')).trim();
    var name = value(data.get('name')).trim();
    if (!email || !otp) { setStatus(tr('邮箱和验证码不能为空。', 'Email and code are required.'), 'error'); return Promise.resolve(); }
    var ticket = lifeEpoch;
    setBusy(true);
    return cancelSSOFlow({ render: true }).then(function () {
      if (!live(ticket)) return null;
      return call('signIn', { email: email, otp: otp, name: name });
    }).then(function (response) {
      if (!live(ticket)) return;
      delete draft.otp;
      delete draft.otpSentEmail;
      setStatus(tr('已登录。', 'Signed in.'), 'ok');
      return refreshAll(ticket, true);
    }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
  }
  function signOut() {
    if (!open || actionBusy) return;
    var ticket = lifeEpoch;
    setBusy(true);
    cancelSSOFlow({ render: true }).then(function () {
      if (!live(ticket)) return null;
      return call('signOut');
    }).then(function (response) {
      if (!live(ticket)) return;
      model.state = null;
      model.messages = null;
      messagesRoomId = '';
      invitePreview = null;
      createdInvite = null;
      proposals = [];
      selectedTeamId = '';
      selectedRoomId = '';
      activePane = 'team';
      setStatus(tr('已退出登录。', 'Signed out.'), 'ok');
      return refreshAll(ticket, true);
    }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
  }
  function submitAuth(form) {
    var data = new root.FormData(form);
    var email = value(data.get('email')).trim();
    if (email !== value(draft.otpSentEmail)) return sendCode();
    return signIn(form);
  }
  function handleSubmit(event) {
    var form = event.target && event.target.closest ? event.target.closest('form[data-form]') : null;
    if (!form) return;
    event.preventDefault();
    if (actionBusy) return;
    var kind = form.dataset.form;
    var data = new root.FormData(form);
    if (kind === 'configure') {
      var identityURL = value(data.get('identityURL')).trim();
      var nodeURL = value(data.get('nodeURL')).trim();
      var ticket = lifeEpoch;
      setBusy(true);
      cancelSSOFlow({ render: true }).then(function () {
        if (!live(ticket)) return null;
        return call('configure', { identityURL: identityURL, nodeURL: nodeURL });
      }).then(function (response) {
        if (!live(ticket)) return;
        closeConnectionSettings();
        delete draft.identityURL;
        delete draft.nodeURL;
        setStatus(tr('服务地址已保存。', 'Service addresses saved.'), 'ok');
        return refreshAll(ticket, true);
      }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
      return;
    }
    if (kind === 'auth') { submitAuth(form); return; }
    if (kind === 'create-team') {
      var name = value(data.get('name')).trim();
      if (!name) { setStatus(tr('请输入团队名称。', 'Enter a team name.'), 'error'); return; }
      mutate('createTeam', { name: name, operationId: operationId() }, tr('团队和团队总群已创建。', 'The team and its group were created.'), function (response) {
        var result = response.result || {};
        if (result.teamId) selectedTeamId = result.teamId;
        if (result.roomId) selectedRoomId = result.roomId;
        draft.createTeamName = '';
      });
      return;
    }
    if (kind === 'recommend') {
      var goal = value(data.get('goal')).trim();
      if (!goal) { setStatus(tr('请先填写团队目标。', 'Enter a team goal first.'), 'error'); return; }
      var ticket = lifeEpoch;
      setBusy(true);
      call('recommend', { teamId: selectedTeamId, goal: goal }).then(function (response) {
        if (!live(ticket)) return;
        var result = response.result || {};
        proposals = Array.isArray(result.proposals) ? result.proposals.slice(0, 4) : [];
        proposalDrafts = Object.create(null);
        setStatus(proposals.length ? tr('建议已生成，请核对工作空间、项目、BOT 和成员后再创建。', 'Suggestions are ready. Review each workspace, project, Bot and member before creating it.') : tr('没有返回可用的部门建议。', 'No usable department suggestions were returned.'), proposals.length ? 'ok' : '');
        render();
      }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
      return;
    }
    if (kind === 'create-department') {
      var departmentName = value(data.get('name')).trim();
      var memberIds = Array.prototype.map.call(form.querySelectorAll('input[name="memberIds"]:checked'), function (input) { return input.value; });
      var owner = myMember(selectedTeamId);
      if (owner && memberIds.indexOf(owner.id) < 0) memberIds.push(owner.id);
      var projectIds = Array.prototype.map.call(form.querySelectorAll('input[name="projectRefIds"]:checked'), function (input) { return input.value; });
      var botIds = Array.prototype.map.call(form.querySelectorAll('input[name="botRefIds"]:checked'), function (input) { return input.value; });
      var projectRefs = selectedCatalogRefs(catalogProjects, projectIds);
      var botRefs = selectedCatalogRefs(catalogBots, botIds);
      if (!projectRefs || !botRefs) { setStatus(tr('本机名称列表已变化，请重新读取并选择工程或 BOT。', 'The local name list changed. Reload it and choose projects or Bots again.'), 'error'); return; }
      if (!departmentName) { setStatus(tr('请输入部门名称。', 'Enter a department name.'), 'error'); return; }
      mutate('createDepartment', { teamId: selectedTeamId, name: departmentName, memberIds: memberIds, projectRefs: projectRefs, botRefs: botRefs, createGroup: data.get('createGroup') === 'true', operationId: operationId() }, tr('部门已创建。', 'The department was created.'), function () {
        draft.departmentName = '';
        draft.departmentMembers = [];
        draft.departmentProjectIds = [];
        draft.departmentBotIds = [];
        draft.createGroup = false;
      });
      return;
    }
    if (kind === 'create-invite') {
      var departmentIds = Array.prototype.map.call(form.querySelectorAll('input[name="departmentIds"]:checked'), function (input) { return input.value; });
      mutate('createInvite', { teamId: selectedTeamId, departmentIds: departmentIds, operationId: operationId() }, tr('邀请码已创建。', 'Invite code created.'), function (response) {
        var result = response.result || {};
        createdInvite = { teamId: selectedTeamId, code: result.code || '', id: result.id || '', expiresAt: result.expiresAt };
        draft.inviteDepartments = [];
      });
      return;
    }
    if (kind === 'preview-invite') {
      var code = value(data.get('code')).trim();
      if (!code) { setStatus(tr('请输入邀请码。', 'Enter an invite code.'), 'error'); return; }
      var ticket = lifeEpoch;
      setBusy(true);
      call('previewInvite', { code: code }).then(function (response) {
        if (!live(ticket)) return;
        invitePreview = Object.assign({ code: code }, response.result || {});
        setStatus(tr('邀请内容已确认。接受前请核对团队和部门。', 'Invite details are ready. Check the team and departments before accepting.'), 'ok');
        render();
      }).catch(function (error) { if (live(ticket)) { invitePreview = null; setStatus(safeError(error), 'error'); render(); } }).finally(function () { if (live(ticket)) setBusy(false); });
      return;
    }
    if (kind === 'transfer-admin') {
      var targetMemberId = value(data.get('targetMemberId'));
      var team = selectedTeam();
      if (!team || !targetMemberId) { setStatus(tr('请选择一位团队成员。', 'Choose a team member.'), 'error'); return; }
      mutate('transferAdmin', { teamId: team.id, targetMemberId: targetMemberId, expectedRevision: team.revision, operationId: operationId() }, tr('转让请求已发送，管理员身份尚未变化。', 'Transfer requested. The current admin role remains unchanged until acceptance.'), function () { draft.transferTarget = ''; });
      return;
    }
    if (kind === 'send-message') {
      var room = selectedRoom();
      var text = value(data.get('text')).trim();
      if (!room || !text) { setStatus(tr('请输入群消息。', 'Enter a group message.'), 'error'); return; }
      var requestedTargetId = value(data.get('targetMemberId'));
      var currentRoomData = model.messages && messagesRoomId === room.id ? model.messages : null;
      var requestedTarget = currentRoomData && Array.isArray(currentRoomData.members) ? currentRoomData.members.filter(function (member) { return member.id === requestedTargetId; })[0] : null;
      var targetId = requestedTarget && requestedTarget.mode && requestedTarget.mode.enabled && requestedTarget.mode.available ? requestedTargetId : '';
      var targetBecameUnavailable = !!(requestedTargetId && !targetId);
      var messageDraftKey = 'message-' + room.id;
      var messageMode = model.messages && model.messages.mode || (currentRoomMember() && currentRoomMember().mode) || {};
      var ticket = lifeEpoch;
      setBusy(true);
      call('sendMessage', { roomId: room.id, text: text, takeBack: !!messageMode.enabled, operationId: operationId() }).then(function (response) {
        if (!live(ticket)) return;
        draft[messageDraftKey] = '';
        var result = response.result || {};
        if (targetId) {
          if (!result.messageId) {
            setStatus(tr('真人消息已提交，但服务未返回触发消息 ID，AI 未启动。', 'The human message was submitted, but no trigger ID was returned. AI was not started.'), 'error');
          } else {
            return call('requestAI', { roomId: room.id, targetMemberId: targetId, triggerMessageId: result.messageId, operationId: operationId() }).then(function () {
              if (!live(ticket)) return;
              setStatus(tr('真人消息已提交，已按所选成员授权启动 AI 代班。', 'Human message submitted; the selected authorized AI delegate was started.'), 'ok');
            }).catch(function (error) {
              if (live(ticket)) setStatus(tr('真人消息已提交，但 AI 代班未启动：', 'Human message submitted, but the AI delegate did not start: ') + safeError(error), 'error');
            });
          }
        } else {
          setStatus(targetBecameUnavailable ? tr('群消息已发送；所选成员当前没有可用执行设备，未启动 AI。', 'Message sent. The selected member has no available executor, so AI was not started.') : (messageMode.enabled ? tr('已接回并发送真人消息；本群 AI 代班已关闭。', 'Human message sent after takeback; AI delegate is off in this group.') : tr('群消息已发送。', 'Group message sent.')), targetBecameUnavailable ? 'error' : 'ok');
        }
      }).then(function () {
        if (!live(ticket)) return;
        return refreshMessages(room.id, ticket, { force: true });
      }).catch(function (error) { if (live(ticket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(ticket)) setBusy(false); });
      return;
    }
  }
  function handleInput(event) {
    var target = event.target;
    if (!target || !target.name) return;
    var key = target.name;
    if (key === 'name' && target.form && target.form.dataset.form === 'auth') key = 'name';
    var focusKey = target.getAttribute('data-focus-key');
    if (focusKey === 'auth-email') {
      draft.email = target.value;
      if (draft.otpSentEmail && draft.otpSentEmail !== target.value.trim()) delete draft.otpSentEmail;
    } else if (focusKey === 'auth-otp') draft.otp = target.value;
    else if (focusKey === 'auth-name') draft.name = target.value;
    else if (focusKey === 'create-team-name') draft.createTeamName = target.value;
    else if (focusKey === 'team-goal') draft.recommendGoal = target.value;
    else if (focusKey === 'department-name') draft.departmentName = target.value;
    else if (focusKey === 'department-projects') draft.departmentProjects = target.value;
    else if (focusKey === 'department-bots') draft.departmentBots = target.value;
    else if (focusKey === 'group-message') {
      var room = selectedRoom();
      if (room) draft['message-' + room.id] = target.value;
    } else if (key === 'identityURL') draft.identityURL = target.value;
    else if (key === 'nodeURL') draft.nodeURL = target.value;
    if (target.getAttribute('data-focus-key') === 'invite-code') draft.inviteCode = target.value;
  }
  function handleChange(event) {
    var target = event.target;
    if (!target) return;
    if (target.dataset.change === 'team') {
      setStatus('', '');
      selectedTeamId = target.value;
      selectedRoomId = '';
      model.messages = null;
      messagesRoomId = '';
      invitePreview = null;
      createdInvite = null;
      proposals = [];
      proposalDrafts = Object.create(null);
      draft.inviteDepartments = [];
      draft.departmentMembers = [];
      draft.departmentProjectIds = [];
      draft.departmentBotIds = [];
      draft.transferTarget = '';
      setDefaultRoom(selectedTeamId);
      render();
      if (activePane === 'chat' && selectedRoomId) refreshMessages(selectedRoomId, lifeEpoch, { force: true }).catch(function () {});
      return;
    }
    if (target.dataset.change === 'mention') {
      mentionMemberId = target.value;
      draft.mentionMemberId = target.value;
      render();
      return;
    }
    if (target.dataset.change === 'local-bot') {
      model.selectedLocalBotId = target.value;
      return;
    }
    if (target.matches('input[name="departmentIds"]')) {
      var inviteForm = target.closest('form[data-form="create-invite"]');
      draft.inviteDepartments = inviteForm ? Array.prototype.map.call(inviteForm.querySelectorAll('input[name="departmentIds"]:checked'), function (input) { return input.value; }) : [];
      return;
    }
    if (target.matches('input[name="memberIds"]')) {
      var departmentForm = target.closest('form[data-form="create-department"]');
      draft.departmentMembers = departmentForm ? Array.prototype.map.call(departmentForm.querySelectorAll('input[name="memberIds"]:checked'), function (input) { return input.value; }) : [];
      return;
    }
    if (target.matches('input[data-catalog-ref="project"]')) {
      var projectForm = target.closest('form[data-form="create-department"]');
      draft.departmentProjectIds = projectForm ? Array.prototype.map.call(projectForm.querySelectorAll('input[name="projectRefIds"]:checked'), function (input) { return input.value; }) : [];
      return;
    }
    if (target.matches('input[data-catalog-ref="bot"]')) {
      var botForm = target.closest('form[data-form="create-department"]');
      draft.departmentBotIds = botForm ? Array.prototype.map.call(botForm.querySelectorAll('input[name="botRefIds"]:checked'), function (input) { return input.value; }) : [];
      return;
    }
    if (target.matches('[data-proposal-members]')) {
      var proposalIndex = Number(target.dataset.proposalMembers);
      proposalDrafts[proposalIndex] = proposalDrafts[proposalIndex] || {};
      proposalDrafts[proposalIndex].memberIds = Array.prototype.map.call(dom.content.querySelectorAll('input[data-proposal-members="' + proposalIndex + '"]:checked'), function (input) { return input.value; });
      return;
    }
    if (target.name === 'createGroup') { draft.createGroup = target.checked; return; }
    if (target.name === 'targetMemberId') { draft.transferTarget = target.value; return; }
    if (target.name === 'text' && target.form && target.form.dataset.form === 'send-message') {
      var room = selectedRoom();
      if (room) draft['message-' + room.id] = target.value;
    }
  }
  function handleClick(event) {
    var target = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!target || !dom.content.contains(target)) return;
    if (actionBusy) return;
    if (target.dataset.ssoProvider) { startSSO(target.dataset.ssoProvider); return; }
    if (target.dataset.action === 'retry-sso-providers') { loadSSOProviders(lifeEpoch, true); return; }
    if (target.dataset.action === 'cancel-sso') {
      cancelSSOFlow({ render: true, focusAfter: true, message: tr('公司登录已取消。', 'Company sign-in was cancelled.') }).catch(function () {});
      return;
    }
    if (target.dataset.pane) {
      if (activePane !== target.dataset.pane) setStatus('', '');
      activePane = target.dataset.pane;
      render();
      if (activePane === 'chat' && selectedRoomId) refreshMessages(selectedRoomId, lifeEpoch, { force: true }).catch(function () {});
      if (activePane === 'team' && !localBotsLoaded && !localBotsError) { /* Explicit read remains available in the advanced section. */ }
      return;
    }
    if (target.dataset.openRoom) {
      if (selectedRoomId !== target.dataset.openRoom) setStatus('', '');
      selectedRoomId = target.dataset.openRoom;
      activePane = 'chat';
      model.messages = null;
      messagesRoomId = '';
      mentionMemberId = '';
      render();
      refreshMessages(selectedRoomId, lifeEpoch, { force: true }).catch(function () {});
      return;
    }
    if (target.dataset.room) {
      if (selectedRoomId !== target.dataset.room) setStatus('', '');
      selectedRoomId = target.dataset.room;
      model.messages = null;
      messagesRoomId = '';
      mentionMemberId = '';
      render();
      refreshMessages(selectedRoomId, lifeEpoch, { force: true }).catch(function () {});
      return;
    }
    if (target.dataset.action === 'resend-code') { sendCode(); return; }
    if (target.dataset.action === 'retry-state') { refreshState(lifeEpoch, { force: true }).catch(function () {}); return; }
    if (target.dataset.action === 'start-local-node') {
      var identityURL = inputValue('identityURL', model.status && model.status.identityURL || '').trim();
      if (!identityURL) { setStatus(tr('请先填写团队身份服务 URL。', 'Enter the identity service URL first.'), 'error'); return; }
      var nodeTicket = lifeEpoch;
      setBusy(true);
      call('startLocalNode', { identityURL: identityURL }).then(function (response) {
        if (!live(nodeTicket)) return;
        var result = response.result || {};
        if (typeof result.nodeURL !== 'string' || !result.nodeURL.trim()) throw new Error(tr('本机节点没有返回服务地址。', 'The local node did not return a service address.'));
        draft.nodeURL = result.nodeURL.trim();
        setStatus(tr('本机节点已启动。检查地址后再保存连接设置。', 'Local node started. Review the address, then save the connection settings.'), 'ok');
        render();
      }).catch(function (error) { if (live(nodeTicket)) setStatus(safeError(error), 'error'); }).finally(function () { if (live(nodeTicket)) setBusy(false); });
      return;
    }
    if (target.dataset.action === 'load-catalog') { loadCatalog(); return; }
    if (target.dataset.action === 'load-local-bots') { loadLocalBots(); return; }
    if (target.dataset.action === 'bind-local-bot') {
      var botId = model.selectedLocalBotId || '';
      if (!botId) { setStatus(tr('请先选择本机 Bot。', 'Choose a local Bot first.'), 'error'); return; }
      mutate('bindLocalBot', { botId: botId }, tr('本机 Bot 已绑定到本人。', 'Local Bot bound to your account.'));
      return;
    }
    if (target.dataset.action === 'accept-invite') {
      if (!invitePreview || !invitePreview.code) { setStatus(tr('请先预览有效的邀请码。', 'Preview a valid invite first.'), 'error'); return; }
      mutate('acceptInvite', { code: invitePreview.code, operationId: operationId() }, tr('已加入团队。', 'You joined the team.'), function (response) {
        var result = response.result || {};
        if (result.teamId) selectedTeamId = result.teamId;
        activePane = 'team';
        invitePreview = null;
        draft.inviteCode = '';
      });
      return;
    }
    if (target.dataset.applyProposal !== undefined) {
      var index = Number(target.dataset.applyProposal);
      var proposal = proposals[index];
      var team = selectedTeam();
      if (!proposal || !team) return;
      var owner = ownTeamMembership();
      var selected = Array.prototype.map.call(dom.content.querySelectorAll('input[data-proposal-members="' + index + '"]:checked'), function (input) { return input.value; });
      if (owner && selected.indexOf(owner.id) < 0) selected.push(owner.id);
      mutate('applyProposal', { teamId: team.id, proposal: proposal, memberIds: selected, operationId: operationId() }, tr('已创建建议的工作空间。', 'Suggested workspace created.'), function (response) {
        var result = response.result || {};
        if (result.roomId) selectedRoomId = result.roomId;
        proposals.splice(index, 1);
        var nextDrafts = Object.create(null);
        Object.keys(proposalDrafts).forEach(function (key) {
          var oldIndex = Number(key);
          if (oldIndex < index) nextDrafts[oldIndex] = proposalDrafts[key];
          else if (oldIndex > index) nextDrafts[oldIndex - 1] = proposalDrafts[key];
        });
        proposalDrafts = nextDrafts;
      });
      return;
    }
    if (target.dataset.removeMember) {
      var teamForRemoval = selectedTeam();
      var memberId = target.dataset.removeMember;
      var member = teamMember(selectedTeamId, memberId);
      if (!teamForRemoval || !member) return;
      target.hidden = true;
      var confirm = root.document.createElement('button');
      confirm.type = 'button'; confirm.className = 'ht-button ht-danger'; confirm.dataset.confirmRemoveMember = memberId; confirm.dataset.focusKey = 'confirm-remove-' + memberId;
      confirm.textContent = tr('确认移除', 'Confirm removal');
      target.parentNode.insertBefore(confirm, target.nextSibling);
      var cancel = root.document.createElement('button');
      cancel.type = 'button'; cancel.className = 'ht-button ht-quiet'; cancel.dataset.cancelRemoveMember = memberId; cancel.dataset.focusKey = 'cancel-remove-' + memberId;
      cancel.textContent = tr('取消', 'Cancel');
      target.parentNode.insertBefore(cancel, confirm.nextSibling);
      return;
    }
    if (target.dataset.cancelRemoveMember) {
      var removalId = target.dataset.cancelRemoveMember;
      var row = target.closest('.ht-list-end');
      if (row) {
        var original = row.querySelector('[data-remove-member="' + removalId + '"]');
        var confirmation = row.querySelector('[data-confirm-remove-member="' + removalId + '"]');
        if (original) original.hidden = false;
        if (confirmation) confirmation.remove();
      }
      target.remove();
      return;
    }
    if (target.dataset.confirmRemoveMember) {
      mutate('removeMember', { teamId: selectedTeamId, memberId: target.dataset.confirmRemoveMember, operationId: operationId() }, tr('成员已从团队移除。', 'Member removed from the team.'));
      return;
    }
    if (target.dataset.acceptTransfer) {
      var transferId = target.dataset.acceptTransfer;
      var teamForAccept = selectedTeam();
      if (!teamForAccept) return;
      mutate('acceptTransfer', { transferId: transferId, expectedRevision: teamForAccept.revision, operationId: operationId() }, tr('管理员转让已接受。', 'Admin transfer accepted.'));
      return;
    }
    if (target.dataset.cancelTransfer) {
      mutate('cancelTransfer', { transferId: target.dataset.cancelTransfer, operationId: operationId() }, tr('管理员转让已取消。', 'Admin transfer cancelled.'));
      return;
    }
    if (target.dataset.toggleTakeover !== undefined) {
      var room = selectedRoom();
      if (!room) return;
      mutate('setTakeover', { roomId: room.id, enabled: target.dataset.toggleTakeover === 'true', operationId: operationId() }, target.dataset.toggleTakeover === 'true' ? tr('本群 AI 代班已授权。', 'AI delegate authorized for this group.') : tr('本群 AI 代班已关闭。', 'AI delegate turned off for this group.'), function () {
        model.messages = null;
        messagesRoomId = '';
      });
      return;
    }
    if (target.dataset.disableTakeover) {
      var roomForDisable = selectedRoom();
      if (!roomForDisable) return;
      mutate('setTakeover', { roomId: roomForDisable.id, enabled: false, targetMemberId: target.dataset.disableTakeover, operationId: operationId() }, tr('该成员在本群的 AI 代班已关闭。', 'That member’s AI delegate is off in this group.'), function () {
        model.messages = null;
        messagesRoomId = '';
      });
    }
  }
  function handleKeydown(event) {
    if (!open || composing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); closeDialog(); return; }
    if (event.key !== 'Tab') return;
    var list = focusables();
    if (!list.length) return;
    if (event.shiftKey && root.document.activeElement === list[0]) { event.preventDefault(); list[list.length - 1].focus(); }
    else if (!event.shiftKey && root.document.activeElement === list[list.length - 1]) { event.preventDefault(); list[0].focus(); }
  }
  function openDialog(options) {
    if (!initialized) init({ bridge: root.OpenBotBridge || root.grokbot || null });
    options = options || {};
    if (open) { if (dom.close) dom.close.focus(); return; }
    focusBefore = options.opener && options.opener.isConnected ? options.opener : root.document.activeElement;
    open = true;
    lifeEpoch++;
    resetSSOProviders();
    statusEpoch++;
    stateEpoch++;
    messageEpoch++;
    model.status = null;
    stateLoading = false;
    messageLoading = false;
    if (dom.overlay) { dom.overlay.hidden = false; dom.overlay.setAttribute('aria-hidden', 'false'); }
    render();
    setStatus('', '');
    var ticket = lifeEpoch;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(poll, 20000);
    refreshAll(ticket, true);
    root.setTimeout(function () { if (open && dom.close) dom.close.focus(); }, 0);
  }
  function closeDialog() {
    if (!open) return;
    cancelSSOFlow({ render: false }).catch(function () {});
    open = false;
    lifeEpoch++;
    catalogEpoch++;
    catalogLoading = false;
    statusEpoch++;
    stateEpoch++;
    messageEpoch++;
    stateLoading = false;
    messageLoading = false;
    composing = false;
    if (root.OpenBotCompanyData && typeof root.OpenBotCompanyData.mount === 'function') root.OpenBotCompanyData.mount(null, null);
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (dom.overlay) { dom.overlay.hidden = true; dom.overlay.setAttribute('aria-hidden', 'true'); }
    setStatus('', '');
    var target = focusBefore && focusBefore.isConnected ? focusBefore : null;
    focusBefore = null;
    if (target && typeof target.focus === 'function') { try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); } }
  }
  function init(options) {
    if (initialized) return root.OpenBotHumanTeam;
    options = options || {};
    bridge = options.bridge !== undefined ? options.bridge : (root.OpenBotBridge || root.grokbot || null);
    initialized = true;
    ensureDialog();
    return root.OpenBotHumanTeam;
  }
  root.OpenBotHumanTeam = { init: init, open: openDialog, close: closeDialog, refresh: function () { if (open) return refreshAll(lifeEpoch, true); return Promise.resolve(null); } };
})(window);
