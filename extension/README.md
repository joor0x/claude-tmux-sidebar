# AgentMux

**Seven agents. One terminal flow. Plus any tmux you already have.**

Run **Claude Code**, **OpenAI Codex CLI**, **OpenCode**, **Hermes** (Nous
Research), **pi** (Earendil), **Google Antigravity** (`agy`) and **Devin**
(Cognition `devin`) in persistent tmux sessions, switch between them
instantly, and hand work from one agent to another from a single VS Code view.

![AgentMux in action: the Claude tab mirrored in the side bar with live state and telemetry footer](media/agentmux.0.10.0.png)

The extension is deliberately workspace-scoped:

- each CLI uses its own workspace-scoped tmux prefix (`tmux_claude_<folder>`,
  `tmux_codex_<folder>`, `tmux_opencode_<folder>`, `tmux_hermes_<folder>`,
  `tmux_pi_<folder>`, `tmux_agy_<folder>`, `tmux_devin_<folder>`);
- you can launch **multiple simultaneous instances** of the same CLI (for
  example 3 Claude sessions and 2 Codex sessions): slot 1 keeps the classic
  `<prefix><folder>` name for full backward compatibility, and additional
  instances receive unique `<prefix><folder>__<n>` names (`__2`, `__3`, …);
- every existing session is accepted only when its tmux `session_path` matches
  the current VS Code / VSCodium workspace root;
- projects with the same folder name receive a stable path hash when needed,
  so one project can never attach to another project's tmux session.

The single exception is **free mode**, below: a tab you point at a tmux session
by name. You named it, so it is shown wherever it lives — and in exchange
AgentMux never creates, restarts, resumes over or cleans up that session.

Every agent survives VS Code restarts, Remote-SSH drops and local disconnects.

## What the view does

It mirrors the selected tmux pane instead of opening another VS Code terminal:

- a persistent tmux **control-mode client** drives everything by default: no
  fork/exec per refresh, and tmux *pushes* an output notification the moment the
  active pane changes (a `pipe-pane` tap and classic polling are automatic
  fallbacks — `claudeTmux.transport`);
- each refresh fuses the frame and its cursor/size metadata into one atomic
  call, and small changes travel to the view as **per-line deltas**;
- the refresh loop is adaptive: hot while you type or output streams, slow when
  the pane is static, watchdog-only when push notifications are live;
- one ordered input pump merges pending keystrokes under backpressure, while
  bracketed paste preserves large UTF-8 input; a precomputed byte table eliminates
  per-keystroke allocation overhead;
- hardware-accelerated GPU cursor placement (`translate3d`) and sub-pixel font
  smoothing (`-webkit-font-smoothing`) keep typing jitter-free and text razor-sharp;
- native editor selection styling (`::selection`), tactile file path hover feedback,
  glassmorphism popup overlays, and slim themed scrollbars fit natively into VS Code;
- a tab appears only while that workspace's matching tmux session exists, and
  only for agents whose CLI is installed; tabs carry live state dots with zero-cost
  GPU compositor animations;
- the `＋` menu launches or resumes **N simultaneous instances** of any
  configured CLI (past conversations are listed per workspace for Claude, Codex,
  OpenCode, Hermes, pi and Devin, and resuming from `＋` opens in a fresh tab
  without replacing running instances);
- each tab carries its agent's colour on the underline it already had, and swaps
  its label for a two-glyph mark once the side bar is too narrow to show one;
- `Shift+Enter` breaks the line instead of submitting (each agent's encoding was
  measured in a live pane; no `~/.tmux.conf` change is needed);
- `Cmd/Ctrl+click` a `path/file.js:42` in agent output to open it in the editor;
- `Ctrl/Cmd+V` pastes clipboard images directly into the active agent (saved to
  the gitignored `.claude/agentmux/` directory on the tmux host — works over
  Remote-SSH too — and bracketed-pasted as a path), and dragging images/files
  from the OS or File Explorer drops their paths straight into the prompt;
- `Alt+Up` recalls previously submitted prompts (reconstructed locally from
  your keystrokes, never from agent output);
- mouse wheel, scrollbar and `Shift+PageUp` / `Shift+PageDown` navigate history;
  large history captures render virtualized, so scrolling up never hitches;
- new output follows automatically only while you are at the bottom;
- switching tabs recycles row elements in place, painting warm cached frames
  instantly with zero DOM recreation stutter.

## Requirements

Install these on the machine where the extension runs. Under Remote-SSH that is
normally the remote host.

```bash
tmux -V
claude --version
codex --version
opencode --version
hermes --version
pi --version
agy --version
devin --version
```

- tmux 2.9 or newer;
- at least one agent CLI on `PATH` — Claude Code, OpenAI Codex, OpenCode,
  Hermes (Nous Research), pi (Earendil), Google Antigravity (`agy`) or Cognition
  Devin (`devin`) — for its tab.

You may use any tab when only one agent CLI is installed. A **free mode** tab
needs no CLI at all: it mirrors a tmux session you already have. Hermes and pi
are hidden by default: add them to `claudeTmux.enabledAgents` to show their tabs.

## Build and install

From `extension/` in this repository:

