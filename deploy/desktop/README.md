# 云端共享桌面部署

默认部署直接使用一台 Debian 12+ 或 Ubuntu 22.04+ Linux 主机：一个 `openbot-node.service`、一个 `openbot-desktops.service` 管理进程，每 Bot 按需启动独立 Xvfb 显示和浏览器会话。软件和工作文件共用宿主机，不创建 VM、容器或每 Bot systemd 服务。旧容器入口保留为显式选择的 [Legacy Docker 模板](#legacy-docker)。

## 默认原生安装

Bot Studio 的云端新建向导通过已核验 SSH 连接检查主机、展示部署计划、传入逐文件 SHA-256 清单，然后执行本目录的 `install.py`。安装器仅支持新主机；已有历史 OpenBot/Bot Studio 目录、服务、同名用户或 UID/GID 10001、占用端口时拒绝覆盖。该脚本接收向导内部请求，不是从网页复制后直接执行的通用安装脚本。已有生产节点需单独审核升级流程。

主机须预先从可信软件源安装 Node.js 24.9.0+、npm、Python 3、systemd 和 apt；不下载或执行远程 shell 安装脚本。向导要求 `/proc/meminfo` 中的 `MemAvailable` 至少 512 MiB、可用磁盘至少 10 GiB；不再要求固定 5 GiB 总内存。这只是安装前的基础余量，不代表任意网页或多个 Chrome 同时运行的容量保证，实际并发应另行测量。安装准备在宿主机执行 apt，增加 Xvfb、xfwm4 窗口管理器、X11 工具、按需使用的 Thunar 文件管理器、Mousepad 文本编辑器和字体。每 Bot 图形会话默认仅启动 Xvfb 和窗口管理器，不常驻桌面背景、面板、应用启动器或文件管理器；浏览器及文件应用在使用时启动。Debian 使用系统 `chromium` 和 `chromium-sandbox`；Ubuntu 使用发布源码锁定的 `playwright-core@1.62.1` 本地 CLI 下载 Chromium，避免 Ubuntu 的 snap 包入口。

`npm ci --omit=dev --ignore-scripts --engine-strict` 和浏览器下载均以专用非 root `openbot` 用户运行。Ubuntu 的浏览器下载完成后，源码和浏览器目录交还 root 所有，再由已锁定版本的 CLI 安装浏览器系统依赖。服务本身始终以 `openbot` 运行。启动服务前必须通过一次真实的非 root、启用沙箱的 Chromium 启动探测；主机内核或 AppArmor 策略不支持时安装停止，保留私有日志，不自动改全局 userns/sysctl 或禁用浏览器沙箱。

SSH 会话必须与 PID 1 的原生服务处于同一网络命名空间。向导在预检中核对 `/proc/self/ns/net` 与 `/proc/1/ns/net`，不同或无法核对时拒绝安装；否则 SSH 隧道和安装健康检查中的 `127.0.0.1:4718` 会指向不同回环网络。已有 Headscale/Tailscale 网络本身不需要移除，但特殊 SSH namespace 拓扑需要单独核对 Node 的监听与访问路径。本安装器不自动创建 namespace、代理或开放额外监听端口。

安装中保留 `verify → image → configure → service` 进度契约；`image` 现在代表宿主依赖与浏览器准备。apt、npm、浏览器安装均纳入可取消的进程组和日志。所有依赖先执行 APT 模拟计划，出现已有包升级或移除即拒绝。Ubuntu 通过固定版本 Playwright 的 dry-run 记录实际依赖参数，严格识别后交给同一个模拟/安装函数，不执行任意输出字符串。真实安装保留 `--no-upgrade`、`--no-remove` 和 `NEEDRESTART_MODE=l`；模拟与安装之间不是原子事务，其他同时执行的 APT 工作仍可能改变系统状态，不能据此保证零升级或所有依赖维护脚本都不影响服务。源码、依赖和浏览器树显式修正公共读取/执行权限，避免 SSH 的 `umask 077` 阻止非 root 服务读取；凭据配置继续保持 0600。取消或断线后保留已写内容和失败日志，后续向导拒绝覆盖半成品，需管理员核查。

## 路径与共享范围

| 路径 | 用途 |
| --- | --- |
| `/opt/openbot/releases/<release>`、`/opt/openbot/current` | 已校验源码、锁定依赖和当前版本链接 |
| `/opt/openbot/browsers` | Ubuntu 的发布版本 Chromium；Debian 使用系统浏览器 |
| `/var/lib/openbot` | Node 身份、密钥配置、Bot 列表和浏览器资料 |
| `/var/lib/openbot-desktops/<botId>` | 每 Bot 图形会话的 home 和用户配置 |
| `/var/lib/openbot-workspace` | 所有 Bot 共用的宿主工作文件 |
| `/run/openbot-desktops/<sha256(botId)前32位>.sock` | 每 Bot 独立控制 socket |
| `/etc/openbot/desktop.json`、`node.env` | 受信任路由和服务环境 |
| `/var/lib/openbot-deploy/<jobId>.*` | root 私有状态、命令日志、运行版本和软件包清单 |

每 Bot 的显示、会话身份、浏览器资料和控制租约独立，工作文件共用；这不是恶意代码或用户之间的 OS 安全隔离。两个服务使用同一个非 root 用户，图形应用能够访问该用户可读的宿主文件。不要据此承诺 Node 密钥与图形应用之间的容器级隔离。不会开放 VNC、CDP 或公网桌面端口；Node 仅监听 `127.0.0.1:4718`，App 继续通过 SSH 隧道及现有 Token/授权连接。

## 服务与配置

安装器将 [openbot-node-native.service](../node/openbot-node-native.service) 安装为 `openbot-node.service`，并安装 [openbot-desktops.service](openbot-desktops.service)。默认配置示例：

```json
{
  "version": 1,
  "acceptanceVersion": "linux-desktop-v1",
  "runtimes": {
    "writer_a": { "socketPath": "/run/openbot-desktops/15849009e3c9b885077f9b740c9c5a1e.sock" },
    "writer_b": { "socketPath": "/run/openbot-desktops/a480724a096329c883add96be4107b69.sock" }
  }
}
```

向导以 Bot ID 的 UTF-8 SHA-256 十六进制摘要前 32 位生成 socket 文件名，使最长 Bot ID 也保持短路径；Bot 身份仍由配置键和运行时握手核验。`OPENBOT_DESKTOP_HOME=/var/lib/openbot-desktops` 时，每 Bot home 直接位于该根目录下的 `<botId>`，不额外插入一层 `home`。

该文件为专用用户所有、0600 普通文件，`/etc/openbot` 为 root 所有且仅允许专用组读取/进入。Bot ID 必须与 Node 的已配置 Bot 一致。`acceptanceVersion` 启用现有协议门槛；它本身不是主机验收证明。仍须实时健康及身份检查、逐 Bot `desktopEnabled:true` 权限，以及输入版本、控制租约和审批核验。更新 Bot 路由后须由管理员审核配置并重启桌面管理服务，不能假定新 Bot 自动生成图形环境。

默认服务环境包含以下路径，可用独立目录进行手动候选验收：

```sh
OPENBOT_NODE_EXECUTABLE=/usr/local/bin/node
OPENBOT_DATA_DIR=/var/lib/openbot
OPENBOT_BROWSER_EXECUTABLE=/usr/bin/chromium
OPENBOT_DESKTOP_CONFIG=/etc/openbot/desktop.json
OPENBOT_DESKTOP_HOME=/var/lib/openbot-desktops
OPENBOT_DESKTOP_WORKSPACE=/var/lib/openbot-workspace
OPENBOT_DESKTOP_CHROMIUM=/usr/bin/chromium
```

临时目录默认 `/tmp`，管理进程在其中建立 0700 的独立会话目录。若指定 `OPENBOT_DESKTOP_TMP`，使用短绝对路径（例如 `/run/openbot-desktops/tmp`），由专用用户所有且为 0700。过长路径会超过 Chromium 的 Unix singleton socket 限制，运行时会以 `DESKTOP_TEMP_PATH_TOO_LONG` 明确拒绝。浏览器冷启动单独允许最长 30 秒的控制通道等待，普通截图和输入仍沿用原有超时；超时结果未知时不自动重试动作。

Node 通过 [run-native.sh](../node/run-native.sh) 以独占 home 锁启动 `node/index.js serve --home ... --host 127.0.0.1 --port 4718 --with-browser --browser ... --with-desktop --desktop-config ...`。默认 `--no-channels` 保留向导已有行为；运行消息通道的节点需按自身维护流程调整。两个原生服务均不设置 `PrivateTmp`、私有根或网络命名空间，以保留共享 X11 socket、宿主软件和文件。关闭图形桌面停止该 Bot 的进程，但保留 home 和共享工作文件；停止整个服务会清理其控制组内进程。

## 核查与验收

```sh
sudo systemctl status openbot-desktops.service openbot-node.service
sudo journalctl -u openbot-desktops.service -u openbot-node.service --since today
```

root 私有的 `<jobId>.runtime.json` 记录 Node、Playwright、实际浏览器版本和沙箱启动探测结果；`<jobId>.packages.tsv` 记录系统软件包版本。Debian 系统包随仓库更新，不能仅凭发行号宣称浏览器字节固定。完成后核对发布 SHA 清单、配置和实际进程，不以服务 active 或 ping 成功代替图形验收。

在独立候选 Node home 和至少两个验收 Bot 上验证：各自真实图形会话与浏览器资料；共享文件双向可见；接管/交还、权限撤销和租约失效；取消、关闭、重新打开及服务重启清理。禁止用生产 home 进行隔离验收。现有协议见 [PROTOCOL.md](../../desktop-runtime/PROTOCOL.md)，以下 Docker 章节只适用于主动选择容器的旧部署。

---

## Legacy Docker

本目录提供 Bot Studio 0.10.12（原 OpenBot）候选中每 Bot 一个 Linux 桌面 sidecar 的 Docker 构建和启动入口。Node 保留模型、审批、动作账本和控制租约；sidecar 只运行该 Bot 的图形应用。用户操作见 [cloud-desktop.md](../../docs/cloud-desktop.md)，内部协议见 [PROTOCOL.md](../../desktop-runtime/PROTOCOL.md)。

以下命令是部署模板，不是对现有生产节点的自动迁移。执行前核对源码、镜像、已有容器和数据目录。不要同时启动两个 Node 写同一 home，也不要把生产目录因名字包含 `verify` 或 `test` 而当作临时数据。

## 1. 构建并固定镜像

在所需发行版本的源码根目录构建：

```sh
docker build -f deploy/desktop/Dockerfile -t openbot-desktop:local-candidate .
docker build -f deploy/node/Dockerfile -t openbot-node:desktop-candidate .
```

桌面镜像继承已固定 digest 的 Playwright 基础镜像，并安装 Xfce/X11 组件。APT 软件包版本写入镜像内 `/usr/share/openbot-desktop-packages.tsv`；滚动仓库不保证日后重建出相同内容。完成候选验收后，部署应使用该次构建的固定镜像 ID 或仓库 digest，不能依赖可被覆盖的标签。分发前保留许可及对应源码材料，见 [THIRD_PARTY.md](THIRD_PARTY.md)。

```sh
export OPENBOT_DESKTOP_IMAGE="$(docker image inspect --format '{{.Id}}' openbot-desktop:local-candidate)"
export OPENBOT_IMAGE="$(docker image inspect --format '{{.Id}}' openbot-node:desktop-candidate)"
```

这些变量只固定本次构建，不替代功能验收。最终发行记录应保存两个镜像的完整 ID/digest。

## 2. 为每个 Bot 准备独立目录

以下 `writer_a`、`writer_b` 必须替换为 Node 中已有的实际 Bot ID。目录以 UID/GID `10001:10001` 运行，home、socket 和 Node home 必须各不相同；不要通过符号链接共享目录。

```sh
sudo install -d -m 0700 -o 10001 -g 10001 \
  /srv/openbot-desktops/writer_a/home \
  /srv/openbot-desktops/writer_a/socket \
  /srv/openbot-desktops/writer_b/home \
  /srv/openbot-desktops/writer_b/socket \
  /srv/openbot-desktops/config
```

在源码根目录启动第一个 Bot 的 sidecar：

```sh
OPENBOT_DESKTOP_BOT_ID=writer_a \
OPENBOT_DESKTOP_HOME=/srv/openbot-desktops/writer_a/home \
OPENBOT_DESKTOP_SOCKET_DIR=/srv/openbot-desktops/writer_a/socket \
OPENBOT_DESKTOP_CONTAINER=openbot-desktop-writer_a \
sh deploy/desktop/run-container.sh
```

脚本前台运行，适合由服务管理器监督。在另一个终端或独立服务中以 `writer_b` 和对应目录启动第二个 sidecar。`OPENBOT_DESKTOP_IMAGE` 需在每个服务环境中显式设置。

启动脚本使用非 root、只读根、独立 PID/网络命名空间、`no-new-privileges`、固定 seccomp，以及 2 CPU、3 GiB 内存、512 个 PID 和 512 MiB `/dev/shm` 限制。仅 home、socket 目录和临时目录可写，不映射端口。

默认 `OPENBOT_DESKTOP_NETWORK=none`，所以桌面 Chromium 可以操作本地文件，但不能上网。需要外网时，可显式使用管理员配置的独立 Docker 网络，并落实所需出站策略；脚本拒绝 `host` 和 `container:*` 网络，普通 bridge 本身不提供细粒度出站白名单。

如果 socket 已存在，脚本会拒绝替换。先确认旧容器与旧运行时均已停止，再处理残留 socket；不要对在用 socket 执行删除或覆盖。

## 3. 配置 Node 的受信任映射

创建 `/srv/openbot-desktops/config/desktop.json`：

```json
{
  "version": 1,
  "acceptanceVersion": "linux-desktop-v1",
  "runtimes": {
    "writer_a": { "socketPath": "/run/openbot-desktops/writer_a/control.sock" },
    "writer_b": { "socketPath": "/run/openbot-desktops/writer_b/control.sock" }
  }
}
```

```sh
sudo chown 10001:10001 /srv/openbot-desktops/config/desktop.json
sudo chmod 0600 /srv/openbot-desktops/config/desktop.json
```

配置须为不超过 64 KiB 的普通文件、绝对路径、非符号链接，且不能由组或其他用户改写。JSON 中的 socket 路径是 **Node 容器内** 的路径。每个 Bot 必须使用不同 socket 和运行时；启动探测也会检查实际 socket/运行时是否被重复映射。

`acceptanceVersion` 是管理员对已验收发行组合的显式启用配置。缺失或不匹配时，驱动保持不可用；匹配后仍须通过实时健康和身份探测，并逐 Bot 授予 `desktopEnabled:true`。该字段不是自动测试结果，也不是对未验证镜像的信任凭证。只为管理员自行验收通过并固定摘要的 Node、桌面镜像与 App 组合设置它；自行改动镜像或配置后需重新验收。

## 4. 给 Node 增加 socket 挂载和启动参数

现有 `deploy/node/run-container.sh` 不会自动添加桌面挂载。应在正式服务的启动定义中加入下面的只读 socket/config 挂载和 `--with-desktop --desktop-config` 参数，同时保留原有非 root、沙箱、资源和本机端口约束。

以下完整模板要求 `openbot-node` Docker 网络已经存在，`OPENBOT_DATA_DIR` 是该 Node 唯一的持久 home，且原同名容器已按维护流程正常退出。生产升级应继续使用原 home 并保留备份；隔离验收应另建 home、容器名和回环端口。

容器入口复用了已审主线的锁分离修复：整个进程生命周期的 `flock` 使用 `.node-container.lock`，CLI 的身份 JSON 使用 `.node-instance.lock`。旧入口把二者放在同一路径，会提前截断 JSON，导致启动失败。升级时应一并更新容器入口；未知或损坏的旧 JSON 仍保留并拒绝启动，不能通过自动删除生产锁恢复。先确认原写者已退出并备份，再由管理员核对残留锁。

```sh
: "${OPENBOT_IMAGE:?Set the verified fixed Node image}"
: "${OPENBOT_DATA_DIR:?Set the existing exclusive Node home}"
: "${OPENBOT_BROWSER_EXECUTABLE:?Set the Chromium executable in that image}"
deploy_dir="$(pwd)/deploy/node"

docker run --rm --name openbot-node --hostname openbot-node --init \
  --network openbot-node \
  --user 10001:10001 --read-only \
  --cpus 2 --memory 4g --memory-swap 4g --pids-limit 1024 --shm-size 1g \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m,mode=1777 \
  --cap-drop ALL --cap-add SYS_CHROOT \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$deploy_dir/seccomp_profile.json" \
  --mount "type=bind,src=$OPENBOT_DATA_DIR,dst=/var/lib/openbot" \
  --mount type=bind,src=/srv/openbot-desktops/config,dst=/etc/openbot-desktop,readonly \
  --mount type=bind,src=/srv/openbot-desktops/writer_a/socket,dst=/run/openbot-desktops/writer_a,readonly \
  --mount type=bind,src=/srv/openbot-desktops/writer_b/socket,dst=/run/openbot-desktops/writer_b,readonly \
  --publish 127.0.0.1:4718:4718 \
  --env OPENBOT_BROWSER_EXECUTABLE \
  --log-driver local --log-opt max-size=10m --log-opt max-file=3 \
  "$OPENBOT_IMAGE" \
  --no-channels --with-desktop --desktop-config /etc/openbot-desktop/desktop.json
```

固定基础镜像中的 Chromium 路径为 `/ms-playwright/chromium-1234/chrome-linux64/chrome`；部署其他已验收镜像时，应核对镜像实际路径。容器 entrypoint 已加入 `serve --with-browser`、浏览器路径、监听地址和端口，上例追加桌面参数即可。`--no-channels` 关闭消息接收通道，已有通信服务的部署应按其现有启动约定保留或调整该选项。

如果 Node 直接以专用非 root 用户运行，也可使用：

```sh
node node/index.js serve \
  --home /absolute/exclusive/node-home \
  --host 127.0.0.1 --port 4718 \
  --with-browser --browser /absolute/path/to/chromium \
  --with-desktop --desktop-config /absolute/path/to/desktop.json \
  --no-channels
```

直接运行时 JSON 应使用该 Node 实际可见的宿主 socket 路径。`OPENBOT_DESKTOP_CONFIG` 可替代 `--desktop-config` 的文件参数，但仍须显式传入 `--with-desktop`。

Node 只挂载桌面 socket，不挂载桌面 home。反向也不把 Node home、Token、模型密钥或其他 Bot 的 home 挂入 sidecar。Unix socket 的只读目录挂载允许 Node 连接既有 socket，不向 GUI 提供 Node 的目录或凭据。不要开放公网桌面接口、VNC、CDP 或 Docker socket。

## 5. 检查与逐 Bot 授权

启动 sidecar 后，Docker 健康检查只验证运行时可用，不会替用户开启桌面。Node 探测成功也不会自动将 `desktopEnabled` 改为 true。连接 Bot Studio 后，逐 Bot 开启桌面权限；模型任务还要求 `toolsEnabled:true`。不要通过覆盖旧的 Bot JSON 来绕过权限版本核验。

可通过 Docker 的健康状态检查容器是否具备运行条件：

```sh
docker inspect --format '{{.Name}} {{.State.Status}} {{.State.Health.Status}}' \
  openbot-desktop-writer_a openbot-desktop-writer_b
```

确认 App 显示的是目标 Node 的 `linux-desktop` 驱动，再进行查看、接管和文件测试。每次变更镜像或运行配置后，应验证两个 Bot 的实际图形会话、文件隔离、接管/交还、取消或租约失效、关闭后清理和重新打开。验收脚本为 `test/desktop-node.e2e.js`，只应针对自有隔离 home 和两个验收 Bot 运行。

关闭桌面须等待运行时确认 GUI 会话和应用进程已退出，确认失败时保留旧会话身份，并允许显式重试清理或撤销权限；不会自动重放业务输入。App 的“关闭放大”只关闭放大视图。停止 sidecar 不应删除 home；回退 Node 时可去掉桌面参数和 socket 挂载，保留资料供后续恢复。运行时身份异常会保持封锁，应先核对配置、容器归属和关闭结果。

项目曾对固定组合完成容器入口、真实 GUI 与 App 云桌面实链检查；这不代替你对自行部署组合的验收。安装 App 不会自动升级 Node 或桌面镜像。启用前请核对镜像摘要、桌面隔离和逐 Bot 授权，范围见[云桌面说明](../../docs/cloud-desktop.md)。
