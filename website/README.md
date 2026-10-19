# OpenBot 产品官网与开发者文档

VitePress 1.6.4 独立工程。产品首页宣传 OpenBot，`tools.md` 介绍已公开的独立开发者工具；`guide/`、`deployment/`、`concepts/`、`reference/` 与 `development/` 保留开发者文档。

官网公开发布到 https://harzva.github.io/openbot/ ，源仓库保持私有。远程部署与 Node API 对应 `codex/browser-resource-lifecycle`（0.9.2 基线加资源管理）；`main` 仍为独立的 0.0.12 桌面线。

## 本地开发

需要 Node.js 22.19+。在仓库根目录：

```bash
npm ci --prefix website
npm run dev --prefix website
```

开发地址是 `http://127.0.0.1:4176/`。

## 按实际发布路径构建和检查

```bash
OPENBOT_DOCS_BASE=/openbot/ npm run build --prefix website
OPENBOT_DOCS_BASE=/openbot/ npm run check:preview --prefix website
```

静态文件在 `.vitepress/dist/`。站内链接使用 `.html`，以便 GitHub Pages 直接打开和刷新。浏览器检查使用本机 Chrome/Chromium；用 `OPENBOT_DOCS_BROWSER` 指定绝对路径，用 `OPENBOT_DOCS_EVIDENCE` 指定仓库外证据目录。

`check:examples` 会启动隔离 Node，验证文档中的只读 curl / Python / Node.js 示例，不调用模型。只在具有对应 Node 实现的源码分支运行；部署工作流不运行应用或云端任务。

## GitHub Pages

`.github/workflows/pages.yml` 在 `main` 的官网相关文件变更后构建，或手动触发。构建作业仅安装 `website/package-lock.json` 中的独立依赖；发布作业只上传 `.vitepress/dist/`，不上传整个仓库。Pages 使用 GitHub Actions 作为发布源。

仓库需要开启 Pages。私有仓库使用 GitHub Pro 支持的公开 Pages；仓库权限不因官网发布而改变。产品源码、私人数据、模型凭据与 Node 服务不由这个静态站点发布。

## 内容维护

- 主产品为 OpenBot；只介绍已经公开的自研工具，独立项目链接到各自仓库和官网。
- 发布状态、分支、安装包与测试范围分别表述，规划能力明确标注。
- 截图使用隔离数据；来源与 SHA-256 在 `public/screens/sources.json`。
- 无第三方字体、分析服务、邮件收集或账号后台。中文搜索使用本地索引。
- 现有阿里云文档站是独立部署，本流程仅更新 GitHub Pages。

自有内容采用根目录 MIT 许可；VitePress 与客户端依赖声明保留在 `public/THIRD_PARTY_NOTICES.txt`。信息结构参考 https://rakazo.com/ 和现有开发者文档，不复制外部资产。
