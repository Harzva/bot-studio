# Contributing to OpenBot

Thank you for helping improve OpenBot. Contributions can be code, bug reports, documentation, translations or reviews. Start with one concrete problem and keep the change reviewable.

[Project overview](README.md) · [中文介绍](README.zh-CN.md) · [Developer documentation](https://wave.sh.cn/openbot/)

## Choose a change

Search [existing issues](https://github.com/Harzva/openbot/issues) before opening a new one. For a larger change, describe the problem, expected behavior and proposed scope before implementing it.

Good first contributions improve the existing path: conversation, task execution, browser handover, persistence or setup. Prefer adapting an existing module over creating a second queue, permission system or state store. Models, Harnesses and execution hosts should use thin adapters; Bot identity, memory boundaries and authorization remain with OpenBot.

## Run locally

Use an Apple silicon Mac with Node.js 22.19+ and npm for desktop development. From your checkout:

```sh
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

Keep development data outside the repository and separate from your everyday installation. Do not run two instances against the same data directory. See [quick start](docs/quickstart.md) and [backup and upgrade](docs/upgrading.md).

## Validate the change

Run checks appropriate to the files and behavior you changed. A documentation-only change does not need a new desktop package.

| Change | Relevant checks |
| --- | --- |
| Logic, tools or persistence | `npm test`; add a regression test for a real failure or contract |
| Desktop UI | `npm run check:ui-baseline`, `npm run test:web`, plus real interaction at normal and narrow sizes |
| Browser execution | `npm run test:computer-use`, `npm run test:action-budget` or `npm run test:observation`, as appropriate |
| Startup or data migration | `npm run test:upgrade` with isolated data |
| Developer site | `npm ci --prefix website`, `npm run build --prefix website`; check links and affected pages |
| Packaged Mac app | `npm run build:mac`, `npm run test:app`, `npm run test:release` |

Browser tests require Chrome/Chromium; use `OPENBOT_CHROME_PATH` when detection is insufficient. Some acceptance suites require an explicitly provided sample or package. Missing prerequisites are not passing results.

UI changes must preserve the current native interface and keep approval, stop and handover accessible. Update a protected UI baseline only after interaction and visual review; the baseline guard does not replace those checks.

`test:upgrade` uses the source Electron app unless you explicitly provide the packaged executable:

```sh
OPENBOT_E2E_APP="/path/to/OpenBot.app/Contents/MacOS/OpenBot" npm run test:upgrade
```

Report source, browser, packaged-app and live-service results separately. Ordinary tests should use local fixtures and isolated data. Live accounts, servers and paid model tests need explicit configuration; do not silently rerun them to replace a failed result.

## Submit a pull request

Branch from the repository's current default branch. In the pull request, include:

- The concrete problem and the resulting behavior.
- The scope of the change and any material limitations.
- Checks actually run, with failures and skipped checks stated accurately.
- Normal and narrow-window screenshots for visible UI changes.

Keep each pull request focused. Do not reset or overwrite another contributor's work. Changes to a model, runtime or dependency should identify the upstream source, pinned version, compatibility implications and license; update the lockfile and [third-party notices](THIRD_PARTY_LICENSES.txt) where applicable.

## Report a bug

Include the OpenBot version, operating system, model/Harness type, minimal reproduction steps and sanitized results. Separate an unavailable model, expired account or failed connection from an OpenBot execution failure when the evidence allows it.

Do not attach API keys, tokens, session credentials, private conversations, application data directories, certificate private keys, installation backups or raw personal acceptance logs. Use placeholders in examples and keep live-test configuration outside Git.

For security issues, follow [SECURITY.md](SECURITY.md) rather than disclosing credentials or exploit details in a public issue. OpenBot's own code is available under [MIT](LICENSE); retain applicable upstream licenses and notices.
