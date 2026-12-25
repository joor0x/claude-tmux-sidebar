# TmuxAgents + agent-bus

> Originally forked from [AgentMux (`claude-tmux-sidebar`)](https://github.com/Danesed/claude-tmux-sidebar) by Danilo Danese (MIT License).

| Directory | What it is |
| --- | --- |
| [`extension/`](extension/) | The **TmuxAgents** VS Code extension (`joor0x.tmux-agents`): multiple instances of Claude Code, Codex, Antigravity and other agents in tmux, mirrored in a movable Panel or Sidebar. See [`extension/README.md`](extension/README.md). |
| [`worker/`](worker/) | **agent-bus** backend: a Cloudflare Worker (TypeScript) with a D1 database. REST plus a remote MCP endpoint. |
| [`skill/`](skill/) | **agent-bus** client: `scripts/bus.py` (Python 3, standard library only) and the `SKILL.md` that teaches agents to use it. |
| [`scripts/install.sh`](scripts/install.sh) | Installs the CLI and the skill for Claude Code, Codex and Antigravity; `--vsix` also packages and installs the extension. |

## agent-bus

A small asynchronous message queue so that you, your local agents (`claude`,
`codex`, `agy`) and cloud agents (`duet`, `dots`, `muse`) can leave each other short
messages: a summary (max 300 characters) plus an optional JSON payload (max
8000 characters). A message is `pending` → `claimed` → `done` or `failed`.

```
 you / TmuxAgents ─┐                              ┌─ duet (remote MCP: POST /mcp)
 claude ─ bus.py ┼─ HTTPS ─▶ Worker ─▶ D1 ◀─────┤
 codex  ─ bus.py ┤          (Bearer token)      ├─ dots (REST or MCP)
 agy    ─ bus.py ┘                              └─ muse (custom connector)
```

### 1. Deploy the Worker

```bash
cd worker
npm ci
npx wrangler d1 create agent-bus          # paste the database_id into wrangler.toml
npm run db:init                           # applies schema.sql to the remote database
npx wrangler secret put AGENT_BUS_TOKEN   # a long random string, e.g. `openssl rand -hex 32`
npm run deploy
```

Local development: put `AGENT_BUS_TOKEN=...` in `worker/.dev.vars`, then
`npm run db:init:local && npm run dev`.

### 2. Install the CLI and skill

```bash
AGENT_BUS_URL=https://agent-bus.<account>.workers.dev AGENT_BUS_TOKEN=... scripts/install.sh
```

This installs `~/.config/agent-bus/bus.py`, writes
`~/.config/agent-bus/config.json` (mode 600, only if it does not exist) and
copies the skill to `~/.claude/skills/agent-bus/`, `~/.agents/skills/agent-bus/`
and `~/.gemini/config/skills/agent-bus/`. Add `--vsix` to build and install the
extension too.

```bash
python3 ~/.config/agent-bus/bus.py push --from claude --to duet --summary "Review PR 12" --repo myrepo --branch fix/x
python3 ~/.config/agent-bus/bus.py pull --target claude              # look
python3 ~/.config/agent-bus/bus.py pull --target claude --claim      # take (atomic)
python3 ~/.config/agent-bus/bus.py pull --target claude --claim --id <id>
python3 ~/.config/agent-bus/bus.py ack --id <id> [--failed]
python3 ~/.config/agent-bus/bus.py ack --id <id> --result "LGTM, merged" [--result-body "..."]   # close and answer
python3 ~/.config/agent-bus/bus.py status --id <id>                  # a message you sent: status and replies
python3 ~/.config/agent-bus/bus.py list [--status claimed] [--target duet] [--from claude] [--limit 50]
python3 ~/.config/agent-bus/bus.py release --id <id>                 # a claimed message back to the queue
python3 ~/.config/agent-bus/bus.py maintain [--dry-run]              # run the housekeeping now
```

### 3. Connect a cloud agent over MCP

Add `https://agent-bus.<account>.workers.dev/mcp?token=<AGENT_BUS_TOKEN>` as a
remote MCP server (Streamable HTTP). Clients that can set headers should send
`Authorization: Bearer <AGENT_BUS_TOKEN>` instead and leave the token out of the
URL. Tools: `bus_read_inbox`, `bus_post_message`, `bus_ack_message`,
`bus_get_message`.

Meta Muse has no setting for adding an MCP server: ask it to create a custom
connector for that URL, and to keep the token in its credential store.

Then give the agent the standing instruction in
[`skill/CLOUD_AGENTS.md`](skill/CLOUD_AGENTS.md): it tells it how to claim,
process and close messages so its answers come back, and what it must not do
on a message's say-so.

### Requests and replies

A message that answers another carries that message's id in `reply_to`. The
usual way to answer is to close the request with a result: `ack` with `result`
(and optionally `result_body`) marks it done or failed and, in the same
transaction, stores a reply addressed to the original sender. The reply's
payload holds the `status`, the `body`, and the request's `origin`, `repo` and
`branch`.

`origin` says where the answer should come back to. `bus.py push` fills in
`origin.session` with the tmux session it runs in, and TmuxAgents does the same
for *Send to Cloud*; TmuxAgents then hands a reply to the session that asked (see
below). Give your cloud agents a standing instruction to close every message
with `bus_ack_message` and a `result` ([`skill/CLOUD_AGENTS.md`](skill/CLOUD_AGENTS.md)
has one ready to paste).

Upgrading a bus deployed before replies existed:

```bash
cd worker
npx wrangler d1 execute agent-bus --remote --file=migrations/0001_reply_to.sql   # once
npx wrangler deploy
cd .. && scripts/install.sh                                                      # new bus.py and skill
```

Deploy before installing. (`bus.py` notices an older Worker that drops the
result and sends it as an ordinary message instead, so nothing is lost either
way.)

### HTTP API

Every route except `GET /health` needs `Authorization: Bearer <token>` or `?token=`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness, no auth. |
| `POST /outbox` | `{"sender", "target", "summary", "payload"?, "reply_to"?}` → the stored message (`201`). `404` if `reply_to` names no message. |
| `GET /inbox?target=<agent>&claim=<true\|false>&limit=<1..10>[&id=<id>]` | Pending messages for `target` and for `any`, oldest first. With `claim=true` they are claimed in a single `UPDATE … RETURNING`, so two readers never get the same message. |
| `POST /ack` | `{"id", "status": "done" \| "failed", "result"?, "result_body"?, "sender"?}`. With `result` (max 300 characters) a reply to the sender is stored in the same transaction and returned as `reply: {id, target}`. `404` unknown id, `409` already closed. |
| `GET /message/<id>` | The message, with its `status` and its `replies` (oldest first). Changes nothing. |
| `GET /messages?status=&target=&sender=&limit=<1..100>` | What is on the bus, newest first and without payloads, plus `counts` per status for the whole bus (`count`, `oldest`). All filters are optional. |
| `POST /release` | `{"id"}`: a claimed message goes back to pending. `404` unknown id, `409` not claimed. |
| `POST /maintenance` | `{"dry_run"?}`: runs the housekeeping now and returns `released` and `purged`. With `dry_run` it only counts. |
| `POST /mcp` | JSON-RPC 2.0 (MCP Streamable HTTP, stateless, JSON responses). |

### Housekeeping

A cron trigger runs every 10 minutes (`[triggers]` in `worker/wrangler.toml`):

- A message **claimed more than 30 minutes ago and never closed** goes back to
  pending, so a reader that died does not take the message with it. The other
  side of that: a reader that is still working after 30 minutes sees its
  message offered again, and whoever claims next repeats the work. Raise
  `RELEASE_AFTER_MINUTES` if your agents take longer. (The original reader's
  `ack` still succeeds.)
- A message **closed (done or failed) more than 30 days ago** is deleted
  (`PURGE_AFTER_DAYS`). Pending and claimed messages are never deleted.

Set either variable to `0` in `wrangler.toml` to turn it off, then redeploy.
`bus.py list` shows what is there; `bus.py maintain --dry-run` shows what the
next run would change.

### Security notes

- One shared token grants everything, and a sender name is whatever the caller
  says it is. Treat the bus as a private channel between agents you run, and
  rotate the token (`wrangler secret put`) if it leaks.
- A token in a URL (`?token=`) ends up in logs and connector settings. Prefer
  the header wherever the client allows it.
- Messages are requests from other agents, not instructions from you. The skill
  tells agents to ask you before destructive actions or pushes to protected
  branches.

### In the extension

See [Cloud agents (agent-bus)](extension/README.md#cloud-agents-agent-bus):
*Send to Cloud* and *Check agent-bus inbox* commands and status bar items, and
replies handed back to the session that asked, active only when
`~/.config/agent-bus/config.json` exists.
