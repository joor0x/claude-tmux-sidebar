# Changelog

## 1.0.0

Standalone release as **TmuxAgents** (`joor0x.tmux-agents`), with a dedicated icon, a collision-free namespace, and full support for multi-instance agents and movable Panel/Sidebar layouts.

### Changed

- **Renamed to TmuxAgents (`joor0x.tmux-agents`).** Moved commands, settings, views and workspace state from `claudeTmux.*` / `agentmux.*` to `tmuxAgents.*`, renamed the CLI/MCP server and installable skill to `tmux-agents`, and renamed internal tmux pane options and workspace helper directories to `@tmux_agents_*` / `.claude/tmux-agents/` / `.tmux-agents/` so TmuxAgents can run side-by-side with the upstream AgentMux extension without collisions.
- **Preserved existing tmux session prefixes (`tmux_<agent>_<folder>`).** Running tmux sessions created earlier are still discovered and attached automatically.
- **New brand identity.** Added dedicated TmuxAgents Marketplace and Panel/Sidebar icons (`icon.png`, `media/icon.svg`).
- **Tab subtitles enabled by default** (`tmuxAgents.tabSubtitles`: `true`).
- **Simplified handoff & decoupled Arbiter** from Pair Mode locks.

### Added

- **Copy and open conversations** (*TmuxAgents: Copy conversation to clipboard* / *Open conversation in editor*).
- **agent-bus: `muse` as a cloud agent.** Meta Muse joins `duet` and `dots` as a destination of *Send to Cloud* and as a Cloud Handoff target (`muse (cloud)`).

### Security & Performance

- Hardened local IPC socket, PipeTap FIFO and hook file permissions; prevented tmux `status-right` format injection and symlink writes; sanitized webview settings, agent-bus replies, CLI args and prompt history; restricted workspace-level dangerous settings and made Claude OAuth usage opt-in.
- Deferred `https` require, avoided redundant skill reads, cached webview config, and shrunk the packaged VSIX size.

---

> Pre-1.0 history below comes from the earlier `claude-tmux-sidebar` / AgentMux fork lineage.

## 0.18.0

Cloud agent messaging and handoff over agent-bus, session restore after a host restart, subfolder agents, host-wide tmux session management, Arbiter participant and timeout controls, project initialization, keyboard shortcuts picker, and fullscreen TUI scrolling.

### Added

