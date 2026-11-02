# 0.9.8 桌面 UI 与并行底座交接

当前桌面开发从 `work/native-bot-interaction` / `codex/0.9.8-bot-interaction` 继续。这条树从原生 N 的 a2efaa2 建立，并快进纳入已完成的手机/Hub提交到 b808d4d；没有采用旧 renderer。产品代码检查点 f25f1b41ad7bab8108c360d0e6a591501f90b651，实际 App sourceSHA 为 0f3f76ec4746a84a2756a76c64cbf7855d478dd52d045401fb9087e3256e4197。

`work/0.9.2-native-ui` 的 N 分支仍停在 b808d4d，存在正在进行的文件浏览 WIP：node/server.js、src/hub-files-preview.js、src/store.js、test/hub-files-preview.test.js、test/node-files.test.js。src/store.js 与本轮新增的一个显示偏好字段相交，因此没有 stash、覆盖、重置或强行合并 N。N 尚不包含这次 0.9.8 UI，不能直接打包它覆盖新版 App。WorkBuddy Android、Hub、右栏和其他运行时工作仍保留各自所有权。

## 给 WorkBuddy / 后续 Agent

1. 先读工作区 OPENBOT-CURRENT.md，按它指定的最新桌面树检查 HEAD/WIP。当前 UI 从 native-bot-interaction 继续；后端 WIP 继续留在 N。
2. N 的文件浏览负责人完成并提交自己拥有的 WIP 后，再合并本 UI 分支的完整提交历史。不要整树复制 renderer，也不要提交别人的未完成改动。
3. 如果 src/store.js 冲突，保留新的文件功能，同时保留 save payload 中 `showBotInteractions: state.showBotInteractions !== false`；这是一个 UI 显示偏好，不是 Bot 权限。保留 0.9.8 版本、现有依赖锁和新增测试命令。
4. 合并后运行 check:ui-baseline、bot-interactions 单元与实际 App E2E，以及文件浏览负责人对应的验证。对最终完整输入重新冻结、构建并核源码/ASAR；不能沿用本轮包的指纹冒充另一个组合。
5. 继续固定覆盖 /Users/mac/Applications/OpenBot.app；先正常退出、整目录备份与源码核对。用户 home 不被测试夹具替代。

## 本轮行为

- 右下：这个 Bot 把任务派给的伙伴；右上：给这个 Bot 派任务的伙伴。箭头表达真实方向；各方向各显示一个优先伙伴及额外数量，同一对 Bot 的双向任务保留独立状态。
- 仅识别真实、活动、来源明确的 Bot 委派任务；排队/执行/授权/暂停文字可区分，完成/取消/中断及未知身份不会留下角标。没有新增 Bot 聊天协议、假消息或权限。
- 设置 → 常规 → 显示头像旁的派发关系：默认开启，关闭两角头像与箭头，重启仍记住。远端状态推送保留本机选择。任务进度、审批与停止不受这个开关影响。
- 贾维斯复用既有顶部头像条（主44px、伙伴26px），普通模式复用侧栏；聊天只细化既有任务行。媒体刻度、24应用目录、主 Bot 形象、原位改名与其他右栏保持原生谱系。

回执见 bot-interactions-verification.json。0.9.8 的中间 21797/d251 包未安装；最终方向/开关版本才是当前安装。内部回执、用户资料、证书、备份和密钥不进入公开发布树。本轮没有部署 Node/Hub/Android/微信或推送 GitHub。
