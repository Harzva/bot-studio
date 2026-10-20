# 聊天导航细节收尾

0.10.16 源码预览继续使用最新原生 UI，只修正两个已复现的阅读问题。此前已验收安装包仍为 [0.10.15](native-delivery.md)，本轮没有覆盖正在运行的 App。

## 长记录的键盘操作

快速刻度和完整问题目录各保留一个 Tab 入口。进入后用上下方向键选择，Home / End 到首尾，Enter 跳到原消息；再次 Tab 即可离开，Shift-Tab 返回。入口优先保留当前键盘焦点，否则对应正在阅读的位置。

120 条记录不再需要逐条经过 120 个 Tab 停靠点。后台同 Bot 状态快照更新仍保留原焦点与预览；切换到空聊天或单条问题时，导航继续隐藏。原按钮语义、阅读位置标记、媒体颜色、鼠标预览和点击跳转不变。

## 回到最新不挡文字

向上阅读时，“回到最新”按钮使用聊天区域底部临时预留的44px空间，位于消息视口之外、输入区之前。按钮隐藏时释放空间；点击后实际滚动到底部，并把焦点交还输入框。没有把按钮简单上移到另一行文字上，也没有改变预览卡片宽度。

## 验证与交接

```bash
OPENBOT_HISTORY_KEYBOARD_EVIDENCE=/absolute/new/evidence npm run test:chat-history-keyboard
OPENBOT_HISTORY_MOTION_EVIDENCE=/absolute/new/evidence-motion npm run test:chat-history-motion
```

键盘检查使用真实源 Electron、隔离资料、120条合成问答与空/单问 Bot，包含真实主进程到 preload 的受控状态快照，不调用模型、账号或外部服务。宽窗深色、右侧导航的980px浅色窗口分别核对按钮与消息、输入的几何边界；实际退出码和资料清理也写入回执。原动效套件单独验证悬停意图、切换、取消、左右工作区边界与减少动态效果。

原始失败、最终检查范围及摘要见 [机器回执](chat-navigation-polish-verification.json)和[开发日志](WORKLOG.md)。测试图片是工程用合成资料，不作为真实业务案例。安装冲突、手机 LAN 和另一电脑桥集成继续按工作区协作日志处理，本轮不覆盖它们的源码或安装版。
