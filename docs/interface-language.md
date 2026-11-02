# 界面语言 / Interface language

在 **设置 → 常规 → 外观 → 语言** 选择 **跟随系统、简体中文或 English**。选择保存到当前设备，下次启动应用时生效；选择语言不会重新加载窗口或重启正在执行的任务。主题仍可即时切换，语言与主题互不覆盖。

英文与中文共用一套界面：中性炭黑、蓝色操作、紧凑设置行、自有 OB 标志与角色。没有另建一份会逐渐落后的英文 App。

## Using OpenBot in English

Open **Settings → General → Appearance → Language**, choose **English**, then restart OpenBot when your work is finished. **System** uses Chinese on a Chinese system and English on other systems. This preference stays on your device.

The native workbench includes English navigation, Bot settings, app connections, local-agent and cloud controls, spaces, organization charts, dashboards, meetings, native menus, the file viewer, and the desktop companion. Bot names, personas, memories, conversations, custom labels, and file contents remain as written. Raw model output and unknown service diagnostics retain their source language.

## 实现与协作边界

- `src/appearance.js` 在现有 schema 1 偏好文件中加入可选 `language`；旧版仅有主题的文件可直接读取，不为读取而重写文件。保存使用既有原子写入，并确认写后异常时的实际落盘值。
- 主进程在创建窗口前确定语言，preload 提供只读启动值，使功能模块的静态标签一开始就使用正确语言。语言变更仍经过原主 frame 和资料恢复写保护，不增加 Agent 工具或执行权限。
- `renderer/openbot-i18n.js` 只处理显式 `tr(中文, English)` 和成对的 `data-i18n-*` 属性；不扫描、替换聊天或用户资料。日期和数字使用当前界面 locale，原始时间戳不变。
- 文件查看器与桌面伙伴收到受限语言参数，保持原 CSP、sandbox 和 IPC 边界。扫码连接页面可使用指定语言或浏览器语言，二维码内容、配对和证书要求不变。
- 本轮只交付 Mac 原生桌面源码。并行完整 Linux 桌面候选 `native-desktop-runtime/2cac8994` 尚未合入本树，不能用相同候选版本号判断功能或安装来源。Android、Hub、网站、在线文档和 README 的英文内容不在本轮范围；不将未安装源码表述为已经更新的安装版。

新增文案应同时提供中英文，保持动作使用动词、状态使用简短标签；用户命名与内部 ID 不随语言改变。避免根据中文文字判断按钮、分组或动作，使用稳定 ID、ARIA 和状态字段。

## 设计参考与验收

使用 Computer Use 实际走查第三方 OpenBot 的机器人设置、高级选项、任务图、任务、日程、用量、市场、Computer Use 状态与常规设置，留下 11 张内部截图。采用短标题、稳定导航、对齐设置行和明确可用性反馈；没有复制其代码、角色或图片。参考截图含设备或账号上下文，不作为公开宣传素材。

本版从已验收的 `native-dark-theme` / `36c06187` 继续。真实隔离 Electron 已点击检查英文主界面、四个设置页、新建 Bot、矩阵及 980px、组织图、数据面板、会议与预约、Bot 设置、文件查看器、桌面伙伴；主题切换、设置搜索、保存后重启恢复中文通过。中文人设、消息、文件名和文件内容保真，英文产品标签检查没有残留中文。视觉复核无需新增 CSS，既有样式与图像保持。

运行 `npm run test:ui-language` 检查持久化、启动顺序及内容隔离；运行 `npm run check:ui-baseline` 和 `npm run test:ui-baseline` 检查经审阅的界面资源。完整来源、测试与交付范围见[验收回执](interface-language-verification.json)。
