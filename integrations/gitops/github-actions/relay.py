"""GitHub event metadata relay. Standard library only; never execute event text."""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_REPOS = frozenset({"otisli925-dotcom/wedding-template-studio", "Harzva/wenlv-ningxia-miniprogram"})
WORKFLOW_NAME = "GitOps event relay"
IGNORED_WORKFLOWS = frozenset({WORKFLOW_NAME, "Wedding updates to Feishu"})
ACTIONS = {
    "pull_request_target": {"opened", "edited", "synchronize", "reopened", "ready_for_review", "converted_to_draft", "closed"},
    "pull_request_review": {"submitted", "edited", "dismissed"},
    "issue_comment": {"created", "edited"},
    "pull_request_review_comment": {"created", "edited"},
    "workflow_run": {"completed"},
    "release": {"published"},
}

class RelayError(Exception):
    pass


def text(value, limit=240):
    """Bound text, remove controls and known credential values even from hostile titles."""
    value = value if isinstance(value, str) else ""
    for secret in (os.getenv(name, "") for name in ("GITOPS_WEBHOOK_URL", "GITOPS_WEBHOOK_TOKEN", "OPENBOT_GITOPS_WEBHOOK_URL", "OPENBOT_GITOPS_WEBHOOK_TOKEN")):
        if secret:
            value = value.replace(secret, "[redacted]")
    return " ".join("".join(c for c in value if c >= " " and c != "\x7f").split())[:limit]


def obj(value):
    return value if isinstance(value, dict) else {}


def number(value):
    return value if type(value) is int and 0 < value < 10**18 else None


def sha(value):
    return value if isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{40,64}", value) else ""


def build_payload(event, event_name, repo, run_id):
    if repo not in ALLOWED_REPOS or obj(event.get("repository")).get("full_name") != repo:
        raise RelayError("Repository is not approved or event repository does not match")
    if not re.fullmatch(r"[0-9]+", run_id):
        raise RelayError("Invalid workflow run identifier")
    action = event.get("action", "")
    if event_name not in {"push", "workflow_dispatch"} and action not in ACTIONS.get(event_name, set()):
        raise RelayError("Unsupported event or action")
    base = "https://github.com/" + repo
    summary = {}
    if event_name in {"pull_request_target", "pull_request_review", "pull_request_review_comment", "issue_comment"}:
        pr = obj(event.get("issue")) if event_name == "issue_comment" else obj(event.get("pull_request"))
        if event_name == "issue_comment" and not pr.get("pull_request"):
            return None
        n = number(pr.get("number")) or number(event.get("number"))
        if not n:
            raise RelayError("Missing pull request number")
        summary = {"number": n, "title": text(pr.get("title")), "url": f"{base}/pull/{n}"}
        if event_name == "pull_request_target":
            summary.update(state=text(pr.get("state"), 30), draft=pr.get("draft") is True,
                           merged=pr.get("merged") is True,
                           head_ref=text(obj(pr.get("head")).get("ref"), 160),
                           base_ref=text(obj(pr.get("base")).get("ref"), 160),
                           head_sha=sha(obj(pr.get("head")).get("sha")))
        else:
            item = obj(event.get("review" if event_name == "pull_request_review" else "comment"))
            summary["review_state"] = text(item.get("state"), 40)
            item_id = number(item.get("id"))
            if item_id:
                fragment = "pullrequestreview" if event_name == "pull_request_review" else ("issuecomment" if event_name == "issue_comment" else "discussion_r")
                separator = "" if fragment == "discussion_r" else "-"
                summary["comment_url"] = f"{base}/pull/{n}#{fragment}{separator}{item_id}"
    elif event_name == "push":
        ref = event.get("ref", "")
        if not isinstance(ref, str) or not ref.startswith(("refs/heads/", "refs/tags/")):
            raise RelayError("Invalid push ref")
        commit = sha(event.get("after"))
        summary = {"ref": text(ref, 200), "deleted": event.get("deleted") is True,
                   "forced": event.get("forced") is True, "after": commit}
        summary["url"] = f"{base}/commit/{commit}" if commit and set(commit) != {"0"} else base
        summary["commit_title"] = text(obj(event.get("head_commit")).get("message"))
    elif event_name == "workflow_run":
        run = obj(event.get("workflow_run"))
        name = run.get("name", "")
        path = run.get("path", "")
        if name in IGNORED_WORKFLOWS or (isinstance(path, str) and path.split("@", 1)[0] in {
            ".github/workflows/gitops-event-relay.yml", ".github/workflows/wedding-feishu-notify.yml"
        }):
            return None
        n = number(run.get("id"))
        if not n:
            raise RelayError("Missing source workflow run identifier")
        summary = {"name": text(name), "status": text(run.get("status"), 40),
                   "conclusion": text(run.get("conclusion"), 40), "head_ref": text(run.get("head_branch"), 160),
                   "head_sha": sha(run.get("head_sha")), "url": f"{base}/actions/runs/{n}"}
    elif event_name == "release":
        release = obj(event.get("release"))
        tag = text(release.get("tag_name"), 160)
        summary = {"name": text(release.get("name")), "tag": tag,
                   "prerelease": release.get("prerelease") is True,
                   "url": base + "/releases/tag/" + urllib.parse.quote(tag, safe="")}
    elif event_name == "workflow_dispatch":
        summary = {"message": "Authenticated relay connectivity test; receiver acceptance does not prove Feishu delivery.", "url": base}
    actor = text(obj(event.get("sender")).get("login"), 80)
    title = summary.get("title") or summary.get("commit_title") or summary.get("name") or summary.get("message") or event_name
    if event_name == "workflow_run":
        title = text(title + " — " + summary["status"] + "/" + summary["conclusion"])
    if event_name == "pull_request_target" and action == "closed" and summary.get("merged"):
        title = text(title, 225) + " [merged]"
    if event_name == "pull_request_review" and summary.get("review_state"):
        title = text(title, 180) + " [" + summary["review_state"] + "]"
    payload = {"event": "pull_request" if event_name == "pull_request_target" else event_name, "repository": repo, "action": text(action, 40) or None,
               "actor": actor, "title": text(title), "url": summary["url"],
               "delivery_id": f"actions:{repo}:{run_id}"}
    if "number" in summary:
        payload["pr_number"] = summary["number"]
    ref = summary.get("ref") or summary.get("head_ref") or summary.get("tag")
    if ref:
        payload["ref"] = ref
    commit = summary.get("after") or summary.get("head_sha")
    if commit:
        payload["sha"] = commit
    return payload


