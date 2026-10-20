# OpenBot Node：Docker + systemd

复用已安装的 Docker，使用与 `playwright-core` 同版的官方浏览器镜像。OpenBot 仍使用现有 Node CLI、TaskBoard、审批与动作账本，没有另一套执行器。

此部署默认只在服务器 `127.0.0.1:4718` 提供入口。Mac 通过已有 SSH 连接转发到本机 `14718`；不需要修改 Nginx、域名或公网入站规则。

## 1. 准备独立数据目录

以下命令适用于首次部署。先确认主机 UID/GID `10001` 未被其他账户占用，再创建 `openbot`；已有 OpenBot 时保留原账号和数据。

```bash
getent passwd 10001
getent group 10001
sudo groupadd --gid 10001 openbot
sudo useradd --uid 10001 --gid 10001 --home-dir /var/lib/openbot --no-create-home --shell /usr/sbin/nologin openbot
sudo install -d -m 0700 -o 10001 -g 10001 /var/lib/openbot
sudo install -d -m 0700 /etc/openbot
sudo install -d -m 0755 /opt/openbot/releases
docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false openbot-node
```

节点模型配置与 Bot 定义保存在这个独立数据目录，按[自建节点说明](../../docs/self-host.md)配置。`config.json`、`node.json` 等私有文件保持0600，目录保持0700。模型 Key 不进入镜像、发布源码或服务启动日志。

## 2. 构建已校验的发布源码

将固定版本源码放到 `/opt/openbot/releases/<版本-提交>`，从该目录构建：

```bash
docker build -f deploy/node/Dockerfile -t openbot-node:<版本-提交> .
docker image inspect openbot-node:<版本-提交> --format '{{.Id}}'
docker run --rm --entrypoint node openbot-node:<版本-提交> \
  -e 'process.stdout.write(require("playwright-core").chromium.executablePath())'
```

Dockerfile 的基础镜像固定为 `mcr.microsoft.com/playwright:v1.62.1-noble` 的已校验 digest；生产依赖从 lockfile 安装且禁用安装脚本。专用 `Dockerfile.dockerignore` 只传递需要的源文件，不传递本机数据和开发目录。升级 Playwright 时要同时更新 npm 包、基础镜像、seccomp 来源与实际浏览器路径，并重新验收。

复制 `node.env.example` 为 `/etc/openbot/node.env`，权限0600，填入上面核实的镜像 ID 和浏览器绝对路径：

```ini
OPENBOT_IMAGE=sha256:<已校验的本地镜像ID>
OPENBOT_DATA_DIR=/var/lib/openbot
OPENBOT_BROWSER_EXECUTABLE=/ms-playwright/chromium-1234/chrome-linux64/chrome
```

不在启动脚本中猜测浏览器路径，不传 `--no-sandbox`。容器实际以 UID/GID `10001` 运行；宿主需要支持 Chromium 的非特权用户命名空间和附带的 seccomp 规则。

容器先丢弃全部默认能力，再仅恢复边界集中的 `SYS_CHROOT`。官方 seccomp 以这项能力为条件放行 `chroot`，Chromium 需要它在子用户命名空间中建立自己的文件系统沙箱。保持 `no-new-privileges` 和普通用户运行；部署验收应核对 Node 主进程 `CapEff=0`、`CapPrm=0`。不添加 `SYS_ADMIN`、`SETUID` 或 `SETGID`，官方 seccomp 文件保持原样。

## 3. 原子切换并启动

首次发布或升级都先保存旧的 `current` 指向、`node.env` 和数据备份。将 `RELEASE` 设为已校验的完整发布目录：

```bash
RELEASE=/opt/openbot/releases/<版本-提交>
sudo ln -s "$RELEASE" /opt/openbot/.current-next
sudo mv -Tf /opt/openbot/.current-next /opt/openbot/current
sudo install -m 0644 "$RELEASE/deploy/node/openbot-node.service" /etc/systemd/system/openbot-node.service
sudo systemctl daemon-reload
sudo systemctl enable --now openbot-node.service
curl --fail http://127.0.0.1:4718/api/v1/ping
```

