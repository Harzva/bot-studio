# Published website snapshot

GitHub Pages publishes the frozen static files in `site-published/` at
`https://harzva.github.io/bot-studio/`. The Wave mirror retains
`https://wave.sh.cn/openbot/`. Compare the two releases by relative file path,
allowing for the Pages base, repository links, and the documentation describing
those paths.

## Current release · 0.1.25

The website, download center, usage guide, product status and changelog document
**BotStudio 1.0.39** (unified account & login management with immediate
post-sign-in model selection, cross-session recall, standalone MCP Activity HUD,
queued-task review separation, Mika/WeMika preflight & recovery, first-start
onboarding, optional signed plugins, and the product comparison hub). The public
Apple Silicon download is **v1.0.39** (`Bot.Studio-1.0.39-arm64.dmg`,
414,600,416 bytes, SHA-256
`e53c6641fcd24373e73013b0445834bb7755941246ced6fe201c02a3552f2de7`).

- Website source: `103fc050f9074b1b19a442fa1381a2421c43648c`.
- Pages snapshot: 780 files, 61,485,710 bytes.
- Artifact map SHA-256: `3f387db10b72f4568fc98687776308e161fe1f53d8a80f6e554ece7bba4c71a3`.
- Manifest SHA-256: `00a990eed8668449087c968c3f92c0d5508c6dfe2f0147723d750b015f4f6b3e`.
- Wave release: `docs-0.1.25-20261213-botstudio-1.0.39-103fc050`.

The embedded interactive preview is built directly from the 1.0.39 renderer
(553 files, 25,984,180 bytes, source SHA-256
`e0a2ffd75be2bffb287cb4d1f0df262caac3183e4d53cc89406d7f4d89917f3d`).

## Previous release · 0.1.24

The usage guide, runtime and data guide, product status, architecture report
and changelog describe desktop 1.0.37 task reflection and RsiBot consultation.
The changelog introduction covers the complete timeline. Browser checks verify
the latest date, the published entry list, all version filters and Markdown copy.
The public Apple Silicon download is v1.0.36.

- Website source: `d3eb0e6ec2e9966b5cb04dc1b09fd9800d405b51`.
- Pages snapshot: 679 files, 54,136,417 bytes.
- Artifact map SHA-256: `e1a734b2dba682ed4941f64a54cadcdefee194307bc4b47a5ecb36e0dadf6715`.
- Manifest SHA-256: `c40cbf2d634a109bcc6668be869905053c3b9a7adcae79464d46a31609c4adef`.

The existing 495-file synthetic demo remains byte-identical.

## Previous Wave release · 0.1.23

Wave first published the desktop 1.0.37 task reflection and RsiBot docs as
`docs-0.1.23-20261205-rsibot-3ae2cccd`. Its Pages attempt reached the
browser checks and stopped on the previous newest-date expectation.

## Previous release · 0.1.22

The prior release documented the Agent network. Pages deployed
`50c93b55ecb7e55be5d158e5a16bc6a1de6c999f` from website source
`5d2a212fb8332250406421ef9daefddef8db5b6c` with 679 files and
54,120,805 bytes. The Wave release was
`docs-0.1.22-20261204-agent-network-5d2a212f`.

## Previous release · 0.1.21

The release adds the evolution timeline, the Agent OS labs, seven illustrated
articles, the searchable changelog and a dedicated download URL. The Apple
Silicon link targets the published v1.0.36 DMG. Existing platform URLs and
the Windows Workflow preview remain available.

- Website source: `0c6e32f4c0e14b12f0775d6be9cc854163f625d5`.
- Pages snapshot: 678 files, 50,358,088 bytes.
- Artifact map SHA-256: `6b7ab404efa129a9737706acf4d07b69927679b06697cdbea506de061e9288ec`.
- Prior Pages deployment: `581e826342c188a33731c99bfa64fd39c92f0e52`.
- Prior Wave release: `docs-0.1.20-20261126-windows-workflow-2c54a4bb`.

The Pages and Wave builds keep the byte-identical 1.0.33 demo from 0.1.20.
The standard source build tests the public repository renderer for 1.0.35.
Run `npm run check:editorial --prefix website` with `OPENBOT_DOCS_URL` and
`OPENBOT_EDITORIAL_EVIDENCE` to check the six public routes in Chrome at
390, 768 and 1440 pixels against a built or deployed site.

## Previous release · 0.1.20

The previous Pages snapshot contained website 0.1.20 with 652 files and 48,962,961 bytes.
Its documentation source commit is `2ff9bbffbbc465afa3ff725ebe2c6ea1b669e79a`.
The artifact map SHA-256 is
`f1a1432f71881c71e4584a07367422cb812fcfb4c7cab4db17a0f0ebf55791ef`.
The 1.0.33 synthetic preview keeps its renderer provenance
`39a51c8cf12a749090439b3a47dab2f883c38292` and all 495 preview files from
the preceding 0.1.19 snapshot.

The Pages workflow builds and checks the repository website source and uploads
the verified snapshot. Its standard source build used the repository renderer's then-current
preview for browser tests. The snapshot has the reviewed 1.0.33 preview.

The 0.1.20 website source adds the usage guide, architecture report and
developer publishing guide. Its standard source build generates a test preview
from the repository's 0.14.0 renderer. For the 0.1.20 release candidate, verify
the frozen manifest first and carry forward its byte-identical `experience/`
directory so the site retains the 1.0.33 demo. In an isolated website build copy,
put the verified demo at `website/public/experience/`. Run VitePress build
directly to use that demo, then verify the artifact and browser interactions at
the `/bot-studio/` base for GitHub Pages and `/openbot/` for Wave.

`site-published-manifest.json` records the website version, product source commit
as provenance, artifact map SHA-256, total bytes, and every file SHA-256. Its file
keys use the Pages prefix `bot-studio/`; the Pages verifier strips only
that prefix when locating files under `site-published/`. The source commit is
provenance metadata; no additional source history is imported with the snapshot.

The artifact map digest is SHA-256 over the compact JSON encoding of the `files`
object with its keys sorted. The manifest's exact SHA-256 is separately pinned
in `.github/workflows/pages.yml`. The repository-owned verifier checks that pin,
the current version, path safety, root index, exact file set, total bytes, map
digest, and every file digest. It rejects symlinks and special files and never
executes code from the published snapshot.

For a future release, freeze and verify the website first, then update
`site-published/`, the manifest, the workflow's manifest pin, and the verifier's
current website version together. Check the same content across the two mirror
paths. Review the public diff before publishing. Locally, run:

```sh
PUBLISHED_SITE_MANIFEST_SHA256='<reviewed manifest SHA-256>' node scripts/verify-published-site.mjs
```

The Pages workflow uploads only the verified static root. Its existing pinned
actions, concurrency, read-only build permission, deployment permission,
`github-pages` environment, and default-branch-only deployment rule are retained.
Pull requests validate the snapshot without deploying it. The environment's
branch policy is managed separately and is not changed by this release.
