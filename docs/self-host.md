> 0.9.2 已通过 Mac 向导向独立 ARM64 Ubuntu 24.04 虚拟机首次安装、双 Bot 浏览器任务、接管后汇总和断网/重启恢复验收。0.9.1已部署的wave服务本轮不变；物理合盖、72小时常驻与完整多设备协同仍未验收。向导步骤见[连接云端](cloud-onboarding.md)。

> 新源码或候选包不会自动更新已安装 App 或已部署节点。

# 自建节点（OpenBot Node）

OpenBot 桌面默认在本机聊天与执行；可以逐 Bot 将任务和浏览器屏幕绑定到自己的节点。
**节点**是另一件事——把机器人放到一台一直开着的机器上（云服务器、家里的 NAS、树莓派），
让 Telegram 之类的渠道 24 小时有人回；共享仓库和凭据也挂在同一个地方。

节点不需要 Electron，也不需要图形界面。它复用桌面版同一套 `src/` 逻辑（数据格式一致），
所以「桌面上的机器人」和「节点上的机器人」是同一个概念，可以互相搬。

已有 Docker 的服务器可直接采用[独立容器部署步骤](../deploy/node/README.md)：固定浏览器镜像、独立持久目录、普通用户和单个 systemd 服务。入口默认只绑定服务器环回地址，Mac 用 SSH 隧道接入；首次配置只需准备节点模型与 Bot、保存连接、选择执行位置。

---

## 1. 什么时候需要节点

| 你的情况 | 用不用节点 |
| --- | --- |
| 只在自己的 Mac 上用 | 不用。共享仓库与配置包在桌面版里就能用 |
| 想让机器人在你合盖、关机时也回 Telegram | 需要 |
| 想两台电脑 + 手机共用一套机器人配置 | 需要（或者只用共享仓库 + 配置包） |
| 想给智能体发「按名字取凭据」的令牌，不把 Key 写进每个工具 | 需要 |

浏览器执行需要显式启用；普通节点启动不自动获得浏览器能力。日常聊天仍留在 Mac，节点任务使用节点自己的模型配置。具体边界见[执行机器架构约定](execution-hosts.md)。

---

## 2. 准备

- Node.js **22.19+**，`npm ci --omit=dev --ignore-scripts` 安装锁定生产依赖
- 浏览器任务需额外安装可运行的 Chromium/Chrome，并显式指定二进制路径；OpenBot 不自动下载浏览器
- 一个能放数据的目录，默认 `~/.openbot`
- 网络：**推荐用 Tailscale 组网**，不要直接把端口暴露到公网（见第 5 节）

把仓库放到服务器上，例如 `/opt/openbot`，然后：

```bash
cd /opt/openbot
npm ci --omit=dev --ignore-scripts
node node/index.js serve
```

第一次启动会打印节点名和地址。**访问令牌**保存在 `~/.openbot/node.json`（权限0600），启动日志不打印明文；通过受信任终端显式运行 `node node/index.js token` 查看，然后私下填入桌面设置。

```
  OpenBot Node 0.0.3  ·  aliyun-hk
  ──────────────────────────────────────────────
  数据目录  /root/.openbot
  机器人    1 个
  地址      http://127.0.0.1:4718
            http://100.64.0.5:4718   （Tailscale · aliyun-hk.tailnet-xxxx.ts.net）
  访问令牌  已保存在节点数据目录（运行 token 命令查看）
```

常用参数：

```bash
node node/index.js serve --host 0.0.0.0 --port 4718   # 让 Tailscale 上的设备连进来
node node/index.js serve --no-channels                # 只做仓库与凭据，不轮询渠道
node node/index.js token                              # 再看一次令牌
node node/index.js export --out fleet.json            # 导出节点上的配置
node node/index.js import --in fleet.json             # 导入配置（--strategy merge|replace|skip）
```

环境变量：`OPENBOT_HOME`、`OPENBOT_NODE_HOST`、`OPENBOT_NODE_PORT`、`OPENBOT_KEYS_PASSPHRASE`。

更新后的 CLI 支持 `node node/index.js --help`、`serve --help` 与 `--version`（短参数 `-h`、`-v`）：
这些入口只输出帮助或软件版本，不创建数据目录、不获取写入锁，也不启动节点、渠道或浏览器。
较旧构建曾把长参数误当作默认启动；核查未知旧包时，直接在包目录运行
`node -p 'require("./package.json").version'`，不要依赖旧入口的长参数。