```bash
cd extension
npm ci
npm run check
npm run package
```

Install the generated `claude-tmux-sidebar-0.16.6.vsix` from a shell:

```bash
# VS Code
code --install-extension claude-tmux-sidebar-0.16.6.vsix --force

# VSCodium
codium --install-extension claude-tmux-sidebar-0.16.6.vsix --force
```

Alternatively use the UI in VS Code or VSCodium: **Extensions → … → Install from
VSIX…**, select `claude-tmux-sidebar-0.16.6.vsix`, then run **Developer: Reload
Window**.

For Remote-SSH, install the VSIX in the remote extension host from the connected
window. `tmux` and the CLI of every agent you enable must be available on that
same remote host.

The **AgentMux** tab appears by default in the bottom **Panel** alongside
**Terminal**. Run **AgentMux: Move AgentMux…** from the Command Palette or choose
**Move AgentMux…** in the view's `…` menu. Select **New Side Bar Entry** for the
original side bar layout or **New Panel Entry** to move back. VS Code / VSCodium
remembers the layout.

## Daily workflow

1. Open a project folder in VS Code or VSCodium.
2. Open **AgentMux**. If no agent is running, choose one from the central
   launcher. Use `＋` later to launch additional agents — or multiple simultaneous
   instances of the same CLI (e.g. `Claude 1`, `Claude 2`, `Codex 1`, `Codex 2`,
   backed by unique `<prefix><folder>__<n>` tmux sessions).
3. Start or resume:
   - each agent lists its own past conversations for this folder, when its CLI
     exposes them (Claude, Codex, OpenCode, Hermes, pi, Devin);
   - double-click a tab (or run **AgentMux: Rename active agent instance…**) to
     set a custom label persisted in tmux (`@agentmux_label`), and click `×` on a
     tab to kill only that instance.
4. Click the mirror and type. Switch visible tabs whenever you want; every tmux
   session continues running independently.
5. Scroll with the wheel or scrollbar. Use `Shift+PageUp/PageDown` from the
   keyboard. Plain `PageUp/PageDown` are still forwarded to the agent TUI.

The toolbar actions always target the selected tab:

| Action | Result |
|---|---|
| Resume / switch | Resume the selected agent's past conversation(s) for this folder. |
| Restart | Replace only the selected workspace tmux and relaunch its agent cleanly. |
| Hand off | Open the editable Pair Mode handoff to another agent. |
| Kill | Kill only the selected agent's workspace session. |
| Manage | List this workspace's agent tmux sessions. |

## Multiple instances of the same CLI

You are no longer limited to one tab per CLI:

- **Launch N instances**: click `＋` in the tab bar (or run **AgentMux: Start a
  new agent instance…**) to spawn additional tabs for any built-in or custom
  launch-mode CLI (`Claude 1`, `Claude 2`, `Codex 1`, `Codex 2`, …). The `＋`
  menu stays available even while instances are running and displays the active
  instance count next to each CLI.
- **Collision-free tmux sessions**: each instance owns a distinct tmux session
  (`<prefix><folder>` for slot 1, `<prefix><folder>__2`, `<prefix><folder>__3`,
  … for extra slots, path-hashed automatically if another workspace already uses
  the name) and stamps `@agentmux_agent_type`, `@agentmux_instance` and
  `@agentmux_label` on its session.
- **Automatic discovery on startup**: if multiple tmux sessions of the same CLI
  already exist for the open workspace, AgentMux discovers and lists all of them
  automatically when the view opens.
- **Independent lifecycle & editable labels**: hover a tab and click `×` (or use
  **Kill** / **Manage**) to destroy only that instance's tmux session without
  affecting siblings. Double-click any tab (or run **AgentMux: Rename active
  agent instance…**) to give it a custom label persisted in tmux
  (`@agentmux_label`).
- **Works across all features**: Pair Mode handoffs, Arbiter rounds, Git
  worktree isolation (`.agentmux/worktrees/<instanceId>`), per-session
  transcript telemetry, the `agentmux` CLI and MCP tools all address instances
  by their unique ID (`claude`, `claude-2`, `codex-2`, …).

## Agents in a subfolder

An agent does not have to start at the workspace root. In a monorepo, or a
folder that holds several projects, start it where the work is:

- right-click a folder in the **Explorer** → **AgentMux: New Agent in Folder…**;
- or `＋` → **New agent in folder…** (also in the Command Palette), which asks
  for the folder.

The folder must be the workspace root or somewhere inside it. The agent gets
its own tab, named after the folder (`Claude · api`; hover it for the full
relative path), and everything that depends on where an agent runs follows it:

- the tmux session starts in that folder, and so do restarts and resumes of
  that tab;
- past conversations, **Resume** and the transcript telemetry are the
  subfolder's own (the CLIs file conversations by working directory);
- the per-turn git delta and the handoff's git context are read there, so a
  nested repository reports its own changes;
- relative paths printed on its screen open from that folder;
- its handoff and arbiter files use `<subfolder>/.claude/agentmux/`
  (git-ignored), because the agent resolves `.claude/agentmux/…` against its own
  folder. A briefing between agents in different folders says which is which.

