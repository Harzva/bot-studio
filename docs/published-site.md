# Published website snapshot

GitHub Pages publishes the frozen static files in `site-published/` at
`https://harzva.github.io/bot-studio/`. The Wave mirror retains
`https://wave.sh.cn/openbot/`. Compare the two releases by relative file path,
allowing for the Pages base, repository links, and the documentation describing
those paths.

## Current release · 0.1.24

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
