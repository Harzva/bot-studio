# Explicit real-account supervisor acceptance

This directory contains opt-in test adapters, not a model mock and not an always-on service.

`codex-account-bridge.js` translates the OpenBot completion envelope to actual authenticated official Codex CLI invocations. Each call records its real command, prompt digest, JSONL events, final structured output, exit status and timing. It never substitutes a canned supervisor decision.

`pelican-browser-proof.js` uses a fresh real headless Chrome profile to render and inspect the generated artifact before review. It records failures as well as successful screenshots and computed-transform observations. This task-specific observer is not a general product acceptance API.

Run `test/supervisor-live.e2e.js` only after the human explicitly authorizes real account use. Set `OPENBOT_LIVE_CODEX=1`, an absolute `OPENBOT_LIVE_OUT`, and a verified `OPENBOT_CODEX_BIN`; optionally select `OPENBOT_LIVE_MODEL`. Existing ChatGPT authentication is used through the CLI without reading or copying credential files. Configure network/proxy environment only for the invocation when required by the machine.

See `docs/supervision-live-pelican.md` for the measured result, failed first connection attempt, exact scope and limitations. Default `npm test` makes no real account requests.
