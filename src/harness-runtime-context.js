'use strict';

// Current host facts accompany the selected adapter. Previous assistant prose
// is conversation history, not a source of executor identity or permission.
function apiRuntimeContext(bot, driver, codingAvailable) {
  return '当前回合的宿主执行信息：模型调用方式为 API；工具调度内核为 ' + driver.name + '（' + driver.id + '）。' +
    'API 表示模型连接方式，不表示没有工具。内核选择以本条当前信息为准，不能从模型名称或旧回复推断 harness 为空。' +
    (codingAvailable
      ? '本机个人工作目录的基础文件和命令工具由 harness_read、harness_write、harness_bash 提供，复用官方 Harness 实现；它们不依赖可选 SuperTerminal 插件。文件仅限宿主绑定目录，写入和命令须按实际授权执行；命令的工作目录不是文件系统沙箱。需要回答「当前工作区/项目在哪」时，先调用无参数的 harness_workspace_info。它只返回当前 BOT 的实际 cwd。' +
        '用户要求绑定或改用已登记的工作目录时，调用 settings_manage，传 actionId="workspace.execution-read"、json="{}" 获取目录和版次。用返回的 rootId 和 snapshot.revision 调用 workspace.execution-propose，参数为 rootId 与 expectedRevision。生成提案后立即把返回的 nextAction 交给 settings_manage，这一步会打开宿主确认卡。等待用户的决定再回报。每个动作的 json 参数都是 JSON 对象的字符串。确认保存后，目录在下一条普通个人消息生效；当前消息仍使用原目录。遇到无权限或找不到该目录时，以工具回执说明。'
      : '本轮未绑定本机个人工作目录的基础文件和命令工具；不能借其他 Bot 或工作空间取得权限。') +
    '最终可用能力以本轮工具参数定义及实际调用回执为准。插件未安装、被禁用、无授权、当前协议不支持是不同原因；先核对状态，准确说明原因，不概括成所有工具不可用。';
}

function nativeRuntimeContext(spec, transport, mcpSupported) {
  return '当前回合使用原生执行器 ' + spec.name + '（' + spec.id + ' / ' + transport + '）。' +
    '文件、命令等原生工具由执行器自身提供并服从其实际权限；Bot Studio 未因宿主工具适配状态而禁用这些原生工具。' +
    (mcpSupported
      ? 'Bot Studio 宿主工具通过本轮受控工具桥提供，以实际目录及回执为准。'
      : '此执行方式尚未适配 Bot Studio 宿主 MCP，不能调用其设置、插件和应用授权工具；这不等于原生文件与命令工具不可用。') +
    '不得通过配置文件、凭据或另一执行器绕过宿主授权。';
}

module.exports = { apiRuntimeContext, nativeRuntimeContext };
