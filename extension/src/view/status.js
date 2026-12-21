'use strict';

// ClaudeTmuxView methods:
// agent status, badges, notifications, the status bar, git delta and rate limits.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const { cfg, workspaceFolder } = require('../config');
const { runFile, stripAnsi, fmtTokens, fmtDurationShort } = require('../util');
const { accentChannels, agentTypeOf } = require('../agents');
const { detectionContext, detectState } = require('../detection');
const { agentSessionInfo } = require('../launch');
const {
  readCodexRateLimits, readClaudeStatusLimits, limitsFromAgy, execAgyUsage, readClaudeOauthLimits,
  limitsFromCodexbar, execCodexbarJson,
} = require('../limits');

// Minimum spacing between two screen-rule evaluations for frames whose diff
// touched only a row or two (see updateActivity).
const DETECT_MIN_INTERVAL_MS = 150;

// Fewest milliseconds between two per-turn git diffs for one agent: a flapping
// detection must not turn into a stream of `git status` on a large repo.
const GIT_DELTA_MIN_INTERVAL_MS = 5000;

module.exports = {
  clearBadge() {
    this.unseen = 0;
    if (this.view) this.view.badge = undefined;
    const state = this.agentState[this.activeAgent];
    if (state?.attention) {
      state.attention = null;
      this.postAgents();
    }
  },

  postAgents() {
    if (!this.view) return;
    const order = this.instanceIds();
    const agents = {};
    for (const agent of order) {
      const state = this.agentState[agent];
      if (!state) continue;
      const inst = this.instances.get(agent);
      const type = inst?.agentType || agentTypeOf(agent) || agent;
      agents[agent] = {
        id: agent,
        agentType: type,
        instanceNum: inst?.instanceNum || 1,
        label: this.instanceLabel(agent),
        mark: this.instanceMark(agent),
        accentChannels: accentChannels(this.instanceAccent(agent)),
        session: this.sessionCache[agent]?.name || inst?.tmuxTarget || '',
        // Where the session runs when that is not the workspace root.
        subdir: this.instanceSubdir(agent),
        present: state.present,
        status: state.status,
        statusSince: state.statusSince,
        attention: state.attention,
        telemetry: state.telemetry || null,
        delta: state.lastTurnDelta || null,
        lastTool: state.lastTool || '',
        // Claude Code writes its conversation summary into the pane title;
        // free for us to show, since presence already reads it every poll.
        title: state.paneTitle || '',
        // The question a background agent is stuck on, for the tab tooltip.
        peek: state.status === 'needs-input' && agent !== this.activeAgent ? this.peekLines(state) : '',
      };
    }
    this.view.webview.postMessage({
      type: 'agents',
      order,
      agents,
      activeAgent: this.activeAgent,
      writerAgent: this.writerAgent,
      handoffPhase: this.handoff?.phase || null,
      hasWorkspace: !!workspaceFolder(),
      handBack: !!(this.lastCompletedHandoff && !this.handoff
        && this.agentState[this.lastCompletedHandoff.source]?.present
        && this.agentState[this.lastCompletedHandoff.target]?.present),
      arbiterPhase: this.arbiter?.phase || null,
      arbiterParticipants: Array.isArray(this.arbiter?.participants) ? this.arbiter.participants : [],
      tabSubtitles: cfg().get('tabSubtitles') === true,
    });
    this.updateStatusBar();
  },

  // The last few non-blank screen lines of a pane, plain text, for tooltips.
  // Cached on the frame identity: postAgents can run several times a second
  // while a dialog is up, and the answer only changes when the frame does.
  peekLines(state) {
    const frame = state.backgroundFrame || state.lastFrame || '';
    if (!frame) return '';
    if (state._peekFrame === frame) return state._peekText;
    const kept = stripAnsi(frame).split('\n').map((l) => l.trim()).filter(Boolean);
    state._peekFrame = frame;
    state._peekText = kept.slice(-4).map((l) => l.slice(0, 100)).join('\n');
    return state._peekText;
  },

  // One consolidated status bar item: the active agent's live state, every
  // present agent in the tooltip, a warning tint when any agent waits for
  // input, click to cycle focus. Updated only from this choke point (no extra
  // timers, no extra tmux processes).
  updateStatusBar() {
    if (typeof vscode.window.createStatusBarItem !== 'function') return; // test host
    if (!this._statusItem) {
      this._statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 62);
      this._statusItem.name = 'AgentMux';
      this._statusItem.command = 'claudeTmux.statusBarCycle';
      this.context.subscriptions.push(this._statusItem);
    }
    const present = this.presentAgents();
    if (cfg().get('statusBarItems') === false || !present.length) {
      this._statusItem.hide();
      return;
    }
    const active = present.includes(this.activeAgent) ? this.activeAgent : present[0];
    const state = this.agentState[active];
    const icons = { working: '$(sync~spin)', done: '$(check)', 'needs-input': '$(report)', idle: '$(terminal)' };
    const elapsed = state.status === 'working' ? ' ' + fmtDurationShort(Date.now() - state.statusSince) : '';
    this._statusItem.text = `${icons[state.status] || icons.idle} ${this.instanceLabel(active)}${elapsed}`;
    const asking = present.filter((agent) => this.agentState[agent].status === 'needs-input');
    this._statusItem.backgroundColor = asking.length
      ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const tel = (agent) => {
      const t = this.agentState[agent]?.telemetry;
      return t ? ` ↑${fmtTokens(t.inTokens)} ↓${fmtTokens(t.outTokens)} · turn ${t.turns}${t.model ? ` · ${t.model}` : ''}` : '';
    };
    const lines = present.map((agent) => {
      const s = this.agentState[agent];
      return `${agent === active ? '▶ ' : ''}${this.instanceLabel(agent)}: ${s.status}${s.lastTool ? ` (${s.lastTool})` : ''}${tel(agent)}`;
    });
    if (asking.length) lines.push(`${asking.length} agent(s) waiting for input`);
    lines.push('State is partly heuristic. Click to cycle focus.');
    this._statusItem.tooltip = lines.join('\n');
    this._statusItem.show();
  },

  postTimeline() {
    if (!this.view) return;
    this.eventLog.tail(100).then((events) => {
      if (this.view) this.view.webview.postMessage({ type: 'timeline', events });
    });
  },

  setAgentStatus(agent, status) {
    const state = this.agentState[agent];
    if (!state || state.status === status) return false;
    const previous = state.status;
    const heldFor = Date.now() - state.statusSince;
    state.status = status;
    state.statusSince = Date.now();
    if (status === 'working') {
      state.attention = null;
      state.stalled = false;
      if (this._stallTimers?.[agent]) {
        clearTimeout(this._stallTimers[agent]);
        delete this._stallTimers[agent];
      }
    }
    if (['done', 'needs-input'].includes(status) && (agent !== this.activeAgent || !this.view?.visible)) {
      state.attention = status;
    }
    // Turn-edge side effects (all fire-and-forget, none touch the live path):
    if (status === 'working' && ['idle', 'done'].includes(previous)) {
      this.snapshotGitBase(agent);
    }
    if (['done', 'needs-input'].includes(status) && previous === 'working') {
      this.computeGitDelta(agent).then(() => {
        this.eventLog.append({
          type: 'turn', agent, status, durationMs: heldFor,
          tool: state.lastTool || undefined, delta: state.lastTurnDelta || undefined,
        });
      });
    }
    if (status === 'needs-input') this.maybeNotifyPrompt(agent);
    if (status === 'done' && previous === 'working' && (agent !== this.activeAgent || !this.view?.visible)) {
      this.maybeNotifyDone(agent);
    }
    if (this._statusListeners?.length) {
      for (const fn of this._statusListeners.slice()) {
        try { fn({ agent, status, previous }); } catch {}
      }
    }
    this.postAgents();
    this.updateBadge();
    return true;
  },

  maybeNotifyDone(agent) {
    if (cfg().get('notifyDone') === false) return;
    const label = this.instanceLabel(agent);
    vscode.window.showInformationMessage(
      `${label} finished working in the background.`,
      `Switch to ${label}`
    ).then((choice) => {
      if (choice) {
        vscode.commands.executeCommand('claudeTmux.view.focus');
        this.switchAgent(agent);
      }
    });
  },

  // ---- richer view badge -----------------------------------------------------
  updateBadge() {
    if (!this.view) return;
    if (this.view.visible) return;
    const flagged = this.instanceIds().filter((a) => this.agentState[a]?.attention);
    const value = flagged.length || this.unseen;
    if (!value) { this.view.badge = undefined; return; }
    const tooltip = flagged.length
      ? flagged.map((a) => `${this.instanceLabel(a)}: ${this.agentState[a].attention === 'needs-input' ? 'needs input' : 'finished'}`).join(' · ')
      : `${this.instanceLabel(this.activeAgent)}: new activity`;
    this.view.badge = { value, tooltip };
  },

  // ---- per-turn git delta ------------------------------------------------------
  // Snapshot on idle/done -> working, diff on working -> done/needs-input; a few
  // git processes per TURN, zero on the refresh path. Attribution is
  // approximate (anything that changed during the turn is counted).
  async gitNumstat(cwd) {
    const [numstat, status] = await Promise.all([
      runFile('git', ['diff', '--numstat', 'HEAD'], cwd),
      runFile('git', ['status', '--porcelain'], cwd),
    ]);
    if (!numstat.ok && !status.ok) return null;
    const files = new Map();
    if (numstat.ok && numstat.out.length < 1024 * 1024) {
      for (const line of numstat.out.split('\n')) {
        const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
        if (m) files.set(m[3], [(m[1] === '-' ? 0 : +m[1]), (m[2] === '-' ? 0 : +m[2])]);
      }
    }
    if (status.ok) {
      for (const line of status.out.split('\n')) {
        if (line.startsWith('??')) files.set(line.slice(3).trim(), files.get(line.slice(3).trim()) || [0, 0]);
      }
    }
    return files;
  },

  async snapshotGitBase(agent) {
    try {
      const cwd = this.instanceCwd(agent);
      if (!cwd) return;
      const state = this.agentState[agent];
      if (state.gitBaseAt && Date.now() - state.gitBaseAt < 3000) return;
      state.gitBaseAt = Date.now();
      state.gitBase = await this.gitNumstat(cwd);
    } catch { /* not a git repo or git unavailable */ }
  },

  async computeGitDelta(agent) {
    try {
      const cwd = this.instanceCwd(agent);
      const state = this.agentState[agent];
      if (!cwd || !state.gitBase) return;
      if (state.gitDeltaAt && Date.now() - state.gitDeltaAt < GIT_DELTA_MIN_INTERVAL_MS) return;
      state.gitDeltaAt = Date.now();
      const now = await this.gitNumstat(cwd);
      if (!now) return;
      const base = state.gitBase;
      let files = 0, insertions = 0, deletions = 0;
      const names = [];
      for (const [file, [ins, del]] of now) {
        const [bIns, bDel] = base.get(file) || [0, 0];
        if (ins !== bIns || del !== bDel || !base.has(file)) {
          files++;
          insertions += Math.max(0, ins - bIns);
          deletions += Math.max(0, del - bDel);
          if (names.length < 10) names.push(file);
        }
      }
      const hadDelta = !!state.lastTurnDelta;
      state.lastTurnDelta = files ? { files, insertions, deletions, names, at: Date.now() } : null;
      if (state.lastTurnDelta || hadDelta) this.postAgents();
    } catch { /* best-effort */ }
  },

  // ---- actionable permission prompts -------------------------------------------
  // On the edge into needs-input (when the user isn't watching that pane),
  // parse the question and its numbered options from the frame we already have
  // and raise a native notification whose buttons answer through the normal
  // input pump — identity-pinned like the handoff ACK, never automatic.
  async maybeNotifyPrompt(agent) {
    try {
      if (cfg().get('notifyPrompts') === false) return;
      const state = this.agentState[agent];
      if (agent === this.activeAgent && this.view?.visible) return;
      if (state.lastPromptNotify && Date.now() - state.lastPromptNotify < 30000) return;
      state.lastPromptNotify = Date.now();
      const frame = agent === this.activeAgent ? state.lastFrame : (state.backgroundFrame || state.lastFrame);
      if (!frame) return;
      const lines = stripAnsi(frame).split('\n').slice(-15).map((l) => l.trim());
      const options = [];
      let question = '';
      for (const line of lines) {
        const m = line.match(/^(?:[❯>]\s*)?([1-9])[.)]\s+(.{1,60})/);
        if (m) options.push({ digit: m[1], label: m[2].trim() });
        else if (line && !options.length) question = line;
      }
      const pinnedName = this.sessionCache[agent]?.name || this.instances.get(agent)?.tmuxTarget || '';
      const pinned = pinnedName ? await agentSessionInfo(agent, pinnedName) : null;
      const label = this.instanceLabel(agent);
      const buttons = options.length >= 2 ? options.slice(0, 3).map((o) => `${o.digit}: ${o.label.slice(0, 25)}`) : [];
      const choice = await vscode.window.showWarningMessage(
        `${label} is asking: ${question || 'input required'}`, ...buttons, 'Open'
      );
      if (!choice) return;
      if (choice === 'Open') {
        vscode.commands.executeCommand('claudeTmux.view.focus');
        this.switchAgent(agent);
        return;
      }
      const digit = choice.split(':')[0];
      // Re-verify the exact pane identity and that the question is still open.
      const info = pinnedName ? await agentSessionInfo(agent, pinnedName) : null;
      if (!info?.ready || !pinned
        || info.created !== pinned.created || info.generation !== pinned.generation
        || this.agentState[agent].status !== 'needs-input') {
        vscode.window.showInformationMessage(`${label}'s prompt changed; answer it in the sidebar.`);
        return;
      }
      this.queueInput(agent, digit, true, true);
    } catch { /* notification is best-effort */ }
  },

  // Hook-reported state is authoritative for edges; the frame-diff heuristic
  // keeps handling decay (done -> idle) and acts as the fallback when hooks
  // are disabled or the agent version has no hook support.
  applyHookState(agent, hookState, hookTool) {
    const state = this.agentState[agent];
    state.lastTool = hookTool || '';
    if (hookState === 'working') {
      state.lastActivity = Date.now();
      this.setAgentStatus(agent, 'working');
    } else if (hookState === 'needs-input') {
      this.setAgentStatus(agent, 'needs-input');
    } else if (hookState === 'done' && ['working', 'needs-input'].includes(state.status)) {
      this.setAgentStatus(agent, 'done');
    }
  },

  // The pane title is read for every agent on every presence poll, whether the
  // view is visible or not and whether that pane's frame is being captured or
  // not, so a TUI that states its status there is seen in places the frame
  // diff never reaches. Hook reports still outrank it: this only runs when no
  // hook spoke for the pane.
  applyTitleState(agent) {
    const state = this.agentState[agent];
    if (!state.paneTitle) return;
    const detected = detectState(agent, detectionContext('', state.paneTitle));
    if (!detected.status) return;
    state.lastDetection = detected;
    if (detected.status === 'hold') { state.detectionHold = true; return; }
    state.detectionHold = false;
    if (detected.status === 'needs-input') {
      this.setAgentStatus(agent, 'needs-input');
      return;
    }
    if (detected.status === 'working') {
      state.lastActivity = Date.now();
      this.setAgentStatus(agent, 'working');
    }
  },

  // `minor` marks a frame whose diff touched one or two rows — a spinner tick,
  // a clock, a token counter. Running the full rule set on every one of those
  // (8×/s on a busy agent) was the extension host's biggest CPU line item;
  // such frames are now examined at most every DETECT_MIN_INTERVAL_MS, and the
  // last one skipped is always examined by the next pass, so a dialog that
  // appears in a "minor" frame is still seen within one tick.
  updateActivity(agent, frame, changed, minor = false) {
    const state = this.agentState[agent];
    const now = Date.now();
    if (changed) {
      state.lastChange = now;
      if (minor && now - (state.detectedAt || 0) < DETECT_MIN_INTERVAL_MS) {
        if (state.status === 'working') state.lastActivity = now;
        state.pendingDetectFrame = frame;
        return;
      }
      this.applyFrameDetection(agent, frame, now);
      return;
    }
    if (state.pendingDetectFrame != null) {
      const pending = state.pendingDetectFrame;
      state.pendingDetectFrame = null;
      this.applyFrameDetection(agent, pending, now);
      return;
    }
    if (state.detectionHold) return; // frozen until the covering UI goes away
    if (state.status === 'working' && now - state.lastActivity > 4000) {
      this.setAgentStatus(agent, 'done');
    } else if (state.status === 'done' && now - state.statusSince > 3500) {
      this.setAgentStatus(agent, 'idle');
    }
  },

  applyFrameDetection(agent, frame, now) {
    const state = this.agentState[agent];
    state.detectedAt = now;
    state.pendingDetectFrame = null;
    const detected = detectState(agent, detectionContext(frame, state.paneTitle));
    state.lastDetection = detected; // surfaced by the Explain command
    // A viewer or picker is covering the pane: this frame describes the
    // chrome, not the agent. Freeze — and keep freezing once the user stops
    // scrolling, or the decay below would walk a working agent down to idle
    // behind an open transcript.
    if (detected.status === 'hold') {
      state.detectionHold = true;
      return;
    }
    state.detectionHold = false;
    if (detected.status === 'needs-input') {
      this.setAgentStatus(agent, 'needs-input');
      return;
    }
    if (detected.status === 'working') {
      state.lastActivity = now;
      this.setAgentStatus(agent, 'working');
      return;
    }
    if (state.status === 'working') {
      state.lastActivity = now;
    }
  },

  // Usage-limit bars: account-level facts, not per-agent state, so one message
  // covers every provider that reported. Codex logs rate_limits into its
  // rollout files; Claude's status line payload reaches our sink on managed
  // sessions; agy answers its own /usage print report; a fresh Claude OAuth
  // credential unlocks the provider's usage API; CodexBar, when installed,
  // fills any remaining provider gap. Each source fails silently — the bars
  // simply do not appear for a provider that has nothing to say.
  async pollLimits() {
    if (cfg().get('usageLimits') === false || !this.view) return;
    const limits = {};
    const [codex, claude] = await Promise.all([readCodexRateLimits(), readClaudeStatusLimits()]);
    if (codex) limits.codex = codex;
    if (claude) limits.claude = claude;
    // The slower sources share one five-minute tick and one in-flight guard:
    // the agy print probe is a subprocess, the Claude OAuth call is real
    // network, and CodexBar does both under the hood. Native readers override
    // the local file data (fresher); CodexBar then fills only the provider
    // gaps nothing else reached.
    const now = Date.now();
    if (now - (this._externalAt || 0) > 300000 && !this._externalBusy) {
      this._externalAt = now;
      this._externalBusy = true;
      Promise.all([
        execAgyUsage().then(limitsFromAgy),
        cfg().get('claudeOauthUsage') === true ? readClaudeOauthLimits() : Promise.resolve(null),
        execCodexbarJson(),
      ])
        .then(([agy, claudeOauth, codexbarText]) => {
          this._externalBusy = false;
          const native = {};
          if (agy) native.agy = agy;
          if (claudeOauth) native.claude = claudeOauth;
          this._nativeLimits = native; // empty map still clears stale bars
          const parsed = limitsFromCodexbar(codexbarText);
          if (parsed) this._codexbarLimits = parsed; // keep last good on failure
          this.pollLimits();
        })
        .catch(() => { this._externalBusy = false; });
    }
    if (this._nativeLimits) Object.assign(limits, this._nativeLimits);
    for (const [key, val] of Object.entries(this._codexbarLimits || {})) {
      if (!(key in limits)) limits[key] = val;
    }
    const capped = Object.fromEntries(Object.entries(limits).slice(0, 8));
    const sig = JSON.stringify(capped);
    if (sig !== this._limitsSig) {
      this._limitsSig = sig;
      this.view.webview.postMessage({ type: 'limits', limits: capped });
    }
  },
};