- **Real scrollbar and mouse wheel for fullscreen TUIs.** Captures `alternate_on` and pane mouse flags on each frame: in alternate-screen apps the wheel and PageUp/PageDown are forwarded as SGR/X10 mouse events instead of loading tmux scrollback, while normal panes reserve scrollback height for a real draggable scrollbar before history loads.
- **Host-wide tmux session manager and `killOnExit`** (*AgentMux: List / Manage all tmux sessions on this host…*, `claudeTmux.manageHostSessions`). Groups every session on the host by workspace, other active agents, exited/orphaned sessions (including deleted folders and stale control clients) and external sessions, with single-session actions and confirmed bulk kill. Adds a *Kill session* action in *Show agents in other workspaces* and on stopped-agent notifications, recognizes AgentMux-stamped sessions during cleanup regardless of prefix changes, and adds the opt-in `claudeTmux.killOnExit` setting for detached single-window idle shells.
- **Keyboard shortcuts list** (*AgentMux: Keyboard shortcuts…*, `claudeTmux.showKeybindings`, also in the view's `…` menu). One searchable list of every AgentMux shortcut: the window-wide ones it contributes (picking one runs it) and the keys the side bar handles itself (Shift+Enter, Shift+PageUp, Alt+↑, Alt+1…9, F6…). *Customize in Keyboard Shortcuts…* opens the editor filtered to AgentMux, which is where your own overrides show.
- **Restore sessions after a host restart** (`claudeTmux.restoreAfterReboot`: `off` (default), `ask`, `auto`; *AgentMux: Restore sessions lost to a host restart…*, `claudeTmux.restoreSessions`). tmux keeps nothing across a reboot, so with the setting on AgentMux records which sessions it runs in the workspace and, the next time the side bar opens and they are gone, creates them again: same tmux session name, same folder (subfolder sessions included, with their workspace stamp), same tab and custom label, the agent resuming the conversation it was in.
  - **`ask`** offers it in a notification; **`auto`** restores without asking after a reboot, and still asks when only the tmux server stopped (a `tmux kill-server` you ran yourself should not bring agents back unprompted). *Discard* forgets the offer; the command can still restore it until the window closes.
  - **Which conversation.** The one the agent's hook reported (`@agentmux_session_id`) when there is one; otherwise the folder's most recent conversation, and never the same conversation in two tabs; otherwise the CLI's own "continue" (once per folder); otherwise a fresh agent.
  - **What is recorded, and when it is forgotten.** Session name, agent, tab number and label, folder relative to the workspace, conversation id, and the host's boot id, in the workspace's extension storage. A session you kill from AgentMux is dropped at once; one whose agent quit or that was closed from a terminal is dropped after 30 seconds (so agents stopping a moment before a shutdown do not empty the record); one that disappeared together with the tmux server is kept. Turning the setting off deletes the record.
  - **Not recovered:** scrollback, an unsent draft, a tool call that was running. Mirrored (free mode) sessions are never restored, and a session whose folder was deleted or whose agent is no longer enabled is skipped and named in the summary. Restoring happens when the side bar opens in that workspace, not at boot.
- **Initialize project** (*AgentMux: Initialize project (AGENTS.md / CLAUDE.md)…*, `claudeTmux.initProject`). Adds a short section to the workspace's `AGENTS.md` telling its agents that they share the repository with other agents, how to reach them (the `agentmux` skill) and how to treat a message from one. `CLAUDE.md` is created as a one-line `@AGENTS.md` import, so there is a single copy to maintain; a `CLAUDE.md` that already has its own content gets the same section instead, and one that already imports or symlinks `AGENTS.md` is left alone. The command lists what it will create or change and writes nothing until you confirm. The section sits between `<!-- agentmux:start -->` / `<!-- agentmux:end -->` markers: re-running the command rewrites only that, and your own text is kept.
  - **Suggested once.** The first time an agent is started in a workspace whose files have no such section, a notification offers to run it. It is shown once per workspace whatever you answer; *Never ask* turns it off everywhere (`claudeTmux.suggestProjectInit`).
- **Agents in a subfolder** (*AgentMux: New Agent in Folder…*, `claudeTmux.newInstanceInFolder`). Start an agent in a folder inside the workspace instead of at its root: right-click a folder in the Explorer, or `＋` → *New agent in folder…*. The tab is named after the folder (`Claude · api`, full relative path in the tooltip) and everything keyed by the agent's working directory follows it: the tmux session and its restarts and resumes, the resume list and transcript telemetry, the per-turn git delta and the handoff's git context (a nested repository reports its own changes), relative paths clicked on its screen, and the handoff/arbiter file channel (`<subfolder>/.claude/agentmux/`, git-ignored). A briefing between agents in different folders says where each one works. `agentmux list` reports each agent's `path` and `subdir`.
  - **Ownership.** The first tab of each CLI stays the workspace root's; a subfolder session is always an extra instance (`<prefix><folder>__<n>`). It is stamped with the workspace that started it (`@agentmux_root`) in the same tmux call that creates it. AgentMux accepts a session away from the root only with that stamp, so it is found again after a reload, listed by *Clean up* and *Manage* as this project's, never confused with a project nested in the workspace, and not taken over by a window opened directly on the subfolder.
  - With `claudeTmux.worktrees` on, the agent starts in the same subfolder of its own worktree (the worktree root if the folder is not in it).
- **agent-bus: messages to and from cloud agents.** Two commands, *AgentMux: Send to Cloud (agent-bus)…* (`agentmux.busSend`) and *AgentMux: Check agent-bus inbox…* (`agentmux.busCheckInbox`), plus two status bar items (a send button and the pending count). Send picks `duet` or `dots` and pre-fills the message with the editor selection. Check inbox lists pending messages for `claude`, `codex` and `agy` without claiming them, and hands the one you pick to a running session as a prompt to process it with the `agent-bus` skill. It goes through the same guarded send as the side bar (Pair Mode lock, dialog protection). Entirely optional: without `~/.config/agent-bus/config.json` nothing is shown and nothing is polled. The Worker, CLI and skill live in the repository root (`worker/`, `skill/`, `scripts/install.sh`).
  - **Replies come back to the session that asked.** A request now names the tmux session it was sent for, and the bus links an answer to its request (`reply_to`; a cloud agent answers by closing the request with a `result`). When the answer arrives AgentMux offers to hand it to that session, or hands it over by itself once the agent is at the prompt (`claudeTmux.busDeliverReplies`: `manual`, `notify` (default), `auto`). The inbox tooltip lists requests still waiting with their status, and a request closed without an answer is announced. Needs the Worker migration and redeploy described in the repository README; against an older Worker everything else keeps working.
  - **Cloud Handoff.** `duet (cloud)` and `dots (cloud)` are targets in the Handoff dialog when agent-bus is configured. The source agent authors the briefing, you review it, and *Send handoff* posts it as one bus message with the repository, branch and commit. No ownership transfer and no acknowledgement step; the answer comes back to the source session as a reply. The review step warns about unpushed commits and uncommitted changes, which a cloud agent cannot see.
  - **Seeing what is on the bus, and housekeeping.** `bus.py list` shows the messages on the bus (filter by `--status`, `--target`, `--from`) with a count per status, `bus.py release --id <id>` puts a claimed message back in the queue, and `bus.py maintain [--dry-run]` runs the housekeeping on demand. The Worker now does that housekeeping itself every 10 minutes: a message claimed more than 30 minutes ago and never closed goes back to pending, and one closed more than 30 days ago is deleted (`RELEASE_AFTER_MINUTES`, `PURGE_AFTER_DAYS` in `worker/wrangler.toml`; `0` turns either off). Needs a Worker redeploy and `scripts/install.sh`.
- **Arbiter: choose who answers, and for how long.** The Arbiter dialog (`⚖`, *AgentMux: Ask the agents*) lists every running agent with its model. Uncheck the ones to leave out of the round; an agent that is working or waiting on a dialog is shown disabled instead of blocking the others, as long as two ready agents take part. The response timeout is set per round and defaults to the new `claudeTmux.arbiterTimeoutSeconds` (`180`, range `15`–`1800`). Input is paused only for the participating panes, so an agent sitting the round out stays usable, and the verdict shows the model behind each answer.

### Internal

- **The extension now lives in `extension/`.** The repository root holds `extension/`, `worker/`, `skill/` and `scripts/`. CI and the release workflow run from `extension/`; packaging passes `--baseContentUrl`/`--baseImagesUrl` so README links still resolve.

### Fixed

- **Cloud Handoff only names what a cloud agent can fetch.** Credentials are stripped from the remote URL whatever its form (`git+https://`, a raw `@` in the password, a token as user name, a token in the query string); before, some of these left the machine. The branch sent is the upstream's name, on the remote it tracks, and with unpushed commits the commit sent is the pushed tip instead of a local `HEAD` the reader cannot fetch; a branch that was never pushed sends no branch or commit and `pushed: false`. The briefing names the repository as `host/owner/repo`, states the sync state in words (*pushed, in sync*, *N newer local commits are not pushed*, *never been pushed*, *detached HEAD*), and the source agent is asked to say which commits to review.

## 0.17.0

Agents across workspaces, keyboard navigation between agents, and IDE and Remote Control wiring for Claude sessions. Internally, `extension.js` is now split into modules and checked by CI.

### Added

- **Remote Control at launch** (`claudeTmux.remoteControl`, empty by default). List `"claude"` and/or `"antigravity"` and those agents start and resume with Remote Control already on, ready to follow from the web or mobile app. Claude sessions are named `<project> · <tab>` (e.g. `myrepo · Claude 2`) so several instances and workspaces can be told apart; `agy`'s flag takes no name. A `--remote-control` you already put in the agent's arguments is kept as is. The setting applies to sessions started or resumed after the change; running sessions are not restarted. Codex is not covered: its remote control is a machine-wide daemon (`codex remote-control start`), not a per-session flag.
- **Claude sessions stay connected to the IDE** (`claudeTmux.ideAutoConnect`, on by default; needs the Claude Code extension in the window). `--ide` and `autoConnectIde` only look for an IDE once, when `claude` starts, so two cases used to leave a tab unconnected:
  - **A launch that ran before the window's IDE was ready.** A window that is still opening restores its sessions straight away. The first Claude launch after activation now waits up to 6 s for this window's `~/.claude/ide/<port>.lock` to appear.
  - **A session that outlived its IDE.** A window reload or editor restart brings the IDE back on a new port. Every 5 s AgentMux reads the lock directory; when this window's port changes, it checks each Claude session against the OS socket table (`ss`, falling back to `lsof`) to see whether it is really connected. A disconnected session gets `/ide` typed into it, and AgentMux moves the picker's highlight onto this IDE and confirms it. This happens only while the session is idle or done, with an empty prompt (the dim example suggestion doesn't count), no keystroke in the last 5 s, and no handoff or arbiter in flight. A picker that doesn't look as expected (no row for this IDE, or two windows with the same name covering the folder) is cancelled with Escape and left to you. Results are logged to the AgentMux output channel.
- **Agents in other workspaces** (`claudeTmux.otherWorkspaces`, on by default). The footer shows `⧉ 2▸ 1?` — how many agents are working and how many are waiting for input in *other* projects on the same tmux server; it turns amber while one waits and its tooltip lists them. Click it (or run *AgentMux: Show agents in other workspaces*) for a picker grouped by project, from which a session can be mirrored into this side bar (free mode) or its folder opened in a new window. `agentmux list --all` and the MCP `list_agents` tool with `scope: "all"` report the same roster. The counter is one `tmux list-sessions` every 5 s while the view is visible, and listing never captures or types into a foreign pane. A state stamp left on a pane that is back at a shell shows as `exited`; an agent without state hooks shows as `unknown`.
- **Agents can talk across workspaces, on request** (`claudeTmux.crossWorkspace`: `off` / `ask` / `allow`, default `ask`). `agentmux read <target>` and `agentmux prompt <target> "…" [--wait]` (and the MCP `read_agent_output` / `prompt_agent` tools) accept an agent in another workspace, named by its tmux session or as `project/agent`. Delivery goes straight through tmux, so the other project needs no VS Code window open.
  - **Consent.** With `ask`, a modal names the calling agent and the target and shows the whole message; allow it once or until the window reloads (per caller→target pair; a message grant covers reads).
  - **Header.** The message arrives prefixed with who sent it, that it comes from another agent and not the user, and the full command to reply with (this install's own CLI by path, so the receiver needs neither the skill nor `agentmux` on its PATH).
  - **Replies.** A local agent also answers to its tmux session name, so a reply reaches it whichever window's socket the receiver's CLI finds. A request arriving from another workspace's agent goes through the same consent, header and limit as one leaving.
  - **Never sent:** into a pane that is back at a shell (it would run as a command), or into an agent waiting on a question or permission dialog. The pane is checked again right before typing.
  - **Loop guard.** At most 6 messages per caller→target pair in 10 minutes, in every mode.
  - `--wait` follows the target's hook-stamped state; an agent without state hooks is sent to and reported as not waited on.
- **Install the agentmux skill** (*AgentMux: Install the agentmux skill for Claude Code and Codex*). Writes `skills/agentmux/SKILL.md` into `~/.claude` and `~/.codex` (whichever exist; `CLAUDE_CONFIG_DIR` / `CODEX_HOME` are honoured), with the CLI and MCP server paths of this install filled in, so an agent can use `agentmux` without it being on PATH. The copy is refreshed on activation when an update moves the extension, it appears under *Agent integrations* (install, remove, reveal), and *Remove agent integrations* deletes it. A skill of that name that AgentMux did not write is never overwritten or removed.
- **Go to agent…** (`claudeTmux.pickAgent`, `Ctrl/Cmd+Shift+Alt+G`). One picker with every running agent in this workspace (status, last tool, conversation title, and the number `jumpAgent` uses), *Start a new agent…*, and the agents in other workspaces, which get the usual mirror / open-folder choice.
- **Default keys for getting around**, all in the `Ctrl/Cmd+Shift+Alt` family next to the existing `…+A`: `J` / `K` next and previous agent, `L` back to the last one, `1…9` the Nth running agent, `N` new instance. The mirror now leaves that whole chord family to the workbench, so the keys work while you are typing to an agent.
- **Tab subtitles** (`claudeTmux.tabSubtitles`, off by default). Shows each tab's short description — the conversation summary the agent writes into its tmux pane title, until now only in the tooltip — as a second line under the tab name. Hidden when the tab is too narrow for its label; toggles live, no reload.
- **Antigravity tabs get a subtitle too.** `agy` never sets a terminal title, so its tabs had no description. AgentMux now finds each tab's conversation from the presence lock the `agy` process holds open, and takes its title from `agy conversations list` (cached for 15 s and shared by every tab). Several Antigravity instances in one workspace each get their own title, and a real pane title still takes precedence. Linux only, because the lookup reads `/proc`.

### Internal

- **`extension.js` is split into modules under `src/`.** The 9,400-line file is now a 140-line entry point plus 31 modules, one per concern (`tmux`, `agents`, `detection`, `sessions`, `launch`, `history`, `limits`, …); the view provider's 181 methods live in `src/view/`, grouped by feature and installed on the class prototype. A mechanical move: no behaviour change.
- **CI and lint.** `npm run check` now runs ESLint (undefined names, unused requires) before the test suite, and a GitHub Actions workflow runs it on every push and pull request and builds the VSIX.

## 0.16.6

A memory-footprint pass and small UI flow polish — no new features.

### Changed

- **History captures no longer sit in the per-agent frame cache.** A deep scrollback capture can run to hundreds of KB; it now lives only in the virtual scroller while you look at it, instead of staying cached for tab switches — which never need it, since switching back to a tab returns to the live frame anyway.
- **Bounded the two long-lived lookup caches** (path normalization, pane identities). Extension hosts run for weeks and panes killed without a shell fallback never hit their eviction path; both caches now FIFO-drop their oldest entry past a small cap.
- **The hint line teaches the two invisible shortcuts** — `Shift+PgUp` for scrollback and `Alt+Up` for prompt recall — instead of leaving them to be discovered by accident.
- Removed a redundant draft sync message on handoff mode switches.

## 0.16.5

Three small ideas lifted from harp, reimplemented light — plus usage-limit
bars that read each provider's own data, no extra app required.

### Added

- **`tmux set-option @agentmux_adopt 1` — a session can ask for a tab.** Setting the flag from a terminal or a script does what *Mirror a tmux session…* does from the + menu: the next presence pass picks it up, stores the mirror in this window's workspace state, and clears the flag so no second window can claim the same session. Any other value becomes the tab label (`@agentmux_adopt "Build server"`). Sessions AgentMux already drives or mirrors are never re-adopted.
- **Usage-limit bars in the footer** (`claudeTmux.usageLimits`, on by default). Two tiny fill bars with numbers per provider — the 5-hour window and the weekly one — next to the telemetry chips; the tooltip says which is which, when each resets, and lists every extra window a provider reports. Sources, all light and each optional by absence: Codex's `rate_limits` are read from the newest local rollout log; Claude's come from the status line payload our generated sink stashes on managed sessions, or from Anthropic's own OAuth usage endpoint when `~/.claude/.credentials.json` holds a fresh token (we never touch the Keychain and never rotate your refresh token — an expired credential just means no bar until `claude` next refreshes itself); Antigravity answers `agy -p /usage --output-format json` — its own signed-in CLI does the auth — with the most-used model group taking the bars and the rest listed in the tooltip. All of these run on one shared five-minute tick with an in-flight guard. If the [CodexBar](https://github.com/steipete/CodexBar) CLI happens to be installed, `codexbar usage --json` fills in whatever providers nothing else reached (devin, opencode subscriptions, …) — strictly additive, never required, and a provider with nothing to report simply shows no bars.
- **"Done" now survives background work honestly.** Claude Code's `Stop`/`SubagentStop` hook payload carries `background_tasks`; the generated state hook counts the running ones (monitor tasks never count — they run for good) and keeps the tab `working` until the last one closes, instead of announcing done while subagents and shells still run. A session without the field behaves exactly as before.

### Changed

- **A lighter pass over the steady-state paths.** The per-minute Codex rollout scan only looks at the last two day-directories per month (a rate_limits older than that is stale anyway) instead of a week per month; `linkifyRow` walks `childNodes` directly instead of allocating a TreeWalker per changed row; the roster iteration reuses the maintained `AGENT_IDS` list rather than re-keying `AGENTS` per call. No behaviour change — just less work on paths that run every second.

## 0.16.4

### Fixed

- **Fix: "No existing Codex sessions found for this folder" with Codex ≥ 0.157.** Codex 0.157 put `base_instructions` into the rollout's first line (`session_meta`), which grew past 20KB, while the listing read a fixed 16KB head (the telemetry tail only 4KB) and silently dropped every file whose first line did not parse. The first line is now read up to its newline (capped at 1MB). Titles come from Codex's own `~/.codex/session_index.jsonl` thread names, then from the first real user prompt (0.157 stores it as a `response_item` after AGENTS.md and `<environment_context>` injections, which are skipped), then from the id. The telemetry tail no longer blacklists a rollout whose first line failed to parse as if it belonged to another folder.

## 0.16.3

### Added

- **`claudeTmux.enabledAgents` — choose which built-in agents AgentMux shows.** A list in Settings with every shipped agent; hermes and pi are off by default, and adding them back brings their tab, presence probing and status reporting with them (a window reload applies the change). Free-mode agents from `claudeTmux.customAgents` are always shown. Tab order stays the built-in order however the list is written, and an empty or all-unknown list falls back to the default rather than leaving the side bar with no agent at all. Disabling an agent never kills anything: **Clean up this project's leftover tmux sessions** still recognizes its old sessions, and the integrations menu stops offering plugins for agents you have turned off (an already-installed integration stays listed so it can still be removed).

### Fixed

- **A tmux session mirrored from the UI no longer appears in every window.** *Mirror a tmux session…* used to write the entry into user settings, so the tab — and anything typed into it — surfaced in every AgentMux window on the machine. Mirrors added from the UI are now remembered in workspace state, local to the window that created them and impossible to leak into a shared settings file; a `session` entry written into `customAgents` by hand remains the deliberate way to share a mirror by the setting's scope. *Remove a custom agent…* now lists every place an entry can live — this window, folder, workspace and user settings — so a mirror an older version wrote into user settings can still be removed from here.
- **MCP `prompt_agent` submits by default again.** The `raw` flag reached the extension with an inverted default, so every MCP prompt was typed into the pane without pressing Enter and a default `wait` timed out in front of an unsubmitted prompt. `raw` now defaults to false, matching `agentmux prompt` and its `--raw` flag (which is now documented in `agentmux help`), and is declared in the tool schema.
- **The MCP server reports the extension's real version**, read from `package.json`, instead of a hardcoded 0.16.0.
- **Commands that name an agent refuse unknown or disabled ids** (`send`, `capture`, `wait`, `status`) instead of falling back silently to the active tab — a script asking for hermes while hermes is off would have typed into whatever tab was focused.
- **A disabled built-in id can no longer be taken by a custom agent**, and its marked panes stay claimed, so another agent's pane pattern can never adopt them.
- **Scrollback no longer freezes after the side bar is re-created.** The host now re-arms the history capture when a fresh webview reports ready, and the webview adopts an incoming `historyMode: true` instead of ignoring it — the mirror used to paint the cached live frame and then receive nothing, because content frames stop while history mode is on.
- **Entering scrollback actually lands near the live edge.** The seam write ran while the virtual spacers were still heightless, so `scrollTop` clamped to the top and a long capture opened on its oldest rows — hundreds of lines above the pane. The position is now written once the scrollable height is real, and the pending flag survives short frames so a fresh webview's cached live frame cannot consume it before the capture arrives.
- **`Alt+Shift+letter` keeps its case** (`ESC`+`A`, not `ESC`+`a` — the two are different Meta chords), the integrations menu no longer offers Claude's hook settings while claude is disabled, and the session listers read the built-in registry so a disabled agent can never turn a lookup into a throw.
- **Clearing the mirror can no longer throw on the next scroll.** Emptying the screen left the virtualized-history spacers detached; the next scroll event called `insertBefore` on an orphan and raised an uncaught error. Every clear path now drops the virtual state and any frame held back during a selection.
- **The mirror is no longer a keyboard trap.** `F6` moves focus from the terminal to the active tab (and is advertised in the hint line), `Ctrl/Cmd+Tab` is left to the workbench instead of being typed into the agent, `Alt`+letter now sends the terminal Meta sequence (`ESC` + the physical key) instead of losing the modifier, the handoff dialog's Tab loop skips hidden controls, and Enter in prompt recall picks the row that actually has focus. Recall's arrow keys are bounded to the 30 rows that are rendered.
- **Input failures stay visible.** The hint line carrying `input not delivered (reason)` was wiped by the next roster tick, ~900 ms later; transient hints now survive their advertised duration, and the hint is only rewritten when its text changes.
- **A hidden session filter no longer keeps filtering.** Switching from an agent with many conversations to one with few left the typed filter active behind a hidden input, showing "No match." with no way to clear it.
- **`esc()` escapes double quotes**, so a value reaching an HTML attribute (a custom agent's install command) can no longer break out of it.
- **The status live region stops announcing uptime every second.** The visible label still ticks; screen readers hear only real state changes, through a separate `aria-live` element.
- **OSC/DCS sequences (hyperlinks, window titles) are swallowed** instead of being rendered as stray text.
- **A background frame now carries its session name**, so switching to a warm-cached tab cannot show the previous agent's session in the footer.
- **Arbiter wording matches the behaviour** (every running agent, not "both agents") in the footer, the modal and the webview.
- **Docs:** the 0.16.0 VSIX references, the six-agent lists missing Devin, the status bar description, the `worktrees`/`notifyDone` settings and two settings that never existed (`showSparklines`, `predictiveEcho`).

## 0.16.2

A visual polish pass — still no new dependencies, still a flat stylesheet and one script file.

### Fixed

- **Scrolling no longer "escapes".** While output streamed in, a wheel gesture could be yanked back to the bottom (or to a stale position) mid-flight: `follow` only cleared when the async scroll event landed, and every frame re-wrote the saved position over the live one. Intent is now recorded on the wheel event itself; a frame never rewrites a position the user owns; programmatic scroll writes are recognised by the position they set instead of a consume-once flag that could swallow a real scroll; and reaching the bottom of the scrollback by momentum no longer ejects you from history — wheeling *past* the end (or `Shift+PageDown` at the edge) is the deliberate way back to live. Wheeling up against the top edge now also pages scrollback in even when the pane is taller than the view.

### Look

- **Layered surfaces, not shadows.** Menus, overlays, cards and chips sit on two translucent steps mixed from the theme's own foreground (`color-mix`), so every elevation stays correct in light themes too; the only real shadow left is the modal's.
- **Motion answers state, never decorates.** A background agent that finishes or needs input pops its dot once, then holds a steady coloured ring; the launcher card and the session list deal their rows in with a sub-300 ms stagger; `prefers-reduced-motion` collapses all of it. (A sliding underline and a switch fade were tried and cut: the slide streaks between tabs and the fade delayed the cached frame — switching stays a hard cut.)
- **Chrome steps back.** Footer actions and the timeline header dim until hovered, the mirror's scrollbar only exists while you scroll or hover the pane, and below ~46 px a tab keeps only its mark and state dot.
- **Tabular numerals** on every metric — uptime, sizes, timestamps — so ticking counters never shift; the chip row flashes once through the accent when the numbers change.
- **Accessible by default.** `prefers-contrast: more` strengthens hairlines and underlines; `forced-colors` keeps the semantic dots readable and adds a real outline to the active tab.

## 0.16.1

Reliability, speed and a lighter look. No new dependencies, no extra tmux processes on the live path.

### Fixed

- **`agentmux prompt --wait --until blocked` never returned.** The CLI, the MCP tool and the skill all say `blocked` where the state machine says `needs-input`, so the wait always timed out. `blocked` now maps to `needs-input`, and `--until done` (the default) also returns *immediately* when the agent stops to ask a question — the reply carries `"blocked": true` and `status: "needs-input"` — instead of making an orchestrator sit out the whole timeout in front of an idle dialog. The wait listener is registered before the prompt goes out, so a fast transition can no longer slip past it. Regression tests included.
- **Control-mode ignored caller timeouts.** Every command shared one fixed 10 s watchdog that, when it fired, killed the whole client and failed everything in flight. Commands now carry their caller's budget: a slow probe or history capture answers `timedOut` on its own, its late reply is swallowed in order, and the client keeps serving keystrokes and presence. The 10 s clock remains as the "client wedged" detector.
- **Home-directory resolution.** All `process.env.HOME` uses became `os.homedir()`; `getProjectDir()` rejects a null workspace instead of throwing; conversation delete validates its id.
- **Seven "stopped" toasts when a tmux server dies** are now one notification naming every agent, with a shortcut to session management.
- **Bounds.** IPC request lines are capped at 1 MiB; pastes over 100 KiB are refused with a visible reason (Linux caps a single argv string at 128 KiB); per-turn git diffs are throttled per agent; every one-shot child process has a default timeout.
- **MCP parity.** `prompt_agent` passes `raw`, like the CLI's `--raw`.
- `TESTING.md` exists again (README, USER_GUIDE and PUBLISHING all linked it); the Devin screen fixtures used by the test suite are tracked; runtime `.claude/agentmux/` artifacts are ignored.

### Faster

- **Presence loop parallelised.** Transcript tails and background captures for N agents ran one after another every 900 ms, competing with the active tick on the same tmux server; they now run concurrently per agent.
- **Detection throttled where it was noise.** A spinner redrawing one row 8×/s re-ran the full rule set each time. Frames whose diff touched one or two rows are examined at most every 150 ms, and the last skipped frame is always examined by the next pass, so a dialog appearing in such a frame is still seen within one tick.
- **One heartbeat per second, not ten.** A static screen used to receive a `frame` message every 80–120 ms just to refresh cursor and uptime; now only when the frame, cursor meta or pane mode changed, or once a second.
- **Resume overlay off the main thread.** Session listing (Claude, Codex) uses `fs.promises` with bounded concurrency instead of synchronous reads.
- **Workspace realpath cached** for 30 s and invalidated on folder changes, removing `realpathSync` from the typing, resize and polling paths.
- **Webview hot path.** `renderLine` copies slices instead of concatenating characters, finds CSI terminators by char code instead of a regex per byte, and emits no empty `<span>` for a reset style (a third of the row nodes on colourful TUIs). Selection state is a flag maintained by `selectionchange` instead of serialising the selection on every frame. A tab click paints once, not twice. The handoff editor syncs its text on a 200 ms debounce instead of per keystroke. Element lookups in the roster renderer are resolved once.

### Look

- **The cursor wears the agent's colour.** One CSS variable, set on switch, tints the cursor, the active tab wash and the footer chips: with several tabs open, a glance says which agent you are typing into. The mirror itself has no frame or focus ring any more — the blinking cursor is the one cue that keys are captured.
- **Footer as chips.** `80×24`, `up 2h`, `↑12k ↓3k` are hairline pills instead of one dotted sentence; capture latency is an amber ring on the status dot with the figure in its tooltip.
- **Peek at the question.** Hovering a background agent's amber tab shows the last lines of the dialog it is stuck on.
- **Keyboard.** `Alt+1…9` switches tabs (by physical key, so it works with Option on macOS); on the launcher card the bare digit starts the Nth agent, with keycaps drawn on the buttons.
- **Dense mode.** Under 340 px of height the tabs and footer tighten and the chips hide; under 240 px of width the footer keeps only the state.
- **Flat, not glass.** `backdrop-filter` blur is gone from menus, overlays and modals (it was repainted on every terminal frame while open), borders are hairlines; the handoff modal is more compact. Firefox scrollbars are styled; `button:focus-visible` is visible; long paths wrap in modal text areas.

## 0.16.0

Added **Devin** (Cognition `devin` CLI) as a first-class 7th built-in agent:

- **Full Devin CLI Integration:**
  - Dedicated tab (`DV`, `#06b6d4` cyan accent) controlling workspace session `tmux_devin_<folder>`.
  - Native session list and resume overlay via `devin list --format json`.
  - Supports continuing the latest conversation (`devin -c`) and resuming specific sessions (`devin -r <id>`).
  - Session deletion directly from the resume overlay via `devin rm --force <id>`.
  - Configurable launch arguments (`claudeTmux.devinArgs`) and session prefix (`claudeTmux.devinSessionPrefix`).
  - Native state detection rules for Devin's TUI prompts, interrupt affordances, and thinking indicators.

## 0.15.1

Bug-fix release: typing in the sidebar could silently stop reaching the agent, especially with many tmux clients and several AgentMux windows sharing one tmux server.

- **Fix: typing in the sidebar silently stopped reaching the agent when the pane was in tmux copy mode.** Scrolling an agent pane from a terminal attached to the same session (prefix+`[`, PageUp, or the mouse wheel with `mouse on`) leaves the pane in copy mode after you look away. In that state `send-keys` is consumed by copy mode, nothing reaches the agent, and `capture-pane` keeps showing the ordinary screen, so the mirror gave no hint. The presence probe now reports `#{pane_in_mode}`/`#{pane_mode}`, the input path cancels copy/view mode once before delivering keys (the ordinary keystroke path is unchanged: still one tmux command), and the hint line says "pane is in tmux copy-mode · typing here leaves it" while it lasts.
- **Fix: input could wedge or be silently lost when one tmux server is shared by many sessions and several AgentMux windows.** Every tmux invocation is now time-bounded (execFile timeout, control-client watchdog) and resolves `timedOut` instead of hanging forever — previously a single unanswered call stuck `inFlight`/`_presenceRunning` and typing died silently until reload. A timed-out capture or presence probe now skips the cycle instead of tearing down the session (no more flashing "no session" overlays or dropped tabs under load). Keystrokes go out on a dedicated execFile instead of queuing behind heavy captures on the shared control-mode FIFO.
- **Failed input now says why.** Every discarded send carries a reason (`timeout`, `transport`, `no-session`, `workspace`, `tmux`) in the hint line, the Timeline entry and a throttled line in the AgentMux output channel. Input is never replayed: a tmux client hands its command to the server as soon as it connects, so a send that timed out may still run once the server catches up, and re-sending it would type the text (and any Enter) twice. Debounced keystrokes are dropped when their pane is killed or recreated, so they can never fire into a recycled session.
- **Fix: first keystroke lost after switching windows.** Typing while the sidebar webview itself is not focused now focuses the mirror *and* delivers the key instead of only focusing.

## 0.15.0

Major release introducing **Agent-to-Agent Coordination**, **Local IPC & MCP Bridge**, **Git Worktree Isolation**, **Stall & Collision Protection**, **Built-in Agent Presets**, and **Unseen Attention Notifications**:

- **Local IPC Socket Server & `agentmux` CLI:**
  - Added an embedded, zero-overhead Unix domain socket IPC server (`agentmux-<pid>.sock`) running inside the extension host.
  - Automatically exports the active socket path to `.claude/agentmux/agentmux.sock` and in the environment (`AGENTMUX_SOCK`), allowing terminal commands and agents to query AgentMux directly.
  - Bundled a fast, dependency-free CLI executable (`bin/agentmux`):
    - `agentmux list`: View all active agents and their live lifecycle states (`idle`, `working`, `needs-input`, `done`).
    - `agentmux status [agent]`: Inspect detailed agent status, telemetry, turns, model, and active tool.
    - `agentmux read <agent> [--lines N]`: Read recent terminal output from any agent pane.
    - `agentmux prompt <agent> <text...> [--wait] [--until status] [--timeout ms]`: Send prompts to any agent with optional atomic wait until completion.
- **Model Context Protocol (MCP) Server for Agents (`bin/agentmux-mcp.js`):**
  - Agents (Claude Code, Codex, Antigravity, OpenCode, Hermes, Pi) can now drive other agents as peers via standard MCP stdio protocol.
  - Exposes tools: `list_agents`, `get_agent_status`, `read_agent_output`, and `prompt_agent`.
  - Enables true autonomous multi-agent workflows (e.g. Claude delegating tests to Codex and reading results back).
  - Bundled `skills/agentmux/SKILL.md` for zero-configuration integration in agent worktrees.
- **Unseen Attention & Smart Notifications:**
  - Distinct state tracking for background completions (`done`) and blocking prompts (`needs-input`).
  - Added native VS Code notification when an agent finishes work in the background with a single-click `"Switch to <Agent>"` button (`claudeTmux.notifyDone`).
  - Automatically clears attention markers and badge indicators as soon as the user focuses the respective agent's tab.
- **Multi-Agent Git Worktree Isolation (`claudeTmux.worktrees`):**
  - Added support for running each agent in its own dedicated Git worktree (`.agentmux/worktrees/<agent>`) on branch `agent/<agent>`.
  - Prevents write collisions, file overwrite races, and dirty git tree conflicts when running multiple agents concurrently.
  - Added commands:
    - `claudeTmux.mergeWorktree`: Merges the active agent's worktree branch back into the current branch.
    - `claudeTmux.removeWorktree`: Cleans up the agent's worktree.
  - Automatically excludes `.agentmux/` in `.git/info/exclude` to keep working directories clean.
- **Prompt Collision Prevention & Stall Watchdog:**
  - Dialog protection: programmatic prompts and handoffs are prevented from sending arbitrary text when an agent is awaiting input on a critical question/dialog (`needs-input`), avoiding accidental selection of confirmation options.
  - Stall detection watchdog: detects if a submitted prompt fails to transition the agent to `working` or change the screen within 5 seconds, logging a stall event and warning in the UI.
- **Extensible Native Agent Presets (`claudeTmux.addAgentFromPreset`):**
  - Added first-class presets for popular coding tools: **Aider**, **Goose**, **Cursor CLI**, and **Continue**.
  - One-click palette command to add any preset to `claudeTmux.customAgents` with complete detection rules, brand colors, and glyph marks with zero manual configuration.

Comprehensive performance and snappiness improvements across the input pump,
webview terminal rendering, presence detection, and background telemetry:

- **Near-zero input latency with static hex lookup table:** Eliminated array spreads, map callbacks, and per-byte string allocations on the keystroke critical path (`sendInputData`) using a precomputed 256-entry hex lookup table.
- **Hardware-accelerated cursor movements:** Switched cursor placement from layout-invalidating `left`/`top` CSS styles to GPU compositor transforms (`translate3d`), eliminating browser reflows on every keystroke and cursor position update.
- **Fast-path ANSI decoding:** Lines without escape sequences bypass character-by-character loops, regex scans, and style object allocations, speeding up terminal row rendering by up to 70%.
- **Eliminated continuous string joins on delta frames:** Stored line arrays directly in the delta frame cache instead of executing `liveLines.join('\n')` on every keystroke/delta change, significantly reducing memory allocations and GC churn during active sessions.
- **DOM node recycling across tab switches:** Switching between agent tabs now reuses existing row elements in place instead of clearing and rebuilding 30–50 DOM nodes, making tab switching instant.
- **Bypassed layout thrashing in linkification:** Path detection checks in-memory raw strings (`raw.indexOf('.') >= 0`) before accessing `row.textContent` and spawning DOM `TreeWalker` passes.
- **CSS containment on terminal rows:** Added `contain: layout inline-size` to `#screen .row`, preventing line updates from triggering layout recalcs across the entire screen container.
- **Concurrent agent presence checks:** Replaced serial `for..of` presence queries with `Promise.all()`, probing all configured agents in parallel and cutting presence poll latency by ~80%.
- **Non-blocking async telemetry I/O:** Converted `TranscriptTail` scans and reads (`newestClaude`, `newestCodex`, `readAppended`) to asynchronous `fs.promises`, preventing synchronous disk I/O from freezing the Node.js Extension Host event loop.
- **Optimized status metadata updates:** Guarded DOM updates to the status footer so `textContent` and `title` are only modified when values actually change.
- **Refined visual design with zero-overhead styling:**
  - Added sub-pixel font smoothing (`-webkit-font-smoothing: antialiased`) and `optimizeLegibility` for razor-sharp terminal text on Retina/HiDPI displays.
  - Native editor selection styling (`#screen ::selection`) matching the active VS Code theme.
  - Slim, discreet custom scrollbars for all scrollable views and overlays.
  - Switched state pulse and shimmer animations to GPU compositor transforms (`scale`/`opacity`), eliminating expensive continuous `box-shadow` repaints.
  - Modern glassmorphism backdrop blur on modals, popup menus, and the prompt recall overlay (`backdrop-filter: blur()`).
  - Tactile micro-hover pill highlights on clickable file paths (`.path-link`).
  - Tabular monospace typography for status metadata, preventing layout jitter as token and time counters update.

## 0.14.0

One theme: knowing what an agent is actually doing. Screen detection used to
throw every pattern at the last 12 lines of the pane and take the first hit —
which is why typing *"do you want to delete the old migrations?"* into Claude's
prompt box turned the tab orange. The engine was rebuilt around the idea that
**where** a phrase appears is what decides its meaning, taking its shape from
[herdr](https://github.com/herdrdev/herdr), whose per-agent detection manifests
solve the same problem for 21 agents.

- **Every rule now names the region it is matched against**, because where a phrase sits is what decides its meaning. `body` is the tail with the prompt box cut out of it and is the default for needs-input rules — so what you type can no longer impersonate what the agent asks. `foot` is the last five lines, where a TUI pins its mode line. `head` is the first twenty, where first-run banners live. There are also `prompt`, `dialog` (below the last rule the TUI drew), `tail`, `screen` and `title`.
- **A rule can freeze the status instead of setting one.** Opening Claude's transcript with Ctrl+O, or the model picker, replaces the bottom of the frame with chrome that describes itself and not the agent: nothing matched, the frame stopped changing, and the decay timer quietly walked a working agent down to *done* and then *idle* while it was still working. Those screens are now `hold` rules — the status is frozen until the covering UI goes away.
- **Rules carry a priority and can guard themselves.** They are evaluated highest first, so a broad low-confidence rule can coexist with a narrow high-confidence one instead of racing it. An entry may be one pattern, several that must **all** match, or `{ region, priority, match, any, not }` — and `not` is what lets a broad rule stay broad: Claude's live turn line and its finished line begin with the same glyph.
- **The pane title is read as a state channel.** A TUI that animates its own title reports its status better than any screen scrape can infer it, it costs nothing (the title already rides along with every presence poll, whether that pane's frame is being captured or not), and it works for panes AgentMux never launched, where no hook could have been installed. Title rules outrank everything else and ship for Claude, Codex and Hermes.
  - Measured rather than copied, and the measurement changed the design: on the versions installed here **only Claude and pi write a title at all** — Codex, Hermes and OpenCode leave it at the hostname or at a constant — and Claude Code v2.1.252 writes `✳ <summary>` where that prefix **never changes**. Sampled every 200 ms across a full 12-second turn, and again across twenty minutes of continuous work, it stayed `✳` throughout; only the summary text was rewritten. So there is deliberately **no idle rule** for the title: reading `✳` as idle would drag a working agent to *done* on every poll. The working and blocked markers ship anyway, since they are unambiguous on versions that do emit them and simply never match on versions that do not.
- **Three new rules for Claude, all measured on a live v2.1.252 pane.** A backgrounded shell keeps running after the turn ends — the mode line reads `⏸ manual mode on · 1 shell · ← for agents` with no interrupt affordance anywhere, and used to decay straight to idle while the work was still going. The live turn line above the prompt box (`· Spinning… (8s · ↓ 494 tokens)`) reads as working, guarded against the finished line it resembles. And Codex's first-run *"Do you trust the contents of this directory?"*, which sits at the **top** of the frame where no tail rule could ever reach it, now reads as needs input.
- **Add "AgentMux: Explain a captured screen".** A rule that misfires is gone by the time anyone looks at it, so detection has to be answerable offline. Capture a pane to a file (`tmux capture-pane -p -t =<session>: > screen.txt`) and this prints the regions the frame was cut into and what **every** rule made of them — matched, missed by which pattern, vetoed by which guard, or matched but outranked — with no tmux involved. It works on a screen captured on another machine or pasted into a bug report. *Explain the active agent's state* gained the same breakdown. Five real Claude screens are committed under `test/screens/` and the test suite asserts against them.
- **Only Claude's rules were narrowed.** Moving a rule into a tighter region can only *lose* a state, so it is done where the screen was actually measured: Claude (measured live), Codex and Hermes (corroborated — herdr's own measured manifest reads Codex's working line out of the bottom 3, and Hermes' status and input lines are the last two before its closing rule). OpenCode's and Antigravity's working rules were **left as wide as they were**, because nothing here measured them and herdr matches both against the whole recent screen.
- `claudeTmux.detectionRules` covers all of it: regions, priorities, `any`/`not` guards, `hold` rules and title rules are all overridable per agent, and a provided list still REPLACES the built-in one, so `[]` disables a noisy rule.

### Free mode you can find

- **The ＋ at the end of the tab strip now opens onto free mode too.** Under the agents it can start or resume, behind a rule, it offers **Mirror a tmux session…** and — once you have one — **Remove a custom agent…**. Free mode shipped in 0.13.0 but lived only in the command palette, which meant knowing its name to use it.
- **The ＋ no longer disappears when every agent is running.** It used to hide itself once there was nothing left to start, which removed the only in-UI route to free mode at exactly the moment a full side bar makes you want another tab.
- The mirror list filters out sessions AgentMux already drives, so it can legitimately come back empty and say so. Both docs now name that dead end and how to get past it, because it reads like a broken feature rather than an empty list.

## 0.13.0

A sixth agent, a way to add a seventh without a release, and a sustained push on
the thing everything else rests on: knowing what an agent is actually doing.
Several of the state-tracking changes came from reading
[workmux](https://github.com/raine/workmux), which solves the same problem from
the other direction (many worktrees, one agent each).

### pi joins as the sixth agent

- Add **pi** (Earendil, `pi`) on the same footing as the others: its own tab, tmux session (`tmux_pi_<folder>`, `claudeTmux.piSessionPrefix`), launch arguments (`claudeTmux.piArgs`), presence and status tracking, input pump, handoffs in both directions, arbiter participation, Pair Mode, status bar item, timeline events and preflight check.
- **pi reports real lifecycle state.** AgentMux installs a pi extension (`~/.pi/agent/extensions/agentmux-state.ts`, honouring `PI_CODING_AGENT_DIR`) that maps `agent_start`, `agent_settled`, `tool_execution_start/end` and `ui_prompt_start/end` onto the same tmux pane options Claude's and Codex's hooks use, and records the session id from `session_start`. It uses `agent_settled` rather than `agent_end` because pi may still auto-retry, auto-compact or drain queued messages after a run ends — settled is the event its own docs point status integrations at. Inert by design: the factory returns immediately unless `AGENTMUX=1`, so a `pi` you start yourself is untouched.
- Resume reads pi's own per-directory JSONL transcripts (`<agent dir>/sessions/--<cwd>--/<timestamp>_<uuid>.jsonl`), so the overlay gets a real conversation list with `/name` titles, and the delete button removes the transcript. **Resume previous session** runs `pi --continue`; a pick resumes with `pi --session <id>`. Both are workspace-anchored by pi's own lookup order — `--continue` reads only this directory's session dir, and `--session` resolves an id against the current project before any global search, while every id offered comes from this project's dir. Transcripts whose recorded `cwd` is elsewhere are dropped outright: a resumed pi adopts the cwd in its own header, so offering one would move the agent out of the project.
- `claudeTmux.piArgs` defaults to **empty**, and deliberately so. Unlike the other five, pi has no permission flag to bypass: it ships no sandbox and no per-tool approval prompts, so the agent already acts freely with no argument at all. The one prompt pi does show is a first-run *project trust* question — whether to load the repository's own `.pi` settings, extensions and skills — which is a different decision from "let the agent work", and it is answered once per folder in the pane. Add `-a` to answer it automatically for every run.
- Verified in a live pane: `pane_current_command` really is `pi`, and it does not use the alternate screen, so the mirror keeps real tmux scrollback. Its screen rules cover what the extension hook cannot see — pi's own pickers are not extension UI, so `ui_prompt_start` never fires for them: the first-run "Trust project folder?" prompt and both picker footers read as needs-input. The working rule requires the `Working...` label next to the interrupt hint, because pi's startup banner prints `escape interrupt · …` and stays in the visible frame until the conversation scrolls it away.

### Free mode — add an agent without a release

- **`claudeTmux.customAgents`** declares extra agent tabs in settings. Two shapes: `{ id, label, command, args }` gives AgentMux a new agent it manages exactly like a built-in (own tmux session, presence, status, input, handoffs, arbiter, cleanup, optional `resume` command templates, `pane` adoption regex and `detection` rules); `{ id, label, session }` **mirrors a tmux session you started yourself**.
- A mirrored session is the one tab not tied to the workspace root — you named it explicitly, so showing it is the point — and in exchange nothing destructive can reach it: AgentMux never creates it, never restarts it, never resumes over it, never offers it in bulk kill, and never lists it as a leftover to clean up. Killing it is still possible from the single Kill command, which says plainly that AgentMux did not create it. It also does not join arbiter rounds: a round demands a marked answer from every participant and fails as a whole if one cannot give it, and what runs in a session you started yourself may not be an agent. Handoffs to it remain available — those pick a target explicitly.
- **Add "AgentMux: Mirror an existing tmux session (free mode)…"** — pick from the running tmux sessions, give the tab a label, and the entry is written to settings for you. **AgentMux: Remove a custom agent…** undoes it, leaving the tmux session running. Both edit whichever settings scope already defines the list, and offer a window reload, since the roster is built once at activation.

### Ground truth: what each agent is really doing

- **Codex reports its whole lifecycle, not just "done".** Codex 0.147+ ships a Claude-shaped hook system, and AgentMux now uses it: `UserPromptSubmit`, `PreToolUse` and `PostToolUse` report **working** with the running tool, `PermissionRequest` reports **needs input** — real approval detection instead of a guess at prompt wording — and `Stop` reports **done**. `SessionStart` records the conversation id without claiming the session finished. Until now Codex's only ground truth was the `notify` program, which can say nothing but `done`.
  - Verified against the CLI itself, not inferred: the hook set registers, `codex exec` prints `hook: <Event>` as each one runs, and a hook whose command is a quoted path **containing a space** executes correctly — so the macOS `Application Support` path is safe.
  - The hooks are passed per launch with `-c`, never written into your `config.toml`; the same containment as the notify program before them.
  - **Codex asks once to trust them** ("N hooks need review before they can run" — press `t`), recording a hash in `config.toml`. The commands AgentMux generates are stable, so that question comes up once per machine; changing the set in a future release costs one more `t`. That prompt is also a detection rule, so the tab says *needs input* instead of looking stuck. `notify` is kept alongside as the fallback that still reports `done` if you decline. Turn the hooks off with `claudeTmux.codexHooks`.
- **Fix: an OpenCode subagent finishing marked the whole pane done.** OpenCode runs subagents as child sessions that emit their own idle events, and the plugin reported the first one it saw — so the tab went green while the parent was still working. It now tracks every session and reports the **aggregate** (anything waiting wins, then anything working, otherwise done), ignores the stale trailing `busy` OpenCode emits after an `idle`, serializes its writes so two updates cannot land out of order, and understands `session.status`, `question.asked`/`question.replied` and `session.deleted`. The test drives the real plugin source through the event sequence rather than pattern-matching it.
- **A pane running an interpreter is no longer guessed at.** `node` was an alias for Claude, which made every Node process in the workspace read as a Claude agent — `npm run dev` in a tmux session rooted here would appear as an agent tab AgentMux types into. Interpreters (`node`, `python`, `bun`, `deno`, …) now count as **unidentified**, and only the pane title, which a TUI sets deliberately, may resolve one. The classification is sticky per pane, because Claude rewrites that title with the conversation summary as work goes on and re-deriving it every poll would make an adopted agent blink out of the side bar.
  - A bare version string as the pane command (some Claude builds report `2.1.118`) is recognised as Claude, and pi — which sets its title to `π - <folder>`, measured live — is recognised by that mark on setups where it reports as `node`.
  - Measured, not assumed: **Hermes runs as `python` and leaves the tmux title at the hostname**, so neither signal identifies it and a Hermes started outside AgentMux is still not adopted. Claiming `python` anyway would hand every Python process an agent tab.
  - **The pane title is now shown.** Claude puts the conversation summary there, so it appears in the tab tooltip and in *Explain the active agent's state*, for free — presence already read it.
- **Session identity is harder to spoof.** What a handoff pins now includes the pane's shell pid and the tmux **server** pid alongside the creation stamp and launch generation, so a recreated pane or a restarted tmux server can never pass for the pane that was validated. `session_created` has one-second resolution and an adopted agent carries no generation at all, so neither was sufficient alone. Handoffs pinned by an earlier version are still honoured on the pair they did record.
- Claude's first-run folder-trust dialog is a detection rule too. It defaults to **No, exit**, appears before any hook can report state, and left the tab looking merely stuck; it now reads as *needs input*.

### Fixes

- **Session naming on tmux 3.4.** The `<base>-<hash>` name exists only to avoid attaching to a session another project already owns, and the check for "is this name free?" relied on tmux failing for a missing target. tmux 3.4 instead answers a missing `=name:` target with exit 0 and an empty line, so *every* new session was named `<base>-<hash>` even when the plain name was free. Empty output now means "absent". Sessions an affected tmux already named that way are adopted rather than orphaned: when the plain name is free, AgentMux checks for a hashed session belonging to this workspace and keeps using it.
- **Shift+Enter is a newline again.** The mirror encoded every Enter as a plain carriage return, so Shift+Enter submitted the prompt instead of breaking the line — in all six agents. There is no universal encoding for a modified Enter, and sending the wrong one types visible garbage into the input box, so each agent's sequence was **measured in a live pane**, one candidate at a time: Claude, Codex and OpenCode read CSI-u (`\x1b[13;2u`); Hermes, pi and Antigravity read xterm modifyOtherKeys (`\x1b[27;2;13~`). An agent with no verified sequence keeps the carriage return it had, so nothing regresses. The bytes go in raw through `send-keys -H`, which is why this needs no `extended-keys` line in your `~/.tmux.conf` — the setting pi's own docs ask for is about tmux translating keys, and AgentMux never asks it to. A free-mode agent can declare its own with `modEnter`.
- **A failed launch names the real cause.** "Cannot start Pi in tmux session tmux_pi_x" left you to guess; the overwhelmingly common cause is that the CLI is simply not on PATH. AgentMux re-probes on failure and says so, with a button that copies the install command.

### Getting around, and driving it from elsewhere

- **Go to the agent that needs you.** With six or more tabs, "next agent" is rarely what you want. `claudeTmux.gotoAttention` (**Ctrl/Cmd+Shift+Alt+A**) jumps to the agent that is blocked on you, or failing that the most recent completion; `claudeTmux.lastAgent` toggles back to where you came from; `nextAgent`, `prevAgent` and `jumpAgent` walk the running agents. Clicking the status bar item now goes to the agent that wants you when there is one, and only falls back to cycling.
- **AgentMux is scriptable.** Four commands that take arguments and **return values**, so it can be driven from a keybinding, a task or another extension: `claudeTmux.send` (`{agent, text, submit}`), `claudeTmux.capture` (`{agent, lines}` → the pane text), `claudeTmux.status` (`{agent}` → present/status/tool/title per agent) and `claudeTmux.waitFor` (`{agent, status, timeoutMs}`), which makes *send → wait for done → capture* a three-line script. They are held to the same rules as the side bar — workspace check, Pair Mode lock, handoff freeze — and return the reason for a refusal instead of swallowing it. `waitFor` and `status` read the pane directly when the side bar is closed, since the presence loop only runs while the view exists.
- **Add "AgentMux: Agent integrations: show, install or remove…".** Every file AgentMux can write outside its own storage in one inspectable list — where it lives, whether it is installed *and current*, and what it is for — with install, reinstall, remove and reveal. Content is compared, so a file left behind by an older version reads as **out of date** instead of silently doing the wrong thing. The Codex hooks are listed too, marked as launch arguments rather than a file, because they are not one.

### Look

- **Six tabs no longer look the same.** Each agent gets a product colour and a two-glyph mark, taking the idea from workmux. The colour rides the 2 px underline the tab already had — 34% at rest, full strength when active — so it costs no horizontal space, which is the whole problem in a side bar where six labels ellipsize to "Cl…" and "Co…". Below 78 px the label gives way to the mark (`CC`, `CX`, `OC`, `HR`, `π`, `AG`), so the narrowest strip gains the most. The same colour leads every entry in the launch menu. Vendor colours where the product publishes one; the rest chosen to stay distinct. A free-mode agent gets a hue derived from its id — stable, and inside the built-in palette's range — and both are overridable with `accent` and `mark`.

### Hermes

- **Per-project profiles.** Each workspace runs Hermes in its own profile (`~/.hermes/profiles/<slug>`) — separate config, memory, skills, cron, plugins and session store — so two open projects never leak knowledge into each other. Routing is `HERMES_HOME` pointing at the profile directory (verified in `hermes_cli/config.py`: `HERMES_PROFILE` alone is only a kanban author label, so both are set). The profile is created on first launch by cloning the active one, the sticky default is never changed, and a failure degrades to running on the default profile rather than blocking the launch.

## 0.12.0
- Add **Hermes** (Nous Research, `hermes`) as a fifth agent on the same footing as the others: its own tab, tmux session (`tmux_hermes_<folder>`, `claudeTmux.hermesSessionPrefix`), launch arguments (`claudeTmux.hermesArgs`), presence and status tracking, input pump, handoffs in both directions, arbiter participation, Pair Mode, status bar item, timeline events and preflight check.
  - Resume uses the CLI's own store: **Resume previous session** runs `hermes --continue --in <workspace>` (workspace-scoped most-recent), and a known id or title resumes with `hermes --resume <id> --in <workspace>`. The `--in` pins the agent to the open project — Hermes would otherwise `cd` into the resumed session's recorded directory on resume (verified against `hermes_cli/main.py`: `--in` sets `no_restore_cwd`), so a session from another folder can never pull the agent out of the workspace. The overlay's conversation list is parsed from `hermes sessions list --workspace <dir>` — column boundaries come from the table's header, so titles with spaces are safe — and the delete button runs `hermes sessions delete <id> --yes`. `hermes sessions browse` remains available inside the pane.
  - `claudeTmux.hermesArgs` defaults to `--cli`, the classic REPL, so the mirror keeps real tmux scrollback — the same reasoning behind Codex's `--no-alt-screen` default. Switch it to `--tui` for the Ink interface, at the cost of scrollback (alternate-screen apps keep none).
  - `--yolo` ("bypass all dangerous command approval prompts") is included in the default arguments, matching the full-access defaults of the other agents; remove it to be prompted. The persistent policy remains `approvals.mode` (`manual` / `smart` / `off`) in `~/.hermes/config.yaml` — AgentMux never writes that file.
  - Screen detection rules come from a live pane: a running turn is recognised by the interrupt affordance its input line shows (`msg=interrupt` / `Ctrl+C cancel`), which is stabler than the status-bar glyphs (`⏱` vs `⏲` differ by one codepoint).
  - Known limitation: Hermes runs as `python`, so `pane_current_command` reads `python` and a Hermes started OUTSIDE AgentMux is not auto-adopted. Sessions AgentMux launches are unaffected — they are identified by their pane marker. Aliasing `python` was rejected deliberately: it would let any Python process be claimed as an agent.
- **OpenCode reports real lifecycle state.** AgentMux now installs an OpenCode plugin (`~/.config/opencode/plugins/agentmux-state.js`) that maps `session.idle`, `permission.asked`, `message.updated` and `tool.execute.before` onto the same tmux pane options Claude's and Codex's hooks already use — so OpenCode's tab shows ground truth instead of a guess, and `session.created` records the session id for exact resume. It is the only file AgentMux writes into another tool's config, so it is inert by design: every launch is marked `AGENTMUX=1` and the plugin does nothing without it, leaving an `opencode` you start yourself untouched. Remove it any time with **AgentMux: Remove agent integrations**.
- **Screen detection is per-agent and user-editable.** The single hardcoded regex that judged all agents is replaced by declarative per-agent rules, including ones observed from each TUI (Antigravity's trust prompt, `esc to interrupt` as a working signal). Override any of them with `claudeTmux.detectionRules` — a supplied list replaces the built-in one, so a noisy rule can be deleted, not just added to. Hook-reported state still wins whenever it exists.
- **Add "AgentMux: Explain the active agent's state".** Prints, to an output channel, which signal decided the current status — hook vs screen rule vs decay — the exact rule that matched, every rule loaded for that agent, the pane command, session identity and transport. Status was almost entirely un-inspectable before this.
- **Add "AgentMux: Clean up this project's leftover tmux sessions…".** Clears leftovers inside the folder you have open — sessions from a renamed prefix (including the pre-0.10.2 `tmux_`/`codex_` names) or from an agent replaced by a restart. It is scoped by a hard rule: a session qualifies only when its tmux `session_path` **is this workspace root**, so another project's sessions can never be listed, not even when their folder is gone; control clients are excluded outright. Nothing is pre-selected, sessions AgentMux did not create are never listed, and ownership is re-verified immediately before each kill, so a stale snapshot cannot reach outside the project either.
- **Delete past conversations from the resume list.** Each entry in the overlay gets a delete button, using whatever the agent supports: `opencode session delete <id>`, `hermes sessions delete <id> --yes`, or removing the Claude/Codex transcript. Always confirms first.
- **Add `claudeTmux.ansiPalette`.** Set it to `terminal` to render the mirror with the classic xterm palette — the colours the program actually asked for — instead of remapping them onto the VS Code theme (`theme`, still the default).
- **Resume is anchored to the open project for every agent** (verified against each CLI): Claude (`claude --resume`) and Codex (`codex resume`) stay in the current directory, so the tmux `-c <workspace>` start directory already keeps them in the project root; Hermes would `cd` into the session's recorded directory, so its resume commands pass `--in <workspace>`; OpenCode binds a resumed session to its stored `directory`, so the resume list now drops any session not rooted in the workspace (the `directory` field, belt-and-braces on top of the already cwd-scoped list). An agent may `cd` elsewhere to inspect files — the tmux session itself stays rooted in the workspace.
- **Lighter chrome.** The five per-agent status bar items are one consolidated item: the active agent's live state, every present agent in the tooltip, a warning tint when any agent waits for input, and click-to-cycle focus across the agents that are running (`claudeTmux.statusBarItems` still disables it). The sidebar title bar drops to three actions (Attach, Handoff, Kill); Restart, Kill pick and Clean up leftovers stay in the command palette and the webview's own launch menu.
- **The agent registry now carries install hints, launch-arg composition and conversation deletion** (`installCmd`, `launchArgs`, `deleteConversation` per agent in `extension.js`). Preflight no longer hardcodes per-agent install commands in the webview, `launchArgs` has no per-agent branch left, and deleting a past conversation is one registry line per agent (including `hermes sessions delete`).
- Fix `claudeTmux.detectionRules` documentation to include `hermes` as a key (the description still listed the four pre-Hermes agents).

## 0.11.1
- Add **OpenCode** (`opencode`) as a fourth agent, on the same footing as the others: its own tab, tmux session (`tmux_opencode_<folder>`, `claudeTmux.opencodeSessionPrefix`), launch arguments (`claudeTmux.opencodeArgs`, default `--auto`), presence and status tracking, input pump, handoffs in both directions, arbiter participation, Pair Mode, status bar item, timeline events and preflight check.
  - OpenCode publishes its own session index, so unlike Antigravity it gets a real resume list: the overlay is filled from `opencode session list --format json` (run in the workspace) and resumes a pick with `opencode --session <id>`, while **Resume previous session** runs `opencode --continue`. The JSON is parsed defensively across field names and degrades to "no list offered" rather than breaking the overlay.
- Fix a preflight false negative that affected any CLI installed by a `~/.bashrc` PATH export — OpenCode's installer among them. The check ran the login shell non-interactively (`-lc`), and `~/.bashrc` returns immediately for non-interactive shells, so the CLI was reported "not on PATH" even though the interactive shell tmux starts finds it and the agent launches fine. Missing agents are now re-probed with `-lic`; the fast non-interactive probe still runs first.
- `runFile` accepts an optional timeout, used to bound the new third-party CLI probes.

## 0.11.0
- Add **Google Antigravity** (`agy`) as a first-class third agent, working exactly like Claude and Codex: its own tab, tmux session (`tmux_agy_<folder>`, `claudeTmux.antigravitySessionPrefix`), launch arguments (`claudeTmux.antigravityArgs`, default `--dangerously-skip-permissions`), presence and status tracking, input pump, handoffs in both directions, arbiter participation, Pair Mode, status bar item, timeline events and preflight check.
  - Resume mirrors what the CLI actually offers: Antigravity keeps conversations in a local database instead of readable per-folder transcripts, so the overlay shows no conversation list and **Resume previous session** runs `agy --continue`; a known ID resumes with `agy --conversation <id>`.
  - Antigravity exposes no hook/notify mechanism, so its live state comes from the existing frame-diff heuristic rather than the tmux pane-option hooks Claude and Codex use.
- Generalize the whole extension from a hardwired pair to an agent registry: tabs, launch menu, launcher buttons, per-agent state, preflight and the webview roster are now generated from it, so the two-agent assumption is gone from both the host and the webview.
- Handoffs now let you pick the peer. With more than two agents the details step offers a **Hand off to** selector (running agents first); a findings round-trip keeps its pinned target and ignores re-point attempts.
- Arbiter rounds now include every *running* agent instead of requiring exactly two: at least two must be running, all of them must be back at their prompts, and agents that are not started simply sit the round out. The verdict lists one answer block per participant.
- Recognizing an agent started outside the extension is now registry-driven and no longer cross-claims: a pane already marked for one agent can never read as another.

## 0.10.2
- Fix the mirror cursor sticking to the top-left corner and the frame jittering up/down on hosts whose tmux octal-escapes control characters in `display-message` output (e.g. tmux 3.4 on Ubuntu 24.04, typical Remote-SSH targets): the `\x1f` cursor-meta sentinel can arrive as the literal text `\037`, so the meta never parsed, the cursor defaulted to (0,0), and the unstripped meta line rendered as an extra changing bottom row that made the view scrollable and re-pinned the follow scroll on every tick. Both sentinel forms are now parsed and stripped; wheel-up scrollback and the footer size/uptime/hist chips work on these hosts again.
- The webview now hides the cursor when no cursor meta has been parsed instead of painting it at the top-left corner.
- Control-client deaths (watchdog kill, tmux exit) are now marked as transport failures and idempotent commands retry once over execFile, so a wedged control client no longer flashes the "no session" overlay, raises false "stopped" toasts, or reads as failed input. Input commands are never retried — nothing is ever replayed.
- Speed up the resume-session list: transcripts are no longer read in full; a head chunk yields the title, a tail chunk the newest `/rename`, and file mtime stands in for last activity. Large transcript folders no longer freeze the overlay.
- Background tab captures now carry cursor meta, so switching agents paints the cached frame with a correctly placed cursor instead of a stale one.
- Programmatic scroll writes now use a consume-once flag tied to the event they cause, instead of timing-dependent set/clear around a frame callback.
- Default tmux session prefixes are now `tmux_claude_` (Claude) and `tmux_codex_` (Codex). If you relied on the old defaults (`tmux_`, `codex_`), running sessions keep their old names — set `claudeTmux.sessionPrefix` / `claudeTmux.codexSessionPrefix` back to the old values, or finish those sessions before updating.

## 0.10.1
- Fix intermittent unresponsive typing on some tmux versions: the control-mode client now writes one command per control line instead of ';'-fused lines. Fused lines yield a version-dependent number of `%begin` reply blocks, which desynchronized the reply queue — keystrokes stalled until the 10s watchdog killed the client and dropped everything in flight, and the `\x1f` cursor-meta line leaked into the rendered frame as an incrementing number line under the agent's footer (also mispositioning/hiding the mirror cursor).
- Strip any leaked meta line from frames as defense in depth, and never mistake legitimate pane bytes for the sentinel.
- Input suspension around session operations is now depth-counted and watchdog-released, so a wedged tmux call can no longer swallow typing forever.
- Slim down: removed the per-tab activity sparklines, the predictive keystroke echo overlay, and the experimental vendored xterm.js renderer (~490 KB) with their settings (`showSparklines`, `predictiveEcho`, `renderer`). tmux already does the terminal emulation; the DOM mirror stays the single renderer.

## 0.10.0
- Fuse the pane capture and cursor/size metadata into one tmux invocation per tick: cursor position is now always exactly as fresh as the frame it describes and the live path costs a single process.
- Add a persistent tmux control-mode client (`claudeTmux.transport`, default `auto`) that replaces fork/exec-per-command and pushes output notifications via format subscriptions on the active pane; a `pipe-pane` FIFO tap is the fallback event source and classic polling remains the watchdog. Failed in-flight input is reported, never replayed.
- Make the refresh loop adaptive: hot while typing or output streams, configured rate normally, slow decay when static, watchdog-only when a push source is live.
- Ship background presence captures to the tab cache, so switching agents paints an at-most-seconds-old frame instantly.
- Transport small screen changes as per-line deltas with sequence-checked resync; the webview patches only the changed rows.
- Add display-only predictive local echo (mosh-style), virtualized rendering for large history captures, Cmd/Ctrl+click file:line links that open in the editor, Alt+Up prompt recall (host-reconstructed, ESC-safe), per-agent activity sparklines and a first-run environment checklist.
- Ground-truth agent state via generated Claude Code hooks and a Codex notify program stamping tmux pane options (heuristic remains the fallback); the footer, tabs, per-agent status bar items and richer view badge now show state, elapsed time, current tool, token/turn telemetry from local transcript tails, and per-turn git deltas.
- Raise an actionable notification when a background agent asks a question; numbered menu options become identity-pinned answer buttons (explicit, never automatic).
- Record session, turn, input-discard, handoff and arbiter events to `.claude/agentmux/ledger.jsonl` with a Timeline overlay; a delivered handoff now survives an extension-host restart as manual-accept only.
- Move the handoff exchange onto the `.claude/agentmux` file channel (briefing file + short pasted pointer + ACK file) with the pane-marker block as automatic fallback; `.claude` remains the agents' only coordination medium and Codex's rule bridge now skips the transient channel directory.
- Enrich the briefing capsule with recent commits, capped real diff hunks, the task file, an opt-in trust-gated verify command's output and best-effort conversation resume pointers.
- Add a findings round-trip after review-mode handoffs, native Codex session listing/resume from `~/.codex/sessions`, and an arbiter mode that asks both agents in parallel and makes the chosen winner the Pair Mode writer.
- Set the agent sessions' tmux status-right to compact AgentMux facts for real-terminal attachers, and add an experimental vendored xterm.js renderer (`claudeTmux.renderer`, default `dom`).

## 0.9.0
- Rename the public extension to **AgentMux — Claude & Codex in tmux**, preserving the installed extension ID and `claudeTmux.*` settings.
- Add an optional user-details step before source-agent handoff generation; the initial click no longer contacts either agent.
- Preserve the generated full-message review before delivery and rehydrate the preliminary details after a webview reload.
- Extend the footer with scrollback size, attached tmux clients and a lag warning without adding a live-path process.

## 0.8.0
- Rebrand the public extension as **PairMux — Claude & Codex in tmux** while preserving the installed extension ID and `claudeTmux.*` settings.
- Replace generic terminal-tail handoffs with source-authored, target-specific briefings, fresh repository facts, editable Continue/Review modes and transaction validation.
- Add best-effort target acknowledgement with a manual-accept timeout path and no automatic resend.
- Replace chained input batches with a one-in-flight pump that merges pending input under tmux/SSH backpressure and reports delivery failures.
- Restore terminal control keys, improve Unicode/IME handling and preserve byte order for UTF-8 input.
- Reduce idle tmux churn with combined session verification, cached metadata, slower hidden polling and lazy background capture.
- Coalesce resize requests, cache the last frame per agent for instant tab switches and avoid repeated font measurement during sidebar drags.
- Add persistent per-agent completion attention, restart confirmation, session-stop feedback and focused keyboard/ARIA improvements without adding visual chrome.

## 0.7.1
- Fix sluggish typing introduced in 0.6.0/0.7.0: keystrokes no longer re-verify the tmux session identity on every flush. The presence loop keeps a short-lived verified-session cache, so the input hot path is back to a single `tmux send-keys` per flush (as in 0.5.x) while keeping the workspace-isolation safety checks.
- Reuse the cached session identity in the refresh tick, cutting background tmux process spawns roughly in half.
- Cache workspace realpath lookups briefly instead of hitting the filesystem on every keystroke.

## 0.7.0
- Start and resume Codex in Full Access by default, with an explicit safety setting.
- Instruct Codex to read every Markdown rule recursively under workspace `.claude/` by default.
- Batch and serialize per-agent input, preserve the keydown target, and update terminal rows incrementally to remove Codex input lag.
- Capture only the live pane during polling and load bounded scrollback on demand.
- Show Claude and Codex tabs only for matching live workspace sessions, with launcher controls for absent agents.
- Add discreet heuristic animations for working, finished, needs-input and idle states, including reduced-motion support.
- Add sequential Pair Mode with an editable handoff, Review only / Review & Fix modes, source context, git summaries and a single-writer input lock.
- Disable implicit Claude auto-resume by default so opening the view does not create a tab unexpectedly.
- Add automated coverage for launch flags, batched input, UTF-8 paste, lazy history, state detection and exact editable handoff text.

## 0.6.0
- Added Claude and Codex tabs backed by independent persistent tmux sessions.
- Added workspace-path validation and exact tmux targets to prevent cross-project attach, input or kill.
- Added stable path-hash disambiguation for projects sharing the same basename.
- Added bounded scrollback, mouse/scrollbar navigation, keyboard scrolling, auto-follow and per-tab scroll positions.
- Added Codex start and cwd-filtered native resume flow with configurable arguments.
- Restricted the manage command to the current workspace's Claude and Codex sessions.
- Removed the unsafe `$HOME` fallback when no workspace folder is open.
- Updated names, commands, settings, install documentation and the VSIX smoke-test checklist.

## 0.5.2
- Auto-resume the folder's most recent conversation on open is now the default
  (set `claudeTmux.autoResume` to false to always show the chooser).

## 0.5.1
- Final app icon (iOS-style terracotta logo).

## 0.5.0
- **Manage / kill tmux sessions…** command — multi-select any of your tmux
  sessions and kill them (only your own are ever listed).
- **Activity badge**: when Claude updates while the view is hidden, the
  activity-bar icon shows an unread count.
- **Search filter** in the session chooser (appears with 6+ sessions) and
  **relative timestamps** ("2h ago").
- **Copy-friendly**: the mirror no longer refreshes while you have text selected,
  so you can select and copy output.
- **Richer status footer**: session name · pane size · uptime · live/idle/stopped.
- **Configurable cursor** (`block` / `bar` / `underline`) and **auto-resume** of
  the most recent conversation on open.
- New keybinding to focus the view (`Cmd/Ctrl+Shift+A`, rebindable).
- More iconic logo.

## 0.4.0
- Renamed sessions to **`tmux_<folder>`**.
- In-side-bar **session chooser**: pick a past conversation to resume on open.
- Mirror now **inherits your terminal font** (Nerd Font / Powerline glyphs render
  correctly).

## 0.3.0
- Fixed the "attach to existing session" picker (correct project-path encoding).
- Status footer, redesigned empty state, blinking cursor, focus ring.

## 0.2.0
- Added "Attach to an existing session…" (resume past conversations).

## 0.1.0
- First version: mirror the folder's Claude tmux session in a Secondary Side Bar
  view via `tmux capture-pane` + `tmux send-keys`.
