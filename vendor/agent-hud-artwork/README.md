# Agent HUD avatar source

This subset is derived from `jazzenchen/agent-hud-open` at pinned revision
`fc6f0e976e041dc64a7d75c53fd01419231f0391` (Apache-2.0; see `LICENSE`). The
procedural renderer is from `src/packages/hud/src/bots/`; artwork loading and
the provider marks are from `src/packages/hud/src/{agent-artwork.ts,bots/artwork.ts}`
and `src/packages/hud/src/assets/`. `SOURCE-SHA256SUMS.txt` records the exact
upstream file hashes used here.

The 22 provider PNGs are unchanged copies from the pinned source's original
asset directory. The upstream asset README identifies them as copies of the
original `AgentHUDDesktop/Resources` marks and retains the LobeIcons MIT notice;
that full MIT text is preserved in `src/assets/LobeIcons-LICENSE.txt`. Vendor
marks retain their source branding. `agent-artwork.ts` maps these bot keys to
their source marks:

| Bot key | Source mark |
| --- | --- |
| `claude` | `claude.png` |
| `openai` | `chatgpt.png` |
| `antigravity` | `antigravity.png` |
| `deepseek` | `deepseek.png` |
| `grok` | `grok.png` |
| `grok-bot` | `grok-bot.png` |
| `cursor` | `cursor.png` |
| `opencode` | `opencode.png` / `opencode-dark.png` |
| `kimi` | `kimi.png` |
| `glm` | `glm.png` |
| `pi` | `pi.png` |
| `hermes` | `hermes.png` |
| `zcode` | `zcode.png` |
| `qwen` | `qwen.png` |
| `devin` | `devin.png` |
| `openclaw` | `openclaw.png` |
| `codebuddy` | `codebuddy.png` |
| `workbuddy` | `workbuddy.png` |
| `qoder` | `qoder.png` / `qoder-dark.png` |
| `copilot` | `copilot.png` |

The exporter uses the upstream artwork loader, `makeForm`, `BotMotion.fit`,
and `drawBot` to render a deterministic awake robot frame on a transparent
256×256 canvas for each non-Claude bot and each theme. Claude's light/dark pair
is the unchanged `claude.png` brand mark loaded through the upstream artwork
loader. The local `bot-spec.ts` omits the upstream Claude robot entry; all 19
other bot specifications and rendering code are retained. One small visual
adaptation sets only light-theme Grok's eye color to `#f5f5f7` so its eyes remain
visible against its dark body at 24–32px. Its shape and other colors are
unchanged. The original source file hashes remain in `SOURCE-SHA256SUMS.txt`.

No `clawd-sprites.json`, Clawd renderer, or Anthropic sprite artwork is included.
Claude is never rendered with a procedural bot. The filtered notices here
cover only the artwork and renderer included in this candidate; unrelated
upstream parser notices and the upstream Clawd sprite notice are not copied.

From the candidate root, rerun the export with:

```sh
node scripts/export-agent-hud-avatars.mjs
```

To also write a contact sheet, set `AGENT_HUD_CONTACT_SHEET` to its desired
path. This keeps review images out of the runtime asset directory.

The script uses Node's built-in TypeScript stripping and the already available
local `playwright-core`/Chromium runtime. It does not install dependencies or
launch OpenBot. Exported image SHA-256 values are in
`renderer/assets/agent-hud/SHA256SUMS.txt`.
