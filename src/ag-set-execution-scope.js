'use strict';

const path = require('node:path');
const { createHarnessCodingDependency } = require('./harness-coding-tools');

const READ_TOOLS = Object.freeze(['harness_workspace_info', 'harness_read']);
const workspacePrompt = '本轮宿主已授权一个已登记的只读工作目录。用 harness_workspace_info 确认范围，用 harness_read 按相对路径读取文件。授权只适用于本轮。';

function bindAgSetWorkspaceTools(lease, { guard, signal, toolHistory } = {}) {
  const invoke = createHarnessCodingDependency({ scope: lease.scope, guard, signal, toolHistory });
  return Object.freeze({
    prompt: workspacePrompt,
    async invoke(name, args, context) {
      if (!READ_TOOLS.includes(name)) {
        throw Object.assign(new Error('本轮工程工作区仅允许查看工作区信息和按相对路径读取文件。'), { code: 'HARNESS_AUTHORITY_REVOKED' });
      }
      if (name === 'harness_read' && typeof args?.file_path === 'string' && path.isAbsolute(args.file_path)) {
        throw Object.assign(new Error('请使用工作目录内的相对路径。'), { code: 'HARNESS_PATH_DENIED' });
      }
      return invoke(name, args, context);
    },
    toolNames(allowed) {
      return [...allowed.filter(name => !name.startsWith('harness_')), ...READ_TOOLS];
    },
  });
}

module.exports = { bindAgSetWorkspaceTools };
