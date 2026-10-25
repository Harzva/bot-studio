# 同账号设备互联：已构建的签名候选

本候选基于 `70f0c651e0eef63f3415eb941776d3d60db1867a`，分支 `codex/device-network-20261026`。
不代表正式 App、现有手机端、Aliyun、Wave 或 NAS 已升级。

## 用户行为

桌面登录现有 OpenBot 团队账号后，自动登记本机；账号菜单的“我的设备”显示设备总数、在线数量、名称、平台和是否接收任务。每台物理安装对应独立设备凭据，同账号的不同登录会话共享设备目录。退出后立即离线；断电或连接丢失在 45 秒后显示离线。重新登录同一账号、同一 Hub 保留设备编号。其他账号不能读取或撤销这些设备。

登录默认登记为控制端。服务器必须显式开启本地 Node 的执行能力，并以 `--execute-local` 启动连接进程，才接受任务。此授权覆盖该 Node 的执行 API；尚无设备互联专用的逐 Bot 授权界面。撤销后不能由旧设备凭据自动重新加入；重新授权流程仍待实现，不能把撤销按钮当临时断开开关。撤销不能撤回已经发生的操作，Node 自己的会话租约和停止机制继续生效。

微信和邮箱只有绑定到身份服务的**同一个 OpenBot 用户 ID**，才属于同一账号。当前真实实现复用邮箱验证码/员工账号/已有 SSO；尚未实现微信 OpenID/UnionID 登录与绑定，也没有修改手机端。不能根据微信昵称或相同显示邮箱自动合并用户。

## 复用与新增

- 身份验证继续使用现有身份服务；不另设账号库，不向 Hub 上传本机 Node 管理令牌。
- 在现有团队服务加入 `/api/openbot-network/`，不新增独立监听端口。
- 各设备仅主动连接配置好的 HTTPS Hub；本地 Node 仅接受字面回环地址。
- `createDeviceNetworkClient().fetchFor(deviceId)` 适配现有 `NodeClient`；任务、审批、屏幕接管、控制租约和 Node 任务去重继续由原执行协议处理。
- 设备列表的“连接并导入 BOT”接到已有 `cloudConnect`：核对宿主、在途任务、Bot 冲突和位置绑定后，保存账号范围的连接并接入现有 `RemoteExecutionPool`。账号或 Hub 改变时旧连接拒绝执行；重选在线宿主沿用原会话保护。主进程接线和源码 UI 已验证，正式 App 中的点击派单尚待打包后验收。

这提供 OpenBot 应用内的设备互联。它不创建 VM、容器、TUN 或系统 VPN，不分配系统局域网 IP，不转发任意 TCP/SSH，也不替换现有 FRP/Headscale。无需给每台设备再开一个公网入站端口。

## Linux 连接入口

使用 Node 22+，先部署本候选的团队服务，并保留现有身份服务与 TLS。以同一个用户运行连接进程，独立私有目录必须 0700；Node 令牌文件必须当前用户持有、0600、普通文件。不要将真实令牌写进命令行。

```sh
node services/device-network/cli.cjs --help

node services/device-network/cli.cjs \
  --home /absolute/private/device-home \
  --identity https://YOUR_IDENTITY_ORIGIN \
  --hub https://YOUR_TEAM_ORIGIN \
  --email YOU@EXAMPLE.COM \
  --name NAS \
  --execute-local http://127.0.0.1:4718 \
  --node-token-file /absolute/private/node-token
```

入口交互读取邮箱验证码，不持久保存登录会话。连接进程运行期间每秒检查任务、每 15 秒登记在线状态；认证失效或连接失败会退出，不以新请求 ID 重派任务。后台系统服务、无交互设备授权、自动重连与手机客户端接线尚未交付。

## 通道边界与结果核对

Hub 使用身份服务返回的 issuer + 用户 ID 隔离账号；每台设备另有随机 256 位凭据，Hub 仅保存摘要。撤销会同时阻止该设备已登记的登录会话访问 Hub，不能用缓存的登录令牌换一个设备编号重新加入；新加入必须重新登录。每台设备最多保留 64 个登记会话摘要，达到上限明确拒绝新会话，尚待后续过期回收机制。请求发起会话在执行器领取时再次验证。普通目录不会暴露凭据、用户会话 ID 或 Node 令牌。浏览器来源使用现有明确 allowlist。

仅转发严格匹配的 `/api/v1/execution/*` 操作。库不会代理 Vault、密钥管理、任意文件 HTTP 路径、任意目标 URL 或重定向。Node 自己仍验证 session、Bot、screen generation、revision 和审批。

