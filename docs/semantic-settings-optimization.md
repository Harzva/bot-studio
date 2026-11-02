# 既有 Agent 功能覆盖与界面语义一致性：第一期

OpenBot 已有面向 Agent 的按钮和功能。本轮复用并补齐这些接入：Electron 界面与 Agent 设置使用现有业务入口。Chromium 从真实 HTML 生成语义树；无障碍语义是界面层补强，不增加另一套控制模式、界面树或配置存储。

## 本批行为

Agent 可通过现有 `settings_manage` 查询并调用 `appearance.chat-typography`，参数为完整的一对 `chatFont` 和 `chatFontSize`。合法字体为 system、pingfang、serif、mono；字号为13、14、15、16、18、20。先调用 `appearance.read` 保留用户未要求修改的字段，再提交完整值并检查 `readback`。沿现有主Bot身份、作用域、取消与提交守卫执行，调用已有 `appearance:set-chat-typography` 和 `Appearance.save`，保存到原 `ui-appearance.json`。

修改结果包含已有的提交和回读语义。保存已完成但回读失败时应补读，不应盲目重发修改。字体字号是设备全局偏好；主题和语言设置保持原契约，语言仍可能需要正常重启。

界面为运行方式下拉框、人设编辑框和温度滑块关联可见名称；Super模式与云节点设置按钮的可访问名称包含其可见状态或动作，浏览器屏幕条目的名称来自完整可见文本。设置标题使用与页面结构一致的语义层级，高级设置只保留一个具名内容区域。布局和可见中文文案保持；选中设置页签的文字使用已有正文颜色，修复深色主题覆盖造成的低对比，图标颜色保持。

首期候选已窄合到当前主线工作区，并保留原ComputerUse改动。联合Node检查113项通过；最终中英文1440浅色、中文980深色三组各10项交互/输入检查和9个审计状态通过，声明范围的axe violations为零，incomplete保留。该结果来自真实renderer加内存bridge，不代表正式包或macOS原生AX验收。UI基线只登记本轮经复核的资源，其他owner待登记的资源仍须完成其流程后才能构建。

## 复用的开源工作

- Electron/Chromium 的原生语义与平台无障碍支持：https://www.electronjs.org/docs/latest/tutorial/accessibility
- Playwright 的角色/名称定位与快照；Playwright MCP作为模式参考，没有新引入另一套浏览器运行时：https://github.com/microsoft/playwright-mcp
- axe-core 4.14.0（MPL-2.0）仅用于审计测试，不进入产品运行路径：https://github.com/dequelabs/axe-core
- VS Code 配置注册表作为一份定义支持多入口的设计参考，没有复制其应用代码：https://code.visualstudio.com/api/references/contribution-points#contributes.configuration

## 可复用验证

在外置审计目录单独安装固定版 `axe-core@4.14.0`，通过 `AXE_CORE_PATH` 指向它的 `axe.min.js`。测试使用项目现有 `playwright-core` 和兼容 Chromium。无需修改产品运行依赖。

运行 `test/semantic-settings-audit.e2e.cjs` 时必须指定 `OPENBOT_SEMANTIC_EVIDENCE`；`OPENBOT_TEST_LANGUAGE=en` 验证英文，`OPENBOT_TEST_AGENT_BRANCH=1` 加入不执行任务的本机智能体配置分支。`OPENBOT_TEST_VIEWPORT_WIDTH=980` 与 `OPENBOT_TEST_COLOR_SCHEME=dark` 可补测窄窗深色。可用 `OPENBOT_TEST_CHROMIUM` 指定已有 Chromium。每轮为命令设置真实外盘短 `TMPDIR`，避免原生桥接的socket路径限制；不修改全局环境。

审计加载完整 renderer/index.html、现有样式/i18n和用户事件处理器；桌面bridge是确定性内存夹具，HTTP(S)请求被阻止。它保存原始axe violations/incomplete、ARIA快照、控件清单和截图，并按角色/名称与键盘验证修改后的内存状态。退出检查覆盖命名/ARIA、标题层级、区域名称唯一性、已确认的颜色对比违规与交互，并记录HTML及相关脚本/样式的起止SHA；颜色incomplete仍需人工核查。通过只表示所声明的语义检查与操作通过；磁盘保存另由原有设置/Appearance测试验证。

