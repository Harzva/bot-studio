# Executor model discovery

The executor switcher reads the current Bot's configured API connection when an
API executor is selected, then displays the returned models as a select control.
The source is the connection's `GET /models` response. This is a catalog read,
not a paid inference probe or a guarantee of future quota/availability.

The host accepts only Bot ID, executor ID and expected binding revision. It
resolves credentials itself and rechecks the Bot, binding, settings and effective
connection after the read. It does not persist a model change. Only the user's
explicit Switch action invokes the existing executor binding service.

Loading, empty and failed catalogs cannot submit a switch. Refresh retries the
read. A saved ID absent from the catalog is shown as unavailable; the user must
choose a listed model. Responses from a prior Bot, binding or connection cannot
replace the current choices. API credentials and URLs are not returned to the
renderer; redirects are refused and catalog body/row/model/name limits apply.

Native ACP and Codex account flows retain their own discovery and authorization
contracts. This change does not initialize ACP, sign into an account, or grant
subscription consent. Native CLIs without catalog discovery retain their
existing configuration behavior.

Verification uses actual loopback HTTP with the production transport and host
resolver, plus the production renderer in headless Chromium with a synthetic
bridge. No live API key or paid model call is needed. Electron networking,
provider entitlements and normal packaged App startup/quit/reopen require
separate native acceptance; these checks do not replace it.
