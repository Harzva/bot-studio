# 智能体会话迁移

设置 → 数据与同步 → 记忆迁移，把本机已有智能体的会话导入 OpenBot。来源全部只读，不执行原智能体、不读取凭据、不上传。

## 支持的来源

- Grok Bot：读取 `~/Library/Application Support/Grok Bot/sand-client-persistence` 的只读会话副本。
- 本机其他智能体：复用 `agent-history-adapter` 的 Codex、WorkBuddy、CodeBuddy、Kimi Code、Claude Code、Pi、Hermes、ZCode、OpenCode 读取器，按项目和未归属会话一起列出。
- Magpie：`~/.cache/magpie/sessions.json` 只保存“会话文件路径 + 元数据”，不是记忆库。OpenBot 只把它当作来源发现和标题补全索引，正文仍从原智能体文件读取。

## 导入行为

- 每个会话可新建 BOT，或并入现有 BOT。
- 新建时按来源会话复用已有 BOT，重复导入不会重复建 Bot。
- 消息按 `importedFrom.key` 和消息 ID 去重；重复导入只跳过，不覆盖已有聊天。
- 导入的助手消息在预览和聊天中按 Markdown 显示；用户原话保持纯文本，避免改变其含义。
- 导入前对常见密钥（Bearer、`sk-`、GitHub token、AWS key、私钥、`api_key`、`password`）做脱敏。
- 单条消息保留前 32768 字符，单会话最多 800 条，来源列表最多 300 个会话。

## 边界

这里迁移的是会话正文，导入后成为该 BOT 的聊天历史与上下文。各智能体内部的长期记忆、规则文件和隐藏推理不做格式转换，也不会跨 BOT 共享。BOT 的记忆、文件和消息仍按各自作用域独立保存。

Grok Bot 的 `send-message` 记录是智能体面向用户的回复；带 `fromAgent` / `toAgent`
的消息是智能体间转交，也按助手消息导入。真人输入仍按用户消息导入，避免把长报告放进右侧用户气泡。
