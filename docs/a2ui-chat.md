# A2UI into Bot Studio chat (source pilot)

This pilot renders an [A2UI v1.0](https://a2ui.org/guides/client-integration/) surface in a completed Bot reply. This is not an A2Page document: it has no page record or revision. It reuses the [A2Page restricted catalog and renderer](https://github.com/Harzva/A2Page/tree/19d70422f88e689a8c53a55324d6f050e9fcb4a7). Existing AG-UI remains text-only; no AG-UI custom events, host IPC actions or new executor are introduced.

## Try it

In a personal Bot chat, enter `/a2ui` or `/a2ui 整理上周会议的行动项`. The first Send or Enter expands it into an editable request including the permitted A2UI shape; it does not start a run. Review and send again when ready. No model or account is automatically switched.

Give a Bot the following request, or use it as a skill template. Ask the Bot to replace the content and compose the component list for the current task, while retaining the message envelope:

~~~~text
请根据我发的会议纪要，整理一份可以勾选的跟进清单。先给一句简短摘要；
回复末尾加一个 a2ui 代码块，块内只放下例格式的 JSON（不要加第二个代码块）。
你可以按会议内容组合 Column、Row、Text、Card、Divider、CheckBox。
根节点 id 为 root；子项用 ID 引用，每个 ID 只出现一次，每个组件都须从 root 可达。
Text 只用纯文本，variant 可为 body 或 caption。CheckBox 用带标签的布尔值绑定；
不能包含 HTML、链接组件、外部媒体、函数、工具调用或 host 操作。

```a2ui
{
  "version": "1.0",
  "createSurface": {
    "surfaceId": "page",
    "catalogId": "https://github.com/Harzva/A2Page/catalogs/page-v1",
    "components": [
      { "id": "root", "component": "Column", "children": ["title", "check"] },
      { "id": "title", "component": "Text", "text": "会后跟进", "variant": "caption" },
      { "id": "check", "component": "CheckBox", "label": "复核发布清单", "value": { "@path": "/reviewed" } }
    ],
    "dataModel": { "reviewed": false }
  }
}
```
~~~~

The pilot recognizes one final, explicitly fenced `a2ui` block in an assistant reply. Invalid JSON, an unknown catalog or component, multiple fences, unsupported properties, oversized payloads, and stopped replies leave the original Markdown visible. User messages and streaming output are not mounted. Checkboxes stay local to the open conversation across redraws of the same reply. They do not send requests, write tasks, or change the saved message.

## Develop and verify

- `npm run build:a2ui-chat` regenerates the local browser bundle and license notices from the pinned A2Page revision and locked dependencies. `npm run build:a2ui-chat -- --check` detects drift.
- `node test/a2ui-chat.e2e.cjs /absolute/path/to/owned/evidence` checks the production chat renderer using synthetic messages and an isolated Chromium process. No real credentials or provider calls.
- `test/a2ui-chat-native.e2e.cjs` checks the signed candidate with an isolated profile and mock keychain. Set `TMPDIR` and `OPENBOT_A2UI_EVIDENCE` under the task root and point `OPENBOT_A2UI_CANDIDATE` at its physical managed build bundle; the installed app is not a valid target.
- Future persistent Pages can feed the same A2UI renderer from a validated page record rather than a chat fence. The host owns access, scoped storage, and revision conflicts; the renderer owns only the component tree and its local data.