The first tab of each CLI stays the workspace root's: a subfolder session is
always an extra instance (`<prefix><folder>__2`, …). It is stamped with the
workspace that started it (`@agentmux_root`), which is how AgentMux recognises
it after a reload — and why a second window opened directly on that subfolder
does not take it over. With `claudeTmux.worktrees` on, the agent starts in the
same subfolder of its own worktree.

## Pasting & dropping images

- **Clipboard image paste (`Ctrl/Cmd+V`)**: paste screenshots or copied images
  (PNG, JPEG, GIF, WebP, BMP, TIFF, SVG — up to 10 MB) straight into the mirror.
  AgentMux writes the image to the gitignored `.claude/agentmux/paste-*.<ext>`
  directory on the tmux host (so it works both locally, under workspace
  sandboxes and over Remote-SSH) and delivers its path via bracketed paste so
  Claude Code, Codex, OpenCode, etc. attach it immediately. Pasted images older
  than 24 hours are cleaned up automatically.
- **Drag and drop**: drag images from your desktop/browser or files from the
  VS Code / VSCodium File Explorer directly onto the mirror to insert their
  host paths into the active prompt.

## Pair Mode

Pair Mode coordinates the agents sequentially and refuses a handoff while
either side is detected as working:

1. Select the agent that currently owns the work and press `⇄`.
2. Add optional details for the other agent. Nothing is sent until you press
   **Create handoff**.
3. If the other agent has no workspace tmux, the extension offers to start it.
4. AgentMux asks the source agent to author a standalone briefing specifically
   for the target: objective, completed work, files, decisions, tests, risks and
   the recommended next action.
5. Fresh Git facts are added separately. Choose **Continue task**, **Review
   only** or **Review & Fix**, then freely edit the complete message.
6. Only **Send handoff** delivers the reviewed message. By default the briefing
   is written to `.claude/agentmux/handoff-<id>.md` and only a short pointer is
   pasted into the target TUI; the target acknowledges by writing
   `.claude/agentmux/ack-<id>` (or printing the marker line if it cannot write
   files). On success it becomes the Pair Mode writer. If the best-effort
   acknowledgement is not observed, AgentMux offers manual acceptance or
   dismissal without ever resending. A delivered handoff even survives a VS Code
   restart (rehydrated from the workspace ledger as manual-accept only).
7. After a **Review only** / **Review & Fix** handoff completes, `↩` asks the
   reviewer to author a structured findings report and hands it back to the
   original author under the same acknowledgement rules.
8. Hand back with `⇄`, release the lock with `◇`, or audit everything in the
   `◷` Timeline.

### Arbiter mode

`⚖` (or **AgentMux: Ask the agents**) sends one question to the selected
running agents in parallel — answers only, no file changes. You can uncheck
agents to exclude them from a round (busy agents are automatically excluded
rather than blocking idle ones) and adjust the response timeout per round or
via `claudeTmux.arbiterTimeoutSeconds` (default `180`, range `15`–`1800`). All
replies are gathered through the `.claude/agentmux` channel and shown side by
side; the answer you pick makes that agent the Pair Mode writer and tells it to
proceed. At least two running agents must be back at their prompt.

The briefing capsule now includes recent commits, capped real diff hunks, your
task file (`claudeTmux.handoffTodoFile`), optional verify-command output
(`claudeTmux.handoffVerifyCommand`, trust-gated) and best-effort conversation
resume pointers, in addition to the Git status/stat facts.

The compact footer shows pane size, session uptime and agent state — plus, when
available, token usage and turn count tailed from the CLI's own local
transcript, the current tool while working, and the last turn's git delta
(`Δ3 +120−14`). It also shows available history, attached tmux clients and
capture lag when that lag is high enough to matter. All of it reuses existing
snapshots and local file reads; nothing new runs on the live refresh path and
nothing leaves your machine.

Agent state is no longer only a heuristic: managed launches install Claude Code
lifecycle hooks, a Codex notify program and an OpenCode state plugin that stamp
`working` / `needs-input` / `done` (and the current tool) into tmux pane
options, which the extension already reads for free. A single consolidated
**status bar item** mirrors the active agent everywhere in VS Code (every
present agent in its tooltip, click to cycle focus), the view badge counts
agents that finished or are waiting, and when a hidden agent asks a numbered
question a notification offers its options as one-click answer buttons
(explicit, identity-pinned, never automatic). Anyone attached to the tmux
session from a real terminal sees the same facts on the tmux status line.

The lock coordinates input sent through this side bar; it cannot stop a turn
that was launched outside the extension or prevent a user/process attached to
the same tmux session elsewhere from editing files.
**Review only** is an instruction to the agent, not an operating-system sandbox.

## Shared `.claude` rules

With `claudeTmux.codexReadClaudeRules` enabled (the default), every Codex start,
resume and restart receives a developer instruction to recursively discover and
read all Markdown files below the workspace `.claude` directory before working.
This includes `.claude/CLAUDE.md` and any other nested `.md` files. The extension
does not copy or modify those rules, so `.claude` remains the single source of
truth for both agents.

