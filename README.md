<img src="renderer/assets/openbot-mark.svg" width="88" alt="OpenBot logo">

# OpenBot

**A workspace for personal Bots, running on your models and machines.**

English · [简体中文](README.zh-CN.md)

[Documentation](https://wave.sh.cn/openbot/guide/quickstart.html) · [Quick start](docs/quickstart.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

OpenBot gives each Bot a persistent identity, model, memory and record of its work. Start with one Bot on your Mac, connect a supported local coding agent, or let a main Bot coordinate a team. Add a self-hosted Node when you need execution on another machine.

The conversation stays simple. Progress is visible; tool details and advanced settings are optional. Approval, cancellation and browser handover remain accessible.

This preview adds next-message browser tools for bound Codex/Claude agents while retaining their existing login, model, reasoning and quota checks. It also improves keyboard navigation through long histories and keeps reading controls clear of messages. See [browser tools](docs/computer-tools.md).

> **Developer preview · 0.10.17 source.** OpenBot is under active development. Packaged builds, when available, are listed in [Releases](https://github.com/Harzva/openbot/releases) with their own release notes and checksums. Version 1.0 is still ahead.

## Why OpenBot

- **Keep the Bot, choose the executor.** Use a model API with the default DeepSeek Harness, select Pi Agent, or explicitly bind a supported local agent. Identity and task records stay with OpenBot.
- **Work where you choose.** Begin on a Mac. Connect your own Linux Node for browser work without making a cloud account a prerequisite for local use.
- **See and control execution.** Follow tasks, inspect recorded delegation, stop work and take over an isolated browser screen.
- **Build a team gradually.** Give Bots distinct roles and styles, organize them into workspaces, and keep shared, Bot and workspace memories scoped.

## A look inside

[![OpenBot 0.10.9 main Bot conversation](website/public/screens/chat.png)](website/public/screens/chat.png)

*OpenBot 0.10.9, with sample conversations.*

<details>
<summary>Explore the Bot matrix</summary>

[![OpenBot 0.10.9 Bot conversation matrix](website/public/screens/matrix.png)](website/public/screens/matrix.png)

</details>

## Get started

The desktop preview targets **Apple silicon Macs**. Source development requires **Node.js 22.19+** and npm.

```sh
git clone --branch codex/native-browser-preview-0.10.17 https://github.com/Harzva/openbot.git
cd openbot
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

The command uses a separate development data directory outside the repository. It does not include model credentials or subscriptions.

Choose one starting path in the app:

1. **Use your model API:** save a connection, select a model for a Bot, and send a small task to verify a real response.
2. **Use an installed local agent:** open **Agent Workspace** (智能体工作空间), inspect detected executors, and explicitly bind a supported, installed and logged-in agent to a Bot.

A single local Bot does not require a server, domain, Tailscale or an OpenBot account. Automatic delegation currently requires a tool-enabled API main Bot and the applicable approvals. See the [setup guide](docs/quickstart.md) and [local mode](docs/local-mode.md).

## What you can build with it

| Capability | Current scope |
| --- | --- |
| Personal Bots | Persistent identity, conversations, files, roles, styles and scoped memory |
| Models and Harnesses | Per-Bot model configuration; DSH by default, Pi as an explicit option, supported local-agent adapters |
| Browser screens | Local and self-hosted Node browser execution, preview, handover and stop |
| Bot collaboration | Main-Bot delegation, task progress and results, workspace membership and organization graphs |
| External entry points | A self-hosted Node can accept work through MCP and supported text-channel adapters |
| Application authorization | GitHub Device Flow, encrypted credentials and per-Bot read-only grants through the Node CLI/API preview |
| Portable configuration | Meta Profile export/import for Bot definitions, model/Harness bindings and permissions |

Creating a Bot does not need to start a container or a browser. Execution resources and tools follow the configured permissions. An application catalog entry or a detected executable is not proof that its connector, login or account quota is ready.

## Support and limits

- **Computer Use currently covers browser screens.** It is not a general native macOS desktop controller.
- **Workspace chats currently run local API text sessions without tools.** CLI, Node and browser tasks retain their separate execution paths.
- **Phone access is experimental.** Mac/LAN and cloud paths have different prerequisites and test coverage; see the [phone connection matrix](docs/phone-link-status.md).
- **Application authorization is GitHub-only and Node-first.** The desktop authorization panel and automatic refresh-token rotation are not implemented.
- **Persistence does not promise continuous local execution.** A sleeping Mac cannot keep its local work running. Unfinished work is recorded as interrupted rather than silently replayed; physical lid-close and 72-hour operation are not yet verified.

Models and local agents may send task content to their configured providers. Self-hosting determines where OpenBot runs; it does not make remote model inference offline. Read [deployment and execution boundaries](docs/execution-hosts.md) before connecting another machine.

## Documentation

Start with the [developer documentation](https://wave.sh.cn/openbot/guide/quickstart.html). Guides also live in this repository.

| I want to… | Read |
| --- | --- |
| Set up a Bot on my Mac | [Quick start](docs/quickstart.md) |
| Connect an existing local agent | [Agent Workspace](docs/agent-workspace.md) |
| Deploy my own execution Node | [Node deployment](deploy/node/README.md) · [Connect a Node](docs/cloud-onboarding.md) |
| Choose models and Harnesses | [Agent runtime](docs/agent-runtime.md) · [DSH integration](docs/dsh-runtime-integration.md) |
| Call OpenBot from another agent | [MCP and external integrations](docs/external-integrations.md) |
| Manage application grants | [Application authorization](docs/app-authorizations.md) |
| Move Bot configuration | [Meta Profile](docs/meta-profile.md) |
| Back up or upgrade | [Upgrade guide](docs/upgrading.md) |

## Contribute

We welcome focused fixes, documentation, translations and adapters that fit the existing permission and persistence model.

Start with an [Issue](https://github.com/Harzva/openbot/issues) or review the [contribution guide](CONTRIBUTING.md). Describe a concrete problem, keep the change small, and record what you actually tested. Report security issues through [SECURITY.md](SECURITY.md).

For local development:

```sh
npm run check:ui-baseline
npm test
```

UI, browser execution, documentation and packaged builds have additional checks described in [CONTRIBUTING.md](CONTRIBUTING.md). Tests using real accounts or paid models require explicit configuration; ordinary development should use isolated data and local fixtures.

## License

OpenBot's own code is licensed under [MIT](LICENSE). Bundled runtimes, dependencies and artwork retain their respective licenses; see [third-party notices](THIRD_PARTY_LICENSES.txt). OpenBot is an independent project and is not an official xAI client.
