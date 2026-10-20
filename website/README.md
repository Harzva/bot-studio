# OpenBot 开发者文档站

独立的 VitePress 1.6.4 文档站，当前内容对应 OpenBot 0.9.1 预发布版。桌面应用的版本、生产依赖和运行时未改变。

文档版本 0.1.2 补充 [Bot 协作与通信边界](concepts/bot-communication.md)及 2026-10-20 架构决定：内部函数接口、现有 Node 接口、待开发的跨账号 A2A Adapter 分别说明。此文档版本与应用版本独立，不将架构约定记为已交付能力。

## 本地运行

需要 Node.js 22.19+。在本目录执行：

```bash
npm ci
npm run dev
```

默认地址为 `http://127.0.0.1:4176/`。中文内容位于 `guide/`、`deployment/`、`concepts/`、`reference/` 和 `development/`，导航配置在 `.vitepress/config.mts`。

## 构建与预览

```bash
npm run build
npm run preview -- --port 4176
```

静态产物在 `.vitepress/dist/`，可以放到已有 HTTPS 静态站点。预览前关闭占用同一端口的开发服务器。生产托管需让无扩展名路径映射到对应 `.html`，并将未知路径返回 `404.html`。

部署到子路径时，在构建阶段指定以斜线开始和结束的前缀：

```bash
OPENBOT_DOCS_BASE=/openbot/ npm run build -- --outDir /tmp/openbot-docs-release/openbot
```

构建产物只含公开文档与静态资源，不包含 Node 运行数据、模型凭据或账号服务。官方托管、Hub、扫码配对与手机端明确标为规划。子路径托管与部署检查见 [静态部署说明](../deploy/docs/README.md)。

## 验证

API 示例检查会启动临时本地 Node，执行文档中的 curl、Python 和 Node.js 只读示例，然后清理，不调用真实模型：

```bash
npm run check:examples
```

站点检查需要另行运行构建预览（默认测试地址为4177），并安装 Chrome 或 Chromium。可用 `OPENBOT_DOCS_BROWSER` 指定浏览器绝对路径：

```bash
npm run preview -- --port 4177
# 在另一个终端
OPENBOT_DOCS_URL=http://127.0.0.1:4177 npm run check:site
```

验证覆盖全部18个页面、文章链接和锚点、三栏导航、代码切换和复制、中文搜索、主题持久化、移动菜单、404与浏览器错误。`OPENBOT_DOCS_EVIDENCE` 可指定报告目录，默认放在仓库工作树旁，不写入站点。

## 内容维护

- 实现状态以当前源码和实际验收为准，区分已实现、实验性协议与规划。
- 修改 API 示例后执行 `check:examples`；改导航、链接或主题后重新 build 并执行 `check:site`。
- 示例只能使用占位值，不放真实 Key、主令牌、私有IP或个人数据路径。
- 搜索使用 VitePress 本地索引与中文分词，不接入外部搜索账号或分析服务。
- 旧发布标签与交付文件保持冻结，文档变更单独记入本地 Git。

## 参考与许可

信息布局参考 [DeepSeek API 文档](https://api-docs.deepseek.com/)，保留 OpenBot 自有合字标志与品牌蓝，不复制 DeepSeek 文案或品牌资产。

采用 [VitePress](https://vitepress.dev/) 的默认文档主题与内置行为，仅作品牌变量适配；框架为 MIT 许可。静态产物附有主要客户端依赖的许可声明。OpenBot 文档与自有标志的来源见仓库 `LICENSE` 和 `docs/brand.md`。