def receiver_config(env):
    provider = env.get("GITOPS_PROVIDER", "grok").strip() or "grok"
    if provider not in {"grok", "openbot"}:
        raise RelayError("Receiver configuration failed: unknown_provider")
    if provider == "openbot":
        raw_url = env.get("OPENBOT_GITOPS_WEBHOOK_URL", "")
        raw_token = env.get("OPENBOT_GITOPS_WEBHOOK_TOKEN", "")
        raw_host = "wave.sh.cn"
    else:
        raw_url, raw_token, raw_host = (env.get(k, "") for k in ("GITOPS_WEBHOOK_URL", "GITOPS_WEBHOOK_TOKEN", "GITOPS_WEBHOOK_HOST"))
    url, token, host = (value.strip() for value in (raw_url, raw_token, raw_host))
    problems = []
    for value, code in ((url, "missing_url"), (token, "missing_token"), (host, "missing_approved_host")):
        if not value:
            problems.append(code)
    if problems:
        raise RelayError("Receiver configuration failed: " + ", ".join(problems))
    if any(c in raw_token for c in "\r\n"):
        problems.append("token_newline_disallowed")
    if any(ord(c) < 32 or ord(c) == 127 for c in raw_url):
        problems.append("url_control_character_disallowed")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host):
        problems.append("approved_hostname_format_invalid")
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        raise RelayError("Receiver configuration failed: url_parse_invalid") from None
    if parsed.scheme != "https":
        problems.append("https_scheme_required")
    if parsed.hostname != host:
        problems.append("approved_hostname_mismatch")
    try:
        if parsed.port not in (None, 443):
            problems.append("port_disallowed")
    except ValueError:
        problems.append("port_invalid")
    if parsed.username is not None or parsed.password is not None:
        problems.append("userinfo_disallowed")
    if parsed.query or parsed.fragment:
        problems.append("query_or_fragment_disallowed")
    path_allowed = parsed.path == "/openbot-gitops/relay" if provider == "openbot" else re.fullmatch(r"/automations/webhook/[A-Za-z0-9_-]+", parsed.path)
    if not path_allowed:
        problems.append("path_form_disallowed")
    if problems:
        # Codes are fixed strings only: never echo URL, hostname, route ID or key.
        raise RelayError("Receiver configuration failed: " + ", ".join(problems))
    return url, token


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def deliver(payload, env, opener=None):
    url, token = receiver_config(env)
    req = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), method="POST", headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + token,
        "X-GitHub-Event": payload["event"], "X-GitHub-Delivery": payload["delivery_id"],
        "User-Agent": "gitops-event-relay/1"})
    opener = opener or urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(req, timeout=30) as response:
            status = response.status
            response.read(4097)  # bounded; response content is deliberately never logged
            if not 200 <= status < 300:
                raise RelayError("Receiver returned a non-success status")
    except urllib.error.HTTPError as error:
        raise RelayError(f"Receiver HTTP status {error.code}; response and endpoint redacted; no retry attempted") from None
    except (OSError, urllib.error.URLError, TimeoutError):
        raise RelayError("Receiver network/TLS error; endpoint redacted; delivery may be ambiguous; no retry attempted") from None
    print("Receiver accepted relay (HTTP 2xx). Feishu delivery is not verified.")


def main():
    try:
        with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as source:
            event = json.load(source)
        payload = build_payload(event, os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_RUN_ID"])
        if payload is None:
            print("Event excluded by relay filter.")
            return 0
        deliver(payload, os.environ)
        return 0
    except RelayError as error:
        print("Relay failed: " + str(error), file=sys.stderr)
    except Exception:
        print("Relay failed: invalid event data or unexpected processing error; details redacted", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