开发分支为 `serve` 和 `import` 增加同数据目录的单写保护，在创建运行时之前获取所有权；重复启动或边运行边离线导入会被拒绝。正常停止会等待 HTTP、渠道和执行任务结束后释放；5 秒仍未结束则退出进程，保留锁记录供下次核实恢复，不把超时当成功。

`token` 和 `export` 只读取现有数据，不再创建节点身份或重写任务状态。未初始化时会明确报错；`export --out` 必须指向数据目录以外，不能覆盖数据目录中的文件。该保护只覆盖这两个 CLI 写入入口，程序内嵌的 `NodeRuntime` 和桌面 App 仍需由调用方确保只有一个写入实例，不能与 CLI 共用 App userData。

锁复用系统回环监听与进程身份校验，无新增依赖。固定端口冲突、损坏或跨主机/启动周期/Linux namespace 的记录会保守拒绝，需核对旧实例已停止再人工处理；不要直接删除运行中实例的锁。已验证 Mac 子进程生命周期，Linux 容器更新和主机重启恢复仍待单独验收，不据此替换生产服务。详见[当前开发日志](WORKLOG.md)。

启用浏览器任务，例如以独立普通用户运行：

```bash
OPENBOT_HOME=/var/lib/openbot node node/index.js serve \
  --with-browser --browser /usr/bin/chromium --host 127.0.0.1
```

也可用 `OPENBOT_BROWSER_EXECUTABLE` 指定路径。程序不自动加 `--no-sandbox`，需要宿主支持 Chromium 沙箱。每个 Bot 使用独立持久浏览器资料目录，页面权限、下载和弹窗默认拒绝。

节点通过自己数据目录的 `config.json` 配置模型，格式与桌面一致，权限保持0600；命名连接的 `providerId` 要与节点 Bot 匹配。也支持现有 `XAI_API_KEY` / `GROK_API_BASE` 环境变量作为默认连接，它们是兼容环境变量名，可填写兼容 API 服务。模型名与 Harness 从节点 Bot 定义读取。不要将明文 Key 放进 Fleet 包、仓库或命令历史。

---

## 3. 开机自启（systemd）

`/etc/systemd/system/openbot-node.service`：

```ini
[Unit]
Description=OpenBot Node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=openbot
WorkingDirectory=/opt/openbot
Environment=OPENBOT_HOME=/var/lib/openbot
Environment=OPENBOT_NODE_HOST=0.0.0.0
Environment=OPENBOT_NODE_PORT=4718
# 凭据网关的主口令：不要写在这个文件里，单独放一个 0600 的 env 文件
EnvironmentFile=/etc/openbot/keys.env
ExecStart=/usr/bin/node /opt/openbot/node/index.js serve
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo mkdir -p /var/lib/openbot /etc/openbot
sudo chown openbot:openbot /var/lib/openbot
printf 'OPENBOT_KEYS_PASSPHRASE=%s\n' "$(openssl rand -base64 24)" | sudo tee /etc/openbot/keys.env
sudo chmod 600 /etc/openbot/keys.env
sudo systemctl enable --now openbot-node
journalctl -u openbot-node -f
```

主口令丢了，已有凭据就解不开了（没有后门）。这是设计，不是缺陷；代价是必须自己备份 `keys.json` 与口令。

---

## 4. 桌面端接入

1. 打开 OpenBot → **设置 → 云上节点 / 共享仓库**。
2. 填节点地址（`http://100.64.0.5:4718` 或你自己的域名）与访问令牌。
3. 点**测试连接**：会显示节点名、机器人数量、渠道数量、共享文件数量。
4. 点**保存**。
5. 浏览器任务另需点**连接执行节点**。节点未显式启用或浏览器不可用时会说明原因。
6. 将相同 ID 的 Bot 配置导入节点，在节点配置好模型与工具权限；在 Bot 的高级设置中选择“任务与屏幕位置 → 自建节点”。

主脑用浏览器模式派单，或直接给节点 Bot 派浏览器任务。每次动作继续在桌面批准。工作区显示节点的实际屏幕，可接管、点击、输入，再交还。一个节点只有一个控制客户端；断线后需要重新连接并交还，不自动回放输入。带次数或页面条件的主脑任务暂不跨节点委派。

之后的动作：