已有服务的升级使用 `systemctl restart openbot-node.service`。服务只管理名为 `openbot-node` 的容器；浏览器所在进程和 Cookie 资料各自独立。现有 TaskBoard 默认同一 Bot 串行、最多两个任务并行。

容器默认限2 CPU、4 GiB内存、1024进程、1 GiB共享内存，并使用独立 `openbot-node` bridge 网络。根文件系统只读，只有持久数据挂载和 `/tmp` 可写；不使用 host network、特权模式或 Docker socket。服务健康检查仅访问无凭据 `/api/v1/ping`，不输出 token。认证、浏览器可用性和实际操作必须另行验证，健康状态不能代替它们。

容器固定 hostname 为 `openbot-node`，一个数据目录只供这一实例使用。入口先取得整个运行期间持有的 `flock` 排他锁；另一实例使用同一目录会直接退出。随后仅清理上次容器遗留的 `SingletonLock`、`SingletonSocket`、`SingletonCookie` 符号链接，保留 Cookie、登录资料与其他文件。固定 hostname 不能单独解决容器崩溃后的 PID 复用，因此不能省略实例锁与启动清理。由旧部署迁移时先停止旧实例并备份数据，不能与未采用实例锁的旧进程共用目录。

实例锁文件不能删除或替换。服务升级和故障恢复均销毁旧容器后再创建，确保旧 Chromium 已全部退出；不支持绕过入口脚本在同一容器或同一数据目录另起 Node/Chromium。

## 4. Mac 连接

在 Mac 使用已配置且严格校验主机密钥的 SSH 别名：

```bash
ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:14718:127.0.0.1:4718 wave-aliyun
```

OpenBot 的节点地址填 `http://127.0.0.1:14718`。首次令牌保存在服务器的 `/var/lib/openbot/node.json`；需要时通过受信任 SSH 显式运行节点 `token` 命令并私下填入桌面设置。不要把输出复制进共享日志、截图或版本记录。

桌面保存后显式连接执行会话。在节点配置相同 ID 的执行 Bot、模型与工具权限，再将该 Bot 的“任务与屏幕位置”选为“自建节点”。日常聊天仍在 Mac，节点任务使用节点自己的模型与 Harness。先完成一条任务、预览和接管，再增加第二个 Bot。

SSH 连接或 Mac 休眠会使授权连接断开；Node 会使旧授权和屏幕输入失效，在执行边界暂停。重新建立隧道、连接执行会话、核查新画面并交还后才继续。Mac 合盖不是“已完成无人批准的浏览器动作”的验收依据。

## 更新与回滚

1. 保留每次已验证的源码目录、镜像 ID、`current` 旧指向和配置备份；升级前停止此服务后对整个 `/var/lib/openbot` 做私有备份，备份目录0700、文件0600。
2. 新镜像先使用单独数据目录和不同环回端口验证，再替换 `node.env` 和 `current`，重启本服务并回读健康、安装身份和任务记录。
3. 回滚时恢复上一组 `current` 和 `node.env`，重启本服务。若数据格式不兼容，恢复与该版本配套的整目录备份，不能混用两代动作账本。
4. 重启后的未完任务应标为中断，不自动重派。回滚代码不撤销已经发生的网页操作，需根据任务与动作记录核查。

seccomp 及浏览器镜像的来源与许可见 [NOTICE](NOTICE)。


容器入口的整个生命周期排他锁使用 `.node-container.lock`；Node CLI 的进程身份 JSON 使用独立 `.node-instance.lock`，不能用 shell 提前创建或截断。旧容器迁移前必须停止并确认原写者退出，完整备份后人工检查旧锁；没有可信旧进程退出证据时不删除锁。正常CLI退出会移除自己的JSON锁。崩溃后若旧JSON来自不同容器命名空间，仍保守拒绝启动，须人工核对恢复，不能以自动删锁冒充安全续跑。
