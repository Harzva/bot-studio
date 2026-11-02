# 长文本输入与 Bot 配置面板

聊天沿用原发送、停止与草稿入口。展开、收起、进入或退出专注时保留输入内容、文本选区和可用滚动位置，并返回输入框。空闲且焦点位于输入区或两个布局按钮时，Esc先收起展开输入，再退出专注；已处理事件、组合输入、修饰键、重复按键、停止状态、菜单、弹窗和工作抽屉保留原优先级。没有新增发送快捷键或权限。

720px及以下普通布局使用截图入口、输入区、发送/停止的三列布局，工具按钮可换行，避免极窄聊天列里覆盖文本。专注模式保持原阅读宽度。选中工具使用既有正文颜色，修复深色专注文字低对比；消息输入有独立双语可访问名称。

Bot配置用紧凑固定标题显示当前对象和关闭按钮，长名称省略且完整名称保留在title。关闭沿原toggle-config动作并返回More焦点，保留展开状态。配置、标题和侧栏的有效改名共用原renameBot显示投影同步名称；名称校验、存储和失败处理保持原契约。类修改与已有空间实例的作用域说明保留。

验证入口为`test/composer-experience.e2e.cjs`、`test/inspector-navigation.e2e.cjs`与`test/chat-surface-accessibility.e2e.cjs`，共用既有`settings-renderer-fixture.cjs`。分别指定`OPENBOT_COMPOSER_EVIDENCE`、`OPENBOT_INSPECTOR_NAV_EVIDENCE`、`OPENBOT_CHAT_SURFACE_EVIDENCE`到自有目录；目标面审计还需指定测试用`AXE_CORE_PATH`。单次使用已核外盘短TMPDIR。

这些是实际renderer加内存bridge的浏览器检查。任务停止和录制仅验证已处理事件/停止按钮呈现等优先契约，未启动真实模型、停止真实任务、实际录制或验收原生输入法。窄窗口不代表手机真机。UI基线须保留其它owner资源的待验状态，不得为构建放宽守卫。
