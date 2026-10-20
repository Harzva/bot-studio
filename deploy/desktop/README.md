# 云端桌面部署

本目录提供 OpenBot 0.10.12 候选中每 Bot 一个 Linux 桌面 sidecar 的 Docker 构建和启动入口。Node 保留模型、审批、动作账本和控制租约；sidecar 只运行该 Bot 的图形应用。用户操作见 [cloud-desktop.md](../../docs/cloud-desktop.md)，内部协议见 [PROTOCOL.md](../../desktop-runtime/PROTOCOL.md)。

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

`acceptanceVersion` 是管理员对已验收发行组合的显式启用配置。缺失或不匹配时，驱动保持不可用；匹配后仍须通过实时健康和身份探测，并逐 Bot 授予 `desktopEnabled:true`。该字段不是自动测试结果，也不是对未验证镜像的信任凭证。只为 [cloud-desktop-verification.json](../../docs/cloud-desktop-verification.json) 中核定的发行组合设置它；自行改动镜像或配置后需重新验收。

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

启动 sidecar 后，Docker 健康检查只验证运行时可用，不会替用户开启桌面。Node 探测成功也不会自动将 `desktopEnabled` 改为 true。连接 OpenBot 后，逐 Bot 开启桌面权限；模型任务还要求 `toolsEnabled:true`。不要通过覆盖旧的 Bot JSON 来绕过权限版本核验。

可通过 Docker 的健康状态检查容器是否具备运行条件：

```sh
docker inspect --format '{{.Name}} {{.State.Status}} {{.State.Health.Status}}' \
  openbot-desktop-writer_a openbot-desktop-writer_b
```

确认 App 显示的是目标 Node 的 `linux-desktop` 驱动，再进行查看、接管和文件测试。每次变更镜像或运行配置后，应验证两个 Bot 的实际图形会话、文件隔离、接管/交还、取消或租约失效、关闭后清理和重新打开。验收脚本为 `test/desktop-node.e2e.js`，只应针对自有隔离 home 和两个验收 Bot 运行。

关闭桌面须等待运行时确认 GUI 会话和应用进程已退出，确认失败时保留旧会话身份，并允许显式重试清理或撤销权限；不会自动重放业务输入。App 的“关闭放大”只关闭放大视图。停止 sidecar 不应删除 home；回退 Node 时可去掉桌面参数和 socket 挂载，保留资料供后续恢复。运行时身份异常会保持封锁，应先核对配置、容器归属和关闭结果。

本发行组合的 a6 正式 Node 镜像已通过七项容器入口检查和七项真实 GUI 检查，源码 App 与最终包各通过 20 项云桌面实链检查，可按上述显式配置启用。生产旧 Node 未升级，已安装 App 未替换。完整范围与测试见[验收状态](../../docs/cloud-desktop.md#验收状态)，镜像、App 摘要及最终交付结论以 [cloud-desktop-verification.json](../../docs/cloud-desktop-verification.json) 为准。
