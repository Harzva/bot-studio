# Published website snapshot

GitHub Pages publishes the frozen static files in `site-published/`. Its root
`index.html` is served at the repository's `/openbot/` Pages base. The same files
are mirrored at `https://wave.sh.cn/openbot/`.

The current frozen snapshot is website 0.1.19 with 643 files and 48,733,306
bytes. Its product source provenance is `39a51c8cf12a749090439b3a47dab2f883c38292`.
The artifact map SHA-256 is
`626e88e1b7ba38f16c4e6b7de0e3c01125952055e5577bbe674db5073902a431`.
It contains the BotEngine Runtime pages, the five-platform development archive,
and a synthetic desktop preview built from the 1.0.33 renderer.

This snapshot is a separately verified website release. It is not rebuilt from
the older `website/` source in this public checkout, and it does not change the
desktop app source or version. The Pages workflow still installs, builds, and
checks the public website source, including its Chrome interaction checks. Those
steps validate repository source; their build output is not uploaded to Pages.

The 0.1.20 website source adds the usage guide, architecture report and
developer publishing guide. Its standard source build generates a test preview
from the repository's 0.14.0 renderer. For the 0.1.20 release candidate, verify
the frozen manifest first and carry forward its byte-identical `experience/`
directory so the site retains the 1.0.33 demo. In an isolated website build copy,
put the verified demo at `website/public/experience/`. Run VitePress build
directly to use that demo, then verify the artifact and browser interactions at
the `/openbot/` base.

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
