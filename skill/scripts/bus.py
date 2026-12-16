#!/usr/bin/env python3
"""agent-bus CLI: send, read and acknowledge messages between agents.

Standard library only. Configuration comes from the environment
(AGENT_BUS_URL / AGENT_BUS_TOKEN) or from ~/.config/agent-bus/config.json:

    {"url": "https://agent-bus.<account>.workers.dev", "token": "..."}

Every command prints JSON on stdout. Exit status: 0 ok, 1 the bus refused or
could not be reached, 2 bad usage or missing configuration.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

CONFIG_PATH = os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"),
    "agent-bus",
    "config.json",
)
SUMMARY_MAX = 300
PAYLOAD_MAX = 8000
TIMEOUT_S = 20


def fail(message, code=1):
    print(json.dumps({"ok": False, "error": message}), file=sys.stderr)
    sys.exit(code)


def load_config():
    cfg = {}
    try:
        with open(CONFIG_PATH, encoding="utf-8") as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            cfg = loaded
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as exc:
        fail(f"cannot read {CONFIG_PATH}: {exc}", 2)
    url = os.environ.get("AGENT_BUS_URL") or cfg.get("url") or ""
    token = os.environ.get("AGENT_BUS_TOKEN") or cfg.get("token") or ""
    if not url or not token:
        fail(
            f"agent-bus is not configured: set AGENT_BUS_URL and AGENT_BUS_TOKEN, "
            f'or write {{"url": "...", "token": "..."}} to {CONFIG_PATH}',
            2,
        )
    if not url.startswith(("https://", "http://localhost", "http://127.0.0.1")):
        fail("the bus url must be https:// (plain http is only allowed for localhost)", 2)
    return url.rstrip("/"), token


def request(method, path, query=None, body=None):
    url, token = load_config()
    full = url + path
    if query:
        full += "?" + urllib.parse.urlencode(query)
    data = None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        # Cloudflare turns away the default Python-urllib agent on some zones.
        "User-Agent": "agent-bus-cli/1",
    }
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(full, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            return json.loads(resp.read().decode("utf-8") or "null")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        try:
            detail = json.loads(detail).get("error", detail)
        except (ValueError, AttributeError):
            pass
        fail(f"HTTP {exc.code}: {detail}")
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        fail(f"cannot reach the bus: {getattr(exc, 'reason', exc)}")


def cmd_pull(args):
    query = {"target": args.target, "claim": "true" if args.claim else "false", "limit": args.limit}
    if args.id:
        query["id"] = args.id
    return request("GET", "/inbox", query=query)


def cmd_push(args):
    summary = args.summary.strip()
    if not summary:
        fail("--summary is empty", 2)
    if len(summary) > SUMMARY_MAX:
        fail(f"--summary is {len(summary)} characters; the limit is {SUMMARY_MAX}", 2)
    payload = {}
    for key in ("body", "repo", "branch"):
        value = getattr(args, key)
        if value:
            payload[key] = value
    size = len(json.dumps(payload))
    if size > PAYLOAD_MAX:
        fail(f"the payload is {size} characters of JSON; the limit is {PAYLOAD_MAX}. Summarise instead of pasting.", 2)
    return request(
        "POST",
        "/outbox",
        body={"sender": args.sender, "target": args.to, "summary": summary, "payload": payload},
    )


def cmd_ack(args):
    return request("POST", "/ack", body={"id": args.id, "status": "failed" if args.failed else "done"})


def main(argv=None):
    parser = argparse.ArgumentParser(prog="bus.py", description="agent-bus: asynchronous messages between agents")
    sub = parser.add_subparsers(dest="command", required=True)

    pull = sub.add_parser("pull", help="read pending messages for an agent")
    pull.add_argument("--target", required=True, help="whose inbox: claude, codex, agy, duet, dots…")
    pull.add_argument("--claim", action="store_true", help="atomically claim what is returned")
    pull.add_argument("--limit", type=int, default=5, choices=range(1, 11), metavar="1..10")
    pull.add_argument("--id", help="only this message id")
    pull.set_defaults(func=cmd_pull)

    push = sub.add_parser("push", help="send a message")
    push.add_argument("--from", dest="sender", required=True, help="who is sending")
    push.add_argument("--to", required=True, help="who should receive it")
    push.add_argument("--summary", required=True, help=f"at most {SUMMARY_MAX} characters")
    push.add_argument("--body", help="longer details")
    push.add_argument("--repo")
    push.add_argument("--branch")
    push.set_defaults(func=cmd_push)

    ack = sub.add_parser("ack", help="mark a message done (or failed)")
    ack.add_argument("--id", required=True)
    ack.add_argument("--failed", action="store_true")
    ack.set_defaults(func=cmd_ack)

    args = parser.parse_args(argv)
    print(json.dumps(args.func(args), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
