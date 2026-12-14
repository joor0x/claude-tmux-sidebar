'use strict';

// ClaudeTmuxView methods:
// moving between agents.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');

module.exports = {
  // ---- navigation -----------------------------------------------------------------
  // With six or more tabs, "next agent" is rarely what you want — "take me to
  // whichever agent needs me" is. These commands are the keyboard half of the
  // information the status bar already carries.

  presentAgents() {
    return this.instanceIds().filter((agent) => this.agentState[agent]?.present);
  },

  async focusAgentTab(agent) {
    if (!this.hasInstance(agent)) return false;
    await vscode.commands.executeCommand('claudeTmux.view.focus');
    if (agent !== this.activeAgent) this.switchAgent(agent);
    return true;
  },

  // The agent most worth going to: one that is blocked on you first, then the
  // most recent completion. Ties break on how long the status has been held.
  pickAttentionAgent() {
    const rank = (agent) => (this.agentState[agent].status === 'needs-input' ? 1 : 0);
    return this.presentAgents()
      .filter((agent) => ['needs-input', 'done'].includes(this.agentState[agent].status))
      .sort((a, b) => rank(b) - rank(a) || this.agentState[b].statusSince - this.agentState[a].statusSince)[0]
      || null;
  },

  async gotoAttention() {
    const agent = this.pickAttentionAgent();
    if (!agent) {
      vscode.window.showInformationMessage('No agent is waiting for you or has just finished.');
      return null;
    }
    await this.focusAgentTab(agent);
    return agent;
  },

  // Toggle back to the agent you were on before this one.
  async gotoLastAgent() {
    const previous = (this.focusHistory || [])
      .find((agent) => agent !== this.activeAgent && this.agentState[agent]?.present);
    if (!previous) {
      vscode.window.showInformationMessage('No other agent has been focused in this workspace yet.');
      return null;
    }
    await this.focusAgentTab(previous);
    return previous;
  },

  async cycleAgent(step) {
    const present = this.presentAgents();
    if (present.length < 2) return null;
    const at = present.indexOf(this.activeAgent);
    const next = present[((at < 0 ? 0 : at) + step + present.length) % present.length];
    await this.focusAgentTab(next);
    return next;
  },

  // 1-indexed over the agents currently running, matching what the tabs show.
  async jumpToAgent(args = {}) {
    const index = Number(typeof args === 'number' ? args : args?.index);
    const present = this.presentAgents();
    if (!Number.isFinite(index) || index < 1 || index > present.length) return null;
    await this.focusAgentTab(present[index - 1]);
    return present[index - 1];
  },

};
