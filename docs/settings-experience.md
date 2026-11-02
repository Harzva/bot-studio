# 设置搜索与 Bot 配置交互

设置搜索沿用原有匹配、分类和目标定位，结果继续打开已有控件。查询非空时显示一个具名清除按钮和键盘提示；长名称换行，分类保持可读。沿用原生设置的颜色、控件与图标。

- 在设置窗口内按 Cmd/Ctrl+F 聚焦并选中搜索内容；其它弹窗与关闭的设置窗口不接管此快捷键。
- 输入框中按 Enter 打开首个结果，方向键进入结果；结果支持方向键、Home/End 和原生按钮 Enter。
- 有查询时按 Esc 清空并返回搜索；空查询的下一次 Esc 交给原关闭逻辑。清除按钮点击后也返回输入框。
- 组合输入、已被子控件处理的键及嵌套弹窗保留原处理；组合输入失焦后解除本地标志。合成事件测试不等于真实系统输入法验收。

Bot 配置在背景快照更新或 CLI/ACP 切换触发重绘时，为同 Bot、同控件且值未变化的输入恢复焦点、选区和文本框滚动。不同 Bot、外部值更新、禁用/隐藏控件与已聚焦的外部弹窗不恢复旧焦点；密码字段排除。临时焦点快照不保存到 Bot 或配置，不回写旧输入值，也不新增草稿存储。

测试复用 `test/settings-renderer-fixture.cjs` 的完整 renderer 和内存 bridge。指定真实外盘短 `TMPDIR` 后，分别以 `OPENBOT_SEARCH_EVIDENCE` 和 `OPENBOT_INSPECTOR_EVIDENCE` 指定自有输出目录，运行 `node test/settings-search-experience.e2e.cjs`、`node test/inspector-focus-experience.e2e.cjs`。搜索测试设置 `AXE_CORE_PATH` 可对实际结果、空结果与窄窗焦点状态追加 axe 原始审计。原 `semantic-settings-audit.e2e.cjs` 共用同一 fixture。

本轮源码与浏览器检查不代表正式 Electron 包、macOS 原生 AX、真实输入法或生产资料保存验收。UI 基线只登记本轮实际复核的资源；并行 owner 的待登记资源须完成其流程后才能构建，禁止绕过守卫。
