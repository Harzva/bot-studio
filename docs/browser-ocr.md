# Mac 内置浏览器 OCR 辅助定位

首期范围是 Mac 本机的 OpenBot 内置浏览器。模型在 DOM 元素不可用、截图中文字难定位时显式调用 `screen_ocr`，可传 `text` 筛选目标文字；不会遇到任意错误就自动重试，也不更换浏览器身份或输入通道。

## 工具协议

`screen_ocr({text?: string})` 在当前 Bot 屏幕队列中截图，用 Apple Vision 离线识别，返回同一张截图、`observationId`、`ocr.blocks`（text/confidence/bounds）和 `truncated`。工具桥继续由宿主绑定 Bot/host，模型不能选择设备、文件或执行程序。普通 API 工具仍含既有 botId 字段并受宿主权限约束。

文字框已经从 Vision 左下角归一化坐标转为左上角，并换算到1280×820点击视口；`ocr.imageWidth/imageHeight`记录实际PNG尺寸，勿再次按Retina倍数放大。重复文本保留为多个候选，空结果不伪造目标，低置信度与纯图标仍需图像判断。文字框不证明该处可交互。

使用既有 `screen_click({x,y,observationId})` 执行；不会新增另一套点击器。OCR标识只在当前Bot/屏幕、控制代次、输入修订、文档修订及画面有效，30秒后失效；普通重新截图会替换OCR观察。点击前再次抓取PNG核对摘要，不将这次内部复核当成模型已看见的新观察。像素变化、接管、导航、滚动或取消均会拒绝旧坐标。动画、闪烁光标可能导致保守拒绝，应重新观察或使用DOM定位。

OCR本身是只读，不消耗动作额度；点击仍复用审批、动作账本、原配额和点击后截图。结果未知的动作仍先观察、不自动重放。`screen_ocr`没有验证码识别、风控绕过或扩大系统控制权限的能力。

## 实现与分发

- `src/browser-ocr.js`：固定helper、PNG stdin/JSON stdout、尺寸/文本/输出上限、15秒超时、两路并发、取消与进程回收。没有运行时编译、云端OCR、可变命令或文件路径参数。
- `native/browser-ocr.swift`：Apple Vision，准确模式，查询系统支持语言后选择中英文；最低构建目标macOS12，实际系统兼容性仍需对应机器验证。
- `src/screen.js` / `screen-driver.js`：原队列中的识别与观察标识、视口换算、点击前摘要校验。
- `src/desktop-tools.js` / `tools.js` / `delegation.js`：受控入口、工具schema和CLI/API接线。Linux桌面、远程节点与组织实例不在首期范围。
- 构建时在源码快照中编译helper；ASAR将native目录解包。Swift源码计入sourceSha256，helper先做ad-hoc签名后将实际字节单独记录在build-info.nativeHelpers并由release-check校验摘要、解包和可执行权限。

helper缺失、非Mac、超时或识别失败都会返回明确失败；原DOM与截图工具继续可用。不在模型配置中假装所有平台均已验证OCR。

## 验证与边界

专项入口：`npm run test:browser-ocr`；真实私有MCP回归：`node --test test/native-browser-policy.test.js`。使用自有图像/页面与隔离测试数据，不读取真实账号内容。

本次完整证据与仍待验收项目见 `browser-ocr-verification.json`。源码测试、真实Vision测试、包字节验证和实际App交互分别记录；不能把合成图、模拟WebContents或MCP测试当成真实网页点击成功。正式App不由本任务替换或重启。


复现真实网页检查（仅自有无头Chromium，不启动OpenBot）：先用 `node scripts/build-browser-ocr.js <外置helper绝对路径>` 编译，再设置 `OPENBOT_OCR_EVIDENCE`、`OPENBOT_OCR_TEST_HELPER`、`OPENBOT_TEST_CHROMIUM` 三个绝对路径，运行 `node test/browser-ocr-headless.e2e.js`。测试使用本地Canvas页面、真实Vision、1×浅色/2×深色，核对重复文字点击、页面变化拒绝、接管和滚动重识别。它不替代实际Electron包的交互验收。
