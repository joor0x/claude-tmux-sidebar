'use strict';

// ClaudeTmuxView methods:
// the scriptable commands (send / capture / status / waitFor).
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const { cfg } = require('../config');
const { tmuxPaneTarget, stripAnsi, delay } = require('../util');
const { tmux } = require('../tmux');
const { agentTypeOf, agentSpec, normalizedWorkspace } = require('../agents');
const { agentSessionInfo } = require('../launch');

module.exports = {
  // ---- scriptable surface --------------------------------------------------------
  // Commands that take arguments and RETURN values, so AgentMux can be driven
  // from a keybinding, a task or another extension instead of only by hand.
  // They are ordinary commands, held to the same rules as the side bar: the
  // workspace check, the Pair Mode lock and the handoff/arbiter freeze all
  // apply, and the reason for a refusal is returned rather than swallowed.

  agentFromArgs(args, fallback = this.activeAgent) {
    const id = typeof args === 'string' ? args : args?.agent;
    if (!id) return fallback;
    // A named agent that is unknown or disabled must never fall back silently
    // to whatever tab is active: an orchestrator asking for hermes while
    // hermes is off would type its prompt into the wrong agent.
    return this.hasInstance(id) ? id : null;
  },

  // Live status without depending on the side bar being open: the presence loop
  // only runs while the view exists, so with no view the pane is read directly.
  async currentStatus(agent) {
    const state = this.agentState[agent];
    if (this.view) return { present: !!state?.present, status: state?.status || 'idle' };
    const cwd = normalizedWorkspace();
    if (!cwd) return { present: false, status: 'idle' };
    const name = this.cachedReadySession(agent, cwd) || await this.sessionNameForInstance(agent);
    const info = await agentSessionInfo(agent, name);
    if (!info.ready) return { present: false, status: 'idle' };
    const hooked = cfg().get('stateHooks') !== false ? info.hookState : '';
    return { present: true, status: hooked || state?.status || 'idle' };
  },

  async sendToAgent(args = {}) {
    const agent = this.agentFromArgs(args);
    if (!agent) return { ok: false, agent: null, reason: 'unknown-agent' };
    let text = typeof args === 'string' ? undefined : args?.text;
    if (typeof text !== 'string') {
      text = await vscode.window.showInputBox({
        prompt: `Send to ${this.instanceLabel(agent)}`,
        placeHolder: 'Text to type into the agent, then submit',
      });
      if (text === undefined) return { ok: false, agent, reason: 'cancelled' };
    }
    if (!text.trim()) return { ok: false, agent, reason: 'empty' };
    if (text.length > 30000) return { ok: false, agent, reason: 'too-long' };
    const live = await this.currentStatus(agent);
    if (!live.present) return { ok: false, agent, reason: 'not-running' };
    if (live.status === 'needs-input' && args?.protectDialog !== false) {
      return { ok: false, agent, reason: 'agent_blocked', message: 'Target agent is awaiting input on a dialog' };
    }
    if (this.handoff || (this.arbiter && (!Array.isArray(this.arbiter.participants) || this.arbiter.participants.includes(agent)))) {
      return { ok: false, agent, reason: 'transaction-in-progress' };
    }
    if (this.writerAgent && agent !== this.writerAgent) {
      return { ok: false, agent, reason: 'pair-locked', writer: this.writerAgent };
    }
    const submit = args?.submit !== false;
    const delivered = await this.queueInput(agent, submit ? `${text}\r` : text, true);
    return { ok: delivered !== false, agent, submitted: submit };
  },

  async captureAgent(args = {}) {
    const agent = this.agentFromArgs(args);
    if (!agent) return { ok: false, agent: null, reason: 'unknown-agent' };
    const cwd = normalizedWorkspace();
    if (!cwd) return { ok: false, agent, reason: 'no-workspace' };
    const name = this.cachedReadySession(agent, cwd) || await this.sessionNameForInstance(agent);
    const info = await agentSessionInfo(agent, name);
    if (!info.ready) return { ok: false, agent, reason: 'not-running' };
    const lines = Math.max(1, Math.min(10000, Number(args?.lines) || this.rows || 24));
    const captured = await tmux(['capture-pane', '-p', '-J', '-S', `-${lines}`, '-t', tmuxPaneTarget(name)]);
    if (!captured.ok) return { ok: false, agent, reason: 'capture-failed' };
    const text = stripAnsi(captured.out).replace(/\s+$/, '');
    // Called from the palette there is no caller to hand the text to, so show it.
    if (args?.quiet !== true) {
      this.output().appendLine(`--- ${this.instanceLabel(agent)} (${name}), last ${lines} line(s) ---`);
      this.output().appendLine(text);
      this.output().appendLine('');
      this.output().show(true);
    }
    return { ok: true, agent, session: name, text };
  },

  agentStatus(args = {}) {
    const wanted = typeof args === 'string' ? args : args?.agent;
    if (wanted && !this.hasInstance(wanted)) return { error: 'unknown-agent', agent: wanted };
    const ids = wanted ? [wanted] : this.instanceIds();
    const report = {};
    for (const agent of ids) {
      const state = this.agentState[agent] || {};
      const spec = agentSpec(agent);
      report[agent] = {
        agentType: this.instances.get(agent)?.agentType || agentTypeOf(agent) || agent,
        label: this.instanceLabel(agent),
        present: !!state.present,
        status: state.status || 'idle',
        forMs: state.statusSince ? Date.now() - state.statusSince : 0,
        tool: state.lastTool || '',
        title: state.paneTitle || '',
        writer: this.writerAgent === agent,
        mirrored: !!spec?.attachSession,
      };
    }
    if (args?.quiet !== true && !this.view) {
      this.output().appendLine(JSON.stringify(report, null, 2));
      this.output().show(true);
    }
    return report;
  },

  // Resolves once the agent reaches one of the wanted statuses, so a script can
  // do "send, wait for done, capture" without polling the pane itself.
  async waitForAgent(args = {}) {
    const agent = this.agentFromArgs(args);
    if (!agent) return { ok: false, agent: null, reason: 'unknown-agent' };
    const wanted = new Set([].concat(args?.status || ['done', 'needs-input']).filter(Boolean));
    const timeoutMs = Math.max(1000, Math.min(3600000, Number(args?.timeoutMs) || 300000));
    const deadline = Date.now() + timeoutMs;
    // A status already held when the wait starts counts: the caller asked where
    // the agent IS, not for the next transition.
    while (Date.now() < deadline) {
      const live = await this.currentStatus(agent);
      if (live.present && wanted.has(live.status)) return { ok: true, agent, status: live.status };
      await delay(250);
    }
    const last = await this.currentStatus(agent);
    return { ok: false, agent, reason: 'timeout', status: last.status };
  },
};
