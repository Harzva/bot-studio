# OpenBot contributor instructions

- Keep the current native Mac UI and the existing Bot identities, permissions and task records. Do not replace the renderer with a different branch's older interface.
- Start from the latest public main and check Git HEAD and work in progress. Other contributors may be editing related files; preserve their changes and claim a bounded responsibility.
- Use a separate OPENBOT_USERDATA directory outside the repository for development and tests. Do not use personal conversations, credentials, production nodes or paid accounts as implicit fixtures.
- Run npm run check:ui-baseline before a UI build. UI resource changes require real interaction and visual review before updating the approved hashes. The guard is not a substitute for that review.
- Keep daily conversation simple; low-frequency configuration belongs in advanced settings. Approval, cancellation and manual takeover remain available.
- Record actual test scope, failures and limits. Source, packaged application, installed application and self-hosted node are separately verified.
- Update the existing installed application location after a normal exit and private full-directory backup; do not create version-named parallel daily installations or share a live data directory between builds.
- Android/Hub previews and external channels have their own configuration and validation. Do not merge unreviewed parallel work or claim unavailable account and device integration.

See CONTRIBUTING.md, SECURITY.md and SOURCE.md.
