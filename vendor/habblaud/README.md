# Habblaud canvas engine in OpenBot

Source: https://github.com/marmottajr/habblaud at commit
`faa1a012b5fbf632c66dc6801c5383e53a542406` (v1.0.3), MIT; see LICENSE.
SOURCE-MANIFEST.json records the exact SHA256 of every original vendored file.
The subset contains the original procedural pixel art and office simulation/render/input engine, not the Habblaud application or server. Upstream tests are excluded. Type-only imports refer to portions of the original project that are not shipped or executed.

The script `node scripts/build-habblaud-office.js` bundles `client/src/world/index.ts` directly using pinned esbuild 0.25.11. It verifies the Kulang UUID, UI baseline, and original source hashes before building. It creates a unique external run under `/Volumes/酷狼/构建产物/Habblaud/`, records the resolved input graph and hashes, audits the output, then copies the exact product asset to `renderer/plugins/habblaud/runtime.js`. Set HABBLAUD_ESBUILD to an installed esbuild module path if needed; the isolated development tool installation is `../habblaud-build-tools/node_modules/esbuild`.

Four explicit adaptations happen at compile time, while the upstream source files remain byte-identical:

- Optional `world/assets` loader is replaced by a function returning null. The original procedural art fallback renders the office without any image/manifest requests.
- All shared i18n imports use the small local locale adapter. Chinese core room labels and common activity text are built in, with the upstream English dictionary as fallback. No dynamic translations, environment or preference detection.
- `CORE_NAMES` in overlay.ts uses lazy getters so explicit locale changes affect room labels.
- Wallet `browserStorage()` returns null: fictional social wallets remain in memory and never persist names, tasks or ledger text.

No upstream network store, server, account scanner, home scanner, terminal, HTTP/UI application, city, World connection or World publisher is imported. Some pure shared/world helpers appear in the source dependency graph solely because the wallet imports `isWorldId`; tree shaking retains only the ID prefix check. They do not connect or publish anything. Dictionary strings describing upstream features are inert text.

## Renderer contract

Load the compiled script, then use `window.OpenBotHabblaudRuntime`:

- `initializeLocale('zh-CN' | 'en')` / `setLocale(...)`: explicit render-only locale (default zh-CN).
- `createWorld(canvas, store)`: original upstream world API.
- `upstreamRevision`: exact pinned revision.

`store` needs only `{ snapshot, on('snapshot', callback) => unsubscribe }`.
Snapshots conform to upstream `shared/types.ts`: `{rev, serverTime, rooms, agents, accounts, meta}`. Rooms: `{id,name,path,slot,seed,createdAt}`. Agents: `{id,kind,roomId,name,look,role,sessionId,account,status,recent:[],tasks:[],startedAt,lastEventAt,statusSince,stats:{toolCalls,tokensIn,tokensOut,subagents},seed}`. Optional activity is `{id,kind,icon,text,at}`. Use only actual OpenBot state for projection; `accounts:[]` is supported. The engine never obtains a snapshot from any external source.

Useful API methods are `setOptions`, `overview`, `zoomBy`, `focusAgent`, `focusRoom`, `select`, `onSelect`, `onHover`, `screenPositionOf`, `setSuspended`, and `destroy`. Call `setSuspended(true)` when hidden and `destroy()` when removing the view.

Validation: `node --test test/habblaud-runtime.test.js` verifies pinned source hashes, output network/loader restrictions, and real original-engine frame/snapshot/lifecycle behavior with network constructors, navigator and module-loader access trapped. It checks both Chinese/English room labels, actual procedural canvas drawing, no runtime errors, zero persistent storage access and listener/RAF cleanup. Pixel/layout verification belongs to the desktop wrapper's separate visual acceptance.
