# 团队空间 CLI

状态：2026-10-23，源码 CLI 接入。TeamAI CLI 是可选能力后端，OpenBot 定义命令范围，复用其 Git 与资源分发实现。未更新正式桌面 App，没有新增 GUI 或把现有组织空间自动绑定到 Git 仓库。

## 安装和入口

在 OpenBot 源码根目录执行：

```sh
npm run team:install
npm run team -- info --json
node node/index.js team --help
```

后端固定为 npm 发布的 `teamai-cli@0.22.0`。独立 lockfile、registry integrity 和 Tencent 原始 MIT 许可在 `integrations/teamai/`。安装仅进入该目录，不全局安装，不运行依赖安装脚本。普通 OpenBot 启动与其余命令不要求安装这个后端。安装可选后端后，Node 主入口和 npm `team` 入口使用同一个适配器。

GitHub main 已包含发布版没有的接口。本轮不提供 `--team-ref`、`--project` 等未在发布产物验证的参数，也不声称固定了资产仓库版本；这里锁定的是 CLI 软件版本。

## 操作

```sh
# DIR 替换为明确的绝对路径；它是团队资源工作目录，不是成员授权。
npm run team -- init --workspace /absolute/team-workspace --repo https://github.com/your-org/team-assets
npm run team -- status --workspace /absolute/team-workspace
npm run team -- list skills --workspace /absolute/team-workspace --json
npm run team -- preview --workspace /absolute/team-workspace
npm run team -- sync --workspace /absolute/team-workspace
npm run team -- doctor --workspace /absolute/team-workspace
npm run team -- recall --workspace /absolute/team-workspace --query '字幕导出'
```

`init` 可附 `--agent openbot` 或明确选用的工具 ID、`--role ID`。省略 agent 时不主动选择工具。`--repo .` 是上游的单仓库模式：要求该目录已经是 Git 仓库、有上游认可的 origin 地址并完成平台身份认证；会提交 `.teamai/` 初始骨架。重复 init 返回明确错误，不强制覆盖。远程初始化同样可能注册成员/创建 reports 分支，不能视为只读操作。

`list` 仅开放 skills、rules、docs、agents，读取团队仓库来源。`preview` 映射上游 `--dry-run pull`，用于查看上游报告的投递计划；不保证检查远程最新提交，也不是逐行 Git diff。`sync` 执行上游完整 pull，按团队配置处理资源。普通 Git 工作树的代码更新、self 模式的主分支更新与 TeamAI 资源投递应分别理解，不能把一次 sync 说成业务代码已更新。

`--json` 输出 `{ok,action,backend,workspace,exitCode,signal,error,stdout,stderr}`。上游多数命令仍输出文本，适配器不把日志伪装成完整结构化资源清单。不自动重试失败、取消或超时的写操作；先通过 status 核对实际状态。

## 投递到 OpenBot

可以在团队仓库的 `teamai.yaml` 里使用上游支持的自定义工具路径：

```yaml
toolPaths:
  openbot:
    skills: .openbot-team/resources/skills
    rules: .openbot-team/resources/rules
    agents: .openbot-team/resources/agents
sharing:
  env:
    injectShellProfile: false
  hooks:
    autoApply: false
  mcp:
    autoApply: false
autoUpdate: false
```

随后通过 `init --agent openbot` 接入，原版 TeamAI 负责复制资源；适配层不实现第二套同步引擎。完整技能文件已真实验证送达该目录。但“文件送达”不等于已在 Bot 中安装、授予工具权限或纳入模型上下文。现有 Space/Project/实例身份、ACL、共享资料发布、技能准入与运行仍由 OpenBot 宿主管理；当前没有改动这些存储。后续可由可信宿主把已授权的 Space/Project 映射到本 CLI 的工作目录，再接现有发布/引用入口。

## 配置与身份边界

每个选定工作目录使用 `.openbot-team/home` 作为子进程配置 home，不继承个人 `CODEX_HOME`、API 密钥、TeamAI token、GH token 或 Node 注入参数；父进程和系统 HOME 不变。新建的 `.openbot-team/.gitignore` 排除该目录内的运行资料和分发副本，不修改原项目的根 `.gitignore`。上游自身的 `.teamai/` 配置规则由上游管理。调用前核对本目录的项目配置，不向父目录查找或继承其他工作目录。

如使用 GitHub，可显式提供 `OPENBOT_TEAM_GITHUB_TOKEN`，或 `OPENBOT_TEAM_GH_CONFIG_DIR` 指向已认证的专用 gh 配置目录。前者仅传入子进程环境，输出会遮盖该值；不得放进仓库 URL 或命令参数。其他平台需要后续明确适配认证，不声称已实测所有 Git 托管平台。

本入口是本机拥有者 CLI，操作系统访问权仍适用。不能直接作为多用户网络接口，也不能通过一个目录或角色名获得桌面空间权限。独立配置 home 只是避免普通工具发现误用个人配置，不是操作系统沙箱；只对可信团队仓库运行初始化和同步。团队配置仍可包含资源路径、MCP 和其他上游行为；完整 pull 不是“只复制 skills”。本轮默认禁用团队自定义 hooks，未暴露 env、MCP 管理、会话迁移、push、工作流、看板、更新或任意参数透传。

CLI 使用 argv 调用且 `shell:false`；输出有上限、超时和取消传播。当前验证平台为 macOS arm64。正常同时执行、崩溃恢复、跨物理设备及真实托管平台认证不在本轮验收声明内。

## 验证

```sh
npm run test:team-cli
npm run check:ui-baseline
```

单元测试包含严格参数、未开放命令拒绝、配置隔离、错误版本/缺依赖、真实子进程失败、中文输出、token遮盖、超时/取消/输出限额、符号链接拒绝和重复初始化保护。真实可选依赖测试启动未经修改的 npm CLI，通过真正的本地 Git bare 仓库验证 init、list、preview、分发、更新和两个工作目录的分离。托管平台身份是明确的 gh 测试替身；Git 传输只允许 file 协议，未访问真实 GitHub 仓库。未安装可选依赖时，这个真实集成用例明确 skip，不等同于实测通过。


本轮实际结果：专项 11/11、原 Node 命令生命周期 9/9、UI149/1inline 守卫通过。完整 `npm test` 两次未通过：首次在原 external-browser 关闭路径发生 `ABORTED`，第二次 core 入口达到既有 120 秒 watchdog。初始 HEAD 前置两组隔离复跑 23/23，根因未确定，不据此把全套标为通过。细节及证据路径见 `team-cli-verification.json`。
