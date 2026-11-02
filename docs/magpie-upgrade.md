# Magpie 插件与统一模型入口

OpenBot 0.12.6 固定复用公开的 [Harzva/dsh-magpie-openbot](https://github.com/Harzva/dsh-magpie-openbot) 0.2.1（28e763e4f7c4c8ed99ab5d4d5d13479a4dfca8d3），加载未修改的 `@straydragon/dsh-x-magpie@0.7.2`。来源、许可及包内各文件摘要见 `vendor/dsh-magpie-openbot/OPENBOT-PIN.json`。这是 DSH 插件及其宿主适配层，订阅账号仍由用户自己的 Magpie 网关管理。

设置 → 应用 → DSH 插件与 Magpie，可以安装随附插件、查看宿主依赖、保存本机网关地址和密钥、启动或停止同步、刷新模型目录，并将目录中的模型保存为具名连接。保存模型连接不会自动替换已有 BOT 的默认模型。启用前需有可用的真实 Magpie 网关；重启后服务保持停止，须明确启用。

主 BOT 的 `settings_action` 可发现和调用 `magpie.status`、`magpie.install`、`magpie.configure`、`magpie.enable`、`magpie.disable`、`magpie.sync`、`magpie.use-model`。读取状态不需变更审批，修改设置使用既有审批流程。Agent 与界面使用同一个宿主实例、持久化配置和模型目录；状态事件自动更新页面，保留尚未提交的地址与密钥草稿。

Agent 安装只接受固定的内置包，不接受文件路径或任意程序。人通过系统文件选择器导入其他包属于独立入口。状态不回传密钥，网关限本机回环 HTTP 地址，密钥变更须来自用户明确提供的值。调用前和异步 SDK 加载后均重新核对执行与设置授权。

验证范围分开记录：源码全量测试、隔离的实际 App 测试、正式安装与资料核对。隔离测试使用真实原版插件、真实 DSH 宿主服务和本机受控模型网关；不把这些结果外推为真实订阅账号或所有供应商已经联网验证。最终机器回执见 `magpie-upgrade-verification.json`。
