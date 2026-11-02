# 文档静态部署

文档与执行 Node 分开部署。无需模型 Key、账号服务或 Node 重启。

以已有 HTTPS 站点的 `/openbot/` 为例，在仓库根目录构建到独立输出目录，保留本地根路径预览：

```bash
OPENBOT_DOCS_BASE=/openbot/ npm run build --prefix website -- --outDir /tmp/openbot-docs-release/openbot
```

上传时保留 `openbot/` 这一层，形成如下目录：

```text
/var/www/openbot-docs/releases/<release>/openbot/index.html
/var/www/openbot-docs/releases/<release>/openbot/assets/...
/var/www/openbot-docs/current -> releases/<release>
```

在现有 HTTPS `server` 中 include 同目录的 `nginx.locations.conf`。它只处理 `/openbot` 和 `/openbot/`，支持无扩展名文章链接，并将未知路径以 HTTP 404 返回文档错误页。保持主站和其他应用的路由。

首次配置路由时：记录原有路由与服务状态，备份 Nginx 配置和原有 current 目标，校验上传包及每个文件的 SHA-256，原子切换 current，运行 `nginx -t`，成功后平滑 reload。校验失败则恢复原配置与 current，不重启其他应用。

已有 `/openbot/` 路由的日常静态更新，只需新建独立 release、校验产物并原子切换 current；不改 Nginx 配置，也不需要 reload。切换前核对预期的旧 current，切换后逐文件回读源站与公网 HTTPS，并复核其他站点、服务与容器保持原状。保留旧 release；失败时仅回滚本次仍持有的 current，避免覆盖其他发布者的更新。

随后检查所有页面、脚本和样式，并分别验收源站和公网 HTTPS。浏览器回归支持子路径：

```bash
OPENBOT_DOCS_URL=https://your-domain.example/openbot/ npm run check:site --prefix website
```

发布目录不包含用户数据、SSH 连接信息或模型凭据。备案、DNS、证书和域名注册需单独核对；上传成功不代表公网访问已验收。首次真实部署的脱敏回执见 `docs/developer-docs-deployment.json`。