- **推到节点 / 从节点拉取**：把本机的机器人配置推到节点（或把节点的配置拉回来）。
  这是显式动作，不是实时双向同步——两边同时改同一个机器人时，`merge` 会生成副本而不是覆盖。
- **共享仓库**：见下一节。
- **从节点同步**：把节点仓库里的文件拉到本机仓库，同名冲突会另存。

同一台机器上也可以直接跑节点做试验，地址填 `http://127.0.0.1:4718`。

---

## 5. 网络：优先 Tailscale，不要裸奔公网

节点默认只监听 `127.0.0.1`。要让别的设备连上，有两种做法：

**A. Tailscale（推荐）**

```bash
tailscale up                    # 服务器与各设备加入同一个 tailnet
node node/index.js serve --host 0.0.0.0 --port 4718
```

桌面版会自己探测：

- 启动时打印 `http://100.64.0.5:4718（Tailscale · xxx.ts.net）`
- 界面里「节点地址」下面会出现「检测到 Tailscale」与「用这个地址」按钮

Tailscale 给你的是设备间的加密隧道，节点不需要公网 IP、不需要证书，也不用把 4718 开放给整个互联网。
安全边界交给 tailnet 的 ACL：只让需要的设备访问这台机器的 4718。

**B. 公网 + 反向代理**

如果你确实要暴露公网，请放在 Caddy / Nginx 后面加 TLS，并在前面加访问控制。节点自己的令牌是最后一道门，不是唯一一道。

无论哪种方式，都建议：
- 换令牌：删掉 `node.json` 里的 `token` 字段后重启
- 不要把令牌贴进群聊、issue、截图
- 定期看日志里 `keys read · <名字> · <谁>` 的记录

---

## 6. 共享仓库（Vault）

一个目录，多台设备共用。实现上只有三件事：定位文件、校验内容、冲突不丢数据。

**三种放法，选一种：**

1. **网盘同步目录（最通用）**：iCloud Drive / 坚果云 / Dropbox / OneDrive / Nextcloud 已经在本机同步的文件夹。
   把仓库指向它，跨设备同步交给网盘客户端。OpenBot 不申请任何网盘 OAuth、不接触你的网盘账号。
2. **NAS 挂载点**：SMB / NFS 挂到本机后的路径。
3. **节点仓库**：放在节点的 `~/.openbot/vault`，各端通过节点 API 读写（对应界面上的「传到节点 / 从节点同步」）。

**冲突语义**：同名且内容相同 → 什么都不做；同名但内容不同 → **不覆盖**，另存为
`原名 (来自 设备 20261018-1530).扩展名`，两份都保留。共享目录里最贵的是别人刚写的那份。

**目录结构**：

```
<vault>/
  manifest.json   { files: [{ name, sha256, size, ts, updatedAt, updatedBy }] }
  files/          真实文件（资源管理器 / 网盘里直接可见）
```

别的设备通过网盘放进来的文件，在下次列目录时会被 `scan` 发现并登记；用户在文件管理器里删掉的文件也会从清单里移除。
超过 4MB 的文件会被拒绝——共享仓库是资料交换区，不是备份盘。

---

## 7. 配置包（Fleet）

**设置 → 导出配置包**（或节点面板里的同名按钮）会生成：

```
<userData>/exports/openbot-fleet-YYYYMMDD-HHmm.json   0600
```

内容：

```json
{
  "schema": "openbot.fleet/1",
  "app": "OpenBot",
  "appVersion": "0.0.3",
  "exportedAt": 1792280000000,
  "device": "mac-studio",
  "mode": "config",
  "bots": [{ "id": "...", "name": "...", "persona": "...", "model": "...", "skills": [], "memory": {}, "summary": {} }],
  "shared": { "skills": [], "files": [] }
}
```

- **`config` 粒度**（默认）：人设、模型、参数、技能、记忆（profile + journal）、滚动摘要、文件索引。不带对话与文件内容。
- **`full` 粒度**：额外带对话与文件内容（命令行 `export --mode full`）。
- **凭据永远不进包**：模型 Key、Telegram Token、节点令牌都不写。导入后在本机重新填。

导入策略：

| 策略 | 同名机器人 | 适用 |
| --- | --- | --- |
| `merge`（默认） | 另存为 `id-2` + 名字加序号，两份都在 | 不确定时用这个 |
| `replace` | 换人设/模型/技能，**保留本机对话与记忆** | 同步配置，不想丢使用痕迹 |
| `skip` | 完全不动 | 只补新机器人 |

