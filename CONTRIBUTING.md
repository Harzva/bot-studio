# 参与 OpenBot 原型共创

先把一个可运行、可靠的小原型做好。本轮代码、版本记录和交付先在本地 Git 维护，不自动上传 GitHub；获得源码的协作者可按本文运行和验证。

## 小范围改动

一次改动解决一个具体问题，描述触发条件、修改后的行为和适用验证结果。优先修复现有主线：对话交办、浏览器执行、人工接管与持久记录。新增能力先确认能否复用已有实现，避免同时扩展市场、渠道或复杂设置。

模型、Harness、执行主机和屏幕通过薄 Adapter 接入。Bot 身份、记忆、授权、动作预算和责任记录由 OpenBot 持有；Adapter 不另建一套队列或权限状态。未知结果不自动重试，隐藏界面也不能放宽授权。低频配置按需展开，供 Agent 使用的内部能力不必增加用户按钮。

## 本地运行与验证

按[上手说明](docs/quickstart.md)安装依赖，并用仓库外的独立 `OPENBOT_USERDATA` 开发目录启动。不要把日常 Bot、登录状态或凭据带入测试；已有安装先看[升级与恢复](docs/upgrading.md)。

- 逻辑改动运行 `npm test`，并补与故障或契约直接相关的测试。
- 界面改动运行 `npm run test:web`，在普通与窄窗口检查；此项需要本机 Chrome/Chromium。
- 执行链改动按范围运行 `test:computer-use`、`test:action-budget` 或 `test:observation`；这些测试使用独立临时数据和本地替身。
- 制作安装包再运行 `build:mac`、`test:app`、`test:release`；不要求每次文档或小改动都打包。
- 修改启动、状态迁移或持久化时，运行 `test:upgrade`。它用脱敏的旧目录和独立 HTTP/CLI 夹具检查身份、文件、连接、偏好和中断恢复，不访问日常安装。

Web 测试需要本机浏览器，必要时用 `OPENBOT_CHROME_PATH` 指定 Chrome/Chromium 的可执行文件路径。Fleet 命名规则的原生验收 `test:fleet-hygiene` 另外需要仓库外的 `fleet.manifest.json` 样本，可通过 `OPENBOT_E2E_MANIFEST` 指定你的脱敏样本；源码包不附带该外部配置。普通 `npm test` 与应用启动不依赖它，不把缺少样本的原生检查算作已通过。

对最终安装包验证升级时，显式指定该包的可执行文件：

```sh
OPENBOT_E2E_APP="/path/to/OpenBot.app/Contents/MacOS/OpenBot" npm run test:upgrade
```

未指定 `OPENBOT_E2E_APP` 时测试源码 Electron，这不能替代安装包验收。可用 `OPENBOT_E2E_OUT` 指定证据目录；每次验收使用新目录，保留失败记录。

记录源码、Web、打包 App 与真实服务各自的验证范围。付费模型测试单独、明确运行，不自动重跑以替换失败结果；未运行的项目如实标记。

## 问题与依赖

反馈问题时提供版本、操作系统、模型/Harness 类型、最小复现步骤及脱敏结果。不要在代码、提交、截图、日志或问题描述中放 API Key、Token、会话凭据或私人对话；用占位符替代，真实测试凭据留在仓库外。

新增依赖需说明用途，更新 `package-lock.json`，记录上游来源与版本，并保留其许可和 NOTICE；必要时更新 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。参考其他项目时区分行为借鉴和代码引入，保留实际引入文件的归属。OpenBot 自有代码许可见 [LICENSE](LICENSE)。