`test/semantic-settings-compare.cjs BEFORE AFTER OUTPUT.json` 对六个相同操作前状态的有ID控件检查1 CSS像素以内的几何差异，并记录截图SHA。截图SHA/几何不代替视觉复核。

## 范围与后续

本批只覆盖夹具实际呈现的四个全局设置标签、Bot基本/展开设置，以及新增本机智能体分支。表单字段清单包含搜索和目标选择器，不能当成持久设置总数。未展开的账号、授权、连接状态、完整插件/硬件界面，以及真实模型和macOS原生AX不在本批验收范围。

后续按实际盘点补设置覆盖：执行位置/节点绑定要复用既有忙碌、会话及主机身份校验；不能借无障碍树扩大权限。保留已有连接/资料迁移/权限提升的专用流程。本轮后续已修复设置标题层级的heading-order和高级设置的landmark-unique；原始修前结果、需人工检查的颜色/ARIA及未覆盖状态仍保留，不宣称全应用无障碍合规。

执行位置/节点绑定并未被现有class/instance profile编辑自动覆盖，后续应薄接已有node:bind-bot，并保留提交前授权复核及只读窄回执。旧默认API配置与命名连接也需区分：Config.view()可能返回当前选中的命名连接，不能用它冒认旧默认配置已写入；如补此动作，应沿effectiveDefault()输出不含密钥的确认，不自动修改activeProfileId。

## 与现有 Agent 按钮和无障碍语义的关系

用户指的是“语义按钮”。现有Agent动作与HTML/AX语义表达的操作意图可以一致，但承担不同职责：Agent动作以actionId、参数和目标提供受控执行入口；HTML/AX描述真实控件的角色、名称、值和状态。从产品层面，它们都可以称为有语义的操作入口；从技术层面，业务动作与AX节点应建立对应关系，二者不能互相替代。

以聊天字号为例：界面选择器调用已有bridge.setChatTypography；Agent通过appearance.chat-typography目录动作调用同一个appearance:set-chat-typography IPC。二者汇合到原Appearance.save，再由既有appearance:get回读。AX树反映最终渲染值；字号状态继续由原Appearance维护。

实际需要防止的冲突：

- 动作目标不同：为当前Bot选择providerId与修改全局默认连接不是同一动作。本次独立审查已纠正盘点表中的误映射，未改变任何真实连接。
- 两套写入：Agent与GUI分别保存状态会出现不同步；统一复用既有业务层。
- 名称与身份混用：本地化可访问名称用于发现；执行仍携带稳定动作ID、目标ID和必要版本，避免“保存”“设置”同名按钮串目标。
- 重复派发：一次Agent意图只选择一条执行路径，避免先发结构化动作又再点UI按钮。回读失败应核验现状，不能盲目重复副作用。
- UI权限错觉：控件disabled/aria状态帮助解释界面，真正角色、作用域、撤销和提交检查始终由既有宿主执行。

开源方案的本期价值判断：

| 来源 | 已有基础与可借鉴点 | 决策 |
|---|---|---|
| Electron/Chromium | 本身已生成AX树；补HTML名称、关联和状态即可改善现有界面语义 | 采用原生能力，已补本批缺口 |
| Playwright/MCP | OpenBot已有ARIA/CDP快照与ref交互；角色/名称定位和等待可用于现有功能验收 | 复用现有Playwright，MCP模式仅参考；不再装第二套控制服务 |
| axe-core | 现有测试缺系统语义检查；可自动发现未命名控件及名称不匹配 | 仅测试采用，本批已验证能发现真实缺口 |
| VS Code配置注册表 | 现有catalog和settings工具已经承担入口定义；统一metadata/作用域/默认值设计可参考 | 渐进补目录，已补字体/字号；完整schema生成UI延后 |
| AXorcist/其他桌面工具 | 面向其他macOS应用，与OpenBot自身Agent设置不同；并行ComputerUse工作已有owner | 后续按真实缺口评估，不在本批重复接入 |

搜索、翻页、关闭弹窗等瞬时界面操作可以保留为具名UI控件；业务设置和有副作用的操作沿原有明确动作入口执行。按操作目的建立对应关系，能复用现有Agent能力，并让界面语义帮助发现、解释和验证这些操作。
