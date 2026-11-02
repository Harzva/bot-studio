> **2026-10-22 正式交付：** 0.12.5已安装到canonical App，本机17项目/6新空间/5新Bot已实际导入，正常重启与重导无重复。详见 [正式导入报告](meta-profile-formal-import.md)。以下早期候选和源码验收记录保留为历史。

# Local agent history and project continuation

The personal project view has one explicit “Connect agent histories” entry. It discovers known agent homes, groups conversations by their native project/cwd evidence, and opens original user/assistant text read-only. Selecting a target OpenBot project creates an attributed, bounded history handoff. Replies use the existing DSH + configured DeepSeek flash discussion path. It never launches the source CLI or writes its store.

Execution adapters and history adapters are independent. The catalog includes the desktop's known runtimes; an existing home with an unsupported history format remains visible as “Detected; history format unsupported”. An executable being available is not evidence that its chats have been imported. Existing Codex-only opt-in stays Codex-only until the user selects the additional-agent entry.

Implemented readers:

| Runtime | Native records | Verification |
| --- | --- | --- |
| Codex | state_5 / thread_history_1 SQLite + rollout JSONL | Existing regression suite and real App continuation |
| WorkBuddy | workbuddy.db session metadata + projects JSONL | Local 172 transcript files, fixtures and real App continuation |
| Kimi Code | sessions/*/*/state.json + agents/main/wire.jsonl | Local 45 sessions, fixtures and real App continuation |
| CodeBuddy | projects/*/*.jsonl | Local records and fixture verification |
| Pi | agent/sessions/*/*.jsonl | Local records, fixtures and active-branch selection |
| Hermes | state.db sessions/messages | Local records and fixtures, including WAL-only messages |
| ZCode / OpenCode | native session/message/part SQLite | Local stores and fixtures |
| Claude Code | projects/*/*.jsonl visible messages | Fixtures; no local Claude home available on this machine |

The Kimi CLI `.kimi` format is separately detected and not confused with the verified Kimi Code `.kimi-code` format. Cursor, Gemini/Antigravity, Grok, DSH, Copilot, HermesPet and Harvis have local metadata here but this delivery does not decode their remaining native conversation formats. Some stores use binary records or have no persisted messages. No “zero conversations” claim is made for an unsupported format.

The new JSONL readers omit reasoning, system/developer text, tool payloads and synthetic prompt context. Text/image omissions, malformed tails, limits and unavailable formats are explicit. Source files are owned regular files with no links or traversed symlinks. SQLite opens a private snapshot of DB + WAL; no source SHM or journal is created. Host-only source configuration, isolated worker timeouts, scope checks before and after reading and bounded pages reuse the Codex host. Sources, pages and selected messages retain opaque source IDs and runtime attribution. Changed files invalidate pagination. Source updates replace earlier text for the same message ID. Pi follows the latest active parent chain.

A continuation is a new OpenBot conversation, not native agent resume. Original messages retain source roles inside one untrusted quoted handoff; no imported message becomes a system instruction or execution authorization. Same source + target project is idempotent across restart. Empty or mismatched history fails before a ready handoff is committed. Discussion creates no WorkTask and enables no tools. Factories, skills and memories remain separately indexed/recommended by Meta Profile; this does not transfer native schedulers or install skills.

Bounds: 2,000 conversations/source, 12,000 directory entries, 16 MiB JSONL/metadata budget, 500 database messages, 32 KiB visible text/message, 2 MiB reply page. Project handoff keeps its existing 3-page / 80,000-character ceiling. The original history stays available outside the excerpt.

Installation is a separate coordinated step. This branch must be merged by file into the current native mainline, preserving its parallel work. Candidate package verification does not imply canonical App installation or account-wide acceptance of every source format.