The bridge uses Codex's per-launch `developer_instructions`. If
`claudeTmux.codexArgs` already defines that key, the bridge is skipped and the
extension warns once instead of silently replacing the explicit value. An
existing global Codex `developer_instructions` value is replaced for bridged
launches; keep durable project constraints in `.claude`, or disable the bridge
and compose the instruction yourself in `codexArgs`.

Codex is also started in **Full Access** by default. This was chosen for the
requested workflow, but it disables Codex approvals and sandboxing. Turn off
`claudeTmux.codexFullAccess` for repositories you do not fully trust.

## Driving AgentMux from a script

Four commands take arguments and return values, so AgentMux can be driven from a
keybinding, a task or another extension instead of only by hand:

| Command | Arguments | Returns |
|---|---|---|
| `claudeTmux.send` | `{ agent, text, submit }` | `{ ok, agent, reason }` |
| `claudeTmux.capture` | `{ agent, lines, quiet }` | `{ ok, agent, session, text }` |
| `claudeTmux.status` | `{ agent }` (omit for all) | `{ <agent>: { present, status, forMs, tool, title, writer } }` |
| `claudeTmux.waitFor` | `{ agent, status, timeoutMs }` | `{ ok, agent, status, reason }` |

Together they make *send → wait for done → capture* a three-line script. They
obey exactly the rules the side bar does — the workspace check, the Pair Mode
lock, the handoff freeze — and return the reason for a refusal (`not-running`,
`pair-locked`, `transaction-in-progress`) rather than swallowing it.

A keybinding example:

```jsonc
{ "key": "ctrl+alt+t", "command": "claudeTmux.send",
  "args": { "agent": "claude", "text": "run the tests and summarize failures" } }
```

## Agent CLI & MCP Bridge

AgentMux includes an embedded local IPC socket server and exposes a command-line interface and standard Model Context Protocol (MCP) server so that terminal scripts and agents themselves can inspect and drive neighboring agents across tmux panes:

### CLI (`agentmux`)

The bundled `agentmux` binary communicates with the running AgentMux instance:

```bash
# List all active agents and their status
agentmux list

# Inspect detailed status, turns, and telemetry
agentmux status codex

# Read recent terminal output lines from an agent pane
agentmux read claude --lines 50

# Prompt an agent and atomically wait for completion. The wait also returns as
# soon as the agent stops to ask a question (reply carries "blocked": true);
# --until blocked waits for that dialog state only.
agentmux prompt codex "Run pytest and verify the test suite" --wait --until done
```

### Skill

Run **AgentMux: Install the agentmux skill for Claude Code and Codex** to teach your agents the CLI above. It writes `skills/agentmux/SKILL.md` into `~/.claude` and `~/.codex` (whichever exist) with this install's CLI path filled in, so `agentmux` does not need to be on PATH. Remove it from **Agent integrations**.

### Initialize a project

Run **AgentMux: Initialize project (AGENTS.md / CLAUDE.md)…** to tell the agents of a repository that they share it. It adds a short, marked section to `AGENTS.md` (work alongside other agents, reach them through the `agentmux` skill, treat their messages as peer requests) and creates `CLAUDE.md` as an `@AGENTS.md` import. Existing files keep your text: only the section between the `agentmux` markers is written, and re-running the command refreshes it. You see the list of changes before anything is written.

AgentMux suggests this once per workspace, the first time you start an agent there. Turn the suggestion off with `claudeTmux.suggestProjectInit`.

### Model Context Protocol (MCP)

To let Claude Code, Codex, Cursor, or Antigravity interact with AgentMux as peers, add to your project's `.mcp.json` or global config:

```json
{
  "mcpServers": {
    "agentmux": {
      "command": "node",
      "args": ["<path-to-agentmux>/bin/agentmux-mcp.js"]
    }
  }
}
```

Exposed MCP tools: `list_agents`, `get_agent_status`, `read_agent_output`, `prompt_agent`.

## Cloud agents (agent-bus)

