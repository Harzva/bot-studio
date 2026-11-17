# Published website snapshot

GitHub Pages publishes the frozen static files in `site-published/` at
`https://harzva.github.io/bot-studio/`. The Wave mirror retains
`https://wave.sh.cn/openbot/`. Compare the two releases by relative file path,
allowing for the Pages base, repository links, and the documentation describing
those paths.

This branch freezes the Pages version of website 0.1.20 with 652 files and 48,975,263 bytes.
Its documentation source commit is `00730c4353dfe3d5577dc3b2da5bbfc0e45158cd`.
The artifact map SHA-256 is
`9f12cf26fa3da6d14d0715f8c4da65c0d9172bce074f318ae8eaea117bcef8a2`.
The 1.0.33 synthetic preview keeps its renderer provenance
`39a51c8cf12a749090439b3a47dab2f883c38292` and all 495 preview files from
the preceding 0.1.19 snapshot.

The Pages workflow builds and checks the repository website source and uploads
the verified snapshot. Its standard source build uses the repository's 0.14.0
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
