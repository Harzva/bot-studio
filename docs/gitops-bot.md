# OpenBot GitHub 通知机器人

OpenBot GitOps 是可独立部署的 OpenBot 通信模块。GitHub 事件触发后，固定程序校验来源和仓库名单，再通过专属飞书机器人向群里发消息。无需模型调用，也没有定时扫描仓库。

当前支持两种接收入口：GitHub 原生 Webhook（HMAC-SHA256 签名）和 GitHub Actions 事件转发（专用 Bearer 凭据）。只有仓库写权限时可用 Actions；需要完整接收 fork 评审事件时应使用有管理权限的原生 Webhook。

当前支持两种飞书发送方式：独立自定义机器人 Webhook，或已有飞书应用的 App ID/Secret。自定义机器人适合外部协作群；应用机器人需具备相应群成员和消息权限。两者都使用固定目标、私有回执和串行发送，不执行 PR/提交文本中的指令。

## 本次配置目标

- 飞书群：`github 协作`，新增机器人显示名 `OpenBot`。
- 仓库：`otisli925-dotcom/wedding-template-studio`、`Harzva/wenlv-ningxia-miniprogram`。
- 独立服务：`openbot-gitops.service`，本机回环 `127.0.0.1:14839`。
- 公网事件入口：`https://wave.sh.cn/openbot-gitops/relay`。
- 配置：`/etc/openbot-gitops/config.json`，专用账号私有；回执 `/var/lib/openbot-gitops/`。
- 原 Grok Bot 凭据保留；仓库变量 `GITOPS_PROVIDER` 在 `grok` / `openbot` 间选择发送方。

2026-10-24 已按用户授权上线，两个仓库均选择 `openbot`。群内已核对自检、两仓库真实提交通知与完成说明。模块不要求安装新的桌面 App；Mac 关闭后，由常驻服务器继续接收通知。原 Grok Bot 凭据与例程保留，设置 `GITOPS_PROVIDER=grok` 即可切回。运行源码提交 `8cda42a`，云端 `/opt/openbot-gitops/releases/0.1.0-8cda42a`；实际 Node 路径 `/opt/node-v22.22.0-linux-x64/bin/node`。

## 使用与验收

`npm run gitops -- --check --config /absolute/private/config.json` 验证私有配置；去掉 `--check` 启动服务。自定义机器人模式只需 Node.js 22.19 以上，无第三方运行时依赖。

`npm run test:gitops` 检查签名、仓库隔离、重复与冲突、网络不确定结果、重启回执、关闭、配置和消息格式。`python3 scripts/bundle-gitops.py /absolute/new-runtime.tar.gz` 仅打包明确列出的无凭据运行文件并生成逐文件 SHA-256 清单。

飞书自定义机器人返回成功仅表示服务端接受，没有消息 ID。本次已在群内分别看到对应通知，确认实际送达。网络超时等不确定结果不会盲目重发；应先检查群内消息与回执。详细运行、容量与恢复约定见 [模块说明](../integrations/gitops/README.md)。

协议依据：[GitHub 签名校验](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)、[GitHub 事件定义](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。

39项Node、14项Actions Python及宁夏83项必需检查通过。公网未授权与错误GitHub签名均401，配置路径404；飞书错误签名返回19021。重启前后重复同一事件均返回已有回执，没有新增消息；4个其他网站响应、Nginx主进程与既有容器身份保持。实际送达证据：[婚礼 Actions](https://github.com/otisli925-dotcom/wedding-template-studio/actions/runs/40075810200)、[宁夏 Actions](https://github.com/Harzva/wenlv-ningxia-miniprogram/actions/runs/40075827545)。本次真实事件测试为push；其他事件的格式和筛选通过自动检查，未额外制造真实PR。
