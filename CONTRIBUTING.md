# 参与 OpenBot

欢迎从一个可复现的小问题开始：说明触发步骤、预期行为与实际结果，再在功能分支上改进。

## 选择开发线

- `main`：桌面交互开发，当前包版本为 `0.0.12`。
- `codex/browser-resource-lifecycle`：`0.9.2` 云节点基线与浏览器资源管理。
- 两条线尚未合并。涉及 Node API、远程执行和恢复的贡献，先基于云节点分支；界面与默认应用流程先确认目标分支。

## 本地开发

需要 Node.js 22.19+。执行 `npm ci` 后，使用仓库外的独立数据目录启动：

```bash
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

运行与改动相关的验证，通常从 `npm test` 开始；界面改动再运行 `npm run test:web`。原生屏幕、部署和发布路径需要对应的实际环境验证。不要将源码检查写成安装包验收，也不要将本地夹具写成真实模型测试。

## 官网与文档

官网在 `website/`，是独立的 VitePress 项目。使用 `npm ci --prefix website` 安装，`npm run dev --prefix website` 预览；发布前构建并检查站内链接。

产品介绍以实际功能与验收证据为准，规划功能明确标注。工具介绍只链接已公开项目；外部工具保持独立安装与维护。

## Pull Request

写清具体问题、修改后的行为、如何验证与尚未验证的范围。保持改动聚焦，优先复用现有模块。涉及依赖时保留来源、锁文件与许可证。

请勿提交模型 Key、节点令牌、私人对话、浏览器资料或真实账号截图。真实模型验收需单独安排，不自动付费重跑来覆盖失败记录。

当前仓库按邀请开放。取得权限后可通过 Issues 与 Pull Requests 协作；公开介绍与文档见 https://harzva.github.io/openbot/ 。