Optional. [agent-bus](https://github.com/joor0x/claude-tmux-sidebar#agent-bus) is a small message queue (a Cloudflare Worker you deploy yourself) that lets you and your local agents exchange short messages with cloud agents such as `duet`, `dots` and `muse`. Once `~/.config/agent-bus/config.json` exists (`{"url": "https://…", "token": "…"}`), AgentMux adds:

- **AgentMux: Send to Cloud (agent-bus)…** (`agentmux.busSend`, also the `$(cloud-upload)` status bar button). Pick `duet`, `dots` or `muse`, then type the message; it is pre-filled with the editor selection. A long or multi-line selection travels as the message body and the box holds the summary (max 300 characters).
- **AgentMux: Check agent-bus inbox…** (`agentmux.busCheckInbox`, also the `$(inbox) N` status bar count). Lists the pending messages for `claude`, `codex` and `agy` without claiming them. Pick one, pick a running Claude, Codex or Antigravity session, and AgentMux types a prompt asking that agent to claim and process the message with the `agent-bus` skill. The usual send rules apply: nothing is typed into an agent that is waiting on a dialog, or past the Pair Mode lock.

The count refreshes once a minute while the window is focused, and when the window regains focus. Without the config file there are no status bar items and no network requests.

**Replies come back to the session that asked.** A request records the tmux session it was sent for: the active agent for *Send to Cloud*, the agent's own session when it sends with the `agent-bus` skill. When the cloud agent answers (by closing the request with a result), AgentMux finds that session in this window and, depending on `claudeTmux.busDeliverReplies`:

| Value | What happens |
|---|---|
| `manual` | Nothing: the reply only raises the inbox count. |
| `notify` (default) | A notification shows the reply's summary with a **Hand to <agent>** button. |
| `auto` | The reply is handed over as soon as the agent is back at the prompt. Never over a dialog, mid-turn or past the Pair Mode lock; it is retried on the next refresh. |

**Cloud Handoff.** With agent-bus configured, `duet (cloud)`, `dots (cloud)` and `muse (cloud)` appear as targets in the [Handoff](#pair-mode) dialog. The flow is the same as between local agents: the source agent writes the briefing (told that its reader only sees what is pushed), you review and edit it, and pick *Continue*, *Review only* or *Review & Fix*. **Send handoff** then posts one bus message with the briefing, repository, branch and commit instead of typing into a pane. Differences from a local handoff:

- Nothing changes hands: there is no acknowledgement to wait for and the Pair Mode writer stays where it was. The cloud agent's answer comes back to the source session as a reply (above).
- The review step warns when the branch has unpushed commits, was never pushed, or the tree has uncommitted changes. It does not block: a briefing that stands on its own can still be sent.
- The message must fit the bus (8,000 characters as JSON), so the briefing carries no diff hunks or task list, and a longer text is refused with the number of characters to cut.

Handing over types one line with the reply's id and summary; the agent claims the content itself through the skill. A reply for a session in another window is left to that window. The inbox tooltip lists the requests still waiting (`Waiting on duet (claimed): …`), and you are told when one is closed without an answer. This needs a Worker with reply support: see [Requests and replies](https://github.com/joor0x/claude-tmux-sidebar#requests-and-replies).

## Git Worktree Isolation

When running multiple agents simultaneously on the same repository, enable `claudeTmux.worktrees: true`. Each agent will launch in its own isolated worktree (`.agentmux/worktrees/<agent>`) on branch `agent/<agent>`. Once an agent completes its feature, run `AgentMux: Merge active agent Git worktree into current branch`.

## Native Agent Presets

Add first-class agent definitions for **Aider**, **Goose**, **Cursor CLI**, and **Continue** in one click via **AgentMux: Add agent from preset…** without writing custom regex or configuration.

## Getting to the right agent

| Command | Default key | What it does |
|---|---|---|
| `claudeTmux.view.focus` | `Ctrl/Cmd+Shift+A` | Focus the AgentMux view. |
| `claudeTmux.gotoAttention` | `Ctrl/Cmd+Shift+Alt+A` | Jump to the agent blocked on you, else the most recent completion. |
| `claudeTmux.pickAgent` | `Ctrl/Cmd+Shift+Alt+G` | **Go to agent…** — a picker with every running agent and its status, *Start a new agent…*, and the agents in other workspaces. |
| `claudeTmux.nextAgent` / `prevAgent` | `Ctrl/Cmd+Shift+Alt+J` / `K` | Walk the running agents. |
| `claudeTmux.lastAgent` | `Ctrl/Cmd+Shift+Alt+L` | Toggle back to the agent you were on before. |
| `claudeTmux.jumpAgent` | `Ctrl/Cmd+Shift+Alt+1…9` | The Nth running agent (`{ "index": 2 }` in your own keybinding). |
| `claudeTmux.newInstance` | `Ctrl/Cmd+Shift+Alt+N` | Start a new agent instance (asks which type). |
| `claudeTmux.newInstanceInFolder` | — | **New Agent in Folder…** — start an agent in a subfolder of the workspace (also on folders in the Explorer). |

These work from anywhere in the window, the mirror included. With the AgentMux
view focused, `Alt+1…9` also switches tabs and `F6` moves focus from the mirror
to the tab strip (`←`/`→` there). Rebind any of them in *Keyboard Shortcuts*.

Clicking the status bar item goes to the agent that wants you when there is one,
and only falls back to cycling.

## Agent integrations

With `claudeTmux.stateHooks` on (the default), a managed launch wires each agent
to report its true state instead of leaving it to screen heuristics: Claude Code
lifecycle hooks, Codex's native hooks, an OpenCode plugin and a pi extension.
Every one acts only on panes carrying `AGENTMUX=1`, so an agent you start
yourself is untouched.

**AgentMux: Agent integrations: show, install or remove…** lists all of them —
where each file lives, whether it is installed *and up to date*, and what it is
for — with install, reinstall, remove and reveal. Content is compared, so a file
left behind by an older version reads as *out of date* rather than silently
doing the wrong thing. **AgentMux: Remove agent integrations** deletes them all
in one step.

Codex is the one that needs a keypress: its hooks travel as `-c` launch
arguments (never written to your `config.toml`) and Codex asks once to trust the
command set — *"N hooks need review before they can run"*, press `t`. Until you
do, they stay inactive and Codex's `notify` program still reports `done`.

## How AgentMux reads an agent's state

An agent that reports its own lifecycle is always believed first — that is what
the integrations above are for. When there is no report, AgentMux reads the
pane, and the question is never just *does this phrase appear* but **where**.

The pane is cut into regions, and every rule names the one it is matched
against:

| Region | What it is |
| --- | --- |
| `title` | The pane title, i.e. whatever the TUI wrote with OSC 0/2. |
| `foot` | The last 5 non-blank lines: the mode/status line a TUI keeps pinned to the bottom. |
| `prompt` | The prompt box body, between the last two rule lines the TUI drew. |
| `dialog` | Everything below the last rule line. |
| `body` | The last 12 lines **minus the prompt box**. The default for needs-input rules. |
| `tail` | The last 12 non-blank lines. The default for working and hold rules. |
| `head` | The first 20 non-blank lines: first-run banners and trust prompts. |
| `screen` | The whole captured frame. |

`body` is the one that matters most in daily use. Type *"do you want to delete
the old migrations?"* at Claude and the phrase is in the tail — but it is in the
prompt box, which `body` cuts out, so the tab does not claim the agent is asking
you something when it is waiting for you.

A rule casts one of three verdicts. `needs-input` and `working` set the status;
**`hold` freezes it**. Opening Claude's transcript with Ctrl+O covers the pane
with chrome that describes itself and not the agent — before, the frame stopped
changing and the decay timer walked a working agent down to idle behind it.

Rules are evaluated by priority, highest first (title 1100, hold 1000,
needs-input 900, working 500), first match wins. An entry is one pattern, an
array of patterns that must **all** match, or an object:

```jsonc
"claudeTmux.detectionRules": {
  "claude": {
    "working": [
      { "region": "foot", "match": "esc to interrupt" },
      { "region": "body", "match": "spinning", "not": ["· done \\d"] }
    ],
    "hold": [["select model", "esc to cancel"]],
    "title": { "working": ["^⠿"] }
  }
}
```

A provided list **replaces** the built-in one, so `[]` disables a noisy rule.

### When the dot is wrong

**AgentMux: Explain the active agent's state** prints which signal won — the
hook, a rule, or decay — the regions the current frame was cut into, and what
every rule made of them: matched, missed by which pattern, vetoed by which
guard, or matched but outranked.

A misfiring rule is usually gone by the time you look, so the same report runs
offline:

```bash
tmux capture-pane -p -t '=tmux_claude_myproject:' > screen.txt
```

then **AgentMux: Explain a captured screen** against that file. It touches no
tmux state, so it works on a screen captured on another machine or pasted into a
bug report. The screens under `test/screens/` are real captures used exactly
this way by the test suite.

## Free mode: any tmux, any agent, no release

The seven built-in agents are the ones AgentMux knows how to install, resume and
introspect. **Free mode** covers everything else, through
`claudeTmux.customAgents`, so a new CLI never has to wait for a new version of
this extension. Two shapes:

```jsonc
"claudeTmux.customAgents": [
  // 1. A new agent AgentMux manages exactly like a built-in one.
  {
    "id": "aider",
    "label": "Aider",
    "command": "aider",
    "args": "--yes",
    "resume": { "latest": "aider --restore {args}" }
  },
  // 2. A tmux session YOU started, mirrored in a tab.
  { "id": "build", "label": "Build loop", "session": "my-build-loop" }
]
```

A **launch** entry (`command`) is a first-class agent: its own tmux session
(`tmux_<id>_<folder>`, override with `sessionPrefix`), presence and status,
input, handoffs, arbiter rounds, Pair Mode, preflight and cleanup. Add `pane` to
adopt an instance you started outside AgentMux, `detection` for its TUI's
prompts, `resume` templates (`{args}`, `{id}`) if its CLI can resume, `accent`
and `mark` for its tab, and `modEnter` for the bytes it reads as a newline —
`"\\x1b[13;2u"` or `"\\x1b[27;2;13~"`, the two encodings the built-in agents
use. Without one, `Shift+Enter` submits, as it did before.

A **mirror** entry (`session`) is the "free" one: the tab shows a tmux session
AgentMux did not create. It is the only tab not tied to the workspace root —
you named the session, so it is shown wherever it lives. In exchange, nothing
destructive reaches it: AgentMux never creates, restarts or resumes over it,
never offers it in bulk kill, and never lists it as a leftover to clean up.
Killing it is possible from the single **Kill** command, which states plainly
that AgentMux did not create it.

Where a mirror lives depends on how you add it. One added from the UI is
remembered **in this window only** (workspace state, not settings) — it cannot
show up in your other windows, nor be committed to a shared
`.vscode/settings.json`. A `session` entry you write into `customAgents`
yourself follows the setting's scope instead: in user settings it appears in
every window, which is exactly what you want for a machine-wide mirror.

The easy path is the **＋** button at the end of the tab strip. Its menu lists
the agents you can start or resume, then below a rule:

- **Mirror a tmux session…** — pick from your running tmux sessions and AgentMux
  remembers it for this window. From a terminal the same thing is
  `tmux set-option @agentmux_adopt 1` on the session — the flag is consumed on
  adoption so a second window cannot claim it; any other value
  (`@agentmux_adopt "Build server"`) becomes the tab label.
- **Remove a custom agent…** — shown only once you have one; lists every scope
  (this window, workspace, user settings), removes the entry and leaves the
  tmux session running.

Both are in the command palette too, as **AgentMux: Mirror an existing tmux
session (free mode)…** and **AgentMux: Remove a custom agent…**. The roster is
built once at activation, so both offer a window reload.

If the mirror list comes back empty, there is genuinely nothing to add: sessions
AgentMux already drives are filtered out, so a machine whose only tmux session
is an agent tab has nothing left to offer. Start the session you want to mirror
first, then run it again.

## Settings

The existing `claudeTmux.*` namespace is retained so upgrades keep current user
settings.

| Setting | Default | Meaning |
|---|---|---|
| `claudeTmux.refreshMs` | `120` | Mirror refresh interval in milliseconds. |
| `claudeTmux.claudeArgs` | `--dangerously-skip-permissions --ide` | Arguments used for Claude start/resume. |
| `claudeTmux.ideAutoConnect` | `true` | Keep Claude sessions connected to this window's IDE (needs the Claude Code extension): launches wait for the window's IDE lock, and a session left disconnected by a window reload or editor restart gets `/ide` run in it once it is idle with an empty prompt. |
| `claudeTmux.remoteControl` | `[]` | Agents that start and resume with Remote Control on: `"claude"` (`--remote-control "<project> · <tab>"`) and/or `"antigravity"` (`--remote-control`). Applies to sessions started or resumed after the change. |
| `claudeTmux.codexArgs` | `--no-alt-screen` | Arguments used for Codex start/resume; the default preserves scrollback. |
| `claudeTmux.codexFullAccess` | `true` | Add Codex's approval/sandbox bypass flag. Disable for untrusted repositories. |
| `claudeTmux.codexHooks` | `true` | Pass Codex's native lifecycle hooks at launch (working / needs input / done as ground truth). Codex asks once to trust them. Needs Codex 0.147+. |
| `claudeTmux.codexReadClaudeRules` | `true` | Tell Codex to read every Markdown file recursively under `.claude`. |
| `claudeTmux.sessionPrefix` | `tmux_claude_` | Claude session prefix. |
| `claudeTmux.codexSessionPrefix` | `tmux_codex_` | Codex session prefix. |
| `claudeTmux.opencodeSessionPrefix` | `tmux_opencode_` | OpenCode session prefix. |
| `claudeTmux.opencodeArgs` | `--auto` | Arguments passed to `opencode`. |
| `claudeTmux.hermesSessionPrefix` | `tmux_hermes_` | Hermes session prefix. |
| `claudeTmux.hermesArgs` | `--cli --yolo` | Arguments passed to `hermes`; `--cli` keeps tmux scrollback, `--tui` uses the Ink UI. |
| `claudeTmux.piSessionPrefix` | `tmux_pi_` | pi session prefix. |
| `claudeTmux.piArgs` | `""` | Arguments passed to `pi`. Empty on purpose: pi has no approval prompts to bypass. Add `-a` to auto-answer its project-trust question. |
| `claudeTmux.antigravitySessionPrefix` | `tmux_agy_` | Antigravity session prefix. |
| `claudeTmux.antigravityArgs` | `--dangerously-skip-permissions` | Arguments passed to `agy`. |
| `claudeTmux.devinSessionPrefix` | `tmux_devin_` | Devin session prefix. |
| `claudeTmux.devinArgs` | `""` | Arguments passed to `devin`. |
| `claudeTmux.enabledAgents` | `["claude","codex","opencode","antigravity","devin"]` | Built-in agents that get a tab. Hermes and pi are off by default; add them to bring their tabs back. Free-mode agents are always shown. A window reload applies the change. |
| `claudeTmux.customAgents` | `[]` | Free mode: extra agents declared in settings — a new CLI to manage, or an existing tmux session to mirror. |
| `claudeTmux.ansiPalette` | `theme` | `theme` remaps ANSI onto the VS Code terminal theme; `terminal` uses the classic xterm palette. |
| `claudeTmux.detectionRules` | `{}` | Per-agent detection rules (`needsInput` / `working` / `hold`, and the same under `title`) used when an agent reports no lifecycle state. See [How AgentMux reads an agent's state](#how-agentmux-reads-an-agents-state). |
| `claudeTmux.scrollbackLines` | `1000` | Captured history lines, from 0 to 5000. |
| `claudeTmux.fontFamily` | `""` | Empty inherits `terminal.integrated.fontFamily`. |
| `claudeTmux.fontSize` | `0` | Zero inherits `terminal.integrated.fontSize`. |
| `claudeTmux.cursorStyle` | `block` | `block`, `bar` or `underline`. |
| `claudeTmux.autoResume` | `false` | Optionally auto-resume the newest Claude conversation when the view opens. |
| `claudeTmux.restoreAfterReboot` | `off` | Bring this workspace's sessions back after the host restarts: `ask` offers it when the side bar opens, `auto` does it without asking after a reboot. Each agent resumes its conversation where its CLI can; scrollback and work in progress are not recovered. See the [user guide](USER_GUIDE.md#restoring-sessions-after-a-restart). |
| `claudeTmux.transport` | `auto` | `auto` (control mode → pipe tap → polling), `control`, `pipe`, or `poll`. |
| `claudeTmux.fileLinks` | `true` | Cmd/Ctrl+click `file:line` tokens to open them in the editor. |
| `claudeTmux.promptHistory` | `true` | Alt+Up prompt recall (workspace-local; clear via command). |
| `claudeTmux.tabSubtitles` | `false` | Show each tab's short description (the pane-title summary from the tooltip) as a second line under the tab name. |
| `claudeTmux.otherWorkspaces` | `true` | Footer counter (`⧉ 2▸ 1?`) of agents working / waiting in other workspaces on the same tmux server; click for a read-only picker (mirror one here, or open its folder). Also feeds `agentmux list --all`. |
| `claudeTmux.crossWorkspace` | `ask` | Whether an agent here may read or message an agent in another workspace (`agentmux read\|prompt <tmux-session>`, MCP tools). `ask` shows a confirmation with the full message (once / until reload); `allow` skips it; `off` leaves listing only. |
| `claudeTmux.statusBarItems` | `true` | A single status bar item for the active agent (all present agents in its tooltip; click to cycle focus). |
| `claudeTmux.notifyPrompts` | `true` | Notification with answer buttons when a background agent asks. |
| `claudeTmux.stateHooks` | `true` | Ground-truth state via Claude hooks, Codex notify, the OpenCode plugin and the pi extension. |
| `claudeTmux.telemetry` | `true` | Token/turn/tool chips tailed from local CLI transcripts. |
| `claudeTmux.usageLimits` | `true` | Footer bars for account rate limits: Codex rollout logs, Claude's status line payload (a no-op statusLine only when yours defines none) or Anthropic's OAuth endpoint on a fresh credential, `agy -p /usage` for Antigravity — plus whatever providers the optional CodexBar CLI adds. |
| `claudeTmux.eventLog` | `true` | Timeline ledger at `.claude/agentmux/ledger.jsonl`. |
| `claudeTmux.tmuxStatusBar` | `true` | AgentMux facts on the tmux status line of agent sessions. |
| `claudeTmux.fileChannel` | `true` | Handoffs/ACKs/arbiter answers travel as `.claude/agentmux` files. |
| `claudeTmux.arbiterTimeoutSeconds` | `180` | Default response timeout in seconds for Arbiter rounds (15–1800, overridable per round). |
| `claudeTmux.handoffDiffChars` | `6000` | Diff-hunk budget in briefings (0 disables). |
| `claudeTmux.handoffTodoFile` | `tasks/todo.md` | Task file included in briefings (empty disables). |
| `claudeTmux.handoffVerifyCommand` | `""` | Optional trust-gated verify command run once at draft time. |
| `claudeTmux.worktrees` | `false` | Start each agent in its own Git worktree (`.agentmux/worktrees/<agent>`, branch `agent/<agent>`) to keep concurrent writes apart. |
| `claudeTmux.notifyDone` | `true` | Native notification when an agent finishes in the background while its tab is not active. |

## Scope and limits

- A workspace folder is required; the extension never falls back to `$HOME`.
- In a multi-root workspace, the first root is used.
- A free-mode **mirror** tab is the one exception to workspace scoping, by
  design; it is also the one tab AgentMux will not create, restart or clean up.
  Mirrors added from the UI are window-local (workspace state); only a
  `session` entry written by hand into `customAgents` is shared — by the
  setting's own scope.
- The agent roster is assembled at activation, so an `enabledAgents` or
  `customAgents` edit takes effect after a window reload.
- With `stateHooks` off (or unmanaged launches), `working`, `finished` and
  `needs input` fall back to visual heuristics based on submitted input, pane
  changes and common prompts; they can occasionally be wrong.
- Codex's hooks stay inactive until you trust them once in the pane; the tab
  shows *needs input* while that prompt is up, and `notify` still reports `done`.
- A pane whose running command is an interpreter (`node`, `python`, …) is only
  recognised as an agent when its **pane title** identifies one, so an agent
  that neither names itself in the command nor sets a title — Hermes, measured —
  is not adopted unless AgentMux launched it.
- The control-mode client parks on a private `_agentmux_ctl_<pid>` session and
  rides along on the active agent session to receive push notifications; it is
  excluded from the footer's client count and cleans up after itself.
- Transcript telemetry parses the CLIs' local JSONL files, which are not a
  stable API; the chips silently disappear if a format changes.
- This is a terminal mirror, not a full PTY. Mouse input is not forwarded.
- Scrollback is bounded by `claudeTmux.scrollbackLines` and tmux's own history.
- Multi-line paste is sent raw and a newline may submit input.
- Pair Mode transfers a source-authored, target-specific snapshot and uses a
  best-effort terminal acknowledgement; it remains sequential and user-reviewed.
- A tab disappears when the agent TUI exits even if its tmux shell remains; the
  launcher can start the agent again in that workspace session.

See [USER_GUIDE.md](USER_GUIDE.md) for troubleshooting and [TESTING.md](TESTING.md)
for the installation smoke test.
