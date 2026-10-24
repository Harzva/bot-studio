# GitHub Actions provider switch

Standalone, event-driven relay for `otisli925-dotcom/wedding-template-studio` and `Harzva/wenlv-ningxia-miniprogram`. Copy `gitops-event-relay.yml` to each repository's `.github/workflows/gitops-event-relay.yml`; keep the existing Wedding notifier file separate.

The workflow uses no polling, checkout, external action, GitHub API call, model, or GitHub write permission. It sends only bounded flat metadata and canonical GitHub links. PR/comment bodies and raw events are omitted. Receiver instructions and the Feishu destination are configured outside the event payload.

## Provider selection

Repository variable `GITOPS_PROVIDER` selects exactly one provider:

| Value | Secrets | Approved endpoint |
| --- | --- | --- |
| Empty or `grok` (default) | Existing `GITOPS_WEBHOOK_URL`, `GITOPS_WEBHOOK_TOKEN` | HTTPS `/automations/webhook/<id>` on exact hostname in existing `GITOPS_WEBHOOK_HOST` variable |
| `openbot` | New `OPENBOT_GITOPS_WEBHOOK_URL`, `OPENBOT_GITOPS_WEBHOOK_TOKEN` | Exactly `https://wave.sh.cn/openbot-gitops/relay` (443 also accepted) |

The script selects credentials in Python from separately named environment variables. There is no `condition && OpenBotSecret || GrokSecret` expression: **missing OpenBot secrets fail the job and never fall back to Grok**. Unknown provider values fail closed and are never printed. URL validation rejects other hosts, paths, schemes, query strings, fragments, userinfo, non-443 ports, and control characters.

Prepare and verify the OpenBot receiver and its fixed Feishu group configuration, set its two new repository secrets, then change only `GITOPS_PROVIDER` to `openbot`. Keep the existing Grok secrets and hostname variable. Rollback changes only `GITOPS_PROVIDER` to `grok` (or removes/empties it); no secret needs to be overwritten or deleted.

## Validation and receipts

```sh
python3 integrations/gitops/github-actions/generate_workflow.py
python3 -m unittest discover -s integrations/gitops/github-actions -v
```

Edit `relay.py` and regenerate; tests verify that the exact inline source matches the tested source. Local tests use fake HTTP openers and make no receiver or Feishu requests.

A manual **GitOps event relay** run checks the selected authenticated route. A green run / HTTP 2xx proves receiver/provider acceptance only; actual appearance in the named Feishu group must be checked separately. Errors contain fixed diagnostic codes and never print endpoints, keys, response bodies or event data.

`X-GitHub-Delivery` and JSON `delivery_id` are stable `actions:<repository>:<run_id>` values, excluding rerun attempts. There are no redirects or automatic retries. The OpenBot receiver delegates restart-safe deduplication to its durable sender. After a network/timeout failure, inspect the receiver's existing receipt before manually rerunning an ambiguous delivery.

The event filters preserve push branches/tags, PR lifecycle/reviews/comments, completed workflows, published releases and manual dispatch; workflow self/notifier completions and non-PR issue comments are excluded. GitHub default-branch, fork-secret and workflow-approval restrictions still apply. Local safety tests do not claim complete fork-event coverage or production delivery.

These files are prepared source artifacts. Creating or testing them does not change remote workflows, repository variables/secrets, the running app, or production services.
