# Bot Studio 产品站与开发者文档

网站源码位于 `website/`，使用 VitePress 1.6.4。0.1.20 候选包含新版产品页、使用指南、架构报告和开发者接入指南。交互演示使用合成资料，安装渠道与能力范围见 `guide/platforms.md` 和 `guide/status.md`。

[Wave](https://wave.sh.cn/openbot/) 与 [GitHub Pages](https://harzva.github.io/openbot/) 发布的是冻结快照 0.1.19。两站使用 `/openbot/` 路径。构建当前源码用于开发验证，发布候选继续使用线上已经验收的 1.0.33 合成预览。构建和冻结步骤见 [网站发布快照](../docs/published-site.md)。

## 本地预览

需要Node.js22.19+。在仓库根目录执行：

```bash
npm ci --prefix website
npm run dev --prefix website
```

本地默认 `http://127.0.0.1:4176/`。首页点击“点击体验”后加载真实renderer的浏览器模式，可以切换Bot、跳转聊天、展开高级设置和矩阵。示例保存在内存，不接模型、不连接本机、不保存输入；手机可在窗口内横向浏览桌面界面。收起返回原截图，重置重新加载示例。公开工具页保持现有结构；文档首页为`guide/overview.md`，内容状态集中在`guide/status.md`。

`predev`/`prebuild`自动生成`public/experience/`，不提交生成资源。导出器只适配生成HTML，原生renderer保持原样；manifest记录来源/生成SHA、App版本及排除的桌面辅助窗口。首页使用`allow-scripts`隔离iframe，保留App的`connect-src 'none'`，不注入preload桥。生成锚点失配时停止构建，先审阅再适配。详见仓库`docs/web-product-preview.md`。

## 构建与检查

```bash
npm run build --prefix website
npm run check:artifact --prefix website
npm run check:preview --prefix website
npm run check:examples --prefix website
# 启动预览服务后执行实际交互检查
OPENBOT_DOCS_URL=http://127.0.0.1:4177/ npm run check:product-preview --prefix website
```

API示例检查需要根项目依赖，启动自有临时Node并清理；不调用真实模型。产物检查不需要运行Node服务或浏览器，校验文档路由、内部资源、base与无符号链接。

验证浏览器行为时，单独启动预览，再运行站点检查：

```bash
npm run preview --prefix website -- --port 4177
# 另一个终端
OPENBOT_DOCS_URL=http://127.0.0.1:4177 npm run check:site --prefix website
```

`OPENBOT_DOCS_BROWSER` 可指定Chrome/Chromium可执行文件，`OPENBOT_DOCS_EVIDENCE`指定仓库外的独立报告目录。站点检查覆盖全部文章、链接锚点、导航、代码切换/复制、中文搜索、主题、手机菜单和404；不替代产品真机或云业务验收。

`check:product-preview`另用`OPENBOT_WEB_PREVIEW_EVIDENCE`输出报告/截图，覆盖真实Bot切换、目录焦点、高级设置、矩阵、输入与重置、主题、980/390布局、隔离边界和受控503重试。测试工具须清除默认强制浅色的媒体模拟，才能核验iframe继承主题。自定义`build --outDir`产物不能依赖VitePress `preview --outDir`（1.6.4预览会忽略该选项）；应从该产物目录提供静态服务，并保留项目base与404页面。

## 同一份内容，两个发布目标

### wave子路径

```bash
OPENBOT_DOCS_BASE=/openbot/ npm run build --prefix website
OPENBOT_DOCS_BASE=/openbot/ npm run check:artifact --prefix website
```

将 `.vitepress/dist/` 上传到独立release的 `openbot/` 子目录，经哈希核验后原子切换current，保留旧release。已有路由无需修改Nginx或重启Node。详细布局与回滚规则见仓库 `deploy/docs/README.md`。

### GitHub Pages

`.github/workflows/pages.yml` 在 GitHub 托管的 Ubuntu 与 Chrome 中验证源码构建。工作流校验并上传 `site-published/` 中的冻结产物。PR 只执行验证，部署从默认分支执行。Pages 和 OIDC 写权限仅属于部署任务。

首次由仓库维护者在Settings → Pages → Build and deployment选择 **GitHub Actions**。工作流成功后再核公开URL、深层文章、资源、搜索、404和手机导航；配置文件存在或Actions构建成功不等于公网已验收。自定义域名或更换仓库路径时同步base、配置中的sitemap hostname和robots.txt，不能直接复用错误路径的旧构建。

部署机制依据[VitePress官方文档](https://vitepress.dev/guide/deploy#github-pages)与[GitHub Pages自定义工作流](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)。

## 内容维护

- 更新能力时同时核源码与实际证据；将已实现、隔离原型、待验收和规划分开。
- API示例变更运行`check:examples`；改导航或文章链接时build、`check:artifact`与`check:site`。
- 使用占位凭据，不提交用户home、Token、浏览器登录资料或部署私有配置。
- 搜索使用VitePress本地索引与中文分词，无外部分析或搜索账号。

## 参考与许可

阅读结构参考[DeepSeek API文档](https://api-docs.deepseek.com/)，采用VitePress默认文档主题，保留OpenBot自有标志与品牌变量；未复制上游品牌资产。框架和文档依赖许可随静态产物的 `THIRD_PARTY_NOTICES.txt`提供，OpenBot自有内容按仓库MIT许可。
