# OpenBot 产品站与开发者文档

单一 `website/` 源码，使用 VitePress 1.6.4。文档0.1.3面向OpenBot0.10.9源码预览，应用版本、公开安装包、云部署与手机原型分别记录，不由文档版本推导。

入口：[wave](https://wave.sh.cn/openbot/)；GitHub项目Pages现有入口为 [harzva.github.io/openbot](https://harzva.github.io/openbot/)，本次新版内容仍需单独部署验收。两个站点均使用 `/openbot/` base和显式`.html`文章路径，支持深层页面直接访问与刷新，不维护第二份内容或提交构建目录。

## 本地预览

需要Node.js22.19+。在仓库根目录执行：

```bash
npm ci --prefix website
npm run dev --prefix website
```

本地默认 `http://127.0.0.1:4176/`。产品首页与公开工具页保留现有结构和隔离截图；文档首页为`guide/overview.md`。文章位于 `guide/`、`deployment/`、`concepts/`、`reference/` 与 `development/`；导航在 `.vitepress/config.mts`。保持现有文档主题、搜索和键盘行为，内容状态集中在 `guide/status.md`。

## 构建与检查

```bash
npm run build --prefix website
npm run check:artifact --prefix website
npm run check:preview --prefix website
npm run check:examples --prefix website
```

API示例检查需要根项目依赖，启动自有临时Node并清理；不调用真实模型。产物检查不需要运行Node服务或浏览器，校验文档路由、内部资源、base与无符号链接。

验证浏览器行为时，单独启动预览，再运行站点检查：

```bash
npm run preview --prefix website -- --port 4177
# 另一个终端
OPENBOT_DOCS_URL=http://127.0.0.1:4177 npm run check:site --prefix website
```

`OPENBOT_DOCS_BROWSER` 可指定Chrome/Chromium可执行文件，`OPENBOT_DOCS_EVIDENCE`指定仓库外的独立报告目录。站点检查覆盖全部文章、链接锚点、导航、代码切换/复制、中文搜索、主题、手机菜单和404；不替代产品真机或云业务验收。

## 同一份内容，两个发布目标

### wave子路径

```bash
OPENBOT_DOCS_BASE=/openbot/ npm run build --prefix website
OPENBOT_DOCS_BASE=/openbot/ npm run check:artifact --prefix website
```

将 `.vitepress/dist/` 上传到独立release的 `openbot/` 子目录，经哈希核验后原子切换current，保留旧release。已有路由无需修改Nginx或重启Node。详细布局与回滚规则见仓库 `deploy/docs/README.md`。

### GitHub Pages

`.github/workflows/pages.yml`使用同一目录与锁文件；PR只构建与浏览器检查，默认分支的push或手动运行可部署。workflow使用仓库项目路径base，校验产物并在GitHub托管Ubuntu预装Chrome中运行站点交互检查，再上传文档产物；只有部署job有Pages/OIDC写权限，不需要SSH密钥或模型凭据。

首次由仓库维护者在Settings → Pages → Build and deployment选择 **GitHub Actions**。工作流成功后再核公开URL、深层文章、资源、搜索、404和手机导航；配置文件存在或Actions构建成功不等于公网已验收。自定义域名或更换仓库路径时同步base、配置中的sitemap hostname和robots.txt，不能直接复用错误路径的旧构建。

部署机制依据[VitePress官方文档](https://vitepress.dev/guide/deploy#github-pages)与[GitHub Pages自定义工作流](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)。

## 内容维护

- 更新能力时同时核源码与实际证据；将已实现、隔离原型、待验收和规划分开。
- API示例变更运行`check:examples`；改导航或文章链接时build、`check:artifact`与`check:site`。
- 使用占位凭据，不提交用户home、Token、浏览器登录资料或部署私有配置。
- 搜索使用VitePress本地索引与中文分词，无外部分析或搜索账号。

## 参考与许可

阅读结构参考[DeepSeek API文档](https://api-docs.deepseek.com/)，采用VitePress默认文档主题，保留OpenBot自有标志与品牌变量；未复制上游品牌资产。框架和文档依赖许可随静态产物的 `THIRD_PARTY_NOTICES.txt`提供，OpenBot自有内容按仓库MIT许可。
