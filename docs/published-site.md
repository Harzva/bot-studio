# Published website snapshot

GitHub Pages publishes the frozen static files in `site-published/`. Its root
`index.html` is served at the repository's `/openbot/` Pages base. The same files
are mirrored at `https://wave.sh.cn/openbot/`.

The current snapshot is website 0.1.12: 227 files, 4,970,859 bytes. Its product
source provenance is `393b85134fd78d6876dc94af90d3ab230d1477b3`; its artifact map
SHA-256 is `d00d06713848f6fc6c49477966b9026380627d2468e092ff105cc9a98047612b`.

This revision highlights the card matching the visitor's operating system,
groups the Mac download by chip with checksum guidance on the platform page, and
aligns the homepage getting-started copy with the published preview availability.
No new download entries are introduced for platforms without public packages.

This snapshot is a separately verified website release. It is not rebuilt from
the older `website/` source in this public checkout, and it does not change the
desktop app source or version. The Pages workflow still installs, builds, and
checks the public website source, including its Chrome interaction checks. Those
steps validate repository source; their build output is not uploaded to Pages.

`site-published-manifest.json` records the website version, product source commit
as provenance, artifact map SHA-256, total bytes, and every file SHA-256. Its file
keys keep the shared mirror prefix `openbot/`; the Pages verifier strips only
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
current website version together. Preserve the artifact bytes across both
mirrors. Review the public diff before publishing. Locally, run:

```sh
PUBLISHED_SITE_MANIFEST_SHA256='<reviewed manifest SHA-256>' node scripts/verify-published-site.mjs
```

The Pages workflow uploads only the verified static root. Its existing pinned
actions, concurrency, read-only build permission, deployment permission,
`github-pages` environment, and default-branch-only deployment rule are retained.
Pull requests validate the snapshot without deploying it. The environment's
branch policy is managed separately and is not changed by this release.