Hub 是受信任中继，TLS 保护链路；这不是端到端加密。任务及短期结果会写入 Hub 私有存储。最多 16 项在途请求、每账号 8 项；单次 JSON 约 4 MiB。写操作去重回执最多 10,000 项，达到后明确拒绝，尚无自动归档机制；读取回执和结果有界过期。该 JSON 存储实现尚未做持续屏幕流量/低内存压力验收。

请求在领取前持久记录 `dispatched`。进程重启后旧在途请求标记为 `unknown`，不会自动重放；响应丢失后必须先查询目标 Node 的任务与原 requestId，不能把“未知”解释为“未执行”。旧写请求 ID 不能换内容重用。已被领取的任务不能靠再次轮询重新执行。

## 已验与待验

已验：受控身份服务真实邮箱 OTP 登录、同账号不同 session 的设备互见、另一账号隔离、退出离线、重新登录保号、立即撤销；真实 HTTP 通道接入真实 NodeRuntime，单次任务与 Node 去重/会话校验；危险 URL 拒绝、令牌不外传、重启不重放；源码渲染器浅/深色设备列表及撤销交互。

受控测试的邮件发送和模型执行为替身；没有使用真实邮箱、模型费用、个人资料或生产节点。首次撤销状态测试暴露目录未重验设备凭据，现已修正，失败日志保留。

2026-10-26 候选打包完成，受管 run 为 `build.mnu7ma1a`。App 位于 `/Volumes/T7/OpenBot/build-runs/build.mnu7ma1a/output/OpenBot-darwin-arm64/OpenBot.app`，版本 1.0.3，仅 ad-hoc 签名，未公证、未安装。

- 来源摘要：`64cebc5a4ec3eedc425d0b28010becb978ee69ad7c254abb13f09c06fbbcfd92`。
- ASAR 摘要：`f902df008931f3b7b8e67c58ad060a3ce72520db126659c1698d4ee05061aa7a`。
- `release-check --app-only` 通过：包内受管文件、707 项生产依赖、源摘要和签名一致。
- 候选 App 以 `ELECTRON_RUN_AS_NODE=1` 读取实际 ASAR 模块，8/8 通过：账号隔离、撤销、真实 HTTP 反向通道、NodeRuntime 任务与去重、主进程接线等。这没有启动 App 窗口，不代表原生 GUI 验收。
- 生产渲染器源码界面通过浅/深色 × 980/1440 宽度 × 中/英文共 8 组交互与截图检查；人工像素复核由本侧会话主代理完成，未调用 Luna。只有 `renderer/openbot-human-team.js` 的受保护摘要与审阅标识更新，其他 447 项、内联样式和外部资源引用未变。基线回归 370/370 通过；详见 `device-network-ui-review.json`。

构建时修复了旧 Electron 缓存目录缺失导致严格 shell 提前退出的问题；缓存/指纹回归 5/5 通过。随后一次 GitHub 下载超时，通过复用同版 ZIP 解决，摘要同时对照安装依赖和官方 SHASUMS256。没有跳过包摘要验证。首次包内测试的 ASAR 原始字节读取方式已在测试适配器中修正，失败日志保留，App 无需重建。

尚待：原生 App 点击导入、任务面板、正常退出与重开；实际手机/微信身份接入；Linux/NAT 公网实机联调；断网恢复和负载验收；正式安装与部署。共享 GUI/runtime 锁仍属于 `ESP32-ANIMATION-PTT-20261025`，本候选没有取用或移除该锁。正式 App、真实资料、主线和云端服务保持原状。

## 构建保留清单

所有证据在 `/Volumes/T7/OpenBot/build-runs/device-network-20261026/evidence/`，机器可读入口为 `device-network-verification.json`。

- 用户指定的旧失败 run `build.1ppvt8g3` 已完整校验归档，403 个文件；本任务自身两次失败 run `build.g96d3z33`、`build.gmnqj2dp` 各 77,081 个文件也完整保留在 `/Volumes/T7/OpenBot/backups/build-archive/`。各有清单、SHA 和路径映射，仅在副本一致且无占用后移除原活动目录。
- 保留源码 worktree、签名候选 App、构建及测试日志、原始失败记录、UI 截图和归档清单。其他四份受管 run 未改动；当前仍占用 5 个受管构建名额。
- 成功 run 自动清除了自身 `icon-temp`；冻结源码快照 `tmp` 与缓存仍保留。完成后续原生验收和保留核对后，可释放本任务的成功构建 scratch、下载缓存、测试临时目录；不要将候选 App、失败归档或其他任务目录当作可自动删除项。
