---
name: dsh2agent
description: Use approved DSH workbench actions from another local agent through Bot Studio. Use when asked to discover a DSH workbench, run a specific action, or check its original receipt.
---

# DSH2Agent

Use the local Bot Studio owner bridge for this task. If the host already supplies the three `dsh_workbench_*` tools, use that binding. Otherwise use the installed Bot Studio CLI.

```sh
bin="/Users/mac/Applications/Bot Studio.app/Contents/Resources/app.asar.unpacked/bin"
node "$bin/openbot" workbench doctor --json
node "$bin/openbot" workbench list "$provider_bot_id" --json
node "$bin/openbot" workbench invoke --stdin --json < "$action_request_file"
node "$bin/openbot" workbench status "$original_request_id" --json
```

Choose a provider from `doctor` or the current Bot Studio binding. Use `list` to obtain its exact panel ID, action ID, revision, and input schema. Build one JSON object with `requestId` (a saved lowercase UUID v4), `botId`, `workbenchRevision`, `panelId`, `actionId`, and `arguments`. For Bot Studio's bound native tools, the provider is set by the host and the invoke tool accepts `argumentsJson`.

Submit only an action the user asked for. Bot Studio confirms the exact action and parameters on the desktop. `accepted` records receipt of the request. Use the original ID to verify `completed`, `failed`, `canceled`, or `unknown`. A lost response or uncertain outcome requires checking the original ID before considering another submission.

For external MCP, register the same packaged entry with `node` as the command and `["/Users/mac/Applications/Bot Studio.app/Contents/Resources/app.asar.unpacked/bin/openbot-mcp", "--dsh2agent"]` as the arguments. The local CLI and MCP use the same approval and receipt service.
