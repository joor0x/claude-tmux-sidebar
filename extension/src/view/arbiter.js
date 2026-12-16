'use strict';

// ClaudeTmuxView methods:
// Arbiter rounds and releasing Pair Mode.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const { cfg } = require('../config');
const { agentSpec, normalizedWorkspace } = require('../agents');
const { agentSessionInfo } = require('../launch');

module.exports = {
  // ---- arbiter mode --------------------------------------------------------------
  // One question, every running agent in parallel, answers gathered through the
  // .claude channel (pane markers as fallback), verdict picked by the user; the
  // winner becomes the Pair-Mode writer.
  // Every RUNNING agent takes part; agents that are not started simply sit the
  // round out, so a third agent never blocks a two-way arbiter.
  // A free-mode mirror is excluded: the round demands a marked answer from every
  // participant and fails as a whole if one cannot deliver, and what is running
  // in a session you started yourself may not be an agent at all. Handoffs stay
  // available to it — those pick a target explicitly.
  arbiterParticipants() {
    return this.presentAgents().filter((agent) => !agentSpec(agent)?.attachSession);
  },

  prepareArbiter() {
    if (this.handoff) {
      vscode.window.showInformationMessage('Finish or cancel the current handoff first.');
      return;
    }
    if (this.arbiter) {
      vscode.window.showInformationMessage('An arbiter round is already in progress.');
      return;
    }
    const participants = this.arbiterParticipants();
    if (participants.length < 2) {
      vscode.window.showInformationMessage('At least two agents must be running for an arbiter round.');
      return;
    }
    // A mid-turn agent cannot take a parallel question, so the round waits.
    if (participants.some((agent) => ['working', 'needs-input'].includes(this.agentState[agent].status))) {
      vscode.window.showInformationMessage('Every running agent must be back at its prompt for an arbiter round.');
      return;
    }
    const id = crypto.randomBytes(8).toString('hex');
    this.arbiter = { id, phase: 'collecting', createdAt: Date.now(), participants };
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'arbiterPrompt', id, participants });
  },

  arbiterPrompt(agent, id, question) {
    const fileMode = cfg().get('fileChannel') !== false;
    return [
      `Answer the following question with analysis only. Do not modify any project files${fileMode ? ' other than the answer file described below' : ''}.`,
      '',
      question,
      '',
      ...(fileMode ? [
        `Write your answer to the workspace file .claude/agentmux/answer-${id}-${agent}.md (create directories if needed).`,
        'The very last line of that file must be the end marker described below.',
        'If you cannot write files, print the answer in your reply as one delimited block using both markers.',
      ] : ['Return only one delimited block.']),
      'Build each marker by joining the prefix, a colon, and the ID.',
      'Begin prefix: ARBITER_BEGIN',
      'End prefix: ARBITER_END',
      `ID: ${id}-${agent}`,
    ].join('\n');
  },

  async createArbiter(message) {
    const arb = this.arbiter;
    if (!arb || arb.id !== message.id || arb.phase !== 'collecting') return;
    const question = typeof message.question === 'string' ? message.question.trim() : '';
    if (!question || question.length > 4000) {
      if (this.view) this.view.webview.postMessage({ type: 'arbiterError', id: arb.id, error: 'The question must contain 1–4,000 characters.' });
      return;
    }
    arb.question = question;
    arb.phase = 'delivering';
    this.postAgents();
    const cwd = normalizedWorkspace();
    const deliver = async (agent) => {
      const name = this.cachedReadySession(agent, cwd) || await this.sessionNameForInstance(agent);
      const prompt = this.arbiterPrompt(agent, arb.id, question);
      const answerFile = this.channelFile(`answer-${arb.id}-${agent}.md`, agent);
      if (answerFile) {
        try { this.ensureChannelDir(agent); } catch { /* the agent creates it, or falls back to the pane */ }
        fs.promises.unlink(answerFile).catch(() => {});
      }
      const ok = await this.withInputSuspended(agent, async () => {
        const info = await agentSessionInfo(agent, name);
        if (!info.ready || ['working', 'needs-input'].includes(this.agentState[agent].status)) {
          this.invalidateSessionCache(agent);
          return false;
        }
        this.rememberSession(agent, cwd, name, true);
        return (await this.sendInputData(agent, prompt, cwd, true)).ok
          && (await this.sendInputData(agent, '\r', cwd, false)).ok;
      }, true);
      if (ok) {
        this.agentState[agent].lastActivity = Date.now();
        this.setAgentStatus(agent, 'working');
      }
      return ok ? name : null;
    };
    const participants = (arb.participants || []).filter((agent) => this.hasInstance(agent));
    const names = await Promise.all(participants.map((agent) => deliver(agent)));
    if (this.arbiter !== arb) return;
    if (names.some((name) => !name)) {
      this.arbiter = null;
      this.postAgents();
      if (this.view) this.view.webview.postMessage({ type: 'arbiterError', id: arb.id, error: 'The question could not be delivered to every participating agent.' });
      return;
    }
    arb.phase = 'gathering';
    this.postAgents();
    this.eventLog.append({ type: 'arbiter', id: arb.id, phase: 'delivered' });
    if (this.view) this.view.webview.postMessage({ type: 'arbiterGathering', id: arb.id });
    const gather = (agent, name) => this.waitForMarkedBlock({
      prefix: 'ARBITER',
      id: `${arb.id}-${agent}`,
      file: this.channelFile(`answer-${arb.id}-${agent}.md`, agent),
      paneName: name,
      timeoutMs: 180000,
      active: () => this.arbiter === arb && arb.phase === 'gathering',
    });
    const gathered = await Promise.all(participants.map((agent, i) => gather(agent, names[i])));
    if (this.arbiter !== arb || arb.phase !== 'gathering') return;
    const answers = {};
    participants.forEach((agent, i) => { answers[agent] = gathered[i]; });
    if (!participants.some((agent) => answers[agent])) {
      this.arbiter = null;
      this.cleanupChannel(arb.id);
      this.postAgents();
      if (this.view) this.view.webview.postMessage({ type: 'arbiterError', id: arb.id, error: 'No agent returned a marked answer in time.' });
      return;
    }
    arb.phase = 'verdict';
    arb.answers = answers;
    this.postAgents();
    if (this.view) {
      const trimmedAnswers = {};
      for (const agent of participants) trimmedAnswers[agent] = answers[agent] ? answers[agent].slice(0, 20000) : null;
      this.view.webview.postMessage({
        type: 'arbiterVerdict', id: arb.id, question, participants,
        answers: trimmedAnswers,
      });
    }
  },

  arbiterPick(message) {
    const arb = this.arbiter;
    if (!arb || arb.id !== message.id || arb.phase !== 'verdict') return;
    const winner = message.winner;
    if (!this.hasInstance(winner) || !arb.answers?.[winner]) return;
    this.writerAgent = winner;
    this.context.workspaceState.update('claudeTmux.pairWriter', winner);
    this.eventLog.append({ type: 'arbiter', id: arb.id, phase: 'decided', winner });
    this.cleanupChannel(arb.id);
    this.arbiter = null;
    this.queueInput(winner, 'Your answer to the arbiter question was selected by the user. Proceed accordingly.\r', true, true);
    this.switchAgent(winner);
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'arbiterDone', id: arb.id, winner });
    vscode.window.showInformationMessage(`AgentMux: ${this.instanceLabel(winner)} won the arbiter round and is now the Pair Mode writer.`);
  },

  cancelArbiter(id) {
    const arb = this.arbiter;
    if (!arb || (id && arb.id !== id)) return;
    this.eventLog.append({ type: 'arbiter', id: arb.id, phase: 'cancelled' });
    this.cleanupChannel(arb.id);
    this.arbiter = null;
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'arbiterCancelled' });
  },

  cancelPairMode() {
    if (this.handoff) {
      vscode.window.showInformationMessage('Finish or cancel the current handoff first.');
      return;
    }
    this.writerAgent = null;
    this.context.workspaceState.update('claudeTmux.pairWriter', undefined);
    this.postAgents();
    vscode.window.showInformationMessage('Pair Mode lock released. Both tabs accept input again.');
  },
};
