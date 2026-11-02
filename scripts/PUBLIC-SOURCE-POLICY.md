# Public source export policy

`export-public-source.mjs` creates a new snapshot from tracked files in a Git worktree. It does not publish anything or import private commit history.

## Selection

The explicit file and directory allowlists in the script define the snapshot:

- Desktop and Node runtime inputs, the complete desktop-runtime sidecar directory, bundled runtime archives, deployment helpers, tests and build scripts.
- The two project READMEs, contribution and security guides, license notices, per-logo source references and changelog.
- The developer website and its Pages workflow.
- Only the root product guides directly needed by the project entry points, including browser tools, cloud desktop, chat navigation, language and drafts. The desktop sidecar protocol is explicitly included; private verification JSON remains excluded.
- The 19 explicitly listed integration files: MCP/client/channel adapters, their dependency lock and notices, and the frozen experimental Android shell and web assets. Independent Hub worktrees, integration builds and credentials are not imported.
- The credential-free supervisor role template required by the supervisor acceptance tests.
- The existing build icons. New promotional screenshots need explicit review and a named allowlist entry.

Internal worklogs, operational handoffs, verification/deployment receipts, archives, build outputs, private environment/key files and personal acceptance material are not selected. `.env.example` templates remain eligible. The exporter reads only names from `git ls-files --stage` and their selected regular files. It does not enumerate or copy untracked files, dependency folders or private configuration directories. A selected symlink, hardlink, nonregular file, merge-conflicted index, uncommitted tracked change or changing source aborts the export.

## Transformations

Runtime inputs must remain byte-identical. The exporter records and compares desktop and Node source fingerprints and can require a specific Node fingerprint. A separate desktopRuntimeInputs manifest records every sidecar code/protocol file; these are not claimed to be covered by the older desktop/node runtime scopes. A separate integration manifest records each selected input's source and exported hashes without changing those established runtime scopes. Integration executable code, assets and dependency inputs remain byte-identical; only its Android guide omits private receipts and documents the experimental scope.

The selected root guides and source READMEs omit internal receipt links and operational paragraphs. Empty changelog version sections left by that omission are removed; historical sections with content remain. Bundled runtime terminology is normalized for the public source license. Tests containing an actual developer-specific installation path use the current user's canonical location; dedicated VM acceptance inputs become explicit environment variables. Synthetic private-path fixtures remain unchanged. No permission check, assertion, browser action or model policy is removed.

Local Markdown links are checked against the exported file set. Website routes are checked by the website's own artifact checks. Credential-pattern checks report file, line and category only, never matched values. Binary archives are not presented as plaintext-secret-scanned; dependency provenance and licensing are separate release checks.

## Prepare a candidate

```sh
node scripts/export-public-source.mjs \
  --source /path/to/development-worktree \
  --out /path/to/new-snapshot \
  --expect-node-sha256 EXPECTED_SHA256
```

The output must not exist and must be outside the source tree. The manifest is review evidence, not a runtime file. Apply the accepted snapshot to a separate public worktree based on the latest public default branch. Synchronize only the managed paths; preserve the public repository's `AGENTS.md`, runtime CI workflow and unrelated public-only files. Update source provenance, run applicable checks in the public candidate, and inspect the final diff before committing.

Exporting is not release authorization. The script never modifies a remote, creates a tag, uploads a release, changes repository visibility or deploys a website. Published commits, tags and release assets retain their history.
