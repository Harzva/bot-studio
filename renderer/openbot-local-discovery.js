/* Local project discovery and Meta Profile recommendation surfaces. */
(function (root) {
  'use strict';

  var activeDialog = null;
  var retryableActions = ['discoverHistory', 'scan', 'analyze', 'apply', 'export', 'import'];
  var busyStatuses = ['scanning', 'analyzing', 'applying'];
  var projectImportFormId = 'owld-project-import';
  var createProjectBot = ':create-bot';
  var createRecommendedBot = ':recommended-bot';
  var discoveredBotPrefix = ':discovered:';
  var importProjectOnly = ':project-only';

  function tr(zh, en) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh;
  }

  function el(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, className, handler) {
    var node = el('button', className || '', label);
    node.type = 'button';
    if (handler) node.addEventListener('click', handler);
    return node;
  }

  function operationId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (char) {
      var random = Math.random() * 16 | 0;
      return (char === 'x' ? random : random & 3 | 8).toString(16);
    });
  }

  function clone(value) {
    if (!value || typeof value !== 'object') return value;
    try { return JSON.parse(JSON.stringify(value)); } catch (error) { return value; }
  }

  var HUMAN_DISCOVERY_ERRORS = {
    DISCOVERY_ROOTS: ['请先选择要扫描的本机目录。', 'Select at least one local folder to scan first.'],
    DISCOVERY_BUSY: ['本机工程扫描正在进行中，请稍候片刻再试。', 'Local project discovery is currently running. Try again shortly.'],
    DISCOVERY_MODEL_REQUIRED: ['请先在模型连接中配置可用的 DeepSeek Flash 模型。', 'Configure a usable DeepSeek Flash model connection first.'],
    DISCOVERY_BOT_CHANGED: ['初始化 BOT 的模型连接已变化，请核查现有 BOT 后重试。', 'The initialized Bot model connection changed. Review the Bot and retry.'],
    DISCOVERY_INTERRUPTED: ['扫描或应用过程被中断，已完成步骤已保留，可稍后继续。', 'Discovery or apply was interrupted. Completed steps were kept; try again shortly.'],
    DISCOVERY_ABORTED: ['本轮扫描已取消。', 'This scan was canceled.'],
    DA_ABORTED: ['应用已取消，已完成步骤仍然保留。', 'Initialization was canceled. Completed steps were kept.'],
    DA_SCOPE_DENIED: ['当前工作空间授权已失效，请刷新后重试。', 'Workspace authorization is no longer valid. Refresh and try again.'],
    DA_PLAN_CONFLICT: ['此配置已冻结另一份应用计划，请刷新状态后核对。', 'This profile already froze a different plan. Refresh and review.'],
    PC_MODEL_REQUIRED: ['请先为当前空间配置可用的本地模型连接（如 DeepSeek Flash）。', 'Connect a usable local model (such as DeepSeek Flash) for this space first.'],
    PC_FAILED: ['工程会话操作未能完成，请重试或查看技术详情。', 'The project conversation action failed. Retry or check technical details.'],
    PC_HISTORY_READ_FAILED: ['未能读取该工程的历史会话记录，请重试。', 'Could not read project session history. Please retry.'],
    UW_INVALID_SCOPE: ['当前工作空间状态已过期，请刷新后重试。', 'The workspace scope is stale. Refresh and try again.'],
    UW_INVALID_INPUT: ['提交的参数格式无效，请检查输入后再试。', 'The submitted input is invalid. Check your fields and try again.'],
    UW_ROOT_REPLACED: ['目录身份已变化，请重新选择或扫描该目录。', 'The folder identity changed. Choose or scan the folder again.'],
    UW_RECOVERY_RUN_MISSING: ['缺少对应运行记录，请核对历史列表后再决定是否重新发起。', 'The run metadata is missing. Inspect the history list before starting a new turn.'],
    UW_FAILED: ['工作空间操作未能完成，请查看技术详情或重试。', 'The workspace operation failed. Check technical details or retry.'],
    UW_INVALID_ACTION: ['不支持该工作空间操作，请刷新页面后重试。', 'This workspace action is not supported. Refresh and retry.'],
    UW_STOP_PENDING: ['正在停止当前运行，请稍候片刻后再试。', 'Stopping the active run. Try again shortly.'],
    UW_EXECUTION_FAILED: ['执行过程未能完成，请查看技术详情后决定是否继续。', 'Execution did not complete. Review technical details before continuing.'],
    UW_EXECUTION_UPDATE_FAILED: ['更新执行状态失败，请刷新当前会话后再试。', 'Failed to update execution state. Refresh this thread and retry.'],
    UW_INPUT_WRITE_FAILED: ['未能写入输入内容，请检查目录状态后重试。', 'Could not write input. Check folder state and retry.'],
    UW_CONTINUATION_FAILED: ['接续会话未能建立，请刷新后重新选择。', 'Could not start the continuation thread. Refresh and choose again.'],
    UW_PERSISTENCE_FAILED: ['工作空间数据保存失败，请检查磁盘空间与权限后重试。', 'Failed to save workspace data. Check disk space and permissions, then retry.'],
    UW_RETURN_FAILED: ['结果回传未能完成，请核对执行记录后手动修复。', 'Result return did not complete. Inspect the run record and repair if needed.'],
    UW_RETURN_INTERRUPTED: ['结果回传被中断，请核对执行记录后手动修复。', 'Result return was interrupted. Inspect the run record before repairing.'],
    UW_OUTPUT_MISSING: ['执行输出正文缺失，请先恢复归档记录。', 'The execution output body is missing. Restore the archive record first.'],
    UW_OUTPUT_CORRUPT: ['执行输出正文已损坏，请先恢复归档记录。', 'The execution output body is corrupt. Restore the archive record first.'],
    UW_INTERRUPTED_BEFORE_DISPATCH: ['执行在派发前被中断，未产生外部更改，可安全重发。', 'Execution was interrupted before dispatch. No side effects occurred; safe to resend.'],
    UW_INTERRUPTED_OUTCOME_UNKNOWN: ['执行在派发后中断，结果尚未确认；请先核对执行记录。', 'Execution was interrupted after dispatch and the outcome is unconfirmed. Review the run record first.'],
    UW_IMPORTED_HISTORY_SCOPE_DENIED: ['当前空间无权访问该导入历史，请在个人空间查看。', 'This space cannot access the imported history. Open it in your personal space.'],
    AGENT_HISTORY_SOURCE_CHANGED: ['本机 Agent 历史目录在读取时发生变化，请重试。', 'The local agent history changed while reading. Retry shortly.'],
    AGENT_HISTORY_UNSAFE_SOURCE: ['该历史目录未通过本机安全校验（如符号链接或权限异常），已跳过读取。', 'This history folder failed local safety checks and was skipped.'],
    AGENT_HISTORY_INVALID_CURSOR: ['历史分页位置已失效，请刷新列表后重新浏览。', 'The history page cursor is no longer valid. Refresh and try again.'],
    AGENT_HISTORY_UNSUPPORTED_SCHEMA: ['该 Agent 的本地历史版本暂不兼容，请更新 Bot Studio 后重试。', 'This local agent history version is not supported yet. Update Bot Studio and retry.'],
    CODEX_HISTORY_SOURCE_CHANGED: ['Codex 历史目录正在更新，请稍后重试。', 'Codex history is updating. Retry shortly.'],
    CODEX_HISTORY_UNSUPPORTED_SCHEMA: ['此历史来源的数据格式暂不兼容，请更新 Bot Studio 后重试。', 'This history format is not supported yet. Update Bot Studio and retry.'],
    CODEX_HISTORY_UNAVAILABLE: ['暂时无法读取该 Codex 历史来源，请检查目录权限或稍后重试。', 'Could not read this Codex history source right now. Check folder access or retry.'],
    BOT_BUSY: ['当前 Bot 仍有任务进行中，请等待完成或先停止后再试。', 'This Bot already has a task running. Wait for it to finish or stop it first.'],
    EXECUTOR_BUSY: ['执行器正忙，请等待当前轮次结束或先停止后再继续。', 'The executor is busy. Wait for the current turn to finish or stop it first.'],
    EXECUTOR_OUTCOME_UNKNOWN: ['上一轮执行结果尚未确认，已暂停自动继续；请先核对执行记录。', 'The previous execution outcome is unconfirmed. Review the run record before continuing.'],
    EXECUTOR_DISPATCH_CONFLICT: ['检测到并发派发冲突，请刷新状态后确认是否需要再次发送。', 'A concurrent dispatch conflict occurred. Refresh and confirm before sending again.'],
    EXECUTOR_STALE_REVISION: ['配置版本已更新，请刷新当前视图后再操作。', 'The configuration revision changed. Refresh this view and try again.'],
    EXECUTOR_DRAIN_PENDING: ['当前执行器正在收尾，请稍候再试。', 'The executor is draining an active run. Try again shortly.'],
    EXECUTOR_FAILED: ['执行器运行失败，请查看技术详情或切换其他通道。', 'Executor run failed. Check technical details or switch channels.'],
    OPERATION_CONFLICT: ['该操作已被其他变更覆盖，请刷新后核对最新状态。', 'This action conflicted with a newer change. Refresh and verify the latest state.'],
    REVISION_CONFLICT: ['页面状态已更新，请刷新后再试。', 'The state changed elsewhere. Refresh and try again.'],
    STALE_REVISION: ['页面状态已过期，请刷新后再试。', 'This view is out of date. Refresh and try again.'],
    CODEX_TURN_FAILED: ['Codex 本轮未能完成，请检查账号状态或切换其他执行通道后重试。', 'The Codex turn did not complete. Check account status or switch channels and retry.'],
    CODEX_PROCESS_EXITED: ['Codex 进程意外退出，请重试或切换其他执行通道。', 'The Codex process exited unexpectedly. Retry or switch channels.'],
    CODEX_PROTOCOL_INVALID: ['Codex 通信响应异常，请重试或更新客户端后再试。', 'The Codex protocol response was invalid. Retry or update Bot Studio.'],
    CODEX_TURN_TIMEOUT: ['Codex 本轮等待超时，请稍后重试或拆分任务。', 'The Codex turn timed out. Retry shortly or split the task.'],
    CODEX_HOME_REQUIRED: ['请先选择或配置有效的 Codex Home 目录。', 'Select or configure a valid Codex Home folder first.'],
    CODEX_HOME_UNAVAILABLE: ['当前 Codex Home 目录不可用，请检查权限或路径后再试。', 'The selected Codex Home folder is unavailable. Check access or path and retry.'],
    CODEX_HOME_CHANGED: ['Codex Home 配置已变化，请核对后重试。', 'The Codex Home configuration changed. Review and retry.'],
    CODEX_THREAD_BUSY: ['该会话正由另一处 Codex 持有，请稍后再试或新建分支会话。', 'This thread is active in another Codex client. Wait or fork a new thread.'],
    STREAM_INCOMPLETE: ['模型输出在中途中断，请核对已生成内容后再手动继续。', 'The model stream ended unexpectedly. Review any partial output before continuing.'],
    MODEL_OUTPUT_LIMIT: ['回复达到长度上限，请缩短请求或分步继续。', 'The reply reached its length limit. Shorten the prompt or continue in smaller steps.'],
    CONTEXT_WINDOW_EXCEEDED: ['模型上下文已超出上限，请开启新会话或精简上下文后继续。', 'Model context window exceeded. Start a fresh session or trim context to continue.'],
    CONTEXT_BUDGET_EXCEEDED: ['提交的上下文超出空间预算，请精简附件或片段后重试。', 'Submitted context exceeded the budget. Trim attachments or snippets and retry.'],
    UW_WORKTREE_BUSY: ['当前工作树已有写入任务正在执行，请等待完成后再继续。', 'Another write task is already active on this worktree. Wait for it to finish before continuing.'],
    UW_ROOT_ESCAPE: ['目标路径超出了已授权的工程根目录，已拒绝访问。', 'The target path is outside the authorized project root and was blocked.'],
    UW_SCOPE_REVOKED: ['该空间或目录的访问授权已撤销，请重新确认授权后再操作。', 'Access for this space or folder was revoked. Reauthorize before continuing.'],
    UW_NOT_FOUND: ['未找到对应的工程、会话或运行记录，可能已被移动或删除。', 'Could not find that project, thread, or run record. It may have been moved or removed.'],
    PC_PROJECT_NOT_FOUND: ['当前空间中未找到该工程，请刷新工程列表后重试。', 'Project not found in this space. Refresh the project list and retry.'],
    PC_PROJECT_UNAVAILABLE: ['该工程已归档或被删除，暂无法打开。', 'This project is archived or deleted and cannot be opened.'],
    DISCOVERY_ROOT_SCOPE: ['该目录不在已发现的本机工程范围内，请重新选择或扫描目录。', 'This folder is outside the discovered local scope. Reselect or rescan first.'],
    DISCOVERY_PROJECT_OFFLINE: ['工程目录当前不可访问或已被替换，请核对目录位置后再试。', 'This project folder is unavailable or was replaced. Check its path and retry.'],
    DISCOVERY_PROJECT_CHANGED: ['工程目录内容或位置已变化，请重新扫描后再试。', 'This project folder changed or moved. Rescan and try again.'],
    DISCOVERY_ROOT_CHANGED: ['扫描目录已移动或替换，请重新选择目录。', 'The selected scan folder moved or was replaced. Choose it again.'],
    DISCOVERY_SCAN_STALE: ['当前扫描结果已过期，请重新扫描后再试。', 'The scan snapshot is stale. Scan again and retry.'],
    DISCOVERY_INVALID_INPUT: ['提交的工程或路径参数无效，请核对后重试。', 'The submitted project or path input is invalid. Check and retry.'],
    DISCOVERY_INVALID_ACTION: ['不支持此本机发现操作，请刷新面板后重试。', 'This local discovery action is not supported. Refresh the panel and retry.'],
    DISCOVERY_EMPTY: ['还没有发现工程。可以连接 Agent 历史，或选择包含工程的目录。', 'No projects found. Connect an agent history source or choose a folder containing a project.'],
    DISCOVERY_TOO_LARGE: ['扫描范围超出单次上限，请缩小所选目录后重试。', 'The scan exceeded size limits. Narrow the selected folders and retry.'],
    DISCOVERY_AGENT_SELECTION: ['所选智能体来源配置无效，请重新勾选后重试。', 'The selected agent source configuration is invalid. Reselect and retry.'],
    DISCOVERY_STATE_DAMAGED: ['本机发现状态记录已损坏，请重新扫描目录。', 'The local discovery state file is damaged. Scan the folders again.'],
    DISCOVERY_INVALID_IMPORT: ['所选工程导入配置无效，请核对工作树与目标工程。', 'The project import selection is invalid. Review worktrees and destination.'],
    DISCOVERY_IMPORT_RECEIPT_DAMAGED: ['工程导入回执损坏，请刷新状态后核对已导入工程。', 'The project import receipt is damaged. Refresh state to verify imported projects.'],
    DISCOVERY_IMPORT_EXISTS: ['所选工程或工作树已导入当前空间，无需重复导入。', 'The selected project or worktree is already imported in this space.'],
    DPI_PROFILE_STALE: ['工程推荐已更新。请查看新配置后重选，也可以关联已有 BOT 或仅导入工程。', 'The recommendation changed. Review the new profile, link an existing BOT, or import the project only.'],
    DPI_DISCOVERED_BOT_UNAVAILABLE: ['这份 BOT 配置已不可导入。请重新核对工作树，或选择已有 BOT 或仅导入工程。', 'This BOT profile is unavailable. Check the worktree, link an existing BOT, or import the project only.'],
    DPI_DISCOVERED_BOT_IMPORT_FAILED: ['暂未确认 BOT 配置已保存。可重试原选择，或核对配置后选择其他 BOT。', 'Saving the BOT profile is unconfirmed. Retry the same selection or verify the profile and choose another BOT.'],
    DISCOVERY_APPLY_PENDING: ['请先继续完成已开始的初始化；已创建的对象会被复用。', 'Complete the in-progress initialization first; existing items will be reused.'],
    DISCOVERY_SCOPE: ['请在个人空间打开本机发现。', 'Open local discovery in the personal workspace.'],
    DISCOVERY_CLOSING: ['发现服务正在退出，请稍后再试。', 'Local discovery is closing. Try again shortly.'],
    DISCOVERY_HOST_REQUIRED: ['工作空间或项目会话服务暂不可用，请刷新后再试。', 'Workspace or project conversation service is unavailable. Refresh and try again.'],
    DISCOVERY_FAILED: ['本机发现操作未能完成，请查看技术详情或重试。', 'Local discovery could not complete this action. Check technical details or retry.'],
    ROOT_ACCESS_DENIED: ['没有权限访问该工程目录，请检查系统文件夹权限。', 'Access to this project folder was denied. Check folder permissions.'],
    ROOT_OFFLINE: ['工程目录当前不可访问（可能已移动、卸载或删除）。', 'This project folder is currently offline or unavailable.'],
    INDEX_FAILED: ['目录索引建立失败，请检查目录权限后重试。', 'Folder indexing failed. Check folder permissions and retry.'],
    NOT_FOUND: ['未找到请求的资源或记录，请刷新后重试。', 'The requested resource was not found. Refresh and retry.'],
    PARTICIPATION_TIMEOUT: ['等待协作者或子任务响应超时，请稍后重试。', 'Timed out waiting for collaborator or subtask response. Retry shortly.'],
    DSH_RUNTIME_ERROR: ['本机运行时执行出现异常，请查看技术详情或重试。', 'Local runtime encountered an error. Check technical details or retry.'],
    DSH_PLUGIN_ERROR: ['插件执行出现异常，请检查插件配置或查看技术详情。', 'A plugin encountered an error. Check plugin settings or technical details.'],
    NO_KEY: ['请先配置可用的模型连接密钥。', 'Configure a usable model provider key first.'],
    NO_TOKEN: ['缺少认证凭据，请先登录或配置访问令牌。', 'Missing authentication token. Sign in or configure credentials first.'],
    BAD_RESPONSE: ['服务返回了无法解析的响应，请稍后重试。', 'The service returned an unreadable response. Retry shortly.'],
    NO_MESSAGES: ['当前没有可处理的消息内容。', 'There are no messages to process.'],
    INVALID_URL: ['模型接口地址格式无效，请在设置中核对。', 'The model endpoint URL is invalid. Check provider settings.'],
    INVALID_RESPONSE: ['模型接口返回格式异常，请稍后重试或切换通道。', 'The model endpoint returned an invalid response. Retry or switch channels.'],
    RESPONSE_TOO_LARGE: ['模型返回内容超出大小限制，请精简请求后重试。', 'The model response exceeded the size limit. Trim the request and retry.'],
    UPSTREAM_UNAVAILABLE: ['模型服务暂时不可用，请稍后重试或切换通道。', 'The upstream model service is temporarily unavailable. Retry or switch channels.'],
    BUDGET_EXPIRED: ['当前请求预算已到期，请重新发起任务。', 'The request budget expired. Start a new turn.'],
    NETWORK_ERROR: ['网络请求失败，请检查本机网络与模型服务连接。', 'Network request failed. Check your connection and provider status.'],
    SCOPED_PATH_DENIED: ['目标路径超出了当前授权目录范围，已拒绝访问。', 'The target path is outside the authorized folder scope and was blocked.'],
    SCOPED_PATH_CHANGED: ['文件或目录在读写期间发生了变化，请刷新后重试。', 'The file or folder changed during access. Refresh and retry.'],
    SCOPED_AUTHORITY_REVOKED: ['当前目录读取权限已撤销，请重新确认授权。', 'Folder access authority was revoked. Reauthorize to continue.'],
    FS_NOT_REGULAR_FILE: ['目标路径不是普通文件，无法按文件读取或编辑。', 'The target path is not a regular file.'],
    FS_TOO_LARGE: ['文件体积超出允许读取的上限。', 'The file exceeds the maximum allowed size.'],
    FS_STALE_VERSION: ['文件在编辑前已被外部修改，请重新读取最新版本后再试。', 'The file was modified externally. Reload the latest version and retry.'],
    FS_NOT_OBSERVED: ['请先读取该文件后再尝试修改。', 'Read the file before attempting to modify it.'],
    SCOPE_DENIED: ['当前操作缺少该工作空间或目录的授权，请检查权限设置。', 'This action is not authorized for the current space or folder.'],
    PERMISSION_DENIED: ['当前会话权限不足，已阻止越权操作。', 'Insufficient permissions for this operation; the action was blocked.'],
    TIMEOUT: ['请求等待超时，请检查网络或服务状态后重试。', 'The request timed out. Check your connection or service status and retry.'],
    NETWORK: ['网络请求失败，请检查本机网络与模型服务连接。', 'Network request failed. Check your connection and provider status.'],
    ABORTED: ['操作已取消。', 'Operation canceled.'],
    ABORT_ERR: ['操作已取消。', 'Operation canceled.'],
    ECONNREFUSED: ['无法连接到目标服务（连接被拒绝），请确认服务是否已启动或地址是否正确。', 'Could not connect to the target service (connection refused). Check that the service is running and the address is correct.'],
    ECONNRESET: ['连接在传输过程中被重置，请检查网络后重试。', 'The connection was reset during transfer. Check your network and retry.'],
    ECONNABORTED: ['连接被中途中止，请检查网络后重试。', 'The connection was aborted. Check your network and retry.'],
    ENOTFOUND: ['无法解析服务地址，请检查域名拼写、网络或 DNS 设置。', 'Could not resolve the service host address. Check the URL, network, or DNS settings.'],
    EAI_AGAIN: ['域名解析暂时失败，请检查网络连接后稍后重试。', 'Temporary address resolution failure. Check your network and retry shortly.'],
    EAI_NONAME: ['无法识别目标主机名，请检查服务地址配置。', 'Unknown host name. Check the configured service address.'],
    ETIMEDOUT: ['连接或请求超时，请检查网络及服务响应状态后重试。', 'Connection or request timed out. Check your network and service status, then retry.'],
    EHOSTUNREACH: ['无法访问目标主机，请检查网络路由或代理设置。', 'Target host is unreachable. Check your network route or proxy settings.'],
    ENETUNREACH: ['当前网络不可达，请检查网络连接状态。', 'Network is unreachable. Check your internet or local network connection.'],
    EADDRINUSE: ['本地端口已被占用，请关闭冲突服务或更换端口后重试。', 'The local port is already in use. Stop the conflicting service or use another port.'],
    EADDRNOTAVAIL: ['所选网络地址在当前设备上不可用，请检查配置。', 'The requested network address is not available on this device.'],
    EPIPE: ['通信管道已断开，请重试当前操作。', 'The communication pipe closed unexpectedly. Please retry.'],
    ENOTCONN: ['通信连接尚未建立或已断开，请重连后再试。', 'The socket is not connected. Reconnect and try again.'],
    ESHUTDOWN: ['通信通道已关闭，无法继续发送数据。', 'The communication channel was shut down.'],
    EPROTO: ['网络协议或安全握手失败，请检查服务协议与 TLS 配置。', 'Protocol or handshake error. Check service protocol and TLS configuration.'],
    UND_ERR_CONNECT_TIMEOUT: ['连接上游服务超时，请检查网络或代理设置后重试。', 'Timed out connecting to upstream service. Check network or proxy settings and retry.'],
    UND_ERR_HEADERS_TIMEOUT: ['等待服务响应头超时，请稍后重试。', 'Timed out waiting for response headers. Retry shortly.'],
    UND_ERR_SOCKET: ['底层网络连接异常关闭，请重试。', 'Underlying network socket closed unexpectedly. Please retry.'],
    ENOENT: ['找不到目标文件、命令或目录，请确认路径或工具是否已安装。', 'Target file, command, or folder was not found. Check the path or installation.'],
    EACCES: ['系统拒绝访问该文件或目录，请检查读写权限。', 'Access denied by the system. Check file or folder permissions.'],
    EPERM: ['当前操作缺少系统权限，请在系统设置中授权后再试。', 'Operation not permitted by the system. Grant permissions and retry.'],
    EISDIR: ['目标路径是一个目录而非文件，请核对选择。', 'Expected a file, but the target path is a folder.'],
    ENOTDIR: ['路径中的某一段不是目录，请核对路径格式。', 'Part of the path is not a folder. Check the path.'],
    EEXIST: ['目标文件或目录已存在，无法重复创建。', 'The target file or folder already exists.'],
    EBUSY: ['目标资源正被占用，请稍候片刻后再试。', 'The resource is currently busy. Try again shortly.'],
    EMFILE: ['本进程打开的文件句柄过多，请关闭部分任务或重启应用后重试。', 'Too many open files in this process. Close some tasks or restart the app.'],
    ENFILE: ['系统打开的文件句柄已达上限，请关闭部分应用后重试。', 'System open-file limit reached. Close other apps and retry.'],
    ENOSPC: ['磁盘可用空间不足，请清理空间后再试。', 'Not enough disk space available. Free up space and retry.'],
    EROFS: ['目标磁盘或目录为只读状态，无法写入。', 'The target disk or folder is read-only and cannot be written.'],
    EXDEV: ['无法跨磁盘卷直接移动该项，请改为复制或选择同卷目录。', 'Cannot move across different disk volumes directly.'],
    ELOOP: ['路径中存在循环符号链接，已停止访问。', 'Too many symbolic link levels detected in the path.'],
    ENAMETOOLONG: ['文件或目录路径过长，请缩短名称后重试。', 'The file or folder path is too long.'],
    ENOTEMPTY: ['目录非空，无法直接移除。', 'The folder is not empty.'],
    EINVAL: ['传入参数或路径格式无效，请核对后重试。', 'Invalid argument or path format. Check and retry.'],
    EIO: ['磁盘或设备读写发生 I/O 异常，请检查设备连接后重试。', 'An input/output error occurred. Check the disk or device connection and retry.'],
    ENOMEM: ['可用内存不足，请关闭部分任务后重试。', 'Not enough memory available. Close some tasks and retry.'],
    EAGAIN: ['系统资源暂时不可用，请稍后再试。', 'Resource temporarily unavailable. Try again shortly.'],
    EWOULDBLOCK: ['操作暂时阻塞，请稍后再试。', 'Operation would block temporarily. Try again shortly.'],
    ESRCH: ['对应的后台进程已不存在，请刷新状态后再试。', 'The target process no longer exists. Refresh state and retry.'],
    EOF: ['数据流意外结束，请重试。', 'Unexpected end of stream. Please retry.'],
    OOM: ['内存不足，请关闭部分任务或精简输入后重试。', 'Out of memory. Close some tasks or trim input and retry.']
  };

  var SAFE_PROSE_ACRONYMS = new Set([
    'HTTP', 'HTTPS', 'API', 'JSON', 'JSONL', 'YAML', 'TOML', 'XML', 'CSV',
    'HTML', 'CSS', 'SVG', 'PNG', 'PDF', 'URL', 'URI', 'CLI', 'GUI', 'SDK',
    'IDE', 'SSH', 'TLS', 'SSL', 'DNS', 'TCP', 'UDP', 'IPC', 'MCP', 'RPC',
    'SSE', 'SQL', 'UTF', 'ASCII', 'JWT', 'RSA', 'PEM', 'UUID', 'DSH', 'BOT',
    'CPU', 'GPU', 'RAM', 'PID', 'UID', 'GID', 'SHA', 'SHA256', 'MD5', 'SSO',
    'MFA', 'OTP', 'PIN', 'DAG', 'SOP', 'ACP'
  ]);

  function stripErrorEnvelope(value) {
    var current = String(value || '').trim();
    for (var i = 0; i < 6; i++) {
      var next = current
        .replace(/^Error invoking remote method\s+['"][^'"]+['"]\s*:\s*/i, '')
        .replace(/^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError)\s*:\s*/, '')
        .trim();
      if (next === current) break;
      current = next;
    }
    return current;
  }

  function isEnvelopeWrapped(value) {
    var trimmed = String(value || '').trim();
    return !!trimmed && stripErrorEnvelope(trimmed) !== trimmed;
  }

  function isRawCodeToken(value) {
    return /^(?=[A-Z0-9_]*[A-Z])(?:[A-Z][A-Z0-9_]{2,}|(?=[A-Z0-9_]{3,}$)[A-Z0-9_]*_[A-Z0-9_]*)$/.test(String(value || '').trim());
  }

  function extractRawCodeTokens(value) {
    var stripped = stripErrorEnvelope(value);
    if (!stripped) return [];
    var re = /(?<![A-Za-z0-9_])(?=[A-Z0-9_]*[A-Z])(?:[A-Z][A-Z0-9_]{2,}|(?=[A-Z0-9_]{3,}(?![A-Za-z0-9_]))[A-Z0-9_]*_[A-Z0-9_]*)(?![A-Za-z0-9_])/g;
    var tokens = [];
    var match;
    while ((match = re.exec(stripped)) !== null) {
      var token = match[0];
      var after = stripped.slice(match.index + token.length);
      var isColonPrefixed = /^\s*[:：]/.test(after);
      var isFilenameWithExt = /^\.[A-Za-z0-9]{1,8}\b/.test(after);
      if (isFilenameWithExt && !isColonPrefixed && !Object.prototype.hasOwnProperty.call(HUMAN_DISCOVERY_ERRORS, token)) {
        continue;
      }
      if (
        Object.prototype.hasOwnProperty.call(HUMAN_DISCOVERY_ERRORS, token) ||
        isColonPrefixed ||
        token.indexOf('_') >= 0 ||
        !SAFE_PROSE_ACRONYMS.has(token)
      ) {
        tokens.push(token);
      }
    }
    return tokens;
  }

  function hasRawCodeLeak(value) {
    var stripped = stripErrorEnvelope(value);
    if (!stripped) return false;
    if (isRawCodeToken(stripped)) return true;
    return extractRawCodeTokens(stripped).length > 0;
  }

  function mapTextToken(text) {
    var stripped = stripErrorEnvelope(text);
    if (!stripped) return null;
    if (isRawCodeToken(stripped) && Object.prototype.hasOwnProperty.call(HUMAN_DISCOVERY_ERRORS, stripped)) {
      return HUMAN_DISCOVERY_ERRORS[stripped];
    }
    var tokens = extractRawCodeTokens(stripped);
    for (var i = 0; i < tokens.length; i++) {
      if (Object.prototype.hasOwnProperty.call(HUMAN_DISCOVERY_ERRORS, tokens[i])) {
        return HUMAN_DISCOVERY_ERRORS[tokens[i]];
      }
    }
    return null;
  }

  function errorText(value, fallback) {
    if (typeof value === 'string' && value) {
      var mappedStr = mapTextToken(value);
      if (mappedStr) return tr(mappedStr[0], mappedStr[1]);
      var strippedStr = stripErrorEnvelope(value);
      if (strippedStr && !hasRawCodeLeak(strippedStr)) return strippedStr;
      return fallback || tr('操作暂时未能完成，请查看技术详情或重试。', 'Could not complete this operation. Check technical details or retry.');
    }
    if (value && typeof value === 'object') {
      var code = typeof value.code === 'string' ? value.code.trim() : '';
      var msg = typeof value.message === 'string' ? value.message.trim() : '';
      var rawMsg = typeof value.rawMessage === 'string' ? value.rawMessage.trim() : '';
      var err = typeof value.error === 'string' ? value.error.trim() : '';
      var mapped = (Object.prototype.hasOwnProperty.call(HUMAN_DISCOVERY_ERRORS, code) ? HUMAN_DISCOVERY_ERRORS[code] : null) ||
        mapTextToken(msg) || mapTextToken(rawMsg) || mapTextToken(err);
      if (mapped) return tr(mapped[0], mapped[1]);
      var strippedMsg = stripErrorEnvelope(msg);
      if (strippedMsg && !hasRawCodeLeak(strippedMsg)) return strippedMsg;
      var strippedErr = stripErrorEnvelope(err);
      if (strippedErr && !hasRawCodeLeak(strippedErr)) return strippedErr;
    }
    return fallback || tr('操作暂时未能完成，请查看技术详情或重试。', 'Could not complete this operation. Check technical details or retry.');
  }

  function errorDetailText(value) {
    if (!value) return '';
    if (typeof value === 'string') return (hasRawCodeLeak(value) || isEnvelopeWrapped(value)) ? value.trim() : '';
    if (typeof value === 'object') {
      var parts = [];
      var code = value.code ? String(value.code).trim() : '';
      var rawMsg = typeof value.rawMessage === 'string' && value.rawMessage.trim()
        ? value.rawMessage.trim()
        : (typeof value.message === 'string' ? value.message.trim() : '');
      var rawErr = typeof value.error === 'string' ? value.error.trim() : '';
      if (code) parts.push(tr('错误码：', 'Code: ') + code);
      if (rawMsg && (!code || rawMsg !== code) && (code || value.rawMessage || hasRawCodeLeak(rawMsg) || isEnvelopeWrapped(rawMsg) || value.detail || value.recoveryAction)) {
        parts.push(rawMsg);
      } else if (rawErr && (!code || rawErr !== code) && (code || hasRawCodeLeak(rawErr) || isEnvelopeWrapped(rawErr) || value.detail || value.recoveryAction)) {
        parts.push(rawErr);
      }
      if (value.detail) {
        var detailStr = String(value.detail).trim();
        if (detailStr && detailStr !== rawMsg && detailStr !== rawErr && detailStr !== parts.join(' · ')) {
          parts.push(detailStr);
        }
      }
      if (value.path) parts.push(String(value.path));
      if (value.recoveryAction) parts.push(tr('恢复建议：', 'Recovery: ') + String(value.recoveryAction));
      return parts.join(' · ');
    }
    return '';
  }

  function normalizeErrorPair(error, fallback) {
    if (!error) return { message: '', detail: '' };
    if (typeof error === 'string') {
      return { message: errorText(error, fallback), detail: errorDetailText(error) };
    }
    return {
      message: errorText(error, fallback),
      detail: errorDetailText(error) || (error && error.detail ? String(error.detail).trim() : '')
    };
  }

  function renderDetailsNode(detail) {
    if (!detail) return null;
    var node = el('details', 'owld-error-details');
    node.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
    node.appendChild(el('code', '', String(detail)));
    return node;
  }

  function validateScope(scope) {
    if (!scope || !scope.spaceId || scope.scopeRevision === undefined || scope.scopeRevision === null) {
      throw new Error(tr('当前工作空间范围不可用。', 'The current workspace scope is unavailable.'));
    }
  }

  function validateResponse(result, scope, requireOk) {
    if (!result || typeof result !== 'object') throw new Error(tr('未收到本机发现回执。', 'No local discovery response was received.'));
    if (result.ok === false || requireOk && result.ok !== true) {
      var err = new Error(errorText(result, tr('本机发现服务未确认此操作。', 'The local discovery service did not confirm this action.')));
      if (result.code) err.code = String(result.code);
      if (result.rawMessage || result.message) err.rawMessage = String(result.rawMessage || result.message);
      err.detail = errorDetailText(result);
      throw err;
    }
    var responseScope = result.scope || result;
    if (responseScope.spaceId !== undefined && String(responseScope.spaceId) !== String(scope.spaceId) ||
        responseScope.scopeRevision !== undefined && String(responseScope.scopeRevision) !== String(scope.scopeRevision)) {
      throw new Error(tr('工作空间已变化，已忽略过期回执。', 'The workspace changed; the stale response was ignored.'));
    }
    return result;
  }

  function resolveBridge(methodName) {
    if (methodName) {
      if (root.api && typeof root.api[methodName] === 'function') return root.api;
      if (root.grokbot && typeof root.grokbot[methodName] === 'function') return root.grokbot;
    }
    if (root.api && typeof root.api.localDiscovery === 'function') return root.api;
    if (root.grokbot && typeof root.grokbot.localDiscovery === 'function') return root.grokbot;
    return root.grokbot || root.api || null;
  }

  function invoke(action, input, scope) {
    validateScope(scope);
    var api = resolveBridge('localDiscovery');
    if (!api || typeof api.localDiscovery !== 'function') {
      return Promise.reject(new Error(tr('本机发现服务暂不可用。', 'Local discovery is not available yet.')));
    }
    var request = Object.assign({ scope: {
      spaceId: String(scope.spaceId), scopeRevision: scope.scopeRevision
    } }, input || {});
    return Promise.resolve().then(function () {
      return api.localDiscovery(action, request);
    }).catch(function (err) {
      var normalized = new Error(errorText(err, tr('本机发现服务暂未完成此操作，请查看技术详情或重试。', 'Local discovery could not complete this action. Check technical details or retry.')));
      if (err && err.code) normalized.code = String(err.code);
      if (err && typeof err === 'object' && (err.rawMessage || err.message)) normalized.rawMessage = String(err.rawMessage || err.message);
      else if (typeof err === 'string') normalized.rawMessage = err;
      normalized.detail = errorDetailText(err) || (err && err.detail ? String(err.detail).trim() : '') || '';
      throw normalized;
    }).then(function (result) {
      return validateResponse(result, scope, action !== 'state');
    });
  }

  function threadRefFrom(result) {
    if (result && result.threadRef && result.threadRef.type && result.threadRef.id !== undefined) return result.threadRef;
    if (result && result.entity && result.entity.type === 'Thread' && result.entity.id !== undefined) return { type: 'Thread', id: result.entity.id };
    if (result && result.threadId !== undefined && result.threadId !== null) return { type: 'Thread', id: result.threadId };
    return null;
  }

  function projectChat(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('projectChat', {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      title: options.title ? String(options.title) : undefined
    }, scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('项目会话没有返回可打开的会话引用。', 'Project chat did not return a thread reference that can be opened.')));
      return result;
    });
  }

  function openProjectThread(options) {
    options = options || {};
    var scope = options.scope;
    var payload = {
      spaceId: scope && scope.spaceId,
      scopeRevision: scope && scope.scopeRevision,
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      executionChoice: options.executionChoice ? String(options.executionChoice) : undefined,
      rootId: options.rootId ? String(options.rootId) : undefined,
      threadId: options.threadId ? String(options.threadId) : undefined,
      preferFresh: options.preferFresh === true,
      title: options.title ? String(options.title) : undefined
    };
    var targetBridge = resolveBridge('projectConversationOpen');
    var call = targetBridge && typeof targetBridge.projectConversationOpen === 'function'
      ? Promise.resolve(targetBridge.projectConversationOpen(payload)).then(function (result) {
          if (!result || result.ok !== true) {
            var error = new Error(errorText(result, tr('未能打开工程对话。', 'Could not open project conversation.')));
            if (result && result.code) error.code = result.code;
            if (result && (result.rawMessage || result.message || result.error)) error.rawMessage = String(result.rawMessage || result.message || result.error);
            var detail = errorDetailText(result);
            if (detail) error.detail = detail;
            throw error;
          }
          return result;
        })
      : invoke('openProjectThread', payload, scope);
    return call.then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('未能打开工程对话。', 'Could not open project conversation.')));
      return result;
    });
  }

  function projectSessions(options) {
    options = options || {};
    var scope = options.scope;
    var targetBridge = resolveBridge('projectConversationSessions');
    if (!scope || !targetBridge || typeof targetBridge.projectConversationSessions !== 'function') {
      return Promise.resolve({ ok: true, studioThreads: [], nativeSessions: [] });
    }
    return Promise.resolve(targetBridge.projectConversationSessions({
      spaceId: scope.spaceId,
      scopeRevision: scope.scopeRevision,
      projectId: String(options.projectId || ''),
      agentFilter: options.agentFilter ? String(options.agentFilter) : 'all'
    })).then(function (result) {
      if (!result || result.ok !== true) {
        var error = new Error(errorText(result, tr('读取工程会话失败。', 'Could not load project sessions.')));
        if (result && result.code) error.code = result.code;
        if (result && (result.rawMessage || result.message || result.error)) error.rawMessage = String(result.rawMessage || result.message || result.error);
        var detail = errorDetailText(result);
        if (detail) error.detail = detail;
        throw error;
      }
      return result;
    });
  }

  function openRecentProject(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('openRecentProject', {
      projectId: options.projectId ? String(options.projectId) : undefined,
      canonicalPath: options.canonicalPath ? String(options.canonicalPath) : undefined,
      name: options.name ? String(options.name) : undefined,
      operationId: String(options.operationId || operationId())
    }, scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('未能打开工程对话。', 'Could not open project conversation.')));
      return result;
    });
  }

  function recentProjects(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('recentProjects', {
      limit: Number.isFinite(Number(options.limit)) ? Number(options.limit) : 8
    }, scope);
  }

  function backgroundRefresh(options) {
    options = options || {};
    return invoke('backgroundRefresh', { force: options.force === true }, options.scope);
  }

  function continueHistory(options) {
    options = options || {};
    var historyRef = options.historyRef || {};
    if (!options.scope || String(options.scope.spaceId) !== 'personal') {
      return Promise.reject(new Error(tr('仅个人空间支持智能体历史接续。', 'Agent history continuation is available in the personal space only.')));
    }
    var resultInput = {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      sourceId: String(historyRef.sourceId || options.sourceId || ''),
      sourceThreadId: String(historyRef.sourceThreadId || historyRef.threadId || options.sourceThreadId || options.threadId || ''),
      explicitSelection: true
    };
    if (options.title) resultInput.title = String(options.title);
    if (options.participatingBotId) resultInput.participatingBotId = String(options.participatingBotId);
    if (options.mode === 'execute') {
      if (typeof options.executionChoice !== 'string' || !options.executionChoice) {
        return Promise.reject(new Error(tr('请选择执行智能体。', 'Choose an execution agent.')));
      }
      resultInput.mode = 'execute';
      resultInput.executionChoice = options.executionChoice;
    }
    return invoke('continueHistory', resultInput, options.scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('接续没有返回可打开的新 Bot Studio 会话。', 'Continuation did not return a new Bot Studio thread that can be opened.')));
      if (result.nativeResume === true || options.mode === 'execute' && (result.nativeResume !== false || result.mode !== 'history-execution-pending')) {
        throw new Error(tr('接续回执未确认所选的新会话。', 'The continuation receipt did not confirm the selected new session.'));
      }
      return result;
    });
  }

  function continueNative(options) {
    options = options || {};
    var historyRef = options.historyRef || {};
    var mode = String(options.mode || '');
    if (mode !== 'fork' && mode !== 'resume') {
      return Promise.reject(new Error(tr('请选择原生分支或原会话接续方式。', 'Choose a native fork or original-session continuation mode.')));
    }
    if (!options.scope || String(options.scope.spaceId) !== 'personal') {
      return Promise.reject(new Error(tr('仅个人空间支持原生接续。', 'Native continuation is available in the personal space only.')));
    }
    var resultInput = {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      sourceId: String(historyRef.sourceId || options.sourceId || ''),
      sourceThreadId: String(historyRef.sourceThreadId || historyRef.threadId || options.sourceThreadId || options.threadId || ''),
      explicitSelection: true,
      mode: mode
    };
    if (options.title) resultInput.title = String(options.title);
    return invoke('continueNative', resultInput, options.scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('原生接续没有返回可打开的 Bot Studio 会话。', 'Native continuation did not return an Bot Studio thread that can be opened.')));
      var expectedMode = mode === 'fork' ? 'native-fork-pending' : 'native-resume-pending';
      if (result.nativeResume !== false || result.mode !== expectedMode) {
        throw new Error(tr('接续回执未确认待发送绑定。', 'The continuation receipt did not confirm a pending binding.'));
      }
      return result;
    });
  }

  function openOverviewWeb(options) {
    options = options || {};
    var scope = options.scope;
    var payload = {};
    var defBot = options.defaultBotId || options.botId;
    if (defBot) payload.defaultBotId = String(defBot);
    return invoke('openOverviewWeb', payload, scope);
  }

  function openHandoff(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('openHandoff', {
      projectId: String(options.projectId || ''),
      format: options.format === 'md' ? 'md' : 'html',
      botId: options.botId ? String(options.botId) : undefined
    }, scope);
  }

  function generateHandoff(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('generateHandoff', {
      projectId: options.projectId ? String(options.projectId) : undefined,
      projectIds: Array.isArray(options.projectIds) ? options.projectIds.map(String) : undefined,
      botId: options.botId ? String(options.botId) : undefined
    }, scope);
  }

  function listHandoffs(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('listHandoffs', {
      botId: options.botId ? String(options.botId) : undefined
    }, scope);
  }

  function stateObject(result) {
    if (!result || typeof result !== 'object') return { status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false };
    return Object.assign({ status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false }, result, {
      roots: Array.isArray(result.roots) ? result.roots : [],
      inventory: result.inventory || null,
      proposal: result.proposal || null
    });
  }

  function formatCount(value) {
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'number' && isFinite(value)) return value;
    return null;
  }

  function rootLabel(item) {
    if (typeof item === 'string') return item;
    return String(item && (item.path || item.canonicalPath || item.name || item.id) || '');
  }

  function projectLabel(project) {
    return String(project && (project.name || project.title || project.canonicalPath || project.path || project.id) || '');
  }

  function botLabel(bot) {
    var name = String(bot && (bot.name || bot.title || bot.id) || '');
    var role = String(bot && bot.role || '');
    return role ? name + ' — ' + role : name;
  }

  function statusLabel(status) {
    var labels = {
      idle: ['尚未开始', 'Not started'], scanning: ['扫描中', 'Scanning'], scanned: ['扫描完成', 'Scan complete'],
      analyzing: ['分析中', 'Analyzing'], ready: ['建议已就绪', 'Recommendations ready'], applying: ['正在初始化', 'Applying initialization'],
      applied: ['组织空间方案已应用', 'Organization plan applied'], failed: ['失败', 'Failed'], cancelled: ['已停止', 'Stopped']
    };
    var pair = labels[String(status || '')];
    return pair ? tr(pair[0], pair[1]) : String(status || '');
  }

  function currentWorkspaceMatches(options) {
    if (typeof options.getCurrentScope !== 'function') return true;
    var current = options.getCurrentScope();
    return !!current && String(current.spaceId) === String(options.scope.spaceId) &&
      String(current.scopeRevision) === String(options.scope.scopeRevision);
  }

  function DiscoveryDialog(options) {
    this.options = options || {};
    this.scope = options.scope;
    this.projects = Array.isArray(options.projects) ? options.projects : [];
    this.state = { status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false };
    this.draftProposal = null;
    this.lastAction = '';
    this.operationIds = Object.create(null);
    this.actionError = '';
    this.actionErrorDetail = '';
    this.stateError = '';
    this.stateErrorDetail = '';
    this.stateLoaded = false;
    this.stateLoading = true;
    this.stateRequest = 0;
    this.pendingFocusKey = '';
    this.exportReceipt = null;
    this.localAction = '';
    this.stopPending = false;
    this.stopRequest = false;
    this.pollTimer = 0;
    this.polling = false;
    this.closed = false;
    this.projectPreview = null;
    this.projectPreviewError = '';
    this.projectPreviewDetail = '';
    this.projectImportError = '';
    this.projectImportErrorDetail = '';
    this.projectImportDraft = new Map();
    this.localProjectImportOpen = false;
    this.projectImportRequest = null;
    this.projectImportReceipt = null;
    this.preselectedScanId = '';
    this.projectSort = 'priority';
    this.assignmentReviewOpen = true;
    this.overviewReceipt = null;
    this.overviewError = '';
    this.overviewErrorDetail = '';
    this.scanSettingsOpen = null;
    this.moreActionsOpen = false;
    this.unavailableAgentsOpen = false;
    this.diagnosticsOpen = false;
    this.priorFocus = root.document.activeElement;
    this._onKeyDown = this.onKeyDown.bind(this);
    var bgSelf = this;
    var bridgeApi = resolveBridge('onLocalDiscoveryUpdated');
    this._unsubBg = bridgeApi && typeof bridgeApi.onLocalDiscoveryUpdated === 'function'
      ? bridgeApi.onLocalDiscoveryUpdated(function (payload) {
          if (bgSelf.closed || bgSelf.isBusy() || bgSelf.isRunning()) return;
          if (!payload || !payload.spaceId || payload.spaceId === bgSelf.scope?.spaceId) {
            var reason = payload && payload.reason ? String(payload.reason) : '';
            if (!reason || reason === 'web-overview-imported' || reason === 'handoff-delivered' || reason === 'project-attached') {
              bgSelf.projectPreview = null;
              bgSelf.preselectedScanId = '';
              bgSelf.clearProjectPreviewError();
            }
            bgSelf.loadState(true);
          }
        })
      : null;
    this.mount();
  }

  DiscoveryDialog.prototype.setActionError = function (error, fallback) {
    var pair = normalizeErrorPair(error, fallback);
    this.actionError = pair.message;
    this.actionErrorDetail = pair.detail;
  };

  DiscoveryDialog.prototype.clearActionError = function () {
    this.actionError = '';
    this.actionErrorDetail = '';
  };

  DiscoveryDialog.prototype.setStateError = function (error, fallback) {
    var pair = normalizeErrorPair(error, fallback);
    this.stateError = pair.message;
    this.stateErrorDetail = pair.detail;
  };

  DiscoveryDialog.prototype.clearStateError = function () {
    this.stateError = '';
    this.stateErrorDetail = '';
  };

  DiscoveryDialog.prototype.setProjectPreviewError = function (error, fallback) {
    var pair = normalizeErrorPair(error, fallback);
    this.projectPreviewError = pair.message;
    this.projectPreviewDetail = pair.detail;
  };

  DiscoveryDialog.prototype.clearProjectPreviewError = function () {
    this.projectPreviewError = '';
    this.projectPreviewDetail = '';
  };

  DiscoveryDialog.prototype.setProjectImportError = function (error, fallback) {
    var pair = normalizeErrorPair(error, fallback);
    this.projectImportError = pair.message;
    this.projectImportErrorDetail = pair.detail;
  };

  DiscoveryDialog.prototype.clearProjectImportError = function () {
    this.projectImportError = '';
    this.projectImportErrorDetail = '';
  };

  DiscoveryDialog.prototype.setOverviewError = function (error, fallback) {
    var pair = normalizeErrorPair(error, fallback);
    this.overviewError = pair.message;
    this.overviewErrorDetail = pair.detail;
  };

  DiscoveryDialog.prototype.clearOverviewError = function () {
    this.overviewError = '';
    this.overviewErrorDetail = '';
  };

  DiscoveryDialog.prototype.activeErrorDetail = function () {
    if (this.stateLoading || this.stopPending) return '';
    if (!this.isRunning() && ['scan', 'analyze', 'apply', 'importProjects', 'openOverviewWeb'].indexOf(this.localAction) >= 0) return '';
    if (this.actionError) return this.actionErrorDetail || '';
    if (!this.isRunning() && this.localAction === 'previewProjects') return '';
    if (this.projectImportError) return this.projectImportErrorDetail || '';
    if (this.overviewError) return this.overviewErrorDetail || '';
    if (this.stateError) return this.stateErrorDetail || '';
    if (this.projectImportReceipt || this.state.status === 'cancelled') return '';
    return this.state.error ? errorDetailText(this.state.error) : '';
  };

  DiscoveryDialog.prototype.mount = function () {
    var self = this;
    this.overlay = el('div', 'owld-overlay');
    this.dialog = el('section', 'owld-dialog');
    this.dialog.dataset.owldModal = 'true';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-labelledby', 'owld-title');
    this.dialog.tabIndex = -1;
    var header = el('header', 'owld-header');
    var titleGroup = el('div', 'owld-title-group');
    var title = el('h2', '', tr('扫描本机', 'Scan this computer'));
    title.id = 'owld-title';
    titleGroup.appendChild(title);
    titleGroup.appendChild(el('p', '', tr('从本机历史或所选目录发现工程，为工程选择 BOT。', 'Find projects in local history or selected folders, then choose a BOT.')));
    header.appendChild(titleGroup);
    this.closeButton = button(tr('关闭', 'Close'), 'owld-close', function () { self.requestClose(); });
    this.closeButton.dataset.owldAction = 'close';
    this.closeButton.setAttribute('aria-label', tr('关闭扫描面板', 'Close scan panel'));
    header.appendChild(this.closeButton);
    this.dialog.appendChild(header);
    this.content = el('div', 'owld-content');
    this.dialog.appendChild(this.content);
    this.footer = el('footer', 'owld-footer');
    this.status = el('div', 'owld-status');
    this.statusText = el('span', 'owld-status-label');
    this.statusText.setAttribute('role', 'status');
    this.statusDetailsMount = el('div', 'owld-status-details');
    this.progress = el('div', 'owld-progress-detail');
    this.status.append(this.statusText, this.statusDetailsMount, this.progress);
    this.footerLeft = el('div', 'owld-footer-left');
    this.footerRight = el('div', 'owld-footer-right');
    this.footer.append(this.status, this.footerLeft, this.footerRight);
    this.dialog.appendChild(this.footer);
    this.overlay.appendChild(this.dialog);
    root.document.body.appendChild(this.overlay);
    root.document.addEventListener('keydown', this._onKeyDown, true);
    this.render();
    this.dialog.focus();
    this.loadState().then(function (loaded) {
      var connections = self.state.agentConnections;
      var historyAvailable = connections?.managed === true
        ? connections.connections?.some(function (row) { return row.available; })
        : !self.options.webFirst || self.state.agentOptions?.some(function (row) { return row.available; });
      if (loaded && historyAvailable && self.options.discoverHistory === true && !self.canReviewProjects() && self.canStartDiscovery()) self.discoverHistory();
    });
  };

  DiscoveryDialog.prototype.isBusy = function () {
    return this.stateLoading || !!this.localAction || this.stopPending || this.isRunning();
  };

  DiscoveryDialog.prototype.isRunning = function () {
    return busyStatuses.indexOf(String(this.state.status || '')) >= 0;
  };

  DiscoveryDialog.prototype.applicationComplete = function () {
    return String(this.state.application && this.state.application.status || '') === 'complete';
  };

  DiscoveryDialog.prototype.planLocked = function () {
    return this.state.status === 'applied' || this.state.applyStarted === true;
  };

  DiscoveryDialog.prototype.canStartDiscovery = function () {
    return this.stateLoaded && (this.state.applyStarted !== true || this.applicationComplete());
  };

  DiscoveryDialog.prototype.syncState = function (result, action) {
    var previousConnections = this.state.agentConnections;
    var connections = result.agentConnections;
    function connectionKeys(state) {
      return (state.connections || []).map(function (row) { return row.id + ':' + (row.available !== false); }).sort().join(',');
    }
    var connectionChanged = previousConnections?.managed === true && connections?.managed === true &&
      connectionKeys(previousConnections) !== connectionKeys(connections);
    if (this.state.inventory?.id !== result.inventory?.id && result.inventory?.id) {
      this.scanSettingsOpen = false;
      this.unavailableAgentsOpen = false;
      this.diagnosticsOpen = false;
    }
    if (this.state.inventory?.id !== result.inventory?.id) {
      this.projectPreview = null;
      this.localProjectImportOpen = false;
      this.clearProjectPreviewError();
      this.clearProjectImportError();
      this.clearOverviewError();
      this.overviewReceipt = null;
      this.projectImportDraft.clear();
      this.projectImportRequest = null;
      this.projectImportReceipt = null;
      this.preselectedScanId = '';
    } else if (this.projectPreview && result.status !== 'analyzing' && this.projectPreviewProfileId !== (result.profileId || '')) {
      this.projectPreview = null;
      this.projectImportRequest = null;
      this.clearProjectPreviewError();
      this.projectImportDraft.forEach(function (draft) {
        if (draft.botChoice === createRecommendedBot) draft.botChoice = importProjectOnly;
      });
    } else if (['scan', 'analyze', 'apply'].indexOf(action) >= 0) {
      this.clearProjectImportError();
      this.clearOverviewError();
    }
    this.state = stateObject(result);
    this.stateLoaded = true;
    this.clearStateError();
    if (!this.isRunning()) this.stopPending = false;
    if (this.state.proposal) {
      if (!this.draftProposal || this.state.applyStarted === true || action === 'analyze' || action === 'import') {
        this.draftProposal = clone(this.state.proposal);
      }
    } else if (this.state.applyStarted !== true) {
      this.draftProposal = null;
    }
    if (connectionChanged && typeof this.options.onAgentConnectionsChanged === 'function') this.options.onAgentConnectionsChanged();
  };

  DiscoveryDialog.prototype.ensureScope = function () {
    if (this.closed) throw new Error(tr('扫描面板已关闭。', 'The scan panel is closed.'));
    if (!currentWorkspaceMatches(this.options)) throw new Error(tr('工作空间已切换，请关闭并重新打开扫描面板。', 'The workspace changed. Close and reopen the scan panel.'));
  };

  DiscoveryDialog.prototype.loadState = function (poll) {
    var self = this;
    var ticket = ++this.stateRequest;
    if (!poll) {
      this.stateLoading = true;
      this.clearActionError();
      this.clearProjectImportError();
      this.clearOverviewError();
      this.clearStateError();
      this.render();
    }
    function isCurrent() { return !self.closed && ticket === self.stateRequest; }
    return Promise.resolve().then(function () {
      self.ensureScope();
      return invoke('state', {}, self.scope);
    }).then(function (result) {
      if (!isCurrent()) return false;
      self.ensureScope();
      self.syncState(result, 'state');
      if (!poll) {
        self.clearActionError();
        self.clearProjectImportError();
        self.clearOverviewError();
      }
      self.releaseCompletedOperation();
      return true;
    }).catch(function (error) {
      if (isCurrent()) self.setStateError(error, poll
        ? tr('无法更新扫描进度。', 'Unable to refresh discovery progress.')
        : tr('无法读取扫描状态。', 'Unable to read discovery state.'));
      return false;
    }).finally(function () {
      if (!isCurrent()) return;
      if (!poll) self.stateLoading = false;
      self.render();
      if (!poll) self.startPollingIfNeeded();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.releaseCompletedOperation = function () {
    if (this.state.status === 'failed' || busyStatuses.indexOf(String(this.state.status || '')) >= 0) return;
    if (this.state.applyStarted === true && (this.state.status === 'cancelled' || this.state.status === 'failed')) return;
    if (this.lastAction) this.operationIds[this.lastAction] = '';
  };

  DiscoveryDialog.prototype.startPollingIfNeeded = function () {
    var self = this;
    if (this.closed || this.pollTimer || this.polling || this.stopRequest || !this.isRunning()) return;
    if (!currentWorkspaceMatches(this.options)) return;
    this.pollTimer = root.setTimeout(function () {
      self.pollTimer = 0;
      if (self.closed || self.polling || self.stopRequest || !self.isRunning()) return;
      var ticket = {};
      self.polling = ticket;
      self.loadState(true).finally(function () {
        if (self.polling === ticket) self.polling = false;
        self.startPollingIfNeeded();
      });
    }, 850);
  };

  DiscoveryDialog.prototype.runAction = function (action, input, options) {
    var self = this;
    options = options || {};
    try { this.ensureScope(); } catch (error) { this.clearProjectImportError(); this.clearStateError(); this.setActionError(error); this.render(); return Promise.resolve(false); }
    if (this.isBusy()) return Promise.resolve(false);
    if (!this.operationIds[action] || options.newOperation) this.operationIds[action] = operationId();
    this.localAction = action;
    this.lastAction = action;
    this.clearActionError();
    this.clearProjectImportError();
    this.clearOverviewError();
    this.clearStateError();
    this.exportReceipt = null;
    this.render();
    return invoke(action, Object.assign({ operationId: this.operationIds[action] }, input || {}), this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      if (result.roots || result.inventory || result.proposal || result.status) {
        self.syncState(result, action);
      } else if (action !== 'export') {
        return self.loadState().then(function (loaded) {
          if (!loaded && action === 'apply') throw new Error(tr('没有收到初始化回执。', 'No initialization receipt was received.'));
          return true;
        });
      }
      if (action === 'apply' && ['applying', 'applied', 'failed', 'cancelled'].indexOf(String(self.state.status)) < 0) {
        throw new Error(tr('初始化回执没有可识别的状态。', 'The initialization receipt did not include a recognized status.'));
      }
      if (action === 'export' && result.canceled !== true) {
        if (result.path) self.exportReceipt = { path: String(result.path) };
        else if (result.json !== undefined) self.exportReceipt = { json: result.json, fileName: result.fileName };
        else throw new Error(tr('导出服务没有返回文件路径或 JSON 内容。', 'Export did not return a file path or JSON content.'));
      }
      if (action === 'export' || action === 'chooseRoots' || busyStatuses.indexOf(String(self.state.status || '')) < 0 && self.state.status !== 'failed') {
        self.operationIds[action] = '';
      }
      self.clearActionError();
      self.clearProjectImportError();
      self.clearOverviewError();
      self.clearStateError();
      if ((action === 'apply' || action === 'import') && typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
        try { root.dispatchEvent(new root.CustomEvent('openbot:projects-updated', { detail: { reason: 'discovery-' + action } })); } catch (_) {}
      }
      return true;
    }).catch(function (error) {
      if (!self.closed) {
        self.setActionError(error, tr('操作失败，请检查状态后重试。', 'The operation failed. Check the status, then retry.'));
        if (['scan', 'analyze', 'apply'].indexOf(action) >= 0 && self.state.status === 'failed' && self.state.error) {
          self.setActionError(self.state.error, self.actionError);
        }
      }
      return false;
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
      self.startPollingIfNeeded();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.chooseRoots = function () {
    return this.runAction('chooseRoots', {}, { newOperation: true });
  };

  DiscoveryDialog.prototype.discoverHistory = function () {
    return this.runAction('discoverHistory', {});
  };

  DiscoveryDialog.prototype.importProfile = function () { return this.runAction('import', {}); };

  DiscoveryDialog.prototype.canReviewProjects = function () {
    var inventory = this.state.inventory;
    return this.canStartDiscovery() && inventory?.id && inventory.status !== 'aborted' && inventory.projects?.length > 0;
  };

  DiscoveryDialog.prototype.defaultBotId = function () {
    return String((this.options && (this.options.defaultBotId || this.options.botId)) || '').trim();
  };

  DiscoveryDialog.prototype.openWebOverview = function () {
    var self = this;
    if (this.closed || this.isBusy()) return Promise.resolve(false);
    try { this.ensureScope(); } catch (error) { this.setOverviewError(error); this.render(); return Promise.resolve(false); }
    this.clearOverviewError();
    this.overviewReceipt = null;
    this.localAction = 'openOverviewWeb';
    this.render();
    return openOverviewWeb({ scope: this.scope, defaultBotId: this.defaultBotId() }).then(function (result) {
      if (self.closed) return false;
      self.overviewReceipt = result;
      return true;
    }).catch(function (error) {
      if (!self.closed) {
        self.setOverviewError(error, tr('暂时无法打开工程发现网页总览。', 'Could not open discovery web overview.'));
      }
      return false;
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
    });
  };

  DiscoveryDialog.prototype.autoPreselectDiscoveredProjects = function (preview) {
    if (!preview || !Array.isArray(preview.projects) || !preview.scanId || this.preselectedScanId === preview.scanId) return;
    this.preselectedScanId = preview.scanId;
    var bots = Array.isArray(preview.bots) ? preview.bots : [];
    var defaultBotRefId = resolveDefaultBotRefId(this, bots);
    var preselectedCount = 0;
    for (var i = 0; i < preview.projects.length; i++) {
      var project = preview.projects[i];
      if (!project || !project.id) continue;
      var readyRoots = readyNewRoots(project);
      if (!readyRoots.length) continue;
      var draft = choiceFor(this, project.id);
      if (draft.paths.size > 0) {
        preselectedCount += 1;
        continue;
      }
      readyRoots.forEach(function (row) { draft.paths.add(row.path); });
      preselectedCount += 1;
      if (!draft.botChoice) {
        if (recommendedDiscoveredChoice(project, bots, preview.discoveredBots, draft.paths)) continue;
        var recRefId = project.recommendedBot && project.recommendedBot.botRef ? String(project.recommendedBot.botRef.id || '') : '';
        var hasRec = !!recRefId && bots.some(function (bot) { return bot && bot.ref && String(bot.ref.id || '') === recRefId; });
        if (hasRec) draft.botChoice = recRefId;
        else if (defaultBotRefId) draft.botChoice = defaultBotRefId;
      }
    }
    if (preselectedCount === 0 && defaultBotRefId) {
      var unboundBudget = 5;
      for (var j = 0; j < preview.projects.length && unboundBudget > 0; j++) {
        var candidate = preview.projects[j];
        if (!candidate || !candidate.id || isProjectBoundToBotRef(candidate, defaultBotRefId)) continue;
        var candidateRoots = (Array.isArray(candidate.roots) ? candidate.roots : []).filter(function (row) {
          return row && row.path && row.status !== 'changed';
        });
        if (!candidateRoots.length) continue;
        var existingDraft = choiceFor(this, candidate.id);
        if (existingDraft.paths.size > 0) {
          unboundBudget -= 1;
          continue;
        }
        candidateRoots.forEach(function (row) { existingDraft.paths.add(row.path); });
        if (!existingDraft.botChoice) existingDraft.botChoice = defaultBotRefId;
        unboundBudget -= 1;
      }
    }
  };

  function readyNewRoots(project) {
    if (project.status === 'existing' || project.existingProjects?.length) return [];
    return (project.roots || []).filter(function (row) { return row?.path && row.status !== 'changed' && !row.existingProjects?.length; });
  }

  DiscoveryDialog.prototype.loadProjectPreview = function (retry) {
    var self = this;
    if (this.closed || this.isBusy() || !this.canReviewProjects() || !currentWorkspaceMatches(this.options) ||
        this.projectPreview || this.projectPreviewError && !retry) return;
    var scanId = this.state.inventory.id;
    this.clearProjectPreviewError();
    this.localAction = 'previewProjects';
    this.render();
    var defBotId = this.defaultBotId();
    return invoke('previewProjects', defBotId ? { defaultBotId: defBotId } : {}, this.scope).then(function (result) {
      if (self.closed || self.state.inventory?.id !== scanId) return;
      self.ensureScope();
      if (result.scanId !== scanId || !Array.isArray(result.projects)) {
        throw new Error(tr('工程列表已变化，请重新扫描。', 'The project list changed. Scan the folders again.'));
      }
      self.projectPreview = result;
      self.projectPreviewProfileId = self.state.profileId || '';
      self.autoPreselectDiscoveredProjects(result);
    }).catch(function (error) {
      if (!self.closed) {
        self.setProjectPreviewError(error);
      }
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
    });
  };

  function choiceFor(dialog, projectId) {
    if (!dialog.projectImportDraft.has(projectId)) {
      dialog.projectImportDraft.set(projectId, { paths: new Set(), targetId: '', botChoice: '', profileOpen: false });
    }
    return dialog.projectImportDraft.get(projectId);
  }

  function projectImportTargets(project, selectedRoots) {
    var registered = Array.isArray(project.existingProjects) ? project.existingProjects : [];
    var bound = selectedRoots.filter(function (item) { return item.existingProjects?.length; });
    var exactIds = new Set(bound.flatMap(function (item) {
      return item.existingProjects.map(function (existing) { return existing.id; });
    }));
    var matching = registered.filter(function (target) {
      return bound.every(function (item) { return item.existingProjects.some(function (existing) { return existing.id === target.id; }); });
    });
    return { choices: matching, exactProjectId: exactIds.size === 1 ? exactIds.values().next().value : null,
      needsChoice: registered.length > 0 && exactIds.size !== 1,
      conflict: bound.length > 0 && matching.length === 0, canCreate: bound.length === 0 };
  }

  function projectImportDestination(target, draft) {
    if (target.conflict) return undefined;
    if (target.needsChoice && draft.targetId === 'new' && target.canCreate || !target.needsChoice && !target.exactProjectId) return null;
    var id = target.needsChoice ? draft.targetId : target.exactProjectId;
    return target.choices.find(function (project) { return project.id === id; });
  }

  function resolveDefaultBotRefId(dialog, bots) {
    var defaultBotId = dialog && typeof dialog.defaultBotId === 'function' ? String(dialog.defaultBotId() || '') : '';
    if (!defaultBotId || !Array.isArray(bots)) return '';
    var matched = bots.find(function (bot) {
      return bot && ((bot.ref && String(bot.ref.id || '') === defaultBotId) ||
        (bot.botId && String(bot.botId) === defaultBotId) ||
        (bot.id && String(bot.id) === defaultBotId));
    });
    return matched && matched.ref ? String(matched.ref.id || '') : '';
  }

  function destinationHasBotRef(destination, botRefId) {
    if (!botRefId || !destination || !Array.isArray(destination.bots)) return false;
    return destination.bots.some(function (bot) {
      return bot && bot.ref && String(bot.ref.id || '') === String(botRefId);
    });
  }

  function isProjectBoundToBotRef(project, botRefId) {
    if (!botRefId || !project) return false;
    var existing = Array.isArray(project.existingProjects) ? project.existingProjects : [];
    return existing.some(function (dest) { return destinationHasBotRef(dest, botRefId); });
  }

  function discoveredBotsForProject(project, discoveredBots) {
    return (discoveredBots || []).filter(function (bot) {
      return !bot.projectIds?.length || bot.projectIds.includes(project.id);
    });
  }

  function discoveredBotChoice(bot, bots, projectId, rootPaths) {
    if (!bot) return '';
    if (bot.alreadyImportedBotId) {
      return bots.find(function (saved) {
        return saved.botId === bot.alreadyImportedBotId && saved.available !== false;
      })?.ref?.id || '';
    }
    if (bot.configAvailable !== true || bot.matchedRoots?.length && !bot.matchedRoots.some(function (match) {
      return match.projectId === projectId && rootPaths.has(match.rootPath);
    })) return '';
    return discoveredBotPrefix + bot.id;
  }

  function recommendedDiscoveredChoice(project, bots, discoveredBots, rootPaths) {
    var recommended = project.recommendedDiscoveredBot;
    if (recommended?.matchKind !== 'path') return '';
    var bot = discoveredBotsForProject(project, discoveredBots).find(function (row) { return row.id === recommended.id; });
    return discoveredBotChoice(bot, bots, project.id, rootPaths);
  }

  function botImportSource(bot) {
    return bot?.sourceLabel || ({
      grokbot: tr('来自 GrokBot', 'From GrokBot'),
      market: tr('来自 BOT 市场', 'From BOT Market'),
      generated: tr('工程发现生成', 'Generated by discovery')
    })[bot?.source] || '';
  }

  function projectImportBotChoice(project, destination, draft, bots, defaultBotRefId, discoveredBots) {
    var available = function (id) { return bots.some(function (bot) { return bot.ref.id === id && bot.available !== false; }); };
    if (draft.botChoice === createProjectBot || draft.botChoice === importProjectOnly) return draft.botChoice;
    if (draft.botChoice === createRecommendedBot) return project.recommendedBotProfile ? createRecommendedBot : '';
    if (draft.botChoice.indexOf(discoveredBotPrefix) === 0) {
      var id = draft.botChoice.slice(discoveredBotPrefix.length);
      var chosen = discoveredBotsForProject(project, discoveredBots).find(function (bot) { return bot.id === id; });
      return discoveredBotChoice(chosen, bots, project.id, draft.paths);
    }
    if (draft.botChoice) return available(draft.botChoice) ? draft.botChoice : '';
    var linked = destination?.bots || [];
    var discovered = recommendedDiscoveredChoice(project, bots, discoveredBots, draft.paths);
    if (discovered) {
      var bound = linked.filter(function (bot) { return available(bot.ref?.id); });
      var owner = bound.find(function (bot) { return bot.role === 'owner'; });
      if (bound.length) return (owner || bound[0]).ref.id;
      var exact = project.recommendedBot;
      if (exact?.matchKind === 'path' && available(exact.botRef?.id)) return exact.botRef.id;
      return discovered;
    }
    if (!destination && project.recommendedBotProfile) {
      var recommendation = project.recommendedBot;
      var recommendedId = recommendation?.botRef?.id;
      if (recommendedId && available(recommendedId)) return recommendedId;
      if (defaultBotRefId && available(defaultBotRefId)) return defaultBotRefId;
      return importProjectOnly;
    }
    if (defaultBotRefId && available(defaultBotRefId) && !destinationHasBotRef(destination, defaultBotRefId)) {
      return defaultBotRefId;
    }
    if (!linked.length) return createProjectBot;
    return linked.length === 1 && available(linked[0].ref?.id) ? linked[0].ref.id : '';
  }

  DiscoveryDialog.prototype.importProjects = function () {
    var self = this;
    if (!this.projectPreview || this.isBusy()) return Promise.resolve(false);
    try { this.ensureScope(); } catch (error) { this.clearActionError(); this.clearStateError(); this.setProjectImportError(error); this.render(); return Promise.resolve(false); }
    var entries = [];
    var destinations = new Map();
    for (var project of this.projectPreview.projects) {
      var draft = choiceFor(this, project.id);
      if (!draft.paths.size) continue;
      var selected = project.roots.filter(function (row) { return draft.paths.has(row.path); });
      var targets = projectImportTargets(project, selected);
      var destination = projectImportDestination(targets, draft);
      if (destination === undefined) {
        this.clearActionError();
        this.clearStateError();
        this.setProjectImportError(tr('请核对所选工作树和目标工程。', 'Review the selected worktrees and their destination.'));
        this.render();
        var invalidProject = Array.from(this.dialog.querySelectorAll('[data-owld-import-project]')).find(function (item) {
          return item.dataset.owldImportProject === project.id;
        });
        (invalidProject?.querySelector('[data-owld-import-target]') ||
          invalidProject?.querySelector('input:checked'))?.focus();
        return Promise.resolve(false);
      }
      var entry = { projectId: project.id, rootPaths: selected.map(function (row) { return row.path; }) };
      if (targets.needsChoice) entry.existingProjectId = destination?.id || null;
      if (destination) destinations.set(project.id, destination.id);
      var bots = this.projectPreview.bots || [];
      var botChoice = projectImportBotChoice(project, destination, draft, bots,
        resolveDefaultBotRefId(this, bots), this.projectPreview.discoveredBots);
      if (!botChoice) {
        this.clearActionError();
        this.clearStateError();
        this.setProjectImportError(tr('请选择要关联的 BOT，或选择仅导入工程。', 'Choose a BOT to link, or import the project only.'));
        this.render();
        Array.from(this.dialog.querySelectorAll('[data-owld-import-bot]')).find(function (select) {
          return select.dataset.owldImportBot === project.id;
        })?.focus();
        return Promise.resolve(false);
      }
      if (botChoice === createRecommendedBot) {
        Object.assign(entry, { createBot: true, useRecommendedProfile: true });
        if (project.recommendedBotProfile.revision) entry.profileRevision = project.recommendedBotProfile.revision;
      }
      else if (botChoice === createProjectBot) entry.createBot = true;
      else if (botChoice.indexOf(discoveredBotPrefix) === 0) entry.discoveredBotId = botChoice.slice(discoveredBotPrefix.length);
      else if (botChoice !== importProjectOnly) entry.botRef = { type: 'BotInstanceRef', id: botChoice };
      entries.push(entry);
    }
    if (!entries.length) {
      this.clearActionError();
      this.clearStateError();
      this.setProjectImportError(tr('请至少选择一份要导入的工作树。', 'Select at least one worktree to import.'));
      this.render();
      this.dialog.querySelector('input[data-owld-import-root]:not(:disabled)')?.focus();
      return Promise.resolve(false);
    }
    var scanId = this.projectPreview.scanId;
    var signature = JSON.stringify([scanId, entries]);
    if (this.projectImportRequest?.signature !== signature) {
      this.projectImportRequest = { signature: signature, id: operationId() };
    }
    this.localAction = 'importProjects';
    this.clearActionError();
    this.clearProjectImportError();
    this.clearOverviewError();
    this.clearStateError();
    this.render();
    var requestId = this.projectImportRequest.id;
    var requested = new Map(entries.map(function (entry) { return [entry.projectId, entry]; }));
    var confirmed = false;
    return invoke('importProjects', { selection: { scanId: scanId, operationId: requestId, projects: entries } }, this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      var sourceBotRefs = new Map();
      var valid = Array.isArray(result.projects) && result.projects.length === requested.size && result.projects.every(function (project) {
        var entry = requested.get(project.scanProjectId);
        requested.delete(project.scanProjectId);
        var destinationId = destinations.get(project.scanProjectId);
        if (!entry || !project.id || destinationId && destinationId !== project.id || !Array.isArray(project.roots) ||
            project.roots.some(function (item) { return !item.id; }) ||
            JSON.stringify(project.roots.map(function (item) { return item.path; }).sort()) !== JSON.stringify(entry.rootPaths.slice().sort())) return false;
        if (!entry.createBot && !entry.botRef && !entry.discoveredBotId) return !project.botRef && !project.botId && !project.botCreated;
        if (entry.discoveredBotId) {
          var expected = sourceBotRefs.get(entry.discoveredBotId);
          if (project.discoveredBotId !== entry.discoveredBotId || expected && expected !== project.botRef?.id) return false;
          sourceBotRefs.set(entry.discoveredBotId, project.botRef?.id);
        }
        return project.botRef?.type === 'BotInstanceRef' && !!project.botRef.id && !!project.botId &&
          typeof project.botName === 'string' && !!project.botName.trim() && typeof project.botCreated === 'boolean' &&
          (!entry.botRef || project.botRef.id === entry.botRef.id && !project.botCreated) &&
          (!entry.useRecommendedProfile || typeof project.botProfileApplied === 'boolean');
      });
      if (result.scanId !== scanId || result.operationId !== requestId || !valid) {
        throw new Error(tr('导入回执与勾选的工程不一致。', 'The import receipt did not match the selected projects.'));
      }
      self.projectImportReceipt = result;
      confirmed = true;
      self.projectImportDraft.clear();
      self.projectImportRequest = null;
      self.projectPreview = null;
      if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
        try { root.dispatchEvent(new root.CustomEvent('openbot:projects-updated', { detail: { reason: 'projects-imported', projects: result.projects } })); } catch (_) {}
      }
      if (typeof self.options.onProjectsImported === 'function') {
        try { self.options.onProjectsImported(result.projects); } catch (_) {}
      }
      return true;
    }).catch(function (error) {
      if (!self.closed) {
        if (error.code === 'DPI_PROFILE_STALE' || error.code === 'DPI_DISCOVERED_BOT_UNAVAILABLE') {
          self.projectPreview = null;
          self.projectImportRequest = null;
          self.projectImportDraft.forEach(function (draft) {
            if (draft.botChoice === createRecommendedBot || draft.botChoice.indexOf(discoveredBotPrefix) === 0) draft.botChoice = importProjectOnly;
          });
        }
        self.setProjectImportError(error);
      }
      return false;
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
      if (confirmed) self.dialog.querySelector('[data-owld-import-receipt]')?.focus();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.scan = function () {
    this.scanSettingsOpen = false;
    this.diagnosticsOpen = false;
    return this.runAction('scan', { selectedAgentIds: this.state.selectedAgentIds || [] });
  };

  DiscoveryDialog.prototype.analyze = function () { return this.runAction('analyze', {}); };

  DiscoveryDialog.prototype.apply = function () {
    if (!this.draftProposal) return Promise.resolve(false);
    return this.runAction('apply', { proposal: clone(this.draftProposal) });
  };

  DiscoveryDialog.prototype.export = function () {
    if (!this.draftProposal) return Promise.resolve(false);
    return this.runAction('export', { proposal: clone(this.draftProposal) });
  };

  DiscoveryDialog.prototype.cancel = function () {
    var self = this;
    if (this.stopPending || !this.isRunning()) return Promise.resolve(false);
    try { this.ensureScope(); } catch (error) { this.clearProjectImportError(); this.clearStateError(); this.setActionError(error); this.render(); return Promise.resolve(false); }
    this.stopPending = true;
    this.stopRequest = true;
    this.stateRequest++;
    this.polling = false;
    this.clearActionError();
    this.clearProjectImportError();
    this.clearStateError();
    this.render();
    return invoke('cancel', { operationId: this.operationIds[this.localAction || this.lastAction] || '' }, this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      if (result.status || result.roots || result.inventory || result.proposal) self.syncState(result, 'cancel');
      self.clearActionError();
      self.render();
      return true;
    }).catch(function (error) {
      if (!self.closed) { self.stopPending = false; self.setActionError(error, tr('停止请求未确认；操作仍可能在运行。', 'Stop was not confirmed; the operation may still be running.')); self.render(); }
      return false;
    }).finally(function () {
      self.stopRequest = false;
      self.startPollingIfNeeded();
    });
  };

  DiscoveryDialog.prototype.retry = function () {
    var action = String(this.state.retryAction || this.lastAction || '');
    if (retryableActions.indexOf(action) < 0) return this.loadState();
    if (!this.operationIds[action]) this.operationIds[action] = operationId();
    if (action === 'apply') return this.apply();
    if (action === 'export') return this.export();
    if (action === 'scan') return this.scan();
    return this.runAction(action, {});
  };

  DiscoveryDialog.prototype.onKeyDown = function (event) {
    if (this.closed || !this.overlay.contains(event.target)) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      this.close();
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = Array.from(this.dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]'))
      .filter(function (node) { return !node.hidden && node.getAttribute('aria-hidden') !== 'true'; });
    if (!focusable.length) { event.preventDefault(); this.dialog.focus(); return; }
    var first = focusable[0], last = focusable[focusable.length - 1];
    var active = root.document.activeElement;
    if (event.shiftKey && (active === first || active === this.dialog || !this.dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  DiscoveryDialog.prototype.requestClose = function () {
    this.close();
  };

  DiscoveryDialog.prototype.close = function () {
    if (this.closed) return;
    this.closed = true;
    this.clearActionError();
    this.clearStateError();
    this.clearProjectPreviewError();
    this.clearProjectImportError();
    this.clearOverviewError();
    this.overviewReceipt = null;
    if (this.pollTimer) root.clearTimeout(this.pollTimer);
    if (typeof this._unsubBg === 'function') { try { this._unsubBg(); } catch (_) {} this._unsubBg = null; }
    root.document.removeEventListener('keydown', this._onKeyDown, true);
    if (this.overlay.parentNode) this.overlay.parentNode.removeChild(this.overlay);
    if (this.priorFocus && typeof this.priorFocus.focus === 'function') this.priorFocus.focus();
    if (activeDialog === this) activeDialog = null;
  };

  DiscoveryDialog.prototype.render = function () {
    if (this.closed) return;
    var self = this;
    var active = root.document.activeElement;
    var hadDialogFocus = this.overlay.contains(active);
    if (active !== this.dialog) {
      this.pendingFocusKey = hadDialogFocus && (active.dataset.owldFocusKey || active.dataset.owldAction) || '';
    }
    var focusKey = this.pendingFocusKey;
    var selection = focusKey && active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    var scrollTop = this.content.scrollTop;
    var assignmentScrollTop = this.content.querySelector?.('.owld-assignment-scroll')?.scrollTop || 0;
    this.content.replaceChildren();
    this.footerLeft.replaceChildren();
    this.footerRight.replaceChildren();
    var busy = this.isBusy();
    this.closeButton.disabled = false;

    var rootSection = el('section', 'owld-section');
    rootSection.appendChild(el('h3', '', tr('项目目录', 'Project folders')));
    rootSection.appendChild(el('p', 'owld-help', tr('仅读取所选目录和勾选来源的入口元数据；不读取对话正文或凭据，也不会运行项目。', 'Reads entry metadata from selected folders and checked sources only. It does not read conversation bodies or credentials, or run projects.')));
    var roots = this.state.roots.filter(function (item) { return typeof item === 'string' || !item || item.selected !== false; });
    if (!roots.length) {
      var foldersStatus = this.stateLoading
        ? tr('正在读取已选目录…', 'Loading selected folders…')
        : !this.stateLoaded
          ? tr('未能读取已选目录。请重新检测。', 'Could not read selected folders. Select Detect again to retry.')
          : tr('尚未选择目录。', 'No folders selected yet.');
      rootSection.appendChild(el('div', 'owld-empty', foldersStatus));
    } else {
      var rootList = el('ul', 'owld-root-list');
      roots.forEach(function (item) {
        var row = el('li', 'owld-root-row');
        var label = rootLabel(item);
        row.appendChild(el('strong', '', String(item && item.name || label)));
        if (item && item.path && String(item.path) !== String(item.name || '')) row.appendChild(el('span', '', String(item.path)));
        rootList.appendChild(row);
      });
      rootSection.appendChild(rootList);
    }
    var rootActions = el('div', 'owld-root-actions');
    var findHistory = button(this.localAction === 'discoverHistory' ? tr('正在查找历史工程…', 'Finding recent projects…')
      : tr('查找历史工程', 'Find projects in history'), 'owld-secondary', function () { self.discoverHistory(); });
    findHistory.dataset.owldAction = 'discover-history';
    findHistory.disabled = busy || !this.canStartDiscovery();
    rootActions.appendChild(findHistory);
    var choose = button(busy ? tr('正在处理…', 'Working…') : tr('选择目录…', 'Choose folders…'), 'owld-secondary', function () { self.chooseRoots(); });
    choose.dataset.owldAction = 'choose-roots';
    choose.dataset.owldFocusKey = 'settings-choose-roots';
    choose.disabled = busy || !this.canStartDiscovery();
    rootActions.appendChild(choose);
    var moreActions = el('details', 'owld-more-actions');
    moreActions.open = this.moreActionsOpen;
    moreActions.addEventListener('toggle', function () { self.moreActionsOpen = moreActions.open; });
    var moreSummary = el('summary', '', tr('更多发现方式', 'More ways to find projects'));
    moreSummary.dataset.owldFocusKey = 'discovery-more-actions';
    moreActions.appendChild(moreSummary);
    var secondaryRootActions = el('div', 'owld-root-actions');
    var importing = this.localAction === 'import';
    var importButton = button(importing ? tr('正在导入…', 'Importing…') : tr('导入 Meta Profile…', 'Import Meta Profile…'), 'owld-secondary owld-import-profile', function () { self.importProfile(); });
    importButton.dataset.owldAction = 'import';
    importButton.dataset.owldFocusKey = 'settings-import';
    importButton.disabled = busy || !this.canStartDiscovery();
    secondaryRootActions.appendChild(importButton);
    var webOverviewBtn = button(this.localAction === 'openOverviewWeb' ? tr('正在生成网页…', 'Opening web overview…') : tr('弹出网页总览 (HTML)', 'Pop-out Web Overview (HTML)'), 'owld-secondary', function () { self.openWebOverview(); });
    webOverviewBtn.dataset.owldAction = 'open-overview-web';
    webOverviewBtn.dataset.owldFocusKey = 'settings-open-overview-web';
    webOverviewBtn.disabled = busy || !this.canStartDiscovery();
    secondaryRootActions.appendChild(webOverviewBtn);
    moreActions.appendChild(secondaryRootActions);
    rootActions.appendChild(moreActions);
    rootSection.appendChild(rootActions);
    var agents = el('section', 'owld-section owld-agents');
    var managedConnections = this.state.agentConnections?.managed === true;
    var connections = managedConnections ? this.state.agentConnections.connections || [] : [];
    var agentActions = el('div', 'owld-root-actions');
    agents.appendChild(el('h3', '', managedConnections ? tr('本机智能体来源', 'Local agent sources') : tr('导入智能体', 'Import from agents')));
    if (managedConnections) {
      var connectionHelp = tr('每个资料库可连接一个本机 Codex 账号。也可以直接选择工程目录。', 'Each Vault can connect one local Codex account. You can also choose project folders.');
      if (connections.length) connectionHelp = connections.some(function (connection) { return connection.available === false; })
        ? tr('Codex 数据目录不可用。可撤销此连接后重新选择。', 'The Codex data folder is unavailable. Revoke this connection to choose it again.')
        : tr('来源仅连接到当前 Vault。勾选后可扫描已有工程和会话。', 'This source is connected to this Vault only. Check it to scan existing projects and sessions.');
      agents.appendChild(el('p', 'owld-help', connectionHelp));
      if (connections.length) {
        var connectedSources = el('ul', 'owld-root-list');
        connections.forEach(function (connection) {
          var connected = el('li', 'owld-root-row');
          var account = el('strong', '', connection.label || 'Codex');
          var codex = root.OpenBotAgentBrand?.createClientMark?.(root.document, 'codex', {size:16});
          if (codex) account.prepend(codex, root.document.createTextNode(' '));
          connected.appendChild(account);
          connected.appendChild(el('span', '', connection.path));
          connectedSources.appendChild(connected);
          var revoke = button(tr('撤销连接…', 'Revoke connection…'), 'owld-secondary', function () {
            self.runAction('revokeAgent', { connectionId: connection.id });
          });
          revoke.dataset.owldAction = 'revoke-agent';
          revoke.dataset.owldFocusKey = 'vault-agent-connection';
          revoke.disabled = busy;
          agentActions.appendChild(revoke);
        });
        agents.appendChild(connectedSources);
      } else {
        var connect = button(tr('连接本机 Codex…', 'Connect local Codex…'), 'owld-secondary', function () {
          self.runAction('connectAgent', {}).then(function (connected) {
            if (connected && self.options.discoverHistory === true &&
                self.state.agentConnections?.connections?.some(function (row) { return row.available; })) {
              return self.discoverHistory();
            }
          });
        });
        connect.dataset.owldAction = 'connect-agent';
        connect.dataset.owldFocusKey = 'vault-agent-connection';
        connect.disabled = busy || !this.canStartDiscovery();
        agentActions.appendChild(connect);
      }
    } else {
      agents.appendChild(el('p', 'owld-help', tr('首次默认勾选 Codex，可多选。未检测到的来源不可选；检测到配置不代表已登录。', 'Codex is checked on first use when detected. You can select multiple sources. Configuration detection does not confirm sign-in.')));
    }
    var agentList = el('div', 'owld-agent-list');
    var selectedIds = this.state.selectedAgentIds || [];
    var scannedAgentSources = this.projectPreview?.agentSources || this.state.inventory?.agentSources || [];
    var agentOptions = this.state.agentOptions || [];
    function appendAgentChoice(source, host) {
      var row = el('label', 'owld-agent-choice' + (source.available ? '' : ' is-unavailable'));
      var input = el('input'); input.type = 'checkbox'; input.checked = source.available && selectedIds.indexOf(source.id) >= 0;
      input.disabled = !source.available || busy || !self.canStartDiscovery();
      input.dataset.owldAgent = source.id; input.dataset.owldFocusKey = 'agent-' + source.id;
      input.addEventListener('change', function () {
        var next = selectedIds.filter(function (id) { return id !== source.id; });
        if (input.checked) next.push(source.id);
        self.runAction('selectAgents', { selectedAgentIds: next });
      });
      row.appendChild(input);
      var brand = root.OpenBotAgentBrand;
      if (brand && typeof brand.brandId === 'function' && typeof brand.createLogo === 'function') {
        var sourceBrandId = brand.brandId(source.id || source.runtime || source.executorId || '');
        if (sourceBrandId) {
          try {
            var logo = brand.createLogo(root.document, sourceBrandId, {
              className: 'owld-agent-logo', size: 22, label: source.label || source.id || ''
            });
            if (logo) {
              logo.setAttribute('aria-hidden', 'true');
              row.appendChild(logo);
            }
          } catch (_) {}
        }
      }
      var copy = el('span', 'owld-agent-copy');
      copy.appendChild(el('strong', '', source.label));
      var scannedSources = scannedAgentSources.filter(function (entry) { return entry.runtime === source.id; });
      var status = source.status === 'detected' ? tr('已检测到', 'Detected')
        : source.status === 'unreadable' ? tr('无法读取，请检查目录权限', 'Cannot read; check folder permissions')
        : tr('未检测到', 'Not detected');
      if (source.available && scannedSources.length) {
        status += scannedSources.some(function (entry) { return entry.historyCapabilities?.readerAvailable; })
          ? tr(' · 支持读取历史格式', ' · History reader available')
          : tr(' · 历史格式暂不支持', ' · History format unavailable');
      }
      copy.appendChild(el('span', '', status));
      row.appendChild(copy); host.appendChild(row);
    }
    var visibleAgentOptions = agentOptions.filter(function (source) { return source.available || source.status === 'unreadable'; });
    var unavailableAgentOptions = agentOptions.filter(function (source) { return !source.available && source.status !== 'unreadable'; });
    visibleAgentOptions.forEach(function (source) { appendAgentChoice(source, agentList); });
    agents.appendChild(agentList);
    if (!agentOptions.length && !managedConnections) {
      var detectionText = this.stateLoading
        ? tr('正在检测本机智能体…', 'Detecting local agents…')
        : this.stateError
          ? tr('无法读取本机智能体来源。可以重新检测。', 'Could not read local agent sources. Select Detect again to retry.')
          : tr('目前没有可用的智能体来源。', 'No local agent sources are available.');
      agents.appendChild(el('p', 'owld-help', detectionText));
    }
    else if (selectedIds.length) agents.appendChild(el('p', 'owld-help', tr('已选择 ' + selectedIds.length + ' 个智能体来源。', selectedIds.length + ' agent source(s) selected.')));
    else if (visibleAgentOptions.length) agents.appendChild(el('p', 'owld-help', tr('未选择智能体来源，本轮只扫描项目目录。', 'No agent sources selected. This scan will include project folders only.')));
    if (unavailableAgentOptions.length && !managedConnections) {
      var unavailable = el('details', 'owld-unavailable-agents');
      unavailable.dataset.owldUnavailableAgents = 'true';
      unavailable.open = this.unavailableAgentsOpen;
      unavailable.addEventListener('toggle', function () { self.unavailableAgentsOpen = unavailable.open; });
      unavailable.appendChild(el('summary', '', tr('未检测到 (' + unavailableAgentOptions.length + ')', 'Not detected (' + unavailableAgentOptions.length + ')')));
      var unavailableList = el('div', 'owld-agent-list owld-unavailable-agent-list');
      unavailableAgentOptions.forEach(function (source) { appendAgentChoice(source, unavailableList); });
      unavailable.appendChild(unavailableList);
      agents.appendChild(unavailable);
    }
    var refreshAgents = button(tr('重新检测', 'Detect again'), 'owld-link', function () { self.loadState(); });
    refreshAgents.disabled = busy; refreshAgents.dataset.owldAction = 'refresh-agents';
    if (managedConnections) {
      agentActions.appendChild(refreshAgents);
      agents.appendChild(agentActions);
    } else {
      agents.appendChild(refreshAgents);
    }

    if (this.localAction === 'discoverHistory') {
      var historyProgress = el('p', 'owld-help', tr('正在从已连接的历史查找工程…', 'Finding projects in connected histories…'));
      historyProgress.setAttribute('role', 'status');
      this.content.appendChild(historyProgress);
    }
    if (this.projectImportReceipt) this.renderProjectImportReceipt(this.content);
    // Keep the scan summary ahead of project assignment so users see the
    // concrete result counts before making import decisions.
    if (this.state.inventory) this.renderInventory(this.content);
    if (this.options.webFirst && this.canReviewProjects() && !this.localProjectImportOpen) {
      var report = this.state.overviewReport;
      var reportCopy = report?.status === 'failed'
        ? tr('工程已发现，报告暂未保存。可打开网页重试，或核对磁盘空间和资料库写入权限后重新扫描。', 'Projects were found. Open the web overview to retry saving, or check disk space and Vault permissions and scan again.')
        : report?.status === 'saved'
          ? tr('工程报告已保存到当前资料库。可在网页核对会话并确认 BOT 分配，也可在本机检查并选择工程。', 'The project report was saved to this Vault. Review sessions and Bot assignments in the browser, or review and select projects here.')
          : tr('可在网页核对工程、会话与 BOT 推荐，也可在本机检查并选择后再确认导入。', 'Review projects, sessions, and Bot suggestions in the browser, or review and select projects here before importing.');
      var reportStatus = el('p', 'owld-help', reportCopy);
      reportStatus.setAttribute('role', 'status');
      this.content.appendChild(reportStatus);
    } else if (this.canReviewProjects()) this.renderProjectImport(this.content);
    if ((this.options.webFirst || !(this.canReviewProjects() && this.projectPreview)) && (this.overviewError || (this.overviewReceipt && this.overviewReceipt.url))) {
      var overviewSection = el('section', 'owld-section owld-overview-feedback');
      overviewSection.dataset.owldOverviewFeedback = 'true';
      if (this.overviewError) {
        var errNode = el('p', 'owld-coverage-note', this.overviewError);
        errNode.setAttribute('role', 'alert');
        overviewSection.appendChild(errNode);
        var ovDetailNode = renderDetailsNode(this.overviewErrorDetail);
        if (ovDetailNode) overviewSection.appendChild(ovDetailNode);
      } else if (this.overviewReceipt && this.overviewReceipt.url) {
        var okNote = el('p', 'owld-help owld-overview-note',
          tr('已在浏览器打开工程发现与交接网页总览（' + (this.overviewReceipt.projectCount || 0) + ' 个工程），可在网页中排序并一键确认导入交接。',
            'Opened discovery web overview (' + (this.overviewReceipt.projectCount || 0) + ' projects) in your browser for sorting and batch handoff.'));
        okNote.setAttribute('role', 'status');
        overviewSection.appendChild(okNote);
      }
      this.content.appendChild(overviewSection);
    }

    var settingsDisclosure = el('details', 'owld-scan-settings');
    settingsDisclosure.dataset.owldScanSettings = 'true';
    if (this.scanSettingsOpen === null) this.scanSettingsOpen = !this.state.inventory?.id;
    if (this.state.status === 'failed' && !(this.state.inventory?.projects?.length)) this.scanSettingsOpen = true;
    settingsDisclosure.open = this.scanSettingsOpen;
    settingsDisclosure.addEventListener('toggle', function () { self.scanSettingsOpen = settingsDisclosure.open; });
    var settingsSummary = el('summary', 'owld-settings-summary');
    settingsSummary.appendChild(el('strong', '', tr('扫描设置', 'Scan settings')));
    settingsSummary.appendChild(el('span', 'owld-settings-meta', tr(roots.length + ' 个目录 · ' + selectedIds.length + ' 个智能体来源',
      roots.length + (roots.length === 1 ? ' folder' : ' folders') + ' · ' + selectedIds.length + (selectedIds.length === 1 ? ' agent source' : ' agent sources'))));
    settingsDisclosure.appendChild(settingsSummary);
    var settingsBody = el('div', 'owld-settings-body');
    settingsBody.append(rootSection, agents);
    settingsDisclosure.appendChild(settingsBody);
    this.content.appendChild(settingsDisclosure);
    if (this.draftProposal) this.renderProposal(this.content);

    var statusText = this.statusMessage();
    var inLocalProgress = this.stateLoading || this.stopPending || (!this.isRunning() && ['discoverHistory', 'scan', 'analyze', 'apply', 'importProjects', 'openOverviewWeb'].indexOf(this.localAction) >= 0);
    this.status.classList.toggle('is-error', !inLocalProgress && !!(this.actionError || (!this.isRunning() && this.localAction === 'previewProjects' ? false : (this.projectImportError || this.overviewError || this.stateError)) || !busy && !this.projectImportReceipt && this.state.status === 'failed'));
    if (this.statusText.textContent !== statusText) this.statusText.textContent = statusText;
    if (this.statusDetailsMount) {
      this.statusDetailsMount.replaceChildren();
      var activeDetail = this.activeErrorDetail();
      var detailNode = renderDetailsNode(activeDetail);
      if (detailNode) this.statusDetailsMount.appendChild(detailNode);
    }
    this.progress.replaceChildren();
    if (this.isRunning() && this.state.progress && typeof this.state.progress === 'object') {
      this.appendProgress(this.progress, this.state.progress, this.state.status);
    }

    var footerLeft = this.footerLeft;
    var retryAction = String(this.state.retryAction || this.lastAction || '');
    var canRetry = (!this.planLocked() || retryAction === 'import' && this.applicationComplete()) && (this.state.status === 'failed' || this.actionError) && retryableActions.indexOf(retryAction) >= 0;
    if (busy) {
      if (this.isRunning()) {
        var stop = button(this.stopPending ? tr('正在停止…', 'Stopping…') : tr('停止', 'Stop'), 'owld-stop', function () { self.cancel(); });
        stop.dataset.owldStop = 'true';
        stop.dataset.owldAction = 'stop';
        stop.disabled = this.stopPending;
        footerLeft.appendChild(stop);
      } else footerLeft.appendChild(el('span', 'owld-working', tr('正在处理…', 'Working…')));
    } else {
      if (roots.length && this.canStartDiscovery() && !(canRetry && retryAction === 'scan')) {
        var scan = button(tr('扫描所选目录', 'Scan selected folders'), 'owld-secondary', function () { self.scan(); });
        scan.dataset.owldAction = 'scan';
        footerLeft.appendChild(scan);
      }
      var inventory = this.state.inventory;
      if (!this.projectPreview && this.canStartDiscovery() && inventory?.projects?.length && inventory.status !== 'aborted' && ['scanned', 'ready', 'failed', 'cancelled'].indexOf(String(this.state.status)) >= 0 && !(canRetry && retryAction === 'analyze')) {
        var analyze = button(this.state.status === 'ready' ? tr('重新分析', 'Analyze again') : tr('分析建议', 'Analyze recommendations'), this.draftProposal || this.projectPreview ? 'owld-secondary' : 'owld-primary', function () { self.analyze(); });
        analyze.dataset.owldAction = 'analyze';
        footerLeft.appendChild(analyze);
      }
      if (canRetry) {
        var retry = button(tr('重试', 'Retry'), 'owld-secondary', function () { self.retry(); });
        retry.dataset.owldAction = 'retry';
        footerLeft.appendChild(retry);
      }
      if (this.state.status === 'failed') footerLeft.appendChild(button(tr('刷新状态', 'Refresh status'), 'owld-link', function () { self.loadState(); }));
      if (this.state.status === 'failed' || (!this.scanSettingsOpen && !this.canReviewProjects())) {
        if (typeof this.chooseRoots === 'function' && this.canStartDiscovery()) {
          var chooseBtn = button(roots.length ? tr('重新选择目录…', 'Choose folders again…') : tr('选择目录…', 'Choose folders…'), 'owld-secondary', function () { self.chooseRoots(); });
          chooseBtn.dataset.owldAction = 'choose-roots';
          chooseBtn.dataset.owldFocusKey = 'footer-choose-roots';
          footerLeft.appendChild(chooseBtn);
        }
        if (typeof this.openWebOverview === 'function') {
          var webBtn = button(tr('弹出网页总览 (HTML)', 'Pop-out Web Overview'), 'owld-secondary', function () { self.openWebOverview(); });
          webBtn.dataset.owldAction = 'web-overview';
          webBtn.dataset.owldFocusKey = 'footer-web-overview';
          footerLeft.appendChild(webBtn);
        }
      }
    }
    var footerRight = this.footerRight;
    var canResumeApply = this.state.applyStarted === true && (this.state.status === 'failed' || this.state.status === 'cancelled');
    var canApply = this.draftProposal && (this.state.status === 'ready' || this.state.status === 'failed' || this.state.status === 'cancelled');
    if (this.options.webFirst && this.canReviewProjects()) {
      var openReport = button(this.localProjectImportOpen
        ? tr('在网页查看会话与 BOT', 'Review sessions and Bots in browser')
        : tr('在网页查看并导入', 'Review and import in browser'),
        this.localProjectImportOpen ? 'owld-secondary' : 'owld-primary', function () { self.openWebOverview(); });
      openReport.dataset.owldAction = 'onboarding-open-report';
      openReport.dataset.owldFocusKey = 'onboarding-open-report';
      openReport.disabled = busy;
      footerRight.appendChild(openReport);
      var localImportToggle = button(this.localProjectImportOpen
        ? tr('收起本机选择', 'Hide local selection')
        : tr('本机检查并选择', 'Review and select locally'), 'owld-secondary', function () {
          self.localProjectImportOpen = !self.localProjectImportOpen;
          self.render();
        });
      localImportToggle.dataset.owldAction = 'toggle-local-import';
      localImportToggle.dataset.owldFocusKey = 'toggle-local-import';
      localImportToggle.setAttribute('aria-expanded', String(this.localProjectImportOpen));
      localImportToggle.disabled = busy;
      footerRight.appendChild(localImportToggle);
    } else if (this.draftProposal && (canApply || this.state.status === 'applied')) {
      var exportButton = button(tr('导出 JSON', 'Export JSON'), 'owld-secondary', function () { self.export(); });
      exportButton.dataset.owldAction = 'export';
      exportButton.disabled = busy;
      if (!(canRetry && retryAction === 'export')) footerRight.appendChild(exportButton);
      if (canApply && !(canRetry && retryAction === 'apply')) {
        var applyButton = button(canResumeApply ? tr('继续初始化', 'Resume initialization') : tr('应用初始化', 'Apply initialization'),
          this.projectPreview ? 'owld-secondary' : 'owld-primary', function () { self.apply(); });
        applyButton.dataset.owldAction = 'apply';
        applyButton.disabled = busy;
        footerRight.appendChild(applyButton);
      }
    }
    if ((!this.options.webFirst || this.localProjectImportOpen) && this.canReviewProjects() && this.projectPreview?.projects.some(function (project) {
      return project.roots.some(function (item) { return item.status !== 'changed'; });
    })) {
      var selectedProjectCount = Array.from(this.projectImportDraft.values()).filter(function (row) { return row.paths.size > 0; }).length;
      var importProjectsLabel = selectedProjectCount > 0
        ? tr('导入所选工程 (' + selectedProjectCount + ')', 'Import selected projects (' + selectedProjectCount + ')')
        : tr('导入所选工程', 'Import selected projects');
      var importProjectsButton = button(importProjectsLabel, 'owld-primary owld-import-cta-footer');
      importProjectsButton.type = 'submit';
      importProjectsButton.setAttribute('form', projectImportFormId);
      importProjectsButton.dataset.owldAction = 'import-projects';
      importProjectsButton.disabled = busy;
      footerRight.appendChild(importProjectsButton);
    }
    if (this.state.status === 'applied' && this.state.application) this.renderApplicationReceipt(this.content);
    if (this.exportReceipt) this.renderExportReceipt(this.content);

    this.content.scrollTop = scrollTop;
    var assignmentScroll = this.content.querySelector?.('.owld-assignment-scroll');
    if (assignmentScroll) assignmentScroll.scrollTop = assignmentScrollTop;
    if (focusKey && hadDialogFocus) {
      var next = Array.from(this.dialog.querySelectorAll('[data-owld-focus-key], [data-owld-action]')).find(function (node) {
        return !node.disabled && (node.dataset.owldFocusKey || node.dataset.owldAction) === focusKey;
      });
      if (next) {
        next.focus({ preventScroll: true });
        if (selection) try { next.setSelectionRange(selection[0], selection[1]); } catch (error) {}
      }
    }
    if (hadDialogFocus && !this.dialog.contains(root.document.activeElement)) this.dialog.focus({ preventScroll: true });
  };

  DiscoveryDialog.prototype.statusMessage = function () {
    if (this.stateLoading) return tr('正在读取扫描状态…', 'Loading discovery state…');
    if (this.stopPending) return tr('正在等待操作停止…', 'Waiting for the operation to stop…');
    if (!this.isRunning()) {
      if (this.localAction === 'scan') return tr('正在发起扫描…', 'Starting scan…');
      if (this.localAction === 'analyze') return tr('正在发起分析…', 'Starting analysis…');
      if (this.localAction === 'apply') return tr('正在发起初始化…', 'Starting initialization…');
      if (this.localAction === 'importProjects') return tr('正在导入所选工程…', 'Importing the selected projects…');
      if (this.localAction === 'openOverviewWeb') return tr('正在打开工程发现网页总览…', 'Opening discovery web overview…');
    }
    if (this.actionError) return this.actionError;
    if (!this.isRunning() && this.localAction === 'previewProjects') return tr('正在核对工程和工作树…', 'Checking projects and worktrees…');
    if (this.projectImportError || this.overviewError || this.stateError) return this.projectImportError || this.overviewError || this.stateError;
    if (this.projectImportReceipt) {
      var linked = this.projectImportReceipt.projects.filter(function (project) { return project.botRef; }).length;
      return linked ? tr('工程导入完成，已为 ' + linked + ' 个工程关联 BOT。', 'Projects imported. Linked BOTs for ' + linked + (linked === 1 ? ' project.' : ' projects.'))
        : tr('工程导入完成。', 'Project import completed.');
    }
    if (this.state.status === 'cancelled') return statusLabel(this.state.status);
    return this.state.error ? errorText(this.state.error) : statusLabel(this.state.status);
  };

  DiscoveryDialog.prototype.appendProgress = function (host, progress, status) {
    var rawMessage = typeof progress.message === 'string' ? progress.message.trim() : '';
    var phase = String(progress.phase || rawMessage || '').trim().toLowerCase();
    var message = '';
    if (phase && phase !== String(status || '').toLowerCase()) {
      if (/scan|discover|inventory/.test(phase)) message = tr('正在读取所选目录…', 'Reading selected folders…');
      else if (/analy|recommend|profile/.test(phase)) message = tr('正在整理建议…', 'Preparing recommendations…');
      else if (/apply|initial|creat|bind/.test(phase)) message = tr('正在初始化所选内容…', 'Initializing selected items…');
      else if (rawMessage && rawMessage.toLowerCase() !== phase) message = rawMessage;
    }
    if (message) host.appendChild(el('span', 'owld-progress-copy', message));
    if (!message && Number.isFinite(Number(progress.projects))) {
      var projects = Number(progress.projects);
      host.appendChild(el('span', 'owld-progress-copy', tr('已发现 ' + projects + ' 个项目', projects + ' project(s) found')));
    }
    var completed = Number(progress.completed), total = Number(progress.total), percent = Number(progress.percent);
    if (isFinite(completed) && isFinite(total) && total > 0) percent = Math.max(0, Math.min(100, completed / total * 100));
    if (isFinite(percent) && percent >= 0) {
      var bar = el('progress', 'owld-progress');
      bar.max = 100; bar.value = Math.max(0, Math.min(100, percent));
      bar.setAttribute('aria-label', tr('扫描进度', 'Scan progress'));
      host.appendChild(bar);
      if (isFinite(completed) && isFinite(total) && total > 0) host.appendChild(el('span', 'owld-progress-count', completed + ' / ' + total));
    }
  };

  DiscoveryDialog.prototype.renderInventory = function (host) {
    var inventory = this.state.inventory || {};
    var coverage = inventory.coverage && typeof inventory.coverage === 'object' ? inventory.coverage : null;
    var section = el('section', 'owld-section owld-result-summary');
    section.appendChild(el('h3', '', tr('扫描结果', 'Scan results')));
    var metrics = [
      ['projects', tr('项目', 'Projects')], ['evidence', tr('证据', 'Evidence')], ['agentSources', tr('智能体来源', 'Agent sources')],
      ['skills', tr('Skills', 'Skills')], ['memorySources', tr('记忆来源', 'Memory sources')]
    ];
    var summary = el('div', 'owld-counts');
    metrics.forEach(function (item) {
      var count = formatCount(inventory[item[0]]);
      if (count === null && inventory.counts) count = formatCount(inventory.counts[item[0]]);
      if (count === null) return;
      var metric = el('div', 'owld-count');
      metric.appendChild(el('strong', '', String(count)));
      metric.appendChild(el('span', '', item[1]));
      summary.appendChild(metric);
    });
    var projectCount = formatCount(inventory.projects);
    if (projectCount === null && inventory.counts) projectCount = formatCount(inventory.counts.projects);
    if (summary.childNodes.length) section.appendChild(summary);
    if (projectCount === 0 && inventory.status !== 'aborted') {
      var emptyResult = el('p', 'owld-result-next-step is-empty', tr('没有找到工程。请选择包含项目的目录，或查找已连接的 Agent 历史后重新扫描。', 'No projects found. Choose a folder containing a project or search connected Agent history, then scan again.'));
      emptyResult.setAttribute('role', 'status');
      section.appendChild(emptyResult);
    }
    host.appendChild(section);

    var exceptionList = coverage && Array.isArray(coverage.exceptions) ? coverage.exceptions : [];
    if (coverage && coverage.complete === false || exceptionList.length) {
      var self = this;
      var disclosure = el('details', 'owld-diagnostics owld-result-details');
      disclosure.dataset.owldScanDiagnostics = 'true';
      disclosure.open = this.diagnosticsOpen;
      disclosure.addEventListener('toggle', function () { self.diagnosticsOpen = disclosure.open; });
      var detailLabel = exceptionList.length
        ? tr('覆盖不完整 · ' + exceptionList.length + ' 项需检查', 'Partial coverage · ' + exceptionList.length + ' item(s) need review')
        : tr('扫描覆盖详情', 'Scan coverage details');
      disclosure.appendChild(el('summary', '', detailLabel));
      var detailSection = el('section', 'owld-section');
      if (coverage && coverage.complete === false) {
        var partial = tr('本轮扫描覆盖不完整。', 'This scan has partial coverage.');
        if (coverage.limitsReached) partial += ' ' + tr('已触及扫描限制。', 'A scan limit was reached.');
        detailSection.appendChild(el('p', 'owld-coverage-note', partial));
      }
      if (exceptionList.length) {
        var exceptions = el('ul', 'owld-exceptions');
        exceptionList.forEach(function (item) {
          var li = el('li', '');
          var summaryMsg = errorText(item, tr('该目录跳过或未能完整读取。', 'This folder was skipped or partially read.'));
          var pathPart = item && item.path ? (' · ' + String(item.path)) : '';
          li.appendChild(el('span', '', summaryMsg + pathPart));
          var exDetail = renderDetailsNode(errorDetailText(item));
          if (exDetail) li.appendChild(exDetail);
          exceptions.appendChild(li);
        });
        detailSection.appendChild(exceptions);
      }
      disclosure.appendChild(detailSection);
      host.appendChild(disclosure);
    }
  };

  function fmtDiscoveryTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (!isFinite(d.valueOf())) return '';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fmtDiscoveryTokens(m) {
    var total = Number(m && m.tokenTotal) || 0;
    if (!m || m.tokenStatus === 'unavailable' || (!total && m.tokenStatus !== 'measured')) return '';
    var txt = total >= 1e9 ? (total / 1e9).toFixed(2) + 'B'
      : total >= 1e6 ? (total / 1e6).toFixed(1) + 'M'
      : total >= 1e3 ? (total / 1e3).toFixed(1) + 'K'
      : String(total);
    return m.tokenStatus === 'partial' ? ('约 ' + txt) : txt;
  }

  function sortPreviewProjects(list, sortBy) {
    var out = (Array.isArray(list) ? list : []).slice();
    var mNum = function (p, k) { return Number(p && p.metrics && p.metrics[k]) || 0; };
    var pNum = function (p) { return Number(p && p.priority && p.priority.score) || 0; };
    out.sort(function (a, b) {
      if (sortBy === 'recent') return (mNum(b, 'lastActiveAt') - mNum(a, 'lastActiveAt')) || (pNum(b) - pNum(a));
      if (sortBy === 'sessions') return (mNum(b, 'sessionCount') - mNum(a, 'sessionCount')) || (mNum(b, 'lastActiveAt') - mNum(a, 'lastActiveAt'));
      if (sortBy === 'tokens') return (mNum(b, 'tokenTotal') - mNum(a, 'tokenTotal')) || (mNum(b, 'lastActiveAt') - mNum(a, 'lastActiveAt'));
      if (sortBy === 'interventions') return (mNum(b, 'humanInterventions') - mNum(a, 'humanInterventions')) || (mNum(b, 'lastActiveAt') - mNum(a, 'lastActiveAt'));
      if (sortBy === 'agents') return (mNum(b, 'agentCount') - mNum(a, 'agentCount')) || (mNum(b, 'sessionCount') - mNum(a, 'sessionCount'));
      return (pNum(b) - pNum(a)) || (mNum(b, 'lastActiveAt') - mNum(a, 'lastActiveAt'));
    });
    return out;
  }

  function importSelect(labelText, inputId, placeholder, choices) {
    var field = el('div', 'owld-field');
    var label = el('label', '', labelText);
    label.htmlFor = inputId;
    var select = el('select');
    select.id = inputId;
    select.name = inputId;
    select.dataset.owldFocusKey = inputId;
    select.appendChild(el('option', '', placeholder)).value = '';
    choices.forEach(function (choice) {
      select.appendChild(el('option', '', choice.name)).value = choice.id;
    });
    field.append(label, select);
    return { field: field, select: select };
  }

  function renderRecommendedBotProfile(project, choice, selected) {
    var profile = project.recommendedBotProfile;
    var roles = {
      software: tr('软件工程助手', 'Software project assistant'),
      content: tr('内容项目助手', 'Content project assistant'),
      general: tr('工程助手', 'Project assistant')
    };
    var details = el('details', 'owld-recommended-profile');
    details.dataset.owldRecommendedProfile = project.id;
    details.open = choice.profileOpen;
    var source = profile.source === 'analysis' ? tr('工程分析推荐', 'Recommended from project analysis')
      : profile.source === 'fallback' ? tr('基础 Bot 配置', 'Basic BOT profile') : tr('推荐 Bot Profile', 'Recommended Bot Profile');
    var summary = el('summary', '', source + ' · ' + (roles[profile.role] || roles.general));
    summary.dataset.owldFocusKey = 'profile-' + project.id;
    summary.appendChild(el('span', 'owld-profile-executor', tr('Auto 路由', 'Auto routing')));
    var settings = el('dl');
    settings.append(el('dt', '', tr('名称', 'Name')), el('dd', '', profile.name),
      el('dt', '', tr('执行器', 'Executor')), el('dd', '', tr('Auto 智能路由', 'Auto routing')),
      el('dt', '', tr('职责', 'Instructions')), el('dd', '', profile.persona));
    if (profile.reason) settings.append(el('dt', '', tr('推荐理由', 'Why this profile')), el('dd', '', profile.reason));
    if (profile.evidence?.length) settings.append(el('dt', '', tr('工程依据', 'Project evidence')), el('dd', '', profile.evidence.join(' · ')));
    if (profile.skills?.length) settings.append(el('dt', '', tr('建议技能', 'Suggested skills')), el('dd', '', profile.skills.join(' · ')));
    details.append(summary, settings);
    if (selected) summary.appendChild(el('span', 'owld-profile-selected', tr('已选', 'Selected')));
    details.addEventListener('toggle', function () {
      choice.profileOpen = details.open;
      if (details.open && details.contains(root.document.activeElement)) details.scrollIntoView({ block: 'nearest' });
    });
    return details;
  }

  function projectBotAssignment(project, draft, bots, defaultBotRefId, discoveredBots) {
    var currentBots = new Map();
    (project.existingProjects || []).forEach(function (existing) {
      (existing.bots || []).forEach(function (bot) {
        if (bot.ref?.id && (!currentBots.has(bot.ref.id) || bot.role === 'owner')) currentBots.set(bot.ref.id, bot);
      });
    });
    var current = Array.from(currentBots.values(), function (bot) {
      var source = botImportSource(bots.find(function (row) { return row.ref.id === bot.ref.id; }));
      return (bot.role === 'owner' ? tr('负责 ', 'Owner ') : tr('参与 ', 'Participant ')) +
        bot.name + (source ? ' · ' + source : '');
    }).join(' · ');
    var recommendation = project.recommendedBot;
    var discovered = project.recommendedDiscoveredBot;
    var profile = project.recommendedBotProfile;
    var suggested = discovered?.name && recommendation?.matchKind !== 'binding'
      ? discovered.name + ' · ' + botImportSource(discovered)
      : recommendation?.botName && recommendation.matchKind !== 'current'
      ? tr('复用 ', 'Reuse ') + recommendation.botName
      : profile ? (profile.source === 'fallback' ? tr('基础配置 · ', 'Basic profile · ') : tr('新建 ', 'Create ')) + profile.name : '';
    var roots = project.roots.filter(function (row) { return draft.paths.has(row.path); });
    var planned = tr('本次未选', 'Not selected');
    if (roots.length) {
      var destination = projectImportDestination(projectImportTargets(project, roots), draft);
      var choice = destination === undefined ? '' : projectImportBotChoice(project, destination, draft, bots, defaultBotRefId, discoveredBots);
      if (destination === undefined) planned = tr('待选择目标工程', 'Select a destination project');
      else if (choice === createRecommendedBot) planned = tr('拟新建 ', 'Create ') + profile.name;
      else if (choice === createProjectBot) planned = tr('拟新建 ', 'Create ') + (destination?.name || project.name).trim().slice(0, 36).toWellFormed() + ' BOT';
      else if (choice === importProjectOnly) planned = tr('仅导入工程', 'Import project only');
      else if (choice.indexOf(discoveredBotPrefix) === 0) {
        var template = discoveredBots.find(function (bot) { return bot.id === choice.slice(discoveredBotPrefix.length); });
        planned = tr('导入并复用 · ', 'Import and reuse · ') + template.name;
      }
      else if (choice) {
        var existing = bots.find(function (bot) { return bot.ref.id === choice; });
        var source = botImportSource(existing);
        planned = (destinationHasBotRef(destination, choice) ? tr('沿用 ', 'Keep ') : tr('拟关联 ', 'Link ')) +
          existing.name + (source ? ' · ' + source : '');
      }
      else planned = tr('待选择 BOT', 'Select a BOT');
    }
    return { current: current, suggested: suggested, planned: planned, selected: roots.length > 0 };
  }

  DiscoveryDialog.prototype.renderBotAssignments = function (projects, bots, defaultBotRefId, discoveredBots) {
    var self = this;
    var review = el('details', 'owld-assignment-review');
    review.dataset.owldBotAssignments = '';
    review.open = this.assignmentReviewOpen;
    var summary = el('summary', '', tr('工程与 BOT 分配', 'Project and BOT assignments'));
    summary.dataset.owldFocusKey = 'project-bot-assignments';
    var scroll = el('div', 'owld-assignment-scroll');
    var table = el('table');
    table.setAttribute('aria-label', tr('工程与 BOT 分配', 'Project and BOT assignments'));
    var columns = el('tr');
    [tr('工程', 'Project'), tr('已有 BOT', 'Current BOT'), tr('建议 BOT', 'Suggested BOT'), tr('本次导入', 'Import plan')].forEach(function (label) {
      var column = el('th', '', label);
      column.scope = 'col';
      columns.appendChild(column);
    });
    var head = el('thead');
    head.appendChild(columns);
    var body = el('tbody');
    projects.forEach(function (project) {
      var draft = choiceFor(self, project.id);
      var assignment = projectBotAssignment(project, draft, bots, defaultBotRefId, discoveredBots);
      var row = el('tr');
      row.dataset.owldBotAssignment = project.id;
      row.classList.toggle('is-selected', assignment.selected);
      var projectCell = el('th');
      projectCell.scope = 'row';
      var jump = button(project.name, 'owld-link', function () {
        var target = Array.from(self.content.querySelectorAll('[data-owld-import-project]')).find(function (item) {
          return item.dataset.owldImportProject === project.id;
        });
        target?.scrollIntoView({ block: 'nearest' });
        target?.querySelector('input:not(:disabled)')?.focus({ preventScroll: true });
      });
      jump.title = project.canonicalPath || project.roots[0]?.path || project.name;
      projectCell.appendChild(jump);
      row.append(projectCell, el('td', '', assignment.current || '—'), el('td', '', assignment.suggested || '—'),
        el('td', 'owld-assignment-plan', assignment.planned));
      body.appendChild(row);
    });
    table.append(head, body);
    scroll.appendChild(table);
    review.append(summary, scroll);
    review.addEventListener('toggle', function () { self.assignmentReviewOpen = review.open; });
    return review;
  };

  DiscoveryDialog.prototype.renderProjectImport = function (host) {
    var self = this;
    var section = el('section', 'owld-section owld-project-import');
    var heading = el('h3', '', tr('导入到个人资料库', 'Import into personal workspace'));
    heading.id = projectImportFormId + '-title';
    section.appendChild(heading);
    if (!this.projectPreview) {
      if (this.localAction === 'previewProjects') {
        var loadingNote = el('p', 'owld-help', tr('正在整理可导入工程和目录…', 'Preparing discovered projects and folders…'));
        loadingNote.setAttribute('role', 'status');
        section.appendChild(loadingNote);
      } else if (this.projectPreviewError) {
        var error = el('p', 'owld-coverage-note', this.projectPreviewError);
        error.setAttribute('role', 'status');
        var previewDetailNode = renderDetailsNode(this.projectPreviewDetail);
        var retry = button(tr('重试读取工程', 'Retry loading projects'), 'owld-link', function () { self.loadProjectPreview(true); });
        retry.dataset.owldAction = 'preview-projects';
        retry.disabled = this.isBusy();
        section.append(error);
        if (previewDetailNode) section.append(previewDetailNode);
        section.append(retry);
      }
      host.appendChild(section);
      return;
    }
    var preview = this.projectPreview;
    var busy = this.isBusy();
    var sortedProjects = sortPreviewProjects(preview.projects || [], this.projectSort || 'priority');
    var bots = (preview.bots || []).filter(function (bot) { return bot.available !== false; });
    var discoveredBots = preview.discoveredBots || [];
    var botChoices = [
      { id: createProjectBot, name: tr('为此工程新建 BOT', 'Create a BOT for this project') },
      ...bots.map(function (bot) {
        var source = botImportSource(bot);
        return { id: bot.ref.id, name: bot.name + (source ? ' · ' + source : '') };
      }),
      { id: importProjectOnly, name: tr('仅导入工程，稍后关联', 'Import project only, link later') }
    ];

    var toolsBar = el('div', 'owld-discovery-tools');
    var sortWrap = el('label', 'owld-tool-inline');
    sortWrap.appendChild(el('span', '', tr('排序：', 'Sort:')));
    var sortSelect = el('select', 'owld-tool-select');
    sortSelect.dataset.owldSort = 'true';
    sortSelect.dataset.owldFocusKey = 'owld-project-sort';
    [
      ['priority', tr('综合重点优先', 'Priority score (default)')],
      ['recent', tr('最近活跃优先', 'Most recent')],
      ['sessions', tr('会话数优先', 'Most sessions')],
      ['tokens', tr('Token 消耗优先', 'Highest tokens')],
      ['interventions', tr('人干预优先', 'Most human turns')],
      ['agents', tr('Agent 数量优先', 'Most agents')]
    ].forEach(function (pair) {
      var opt = el('option', '', pair[1]);
      opt.value = pair[0];
      sortSelect.appendChild(opt);
    });
    sortSelect.value = self.projectSort || 'priority';
    sortSelect.disabled = busy;
    sortSelect.addEventListener('change', function () {
      self.projectSort = sortSelect.value || 'priority';
      self.render();
    });
    sortWrap.appendChild(sortSelect);
    toolsBar.appendChild(sortWrap);

    var batchWrap = el('div', 'owld-tool-inline');
    var batchSelect = el('select', 'owld-tool-select');
    batchSelect.dataset.owldBatchBot = 'true';
    batchSelect.dataset.owldFocusKey = 'owld-batch-bot';
    batchSelect.setAttribute('aria-label', tr('批量指定交接 BOT', 'Batch assign handoff BOT'));
    batchSelect.appendChild(el('option', '', tr('批量指定 BOT…', 'Batch assign BOT…'))).value = '';
    botChoices.forEach(function (choice) {
      var opt = el('option', '', choice.name);
      opt.value = choice.id;
      batchSelect.appendChild(opt);
    });
    var defBot = self.defaultBotId();
    var matchedBatch = defBot ? bots.find(function (b) {
      return b && ((b.ref && b.ref.id === defBot) || b.botId === defBot || b.id === defBot);
    }) : null;
    if (matchedBatch && matchedBatch.ref) batchSelect.value = matchedBatch.ref.id;
    batchSelect.disabled = busy;
    var batchApplyBtn = button(tr('批量指派已选', 'Assign to selected'), 'owld-secondary owld-tool-btn', function () {
      var chosen = batchSelect.value;
      if (!chosen) return;
      self.projectImportDraft.forEach(function (draft) {
        if (draft && draft.paths && draft.paths.size > 0) draft.botChoice = chosen;
      });
      self.clearProjectImportError();
      self.render();
    });
    batchApplyBtn.dataset.owldBatchApply = 'true';
    batchApplyBtn.disabled = busy;
    batchWrap.append(batchSelect, batchApplyBtn);
    toolsBar.appendChild(batchWrap);

    var webBtn = button(self.localAction === 'openOverviewWeb' ? tr('正在生成网页…', 'Opening web overview…') : tr('弹出网页总览 (HTML)', 'Pop-out Web Overview (HTML)'), 'owld-secondary owld-tool-btn', function () {
      self.openWebOverview();
    });
    webBtn.dataset.owldAction = 'open-overview-web';
    webBtn.disabled = busy;
    toolsBar.appendChild(webBtn);

    if (this.overviewError) {
      section.appendChild(el('p', 'owld-coverage-note', this.overviewError));
    } else if (this.overviewReceipt && this.overviewReceipt.url) {
      var note = el('p', 'owld-help owld-overview-note',
        tr('已在浏览器打开工程发现与交接网页总览（' + (this.overviewReceipt.projectCount || 0) + ' 个工程），可在网页中排序并一键确认导入交接。',
          'Opened discovery web overview (' + (this.overviewReceipt.projectCount || 0) + ' projects) in your browser for sorting and batch handoff.'));
      section.appendChild(note);
    }

    var form = el('form');
    form.id = projectImportFormId;
    form.method = 'post';
    form.setAttribute('aria-labelledby', heading.id);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      self.importProjects();
    });
    var selectedChoices = Array.from(this.projectImportDraft.values()).filter(function (row) { return row.paths.size > 0; });
    var count = selectedChoices.reduce(function (sum, row) { return sum + row.paths.size; }, 0);
    var selectedProjectCount = selectedChoices.length;
    var unimportedReady = sortedProjects.filter(function (project) { return readyNewRoots(project).length > 0; });
    var newCount = unimportedReady.length;
    heading.textContent = newCount === 0 ? tr('没有新的可导入工程', 'No new projects to import')
      : tr('发现 ' + newCount + ' 个可导入工程', newCount === 1 ? '1 project available to import' : newCount + ' projects available to import');
    heading.dataset.owldImportableCount = String(newCount);
    var coverageLimits = this.state.inventory?.coverage?.limitsReached || [];
    if (coverageLimits.includes('maxHistoryRoots') || coverageLimits.includes('historySourceLimit')) {
      section.appendChild(el('p', 'owld-help', tr('本轮历史覆盖不完整，可选择目录补扫。', 'This scan covered part of the history. Choose folders to look for more projects.')));
    }
    var canAnalyze = ['scanned', 'ready', 'failed', 'cancelled'].indexOf(String(this.state.status)) >= 0;
    if (canAnalyze || this.state.status === 'analyzing') {
      var analyzed = !!this.state.profileId;
      var profileBar = el('div', 'owld-profile-analysis');
      var analyzeProfile = button(this.state.status === 'analyzing' ? tr('正在分析工程…', 'Analyzing projects…')
        : analyzed ? tr('重新生成 Bot Profile', 'Regenerate Bot Profiles') : tr('按工程生成 Bot Profile', 'Generate project Bot Profiles'),
        'owld-secondary', function () { self.analyze(); });
      analyzeProfile.dataset.owldAction = 'analyze';
      analyzeProfile.disabled = busy;
      profileBar.appendChild(analyzeProfile);
      profileBar.appendChild(el('p', 'owld-help', analyzed
        ? tr('根据工程线索生成，选用后随工程导入。', 'Generated from project evidence. Choose a profile to import it with the project.')
        : tr('使用已配置的 DeepSeek Flash 分析工程线索，生成职责和技能建议。', 'Use your configured DeepSeek Flash to generate roles and skill suggestions from project evidence.')));
      section.appendChild(profileBar);
    }
    var countText = count
      ? tr('已选 ' + count + ' 份工作树，涉及 ' + selectedProjectCount + ' 个工程。', count + (count === 1 ? ' worktree' : ' worktrees') + ' selected across ' + selectedProjectCount + (selectedProjectCount === 1 ? ' project.' : ' projects.'))
      : tr('尚未选择工作树。', 'No worktrees selected yet.');
    var ctaBanner = el('div', 'owld-import-cta-banner');
    var ctaCopy = el('div', 'owld-import-cta-copy');
    var selectionCount = el('p', 'owld-selection-count', countText);
    selectionCount.setAttribute('role', 'status');
    selectionCount.setAttribute('aria-live', 'polite');
    ctaCopy.appendChild(selectionCount);
    ctaBanner.appendChild(ctaCopy);
    var dialogRef = this;
    var defaultBotRefId = resolveDefaultBotRefId(dialogRef, preview.bots || []);
    var ctaActions = el('div', 'owld-import-cta-actions');
    var unboundForDefault = defaultBotRefId ? (preview.projects || []).filter(function (proj) {
      return proj && !isProjectBoundToBotRef(proj, defaultBotRefId) && (proj.roots || []).some(function (r) {
        return r && r.path && r.status !== 'changed';
      });
    }) : [];
    if (unboundForDefault.length) {
      var selectUnboundBtn = button(tr('全选未绑定到当前 BOT', 'Select unbound for this BOT') + ' (' + unboundForDefault.length + ')', 'owld-link owld-import-quick-link', function () {
        unboundForDefault.forEach(function (proj) {
          var draft = choiceFor(dialogRef, proj.id);
          (proj.roots || []).forEach(function (r) {
            if (r && r.path && r.status !== 'changed') draft.paths.add(r.path);
          });
          if (!draft.botChoice) draft.botChoice = defaultBotRefId;
        });
        dialogRef.render();
      });
      selectUnboundBtn.disabled = busy;
      selectUnboundBtn.dataset.owldImportSelectUnbound = 'true';
      ctaActions.appendChild(selectUnboundBtn);
    }
    if (unimportedReady.length && unimportedReady.some(function (proj) {
      var d = choiceFor(self, proj.id);
      return readyNewRoots(proj).some(function (r) { return !d.paths.has(r.path); });
    })) {
      var selectNewBtn = button(tr('全选未导入工程', 'Select all new'), 'owld-link owld-import-quick-link', function () {
        unimportedReady.forEach(function (proj) {
          var d = choiceFor(self, proj.id);
          readyNewRoots(proj).forEach(function (r) { d.paths.add(r.path); });
        });
        self.clearProjectImportError();
        self.render();
      });
      selectNewBtn.disabled = busy;
      selectNewBtn.dataset.owldImportSelectAll = 'true';
      ctaActions.appendChild(selectNewBtn);
    }
    if (count > 0) {
      var clearBtn = button(tr('清空选择', 'Clear'), 'owld-link owld-import-quick-link', function () {
        self.projectImportDraft.clear();
        self.clearProjectImportError();
        self.render();
      });
      clearBtn.disabled = busy;
      clearBtn.dataset.owldImportClearAll = 'true';
      ctaActions.appendChild(clearBtn);
    }
    ctaBanner.appendChild(ctaActions);
    form.append(ctaBanner, toolsBar);
    if (sortedProjects.length) form.appendChild(this.renderBotAssignments(sortedProjects, bots, defaultBotRefId, discoveredBots));
    var relationNotes = new Map();
    (preview.relations || []).forEach(function (relation) {
      var note = tr('父目录 · ', 'Parent folder · ') + relation.parentPath;
      var notes = relationNotes.get(relation.childPath) || [];
      notes.push(note);
      relationNotes.set(relation.childPath, notes);
    });
    var list = el('ul', 'owld-root-list');
    sortedProjects.forEach(function (project, projectIndex) {
      var choice = choiceFor(self, project.id);
      var fieldset = el('fieldset', 'owld-choice-group');
      fieldset.dataset.owldImportProject = project.id;
      fieldset.appendChild(el('legend', '', project.name));
      fieldset.disabled = busy;
      if (project.type === 'history-candidate') fieldset.appendChild(el('p', 'owld-help', tr('来自本机 Agent 会话的工作目录', 'Working folder found in local agent history')));
      if (project.priority || project.metrics) {
        var prioBar = el('div', 'owld-priority-bar');
        if (project.priority && typeof project.priority.score === 'number') {
          var tierCls = project.priority.tier === 'high' ? ' is-high' : project.priority.tier === 'medium' ? ' is-medium' : '';
          var tierLabel = project.priority.tier === 'high' ? tr('核心重点', 'High') : project.priority.tier === 'medium' ? tr('活跃', 'Medium') : tr('常规', 'Normal');
          prioBar.appendChild(el('span', 'owld-priority-badge' + tierCls, tierLabel + ' · ' + project.priority.score + '分'));
        }
        var m = project.metrics || {};
        var recentTxt = fmtDiscoveryTime(m.lastActiveAt);
        if (recentTxt) prioBar.appendChild(el('span', 'owld-metric-chip', tr('活跃 ', 'Active ') + recentTxt));
        if (m.agentCount > 0) {
          var agNames = (m.activeAgents || []).map(function (a) { return a.label || a.runtime; }).slice(0, 3).join('/');
          prioBar.appendChild(el('span', 'owld-metric-chip', 'Agent ×' + m.agentCount + (agNames ? ' (' + agNames + ')' : '')));
        }
        if (m.sessionCount > 0) prioBar.appendChild(el('span', 'owld-metric-chip', tr('会话 ', 'Sessions ') + m.sessionCount));
        if (m.humanInterventions > 0) {
          var intPrefix = m.humanInterventionsSource === 'session-floor' ? '≥' : m.humanInterventionsSource === 'mixed' ? '~' : '';
          prioBar.appendChild(el('span', 'owld-metric-chip', tr('人干预 ', 'Human ') + intPrefix + m.humanInterventions));
        }
        var tokTxt = fmtDiscoveryTokens(m);
        if (tokTxt) prioBar.appendChild(el('span', 'owld-metric-chip', 'Token ' + tokTxt));
        if (project.summary && project.summary.gitBranch) {
          prioBar.appendChild(el('span', 'owld-metric-chip', tr('分支 ', 'Branch ') + project.summary.gitBranch));
        }
        if (prioBar.childNodes.length) fieldset.appendChild(prioBar);
      }
      var excerpt = project.summary && (project.summary.readmeExcerpt || project.summary.packageDescription);
      if (excerpt) fieldset.appendChild(el('p', 'owld-help owld-project-digest', excerpt));
      if (project.recommendedBot && project.recommendedBot.reason && project.recommendedBot.botName && project.recommendedBot.matchKind !== 'current') {
        fieldset.appendChild(el('p', 'owld-help owld-recommend-hint',
          (project.recommendedBot.matchKind === 'analysis' ? tr('工程分析建议复用 · ', 'Project analysis suggests reusing · ')
            : tr('推荐交接 BOT · ', 'Suggested BOT · ')) + project.recommendedBot.botName + '（' + project.recommendedBot.reason + '）'));
      }
      var sourceProfiles = discoveredBotsForProject(project, discoveredBots);
      var recommendedProfile = sourceProfiles.find(function (bot) { return bot.id === project.recommendedDiscoveredBot?.id; });
      if (recommendedProfile) {
        var availableProfile = discoveredBotChoice(recommendedProfile, bots, project.id,
          choice.paths.size ? choice.paths : new Set(project.roots.map(function (item) { return item.path; })));
        fieldset.appendChild(el('p', 'owld-help owld-recommend-hint',
          (availableProfile ? tr('推荐复用 · ', 'Suggested reuse · ') : tr('档案参考 · ', 'Profile reference · ')) +
          recommendedProfile.name + ' · ' + botImportSource(recommendedProfile) +
          (recommendedProfile.reason ? ' · ' + recommendedProfile.reason : '')));
      }
      if (project.agentMarkers?.length) fieldset.appendChild(el('p', 'owld-help',
        tr('来源标记 · ', 'Source markers · ') + project.agentMarkers.join(' · ')));
      (project.existingProjects || []).forEach(function (existing) {
        var savedBots = (existing.bots || []).map(function (bot) {
          var existingBot = bots.find(function (saved) { return saved.ref.id === bot.ref?.id; });
          var source = botImportSource(existingBot);
          return (bot.role === 'owner' ? tr('负责 ', 'Owner ') : tr('参与 ', 'Participant ')) + bot.name + (source ? ' · ' + source : '');
        });
        if (savedBots.length) fieldset.appendChild(el('p', 'owld-help', existing.name + ' · ' + savedBots.join(' · ')));
      });
      project.roots.forEach(function (item, rootIndex) {
        var row = el('div', 'owld-agent-choice' + (item.status === 'changed' ? ' is-unavailable' : ''));
        var input = el('input');
        input.id = projectImportFormId + '-' + projectIndex + '-' + rootIndex;
        input.name = 'worktree';
        input.type = 'checkbox';
        input.value = item.path;
        input.checked = choice.paths.has(item.path);
        input.disabled = item.status === 'changed';
        input.dataset.owldImportRoot = item.path;
        input.dataset.owldFocusKey = input.id;
        var label = el('label', 'owld-agent-copy');
        label.htmlFor = input.id;
        label.appendChild(el('strong', '', item.name || item.path));
        if (item.name !== item.path) label.appendChild(el('span', '', item.path));
        var existingNames = (item.existingProjects || []).map(function (entry) { return entry.name; }).join(' · ');
        var rootStatus = item.status === 'changed' ? tr('目录已变更，请重新扫描', 'Folder changed. Scan again.')
          : existingNames ? tr('已登记 · ', 'In workspace · ') + existingNames : tr('可导入', 'Available to import');
        label.appendChild(el('span', '', rootStatus));
        (relationNotes.get(item.path) || []).forEach(function (note) { label.appendChild(el('span', '', note)); });
        input.addEventListener('change', function () {
          var previous = projectImportDestination(projectImportTargets(project, project.roots.filter(function (row) { return choice.paths.has(row.path); })), choice);
          if (input.checked) choice.paths.add(item.path);
          else choice.paths.delete(item.path);
          var next = projectImportDestination(projectImportTargets(project, project.roots.filter(function (row) { return choice.paths.has(row.path); })), choice);
          if (!choice.paths.size || previous !== next) {
            choice.targetId = '';
            choice.botChoice = '';
          }
          if (choice.botChoice.indexOf(discoveredBotPrefix) === 0 && !projectImportBotChoice(project, next, choice, bots, '', discoveredBots)) {
            choice.botChoice = '';
          }
          self.clearProjectImportError();
          self.render();
        });
        row.append(input, label);
        fieldset.appendChild(row);
      });
      if (choice.paths.size) {
        var selected = project.roots.filter(function (item) { return choice.paths.has(item.path); });
        var target = projectImportTargets(project, selected);
        if (target.conflict) {
          fieldset.appendChild(el('p', 'owld-coverage-note',
            tr('所选工作树已分属不同工程，请分开选择。', 'These worktrees belong to different projects. Select them separately.')));
        } else if (target.needsChoice) {
          var choices = target.choices.slice();
          if (target.canCreate) choices.push({ id: 'new', name: tr('作为独立工程导入', 'Import as a separate project') });
          var targetField = importSelect(tr('目标工程', 'Destination project'), projectImportFormId + '-target-' + projectIndex,
            tr('请选择工程', 'Choose a project'), choices);
          targetField.select.dataset.owldImportTarget = project.id;
          targetField.select.required = true;
          targetField.select.value = choice.targetId;
          targetField.select.addEventListener('change', function () {
            choice.targetId = targetField.select.value;
            choice.botChoice = '';
            self.clearProjectImportError();
            self.render();
          });
          fieldset.appendChild(targetField.field);
        }
        var destination = projectImportDestination(target, choice);
        if (destination !== undefined) {
          var freshChoices = sourceProfiles.flatMap(function (bot) {
            var id = discoveredBotChoice(bot, bots, project.id, choice.paths);
            return id.indexOf(discoveredBotPrefix) === 0 ? [{ id: id,
              name: tr('导入并复用 · ', 'Import and reuse · ') + bot.name + ' · ' + botImportSource(bot) }] : [];
          });
          var availableChoices = project.recommendedBotProfile ? [{ id: createRecommendedBot,
            name: project.recommendedBotProfile.source === 'fallback' ? tr('用基础配置新建 BOT', 'Create BOT with basic profile')
              : tr('用推荐配置新建 BOT', 'Create BOT with recommended profile') }].concat(botChoices) : botChoices;
          var botField = importSelect(tr('工程 BOT', 'Project BOT'), projectImportFormId + '-bot-' + projectIndex,
            tr('请选择 BOT', 'Choose a BOT'), freshChoices.concat(availableChoices));
          botField.select.dataset.owldImportBot = project.id;
          botField.select.required = true;
          botField.select.value = projectImportBotChoice(project, destination, choice, bots, defaultBotRefId, discoveredBots);
          botField.select.addEventListener('change', function () {
            choice.botChoice = botField.select.value;
            if (choice.botChoice === createRecommendedBot) choice.profileOpen = true;
            self.clearProjectImportError();
            self.render();
            if (choice.botChoice === createRecommendedBot) {
              self.content.querySelector('[data-owld-recommended-profile="' + project.id + '"]')?.scrollIntoView({ block: 'nearest' });
            }
          });
          fieldset.appendChild(botField.field);
          if (project.recommendedBotProfile) fieldset.appendChild(renderRecommendedBotProfile(project, choice, botField.select.value === createRecommendedBot));
        }
      }
      var row = el('li');
      row.appendChild(fieldset);
      list.appendChild(row);
    });
    form.appendChild(list);
    if (!preview.projects.length) form.appendChild(el('p', 'owld-help', tr('本次扫描没有可导入的工程。', 'This scan has no projects to import.')));
    section.appendChild(form);
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderProjectImportReceipt = function (host) {
    var self = this;
    var section = el('section', 'owld-section');
    var heading = el('h3', '', tr('导入结果', 'Import result'));
    heading.tabIndex = -1;
    heading.dataset.owldImportReceipt = '';
    heading.dataset.owldFocusKey = 'project-import-receipt';
    section.appendChild(heading);
    var rows = el('ul', 'owld-root-list');
    this.projectImportReceipt.projects.forEach(function (project) {
      var row = el('li', 'owld-root-row');
      row.appendChild(el('strong', '', project.name));
      row.appendChild(el('span', '', project.botRef
        ? (project.discoveredBotId ? tr('已导入并复用 · ', 'Imported and reused · ')
          : project.botCreated ? tr('已新建 BOT · ', 'BOT created · ') : tr('已关联 BOT · ', 'BOT linked · ')) + project.botName
        : tr('本次仅导入工程', 'Project imported only')));
      if (typeof project.botProfileApplied === 'boolean') row.appendChild(el('span', '', project.botProfileApplied
        ? tr('已使用推荐 Bot Profile', 'Recommended Bot Profile applied')
        : tr('已关联此工程之前创建的 BOT，沿用它目前的设置。', 'Linked the BOT previously created for this project with its current settings.')));
      project.roots.forEach(function (item) {
        var pathNode = el('span', '', item.path);
        pathNode.title = item.path || '';
        row.appendChild(pathNode);
      });
      var actions = el('div', 'owld-root-actions');
      if (project.botId && typeof self.options.onBotImported === 'function') {
        var bot = button(tr('打开 BOT', 'Open BOT'), 'owld-secondary', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onBotImported(project.botId);
        });
        bot.dataset.owldImportOpenBot = project.botId;
        actions.appendChild(bot);
      }
      if (typeof self.options.onProjectImported === 'function') {
        var open = button(tr('打开工程', 'Open project'), 'owld-secondary', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onProjectImported(project.id);
        });
        open.dataset.owldImportOpen = project.id;
        actions.appendChild(open);
      }
      if (typeof self.options.onOpenAgentHistory === 'function') {
        var history = button(tr('接入智能体历史', 'Connect agent histories'), 'owld-link', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onOpenAgentHistory(project.id);
        });
        history.dataset.owldImportHistory = project.id;
        actions.appendChild(history);
      }
      if (project.handoff && (project.handoff.htmlPath || project.handoff.mdPath)) {
        var openReceiptHandoff = function (btn, format) {
          try { self.ensureScope(); } catch (error) { self.setProjectImportError(error); self.render(); return; }
          if (btn.disabled) return;
          btn.disabled = true;
          self.clearProjectImportError();
          openHandoff({ scope: self.scope, projectId: project.id, format: format, botId: project.botId }).catch(function (error) {
            if (!self.closed) {
              self.setProjectImportError(error, tr('未能打开交接文档。', 'Could not open handoff document.'));
              self.render();
            }
          }).finally(function () {
            if (!self.closed && btn.isConnected) btn.disabled = false;
          });
        };
        var htmlHandoffBtn = button(tr('交接网页 (HTML)', 'Handoff (HTML)'), 'owld-secondary', function () {
          openReceiptHandoff(htmlHandoffBtn, 'html');
        });
        htmlHandoffBtn.dataset.owldImportHandoffHtml = project.id;
        actions.appendChild(htmlHandoffBtn);
        var mdHandoffBtn = button(tr('交接文档 (MD)', 'Handoff (MD)'), 'owld-link', function () {
          openReceiptHandoff(mdHandoffBtn, 'md');
        });
        mdHandoffBtn.dataset.owldImportHandoffMd = project.id;
        actions.appendChild(mdHandoffBtn);
      }
      if (actions.childNodes.length) row.appendChild(actions);
      rows.appendChild(row);
    });
    section.appendChild(rows);
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderApplicationReceipt = function (host) {
    var application = this.state.application || {};
    var entities = application.entities && typeof application.entities === 'object' ? application.entities : {};
    var section = el('section', 'owld-application-receipt');
    section.appendChild(el('h3', '', tr('组织空间初始化记录', 'Organization setup record')));
    var metrics = [
      ['workspaces', tr('工作空间', 'Workspaces')], ['projects', tr('项目', 'Projects')],
      ['bots', tr('BOT', 'BOTs')], ['roots', tr('目录绑定', 'Folder bindings')]
    ];
    var summary = el('div', 'owld-counts');
    metrics.forEach(function (entry) {
      var list = Array.isArray(entities[entry[0]]) ? entities[entry[0]] : [];
      var metric = el('div', 'owld-count');
      metric.appendChild(el('strong', '', String(list.length)));
      metric.appendChild(el('span', '', entry[1]));
      summary.appendChild(metric);
    });
    section.appendChild(summary);
    var names = [];
    metrics.forEach(function (entry) {
      var list = Array.isArray(entities[entry[0]]) ? entities[entry[0]] : [];
      list.forEach(function (entity) {
        if (!entity || typeof entity !== 'object') return;
        var label = entity.name || entity.title || entity.id;
        if (label) names.push(entry[1] + ' · ' + String(label));
      });
    });
    if (names.length) {
      var entityList = el('ul', 'owld-application-entities');
      names.forEach(function (name) { entityList.appendChild(el('li', '', name)); });
      section.appendChild(entityList);
    }
    if (Array.isArray(application.warnings) && application.warnings.length) {
      section.appendChild(el('p', 'owld-help', tr('有 ' + application.warnings.length + ' 项需要后续检查。', application.warnings.length + ' item(s) need follow-up.')));
    }
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderProposal = function (host) {
    var self = this;
    var proposal = this.draftProposal || {};
    var locked = this.planLocked();
    var inventoryProjects = Array.isArray(this.state.inventory && this.state.inventory.projects) ? this.state.inventory.projects : [];
    var bots = Array.isArray(proposal.bots) ? proposal.bots : [];
    var workspaces = Array.isArray(proposal.workspaces) ? proposal.workspaces : [];
    var section = el('section', 'owld-section owld-proposal');
    section.appendChild(el('h3', '', tr('Meta Profile 建议', 'Meta Profile recommendations')));
    section.appendChild(el('p', 'owld-help', tr('建议由 DSH + DeepSeek Flash 生成；应用前可修改名称、项目和 BOT 成员。', 'Recommendations use DSH + DeepSeek Flash. Edit workspace names, projects, and BOT members before applying.')));
    if (locked) {
      var hasCompletedApplication = this.applicationComplete() || this.state.status === 'applied';
      var recoveryPending = this.state.applyStarted === true && ['failed', 'cancelled'].indexOf(String(this.state.status || '')) >= 0;
      var lockedCopy = hasCompletedApplication
        ? tr('组织空间方案已应用。当前个人资料库的工程和 BOT 可在上方选择并导入。', 'The organization plan was applied. Select projects and BOTs above to import them into this personal workspace.')
        : recoveryPending
          ? tr('初始化计划已冻结。请继续初始化，完成后可重新扫描目录。', 'The initialization plan is frozen. Resume it to finish; you can scan again after it completes.')
          : tr('初始化正在进行，方案已锁定；完成后可重新扫描目录。', 'Initialization is in progress and the plan is locked. You can scan folders again when it completes.');
      section.appendChild(el('p', 'owld-coverage-note', lockedCopy));
    }
    if (!workspaces.length) section.appendChild(el('div', 'owld-empty', tr('服务未返回工作空间建议。', 'The service returned no workspace recommendations.')));
    workspaces.forEach(function (workspace, index) {
      var item = el('section', 'owld-workspace');
      var fieldWrap = el('label', 'owld-field');
      var nameLabel = el('span', '', tr('工作空间名称', 'Workspace name'));
      var name = el('input', ''); name.type = 'text'; name.value = String(workspace.name || '');
      name.disabled = locked;
      name.dataset.owldWorkspaceName = String(workspace.id || index);
      name.dataset.owldFocusKey = 'workspace-name-' + String(workspace.id || index);
      name.setAttribute('aria-label', tr('工作空间名称 ', 'Workspace name ') + String(index + 1));
      name.addEventListener('input', function () { if (!locked) workspace.name = name.value; });
      fieldWrap.append(nameLabel, name);
      item.appendChild(fieldWrap);
      if (workspace.reason) item.appendChild(el('p', 'owld-reason', String(workspace.reason)));

      var projectsWrap = el('fieldset', 'owld-choice-group');
      projectsWrap.appendChild(el('legend', '', tr('选择项目', 'Select projects')));
      var projectIds = Array.isArray(workspace.projectIds) ? workspace.projectIds.map(String) : [];
      var projectsById = Object.create(null);
      inventoryProjects.forEach(function (project) { if (project && project.id !== undefined) projectsById[String(project.id)] = project; });
      var projectCandidates = inventoryProjects.slice();
      projectIds.forEach(function (id) { if (!projectsById[id]) projectCandidates.push({ id: id, name: id }); });
      if (!projectCandidates.length) projectsWrap.appendChild(el('div', 'owld-empty', tr('没有可选择的项目。', 'No projects are available to select.')));
      projectCandidates.forEach(function (project) {
        var id = String(project && project.id !== undefined ? project.id : '');
        if (!id) return;
        var label = el('label', 'owld-choice');
        var input = el('input', ''); input.type = 'checkbox'; input.checked = projectIds.indexOf(id) >= 0;
        input.disabled = locked;
        input.dataset.owldProjectId = id;
        input.dataset.owldFocusKey = 'workspace-' + String(workspace.id || index) + '-project-' + id;
        input.addEventListener('change', function () {
          if (locked) return;
          var next = Array.isArray(workspace.projectIds) ? workspace.projectIds.map(String) : [];
          workspace.projectIds = input.checked ? (next.indexOf(id) >= 0 ? next : next.concat([id])) : next.filter(function (value) { return value !== id; });
        });
        label.appendChild(input);
        var copy = el('span', 'owld-choice-copy');
        copy.appendChild(el('strong', '', projectLabel(project)));
        var path = project.canonicalPath || project.path || project.representativePath;
        if (path) copy.appendChild(el('span', '', String(path)));
        label.appendChild(copy); projectsWrap.appendChild(label);
      });
      item.appendChild(projectsWrap);

      var botsWrap = el('fieldset', 'owld-choice-group');
      botsWrap.appendChild(el('legend', '', tr('BOT 成员', 'BOT members')));
      var botIds = Array.isArray(workspace.botIds) ? workspace.botIds.map(String) : [];
      if (!bots.length) botsWrap.appendChild(el('div', 'owld-empty', tr('没有可选择的 BOT 建议。', 'No BOT recommendations are available to select.')));
      bots.forEach(function (bot) {
        if (!bot || bot.id === undefined) return;
        var id = String(bot.id);
        var label = el('label', 'owld-choice');
        var input = el('input', ''); input.type = 'checkbox'; input.checked = botIds.indexOf(id) >= 0;
        input.disabled = locked;
        input.dataset.owldBotId = id;
        input.dataset.owldFocusKey = 'workspace-' + String(workspace.id || index) + '-bot-' + id;
        input.addEventListener('change', function () {
          if (locked) return;
          var next = Array.isArray(workspace.botIds) ? workspace.botIds.map(String) : [];
          workspace.botIds = input.checked ? (next.indexOf(id) >= 0 ? next : next.concat([id])) : next.filter(function (value) { return value !== id; });
        });
        label.appendChild(input);
        var copy = el('span', 'owld-choice-copy');
        copy.appendChild(el('strong', '', botLabel(bot)));
        var disposition = bot.action === 'reuse' ? tr('复用现有 BOT', 'Reuse existing BOT') : bot.action === 'create' ? tr('建议新建', 'Recommended to create') : '';
        if (disposition) copy.appendChild(el('span', '', disposition));
        label.appendChild(copy); botsWrap.appendChild(label);
      });
      item.appendChild(botsWrap);
      section.appendChild(item);
    });
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderExportReceipt = function (host) {
    var receipt = this.exportReceipt;
    var node = el('div', 'owld-export-receipt', tr('JSON 已导出。', 'JSON exported.'));
    node.dataset.owldExportReceipt = 'true';
    if (receipt.path) node.appendChild(el('span', '', receipt.path));
    else if (receipt.json !== undefined) {
      var json = typeof receipt.json === 'string' ? receipt.json : JSON.stringify(receipt.json, null, 2);
      var download = button(tr('下载 JSON', 'Download JSON'), 'owld-link', function () {
        var blob = new root.Blob([json], { type: 'application/json' });
        var url = root.URL.createObjectURL(blob);
        var link = el('a', '');
        link.href = url;
        link.download = String(receipt.fileName || 'openbot-meta-profile.json').replace(/[\\/:*?"<>|]+/g, '-');
        link.click();
        root.setTimeout(function () { root.URL.revokeObjectURL(url); }, 1000);
      });
      download.dataset.owldAction = 'download-json';
      node.appendChild(download);
    }
    host.appendChild(node);
  };

  root.OpenBotLocalDiscovery = {
    open: function (options) {
      options = options || {};
      if (activeDialog && !activeDialog.closed) { activeDialog.dialog.focus(); return activeDialog; }
      try { validateScope(options.scope); } catch (error) { return null; }
      if (String(options.scope.spaceId) !== 'personal') return null;
      activeDialog = new DiscoveryDialog(options);
      return activeDialog;
    },
    projectChat: projectChat,
    openProjectThread: openProjectThread,
    projectSessions: projectSessions,
    recentProjects: recentProjects,
    openRecentProject: openRecentProject,
    backgroundRefresh: backgroundRefresh,
    openOverviewWeb: openOverviewWeb,
    openHandoff: openHandoff,
    generateHandoff: generateHandoff,
    listHandoffs: listHandoffs,
    continueHistory: continueHistory,
    continueNative: continueNative,
    errorText: errorText,
    errorDetailText: errorDetailText
  };
})(window);
