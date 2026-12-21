'use strict';

// ClaudeTmuxView methods:
// starting, resuming, restarting, killing and cleaning up sessions, and worktrees.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const {
  runFile, shellQuote, tmuxSessionTarget, tmuxPaneTarget, delay, fmtDurationShort, escapeTmuxFormat,
} = require('../util');
const { tmux } = require('../tmux');
const { codexArgsHaveDeveloperOverride } = require('../agent-args');
const {
  AGENTS, AGENT_IDS, mirroredSessionNames, parseInstanceId,
  agentTypeOf, agentSpec, normalizedWorkspace,
} = require('../agents');
const {
  isWorkspacePath, workspaceRelative, sessionBelongsToWorkspace, agentMuxPrefixes,
} = require('../sessions');
const { launchArgs, agentSessionInfo, launchEnvPrefix } = require('../launch');

module.exports = {
  async startSession(agent = this.activeAgent) {
    const spec = agentSpec(agent);
    if (!spec) return;
    const type = agentTypeOf(agent) || agent;
    if (!this.hasInstance(agent)) {
      const parsed = parseInstanceId(agent);
      this.ensureInstance(agent, type, parsed?.instanceNum || 1);
    }
    // Free mode never starts anything: the session is the user's, and it either
    // exists (mirror it) or it does not (say so).
    const mirrored = spec.attachSession;
    if (mirrored) {
      const info = await agentSessionInfo(agent, mirrored);
      if (!info.exists) {
        vscode.window.showWarningMessage(
          `tmux session "${mirrored}" is not running. ${spec.label} mirrors a session you start yourself.`
        );
        return;
      }
      this.agentState[agent].present = true;
      return this.activateSession(agent);
    }
    if (type === 'codex') await this.warnCodexRuleConflict();
    // Not awaited: the question must not hold up the launch.
    this.offerProjectInit().catch(() => {});
    const args = launchArgs(agent, this.instanceCwd(agent));
    const command = `${spec.command}${args ? ' ' + args : ''}`;
    const s = await this.sessionNameForInstance(agent);
    const existing = await agentSessionInfo(agent, s);
    if (existing.ready) {
      this.agentState[agent].present = true;
      return this.activateSession(agent);
    }
    if (existing.exists) {
      if (!existing.shell) {
        vscode.window.showWarningMessage(`The workspace tmux "${s}" is busy with ${existing.command || 'another process'}.`);
        return;
      }
      const launched = await this.withInputSuspended(agent, () => this.runAgentCommand(agent, s, command));
      if (!launched) {
        await this.reportLaunchFailure(agent, s);
        return;
      }
      return this.activateSession(agent);
    }
    await this.createSession(agent, command);
  },

  async ensureAgentWorktree(agent, cwd) {
    try {
      const isGit = await runFile('git', ['rev-parse', '--is-inside-work-tree'], cwd);
      if (!isGit.ok || isGit.out.trim() !== 'true') return null;
      const wtDir = path.join(cwd, '.agentmux', 'worktrees', agent);
      if (fs.existsSync(wtDir)) return wtDir;
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      const branch = `agent/${agent}`;
      const addRes = await runFile('git', ['worktree', 'add', '-B', branch, wtDir, 'HEAD'], cwd);
      if (!addRes.ok) return null;
      const gitDirRes = await runFile('git', ['rev-parse', '--git-dir'], cwd);
      if (gitDirRes.ok) {
        const excludeFile = path.join(gitDirRes.out.trim(), 'info', 'exclude');
        try {
          if (fs.existsSync(excludeFile)) {
            const content = fs.readFileSync(excludeFile, 'utf8');
            if (!content.includes('.agentmux')) {
              fs.appendFileSync(excludeFile, '\n.agentmux/\n');
            }
          }
        } catch {}
      }
      return wtDir;
    } catch {
      return null;
    }
  },

  async mergeAgentWorktree(agent = this.activeAgent) {
    const cwd = workspaceFolder();
    if (!cwd) return;
    const branch = `agent/${agent}`;
    const res = await runFile('git', ['merge', branch], cwd);
    if (res.ok) {
      vscode.window.showInformationMessage(`Merged branch "${branch}" into current branch.`);
    } else {
      vscode.window.showErrorMessage(`Merge conflict or error while merging "${branch}": ${res.out || res.err}`);
    }
  },

  async removeAgentWorktree(agent = this.activeAgent) {
    const cwd = workspaceFolder();
    if (!cwd) return;
    const wtDir = path.join(cwd, '.agentmux', 'worktrees', agent);
    if (!fs.existsSync(wtDir)) {
      vscode.window.showInformationMessage(`No dedicated worktree found for ${this.instanceLabel(agent)}.`);
      return;
    }
    const res = await runFile('git', ['worktree', 'remove', wtDir, '--force'], cwd);
    if (res.ok) {
      vscode.window.showInformationMessage(`Removed dedicated worktree for ${this.instanceLabel(agent)}.`);
    } else {
      vscode.window.showErrorMessage(`Failed to remove worktree: ${res.out || res.err}`);
    }
  },

  async createSession(agent, command) {
    const root = workspaceFolder();
    if (!root) {
      vscode.window.showWarningMessage('Open a folder before starting a tmux agent.');
      return;
    }
    const inst = this.instances.get(agent);
    const dropUnstarted = () => {
      if (inst && inst.id !== inst.agentType && !this.agentState[agent]?.present) this.removeExtraInstance(agent);
    };
    // Where the session runs: the workspace root, or the subfolder this
    // instance was started in (kept across a restart or a resume).
    let cwd = root;
    let sub = this.instanceSubdir(agent);
    if (sub) {
      cwd = path.join(root, sub);
      let isDir = false;
      try { isDir = (await fs.promises.stat(cwd)).isDirectory(); } catch { isDir = false; }
      if (!isDir) {
        vscode.window.showWarningMessage(`The folder "${sub}" no longer exists in this workspace, so ${this.instanceLabel(agent)} was not started.`);
        dropUnstarted();
        return;
      }
    }
    if (cfg().get('worktrees')) {
      const wt = await this.ensureAgentWorktree(agent, root);
      // The same subfolder, inside the agent's own worktree — when the worktree
      // has it (an untracked folder does not exist in a fresh checkout).
      if (wt && sub && fs.existsSync(path.join(wt, sub))) cwd = path.join(wt, sub);
      else if (wt) { cwd = wt; sub = ''; }
    }
    const s = await this.sessionNameForInstance(agent);
    // A subfolder session is stamped with the workspace it belongs to in the
    // SAME tmux invocation that creates it: the stamp is what makes it ours
    // (see isWorkspacePath), and a session that existed for even one poll
    // without it would read as somebody else's.
    const created = await tmux([
      'new-session', '-d', '-s', s,
      '-x', String(this.cols || 80), '-y', String(this.rows || 24), '-c', cwd,
      ...(sub ? [';', 'set-option', '-t', s, '@agentmux_root', normalizedWorkspace()] : []),
    ]);
    if (!created.ok) {
      if (await sessionBelongsToWorkspace(s)) return this.tick(true);
      vscode.window.showErrorMessage(`Cannot create tmux session "${s}" for this workspace.`);
      dropUnstarted();
      return;
    }
    if (inst) {
      inst.tmuxTarget = s;
      inst.cwd = sub ? cwd : null;
    }
    // Give the login shell time to install its prompt/key bindings before keys
    // are injected; otherwise fast local starts can race shell initialization.
    await delay(250);
    await tmux(['set-window-option', '-t', tmuxPaneTarget(s), 'window-size', 'manual']);
    if (!await this.runAgentCommand(agent, s, command)) {
      await tmux(['kill-session', '-t', tmuxSessionTarget(s)]);
      this.forgetRestoreEntry(s);
      await this.reportLaunchFailure(agent, s);
      if (inst && inst.id !== inst.agentType) this.removeExtraInstance(agent);
      return;
    }
    // Fresh pane: anything still debounced in the queue belonged to the
    // previous incarnation and must not fire here.
    this.dropQueuedInput(agent);
    this.rememberSession(agent, normalizedWorkspace(), s, true);
    this.activateSession(agent);
  },

  // A launch fails for one overwhelmingly common reason: the CLI is not on PATH.
  // Naming only the tmux session left the user to guess, so the preflight probe
  // is consulted and the install command offered.
  async reportLaunchFailure(agent, name) {
    const type = agentTypeOf(agent) || agent;
    const spec = AGENTS[type] || agentSpec(agent);
    if (!spec) return;
    await this.runPreflight(true);
    if (this._preflight?.agents?.[type] !== false) {
      vscode.window.showErrorMessage(`Cannot start ${spec.label} in tmux session "${name}".`);
      return;
    }
    const install = spec.installCmd || '';
    const choice = await vscode.window.showErrorMessage(
      `${spec.label} is not on PATH, so it could not start in "${name}".`
      + (install ? ` Install it with:  ${install}` : ''),
      ...(install ? ['Copy install command'] : [])
    );
    if (choice === 'Copy install command') {
      try {
        await vscode.env.clipboard.writeText(install);
        vscode.window.showInformationMessage('Install command copied to the clipboard.');
      } catch { /* no clipboard in this host */ }
    }
  },

  async runAgentCommand(agent, name, command) {
    const type = agentTypeOf(agent) || agent;
    const generation = crypto.randomBytes(12).toString('hex');
    const generationSet = await tmux([
      'set-option', '-p', '-t', tmuxPaneTarget(name), '@claude_tmux_generation', generation,
    ]);
    if (!generationSet.ok) return false;
    await tmux(['set-option', '-p', '-t', tmuxPaneTarget(name), '@claude_tmux_agent', type]);
    await tmux(['set-option', '-p', '-t', tmuxPaneTarget(name), '@claude_tmux_running', 'starting']);
    await tmux(['set-option', '-p', '-t', tmuxPaneTarget(name), '@agentmux_state', '']);
    await tmux(['set-option', '-p', '-t', tmuxPaneTarget(name), '@agentmux_tool', '']);
    // Stamp session-level metadata so multi-instance discovery restores exact
    // agentType, instance ID, and any custom label across restarts.
    await tmux(['set-option', '-t', name, '@agentmux_agent_type', type]);
    await tmux(['set-option', '-t', name, '@agentmux_instance', agent]);
    const inst = this.instances.get(agent);
    if (inst?.customLabel) {
      await tmux(['set-option', '-t', name, '@agentmux_label', inst.customLabel]);
    }
    if (cfg().get('tmuxStatusBar') !== false) {
      // Only useful, extension-related facts on the tmux status line for anyone
      // attached in a real terminal. Session options: plain name (set-option
      // does not accept '='-exact session targets); zero live-path cost.
      await tmux(['set-option', '-t', name, 'status-interval', '5']);
      await tmux(['set-option', '-t', name, 'status-right-length', '60']);
      await tmux(['set-option', '-t', name, 'status-right',
        ` AgentMux · ${escapeTmuxFormat(this.instanceLabel(agent))}#{?@agentmux_state, · #{@agentmux_state},}#{?@agentmux_tool, · #{@agentmux_tool},} `]);
    }
    const cleanup = `tmux set-option -p -t ${shellQuote(tmuxPaneTarget(name))} @claude_tmux_running 0`;
    // AGENTMUX=1 marks this pane as ours. Integrations that live in a tool's
    // own config (the OpenCode plugin) check it before touching anything, so an
    // agent you start yourself is never affected by AgentMux's presence.
    // Hermes launches additionally carry the per-project profile env (created
    // on first use), so each project gets its own isolated Hermes profile.
    const envPrefix = await launchEnvPrefix(type);
    // `--ide` / autoConnectIde look for the IDE exactly once, at startup: a
    // claude launched before this window's Claude Code extension has written
    // its lock (a window that is still opening restores its sessions at once)
    // would never connect.
    if (type === 'claude') await this.waitForOwnIde();
    const sent = await tmux([
      'send-keys', '-t', tmuxPaneTarget(name), `${envPrefix}AGENTMUX=1 ${command}; ${cleanup}`, 'Enter',
    ]);
    if (!sent.ok) return false;
    return this.waitForAgentReady(agent, name, 8000);
  },

  async waitForAgentReady(agent, name, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const info = await agentSessionInfo(agent, name);
      if (info.ready) return true;
      if (info.exists && info.shell) {
        const marker = await tmux(['show-option', '-pqv', '-t', tmuxPaneTarget(name), '@claude_tmux_running']);
        if (marker.ok && marker.out.trim() === '0') return false;
      }
      await delay(160);
    }
    return false;
  },

  activateSession(agent) {
    this.eventLog.append({ type: 'session', agent, action: 'started' });
    const state = this.agentState[agent];
    state.lastFrame = null;
    this.resetLiveFrame(agent);
    state.sessionsSent = false;
    state.present = true;
    state.historyMode = false;
    state.historyPending = false;
    this.activeAgent = agent;
    this.context.workspaceState.update('claudeTmux.activeAgent', agent);
    this.postActiveAgent();
    this.postAgents();
    this.pollPresence(true);
    this.tick(true);
  },

  async replaceSession(agent, command, action) {
    const cwd = workspaceFolder();
    if (!cwd) return;
    const s = await this.sessionNameForInstance(agent);
    if (await sessionBelongsToWorkspace(s)) {
      const go = await vscode.window.showWarningMessage(
        `Replace this workspace's "${s}" session? The running ${this.instanceLabel(agent)} process will stop.`,
        { modal: true }, action
      );
      if (go !== action) return;
      return this.withInputSuspended(agent, async () => {
        await tmux(['kill-session', '-t', tmuxSessionTarget(s)]);
        this.invalidateSessionCache(agent);
        await this.createSession(agent, command);
      });
    }
    await this.createSession(agent, command);
  },

  // public actions used by commands
  async restart(agent = this.activeAgent) {
    const spec = agentSpec(agent);
    if (!spec) return;
    const type = agentTypeOf(agent) || agent;
    if (spec.attachSession) {
      vscode.window.showInformationMessage(
        `${this.instanceLabel(agent)} mirrors the existing tmux session "${spec.attachSession}". AgentMux never restarts a session it did not create.`
      );
      return;
    }
    if (type === 'codex') await this.warnCodexRuleConflict();
    const s = await this.sessionNameForInstance(agent);
    if (!await sessionBelongsToWorkspace(s)) return this.startSession(agent);
    const args = launchArgs(agent, this.instanceCwd(agent));
    const command = `${spec.command}${args ? ' ' + args : ''}`;
    await this.replaceSession(agent, command, 'Restart');
  },

  cleanupInstanceAfterKill(agent) {
    this.invalidateSessionCache(agent);
    this.dropQueuedInput(agent);
    const inst = this.instances.get(agent);
    const isExtra = !!(inst && inst.id !== inst.agentType);
    if (isExtra) {
      this.removeExtraInstance(agent);
    } else {
      if (inst) { inst.tmuxTarget = null; inst.customLabel = null; inst.cwd = null; }
      if (this.agentState[agent]) this.agentState[agent] = this.newAgentState();
      if (this.writerAgent === agent) {
        this.writerAgent = null;
        this.context.workspaceState.update('claudeTmux.pairWriter', undefined);
      }
    }
    if (this.activeAgent === agent) {
      const next = this.presentAgents()[0] || (AGENT_IDS[0] || 'claude');
      this.activeAgent = next;
      this.context.workspaceState.update('claudeTmux.activeAgent', next);
      this.postActiveAgent();
    }
  },

  // Close a session whose agent has already exited back to an idle shell.
  // Used by the "Kill session" button on the stop notification and by the
  // optional `claudeTmux.killOnExit` setting. Never touches mirrored sessions,
  // sessions outside this workspace, or panes where another process started.
  async killStoppedSession(agent, sessionName, { auto = false } = {}) {
    if (!sessionName || agentSpec(agent)?.attachSession) return false;
    if (!await sessionBelongsToWorkspace(sessionName)) return false;
    const info = await agentSessionInfo(agent, sessionName);
    if (!info.exists || info.transient) return false;
    if (!info.shell) {
      if (auto) return false;
      // Something else started in the pane since the toast appeared: fall back
      // to the standard confirmed kill flow instead of killing silently.
      await this.kill(agent);
      return false;
    }
    if (auto) {
      const meta = await tmux([
        'display-message', '-p', '-t', tmuxPaneTarget(sessionName),
        '#{session_attached}\t#{session_windows}',
      ]);
      if (!meta.ok) return false;
      const [attachedRaw = '', windowsRaw = ''] = meta.out.trim().split('\t');
      if (Number(attachedRaw) > 0 || Number(windowsRaw) > 1) return false;
    }
    await this.withInputSuspended(agent, () => tmux(['kill-session', '-t', tmuxSessionTarget(sessionName)]));
    this.forgetRestoreEntry(sessionName);
    this.cleanupInstanceAfterKill(agent);
    this.postAgents();
    this.pollPresence(true);
    this.tick(true);
    return true;
  },

  async kill(agent = this.activeAgent) {
    if (!this.hasInstance(agent)) return;
    const spec = agentSpec(agent);
    const s = await this.sessionNameForInstance(agent);
    const label = this.instanceLabel(agent);
    // A mirrored session belongs to the user, so it is not gated on the
    // workspace root — but the confirmation says plainly that AgentMux did not
    // create it, because killing it is not "cleaning up after ourselves".
    const mirrored = !!spec?.attachSession;
    const alive = mirrored
      ? (await tmux(['has-session', '-t', tmuxSessionTarget(s)])).ok
      : await sessionBelongsToWorkspace(s);
    if (!alive) {
      vscode.window.showInformationMessage(mirrored
        ? `tmux session "${s}" is not running.`
        : `No ${label} tmux session for this workspace.`);
      return;
    }
    const pick = await vscode.window.showWarningMessage(
      mirrored
        ? `Kill tmux session "${s}"? AgentMux did not create it — it is only mirrored here, and anything running in it will stop.`
        : `Kill tmux session "${s}"? ${label} and anything running in it will stop.`,
      { modal: true }, 'Kill'
    );
    if (pick !== 'Kill') return;
    await this.withInputSuspended(agent, () => tmux(['kill-session', '-t', tmuxSessionTarget(s)]));
    this.forgetRestoreEntry(s);
    this.cleanupInstanceAfterKill(agent);
    this.postAgents();
    this.pollPresence(true);
    this.tick(true);
  },

  // ---- housekeeping ------------------------------------------------------------
  // Leftovers accumulate in a project: sessions from a renamed prefix, or an
  // agent replaced by a restart. This clears them — and ONLY them.
  //
  // Hard rule: a session is a candidate only when its tmux session_path IS this
  // workspace root (or it was started in a subfolder by this workspace and
  // still carries the stamp saying so). Another project's sessions can never appear here, not even
  // when their folder is gone, because "their folder is gone" is precisely what
  // we cannot verify as ours. Same for the control clients, whose path is the
  // extension host's cwd: they are excluded outright (they already carry
  // destroy-unattached, so they collect themselves).
  async cleanupSessions() {
    const cwd = workspaceFolder();
    if (!cwd) {
      vscode.window.showWarningMessage('Open a folder first — cleanup only ever touches the current project.');
      return;
    }
    const listed = await tmux(['list-sessions', '-F',
      '#{session_name}\t#{session_path}\t#{session_created}\t#{session_attached}\t#{session_windows}\t#{@agentmux_root}\t#{@agentmux_agent_type}\t#{@claude_tmux_agent}']);
    if (!listed.ok) {
      vscode.window.showInformationMessage('No tmux server is running — nothing to clean up.');
      return;
    }
    const prefixes = agentMuxPrefixes();
    // Free-mode sessions are the user's own; AgentMux never created them, so
    // they are never leftovers of ours and can never appear in this list.
    const mirrored = mirroredSessionNames();
    // Names currently in use, so a live agent is never mistaken for a leftover.
    const live = new Set();
    for (const agent of this.presentAgents()) {
      live.add(await this.sessionNameForInstance(agent));
    }
    const items = [];
    for (const line of listed.out.split('\n')) {
      if (!line.trim()) continue;
      const [
        name, sessionPath = '', created = '', attached = '', windows = '',
        rootStamp = '', explicitType = '', paneAgent = '',
      ] = line.split('\t');
      // The only gate that matters: is this session rooted in THIS project?
      if (!sessionPath || !isWorkspacePath(sessionPath, cwd, rootStamp.trim())) continue;
      const sub = workspaceRelative(sessionPath, cwd);
      if (mirrored.has(name)) continue; // mirrored in free mode, not ours to kill
      const stamped = Boolean(explicitType.trim() || paneAgent.trim());
      if (!stamped && !prefixes.some((prefix) => name.startsWith(prefix))) continue; // not created by us
      const age = created ? fmtDurationShort(Date.now() - Number(created) * 1000) : '?';
      const isLive = live.has(name);
      items.push({
        label: name,
        description: [
          isLive ? 'running agent for this project' : 'leftover',
          sub ? `in ${sub}` : '',
          Number(attached) > 0 ? 'attached' : '',
        ].filter(Boolean).join(' · '),
        detail: `${windows || 1} window(s) · up ${age}`,
        session: name,
        // Nothing is pre-selected: everything here belongs to the project you
        // have open, so the choice is always explicit.
        picked: false,
      });
    }
    if (!items.length) {
      vscode.window.showInformationMessage('No AgentMux tmux sessions for this project.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: `Select tmux sessions to kill — ${path.basename(cwd)} only`,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked || !picked.length) return;
    const go = await vscode.window.showWarningMessage(
      `Kill ${picked.length} tmux session(s)? Anything still running in them stops.`,
      { modal: true }, 'Kill'
    );
    if (go !== 'Kill') return;
    let killed = 0;
    for (const item of picked) {
      // Re-verify ownership immediately before killing: the list is a snapshot,
      // and nothing may be killed on the strength of a stale reading.
      if (!await sessionBelongsToWorkspace(item.session)) continue;
      await tmux(['kill-session', '-t', tmuxSessionTarget(item.session)]);
      this.forgetRestoreEntry(item.session);
      killed++;
    }
    this.invalidateSessionCache();
    for (const state of Object.values(this.agentState)) {
      state.lastFrame = null;
      state.sessionsSent = false;
    }
    vscode.window.showInformationMessage(killed === picked.length
      ? `Killed ${killed} tmux session(s).`
      : `Killed ${killed} of ${picked.length} — the rest no longer belong to this project.`);
    this.pollPresence(true);
    this.tick(true);
  },

  // Delete a past conversation from the resume list, using whatever the agent
  // supports: its own delete command (opencode, hermes) or removing the
  // transcript (claude, codex). The per-agent action lives in the registry.
  async deleteConversation(agent, id) {
    const spec = agentSpec(agent);
    if (!spec?.deleteConversation || !id) return;
    const go = await vscode.window.showWarningMessage(
      `Delete this ${spec.label} conversation? This removes it from disk and cannot be undone.`,
      { modal: true }, 'Delete'
    );
    if (go !== 'Delete') return;
    const ok = await spec.deleteConversation(id, this.instanceCwd(agent));
    if (!ok) {
      vscode.window.showWarningMessage(`Could not delete that ${spec.label} conversation.`);
      return;
    }
    this.tails[agent]?.reset();
    this.pushSessions(agent);
  },

  // Manage only this workspace's agent sessions (session_path === this root).
  async killPick() {
    await this.discoverWorkspaceSessions();
    const items = [];
    const seen = new Set();
    for (const agent of this.instanceIds()) {
      // Free-mode sessions are not this workspace's to manage in bulk; the
      // single-session Kill command still offers them, with its own warning.
      const spec = agentSpec(agent);
      if (!spec || spec.attachSession) continue;
      const name = await this.sessionNameForInstance(agent);
      if (!name || seen.has(name)) continue;
      if (!await sessionBelongsToWorkspace(name)) continue;
      seen.add(name);
      const info = await tmux([
        'display-message', '-p', '-t', tmuxPaneTarget(name),
        '#{session_windows}\t#{?session_attached,attached,detached}',
      ]);
      const [wins, state] = (info.out || '').trim().split('\t');
      items.push({
        label: `${this.instanceLabel(agent)}: ${name}`,
        description: [`${wins || 1} window(s)`, state || 'detached', this.instanceSubdir(agent) ? `in ${this.instanceSubdir(agent)}` : '']
          .filter(Boolean).join(' · '),
        session: name,
        agent,
      });
    }
    if (!items.length) {
      vscode.window.showInformationMessage('No agent tmux sessions for this workspace.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: 'Select this workspace\'s tmux session(s) to kill',
    });
    if (!picked || !picked.length) return;
    const go = await vscode.window.showWarningMessage(
      `Kill ${picked.length} tmux session(s)? Anything running in them will stop.`,
      { modal: true }, 'Kill'
    );
    if (go !== 'Kill') return;
    for (const it of picked) {
      if (await sessionBelongsToWorkspace(it.session)) {
        await this.withInputSuspended(it.agent, () => tmux(['kill-session', '-t', tmuxSessionTarget(it.session)]));
        this.forgetRestoreEntry(it.session);
        this.invalidateSessionCache(it.agent);
        const inst = this.instances.get(it.agent);
        if (inst && inst.id !== inst.agentType) this.removeExtraInstance(it.agent);
        else if (inst) { inst.tmuxTarget = null; inst.customLabel = null; inst.cwd = null; }
      }
    }
    vscode.window.showInformationMessage(`Killed ${picked.length} tmux session(s).`);
    for (const state of Object.values(this.agentState)) {
      state.lastFrame = null;
      state.sessionsSent = false;
    }
    this.pollPresence(true);
    this.tick(true);
  },

  // Agents with readable local transcripts (Claude) get the extension's picker;
  // the others hand off to their own resume mechanism — Codex's cwd-filtered
  // native picker, Antigravity's --continue.
  async attachExisting(agent = this.activeAgent, { createNew = false } = {}) {
    // Resuming in place stays in the tab's own folder; "resume as a new
    // instance" starts at the workspace root like any other new instance.
    const cwd = createNew ? workspaceFolder() : this.instanceCwd(agent);
    if (!cwd) {
      vscode.window.showWarningMessage('Open a folder before resuming an agent session.');
      return;
    }
    const spec = agentSpec(agent);
    if (!spec) return;
    const type = agentTypeOf(agent) || agent;
    // Resuming replaces the tmux session, which free mode must never do.
    if (spec.attachSession) {
      vscode.window.showInformationMessage(
        `${this.instanceLabel(agent)} mirrors the existing tmux session "${spec.attachSession}". Resume it from inside that session.`
      );
      return;
    }
    if (!spec.listSessions) {
      if (!spec.resumeLatest) {
        vscode.window.showInformationMessage(`${spec.label} does not support resuming a previous session.`);
        return;
      }
      if (type === 'codex') await this.warnCodexRuleConflict();
      if (createNew) {
        const inst = await this.allocateNewInstance(type);
        if (!inst) return;
        await this.createSession(inst.id, spec.resumeLatest(launchArgs(inst.id), workspaceFolder()));
        return;
      }
      await this.replaceSession(agent, spec.resumeLatest(launchArgs(agent, cwd), cwd), 'Resume');
      return;
    }
    const sessions = await vscode.window.withProgress(
      { location: { viewId: 'claudeTmux.view' }, title: `Loading ${spec.label} sessions…` },
      () => spec.listSessions(cwd)
    );
    if (!sessions.length) {
      vscode.window.showInformationMessage(`No existing ${spec.label} sessions found for this folder.`);
      return;
    }

    const items = sessions.map((s) => ({
      label: s.name,
      description: s.id.substring(0, 8),
      detail: s.lastTs ? new Date(s.lastTs).toLocaleString() : undefined,
      sessionId: s.id,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `Resume which ${spec.label} session in the side bar?`,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) return;
    await this.startResumed(picked.sessionId, agent, { createNew });
  },

  async warnCodexRuleConflict() {
    if (!cfg().get('codexReadClaudeRules') || !codexArgsHaveDeveloperOverride()) return;
    const key = 'claudeTmux.codexRuleConflictWarned';
    if (this.context.workspaceState.get(key)) return;
    await this.context.workspaceState.update(key, true);
    vscode.window.showWarningMessage(
      'Codex .claude rule loading was skipped because claudeTmux.codexArgs already defines developer_instructions. Merge the .claude directive there or remove that override.'
    );
  },
};