---

## 8. 凭据网关（Composio / agentkey 的自建平替）

解决的问题：智能体要登录各种服务，Key 散落在每个工具的配置里，换机器就要重配一遍。

做法：把凭据按**名字**存在自己的节点上（加密），智能体拿**作用域令牌**按名字取用。

```bash
# 1. 存一条（主令牌 = node.json 里的访问令牌）
curl -X PUT http://127.0.0.1:4718/api/v1/keys/github \
  -H "Authorization: Bearer $OPENBOT_NODE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"value":"ghp_xxx","note":"只读令牌"}'

# 2. 建一个只能读 github 的智能体令牌（原文只返回一次）
curl -X POST http://127.0.0.1:4718/api/v1/agents \
  -H "Authorization: Bearer $OPENBOT_NODE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"label":"调研 agent","allow":["github"]}'
# → {"ok":true,"token":"obk_...","allow":["github"]}

# 3. 智能体侧：不需要主令牌
curl http://127.0.0.1:4718/api/v1/keys/github/value -H "Authorization: Bearer obk_..."
# → {"ok":true,"name":"github","value":"ghp_xxx"}
```

边界（不吹）：

- 落盘加密：`scrypt(主口令) → AES-256-GCM`，每条独立 IV；主口令不落盘。
- 智能体令牌只存 SHA-256 摘要，原文只在创建时出现一次；只能读 `allow` 里的名字（`*` 需显式选择）。
- 作用域令牌不能当主令牌用：读不了 `/health`、不能建新令牌。
- 这不是操作系统的密钥链，也不替代磁盘加密。节点被 root 拿下、主口令泄露，凭据就没了。
- 没有做多用户与审计导出：单用户、单人维护的自建服务，够用就好。

---

## 9. 数据与备份

```
~/.openbot/
  bots.json        机器人（与桌面版同一格式）
  config.json      模型 Key / Base URL（0600）
  secrets.json     渠道 Token（0600）
  channels.json    渠道会话、offset、收件回执
  tasks.json       派单记录（节点上通常为空）
  node.json        节点名与访问令牌（0600）
  keys.json        凭据（加密，0600）
  vault/           共享仓库（manifest + files）
  spaces/<botId>/  机器人空间（files / work / screens）
```

备份：整个 `~/.openbot` 打包即可，注意它包含凭据与令牌，按私密数据处理。

---

## 10. 排查

```bash
curl -s http://127.0.0.1:4718/api/v1/ping                  # 不需要令牌
curl -s -H "Authorization: Bearer $TOKEN" \
     http://127.0.0.1:4718/api/v1/health                   # 机器人数 / 渠道 / 仓库 / 凭据状态
journalctl -u openbot-node -n 100 --no-pager
```

| 现象 | 原因 |
| --- | --- |
| 桌面端点「测试连接」说连不上 | 节点只听 127.0.0.1；加 `--host 0.0.0.0`，或确认 Tailscale 在同一 tailnet |
| 401 令牌不对 | 节点重建过数据目录，`node.json` 换了新令牌 |
| 409 主口令不对 | `OPENBOT_KEYS_PASSPHRASE` 与 `keys.json` 不匹配 |
| 渠道不跑 | 机器人 `channels.telegram.connected` 为 true 且 `secrets.json` 有 Token；看日志 `channel <bot> running` |
| 共享文件名带「来自 …」 | 同名冲突，两份都保留了，按需合并 |

## 11. 手机浏览 Bot 文件

节点自 v0.9.5 起提供 Bot 空间文件的只读接口，Hub 预览层做了同源代理：

- `GET /api/v1/bots/<id>/files` — 文件列表（名称/类型/大小/是否派单产物），需要节点令牌
- `GET /api/v1/bots/<id>/files/<name>` — 文件内容流；支持 Range（音视频拖动）、HEAD；HTML/SVG 响应强制禁脚本的 CSP

手机端入口在 android 预览网页的「文件」按钮：Markdown 渲染、HTML 沙箱静态预览（脚本不执行）、图片/音视频播放、文本查看、PDF 与未知类型给下载。鉴权走 Hub 设备会话；节点令牌不离开服务器。只读——文件由 Bot 执行写入、派单产出或经桌面端导入，节点不提供 HTTP 写入口。注意节点 home 与桌面 App 的 userData 是两个数据域，手机看到的是节点侧的素材。
