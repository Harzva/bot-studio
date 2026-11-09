# Shared Zod dependency layout

OpenBot pins Zod `4.4.3` at the package root so the DSH packages that require
that exact version share one installation. Previously, a root `4.6.7`
installation caused npm to install 50 additional `4.4.3` copies below DSH.

The lockfile retains `@openbot/bot-service`'s exact `4.6.7` under that package
and the two legacy `3.25.76` installations required by AG-UI. This is a layout
change, with no forced override of another package's declared version range.
The unique set of dependency versions and integrity values is unchanged.
Consumers with a broad compatible range resolve root `4.4.3`; their behavior
must be checked when updating this pin.

The resulting production closure has four Zod installations instead of 53.
The removed 49 copies account for 35,182 files and approximately 223 MB of
logical file content. Actual App allocation is measured separately because
filesystem block allocation and archive metadata also contribute to its size.

Keep `cloud-resources/npm-package.json` and `cloud-resources/npm-lock.json`
synchronized with `node scripts/sync-cloud-resources.js`. Regenerate the lock
through npm when updating dependencies; do not delete nested package folders
from a signed App or use broad dependency overrides solely to reduce size.

Regression coverage includes MCP tool JSON schema generation, rejection of
empty/mistyped/out-of-range inputs before dispatch, valid calls after rejection,
and the real DSH runtime's tool loop and plugin parameter handling. The
independent compatibility probe also exercises DSH's MCP v2 client against a
local Bot Service, including malformed response rejection, in both layouts.

This optimization was developed from the installed native UI source at
`dde1191a04e8b29e811d22d41a4c076b5cda9b3b`. It does not include parallel
Cordis/native-session implementation changes and is not a formal installation.
Detailed measurements and candidate validation live alongside the isolated
checkout in `../evidence/`; the delivery report distinguishes source checks,
packaged runtime checks and formal installation.

Other repeated content remains outside this change: about 6.35 MB from
duplicate exact-version npm packages, and about 85 MB from desktop helper
binaries mirrored into cloud deployment resources. The latter are referenced
by the cloud packaging contract and need a separate resource-layout change
and deployment validation. They were not removed from this candidate.
