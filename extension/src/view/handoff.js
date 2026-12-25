'use strict';

// TmuxAgentsView methods:
// Lightweight handoffs (source-authored briefing + fresh Git facts, delivered
// directly without Pair Mode locks or ACK round-trips) and the .claude/tmux-agents
// file channel (also used by Arbiter rounds).
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const {
  runFile, tmuxPaneTarget, stripAnsi, delay, normalizedPath, hasSymlinkSegment, writeFileNoFollowSync, writeFileNoFollow,
} = require('../util');
const { tmux } = require('../tmux');
const { normalizedWorkspace } = require('../agents');
const { extractMarkedBlock, sourceHandoffPrompt } = require('../handoff-prompts');
const { agentSessionInfo } = require('../launch');

module.exports = {
  // ---- .claude/tmux-agents file channel ------------------------------------------
  // The agents' only coordination medium is the workspace .claude directory:
  // briefings, deliveries and arbiter answers travel as files there, with the
  // pane-scrape block as automatic fallback for write-restricted agents.
  //
  // The prompts name the channel by a RELATIVE path, and an agent resolves that
  // against the folder it runs in. So each file lives in the channel of the
  // agent that writes or reads it: the workspace root's for most, the
  // subfolder's own .claude/tmux-agents for a session started in a subfolder
  // (which, besides, may not be allowed to write above its own folder).
  channelDir(agent) {
    const cwd = (agent && this.instanceCwd(agent)) || workspaceFolder();
    return cwd ? path.join(cwd, '.claude', 'tmux-agents') : null;
  },

  channelFile(name, agent) {
    if (cfg().get('fileChannel') === false) return null;
    const dir = this.channelDir(agent);
    return dir ? path.join(dir, name) : null;
  },

  // Create an agent's channel directory, git-ignored like the root one.
  ensureChannelDir(agent) {
    const cwd = (agent && this.instanceCwd(agent)) || workspaceFolder();
    const dir = this.channelDir(agent);
    if (!cwd || !dir || hasSymlinkSegment(dir, cwd)) return null;
    fs.mkdirSync(dir, { recursive: true });
    if (hasSymlinkSegment(dir, cwd)) return null;
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore) && !hasSymlinkSegment(ignore, cwd)) {
      writeFileNoFollowSync(ignore, '*\n', { mode: 0o644 });
    }
    return dir;
  },

  // Every channel directory in use: the root's and each subfolder session's.
  channelDirs() {
    const dirs = new Set();
    for (const agent of [null, ...this.instanceIds()]) {
      const cwd = (agent && this.instanceCwd(agent)) || workspaceFolder();
      const dir = this.channelDir(agent);
      if (cwd && dir && !hasSymlinkSegment(dir, cwd)) dirs.add(dir);
    }
    return [...dirs];
  },

  cleanupChannel(id, { keepHandoff = false } = {}) {
    if (!workspaceFolder() || !id) return;
    const names = [
      `draft-${id}.md`,
      ...(keepHandoff ? [] : [`handoff-${id}.md`]),
      ...this.instanceIds().map((agent) => `answer-${id}-${agent}.md`),
    ];
    for (const dir of this.channelDirs()) {
      for (const name of names) fs.promises.unlink(path.join(dir, name)).catch(() => {});
    }
  },

  sweepChannel() {
    try {
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const dir of this.channelDirs()) {
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!/^(draft-|handoff-|ack-|answer-|paste-|conversation-)/.test(f)) continue;
          const full = path.join(dir, f);
          try {
            const st = fs.lstatSync(full);
            if (!st.isSymbolicLink() && st.mtimeMs < cutoff) fs.unlinkSync(full);
          } catch { /* raced */ }
        }
      }
    } catch { /* best-effort */ }
  },

  // Wait for a marked block either as a channel file (end marker on its last
  // line) or in the pane's recent output — whichever appears first.
  async waitForMarkedBlock({ prefix, id, file, paneName, timeoutMs, active }) {
    const deadline = Date.now() + timeoutMs;
    const endMarker = `${prefix}_END:${id}`;
    const beginMarker = `${prefix}_BEGIN:${id}`;
    while (Date.now() < deadline && active()) {
      if (file) {
        try {
          const raw = await fs.promises.readFile(file, 'utf8');
          const lines = raw.trimEnd().split('\n');
          if (lines.length && lines[lines.length - 1].trim() === endMarker) {
            let content = lines.slice(0, -1);
            if (content.length && content[0].trim() === beginMarker) content = content.slice(1);
            const text = content.join('\n').trim();
            if (text) return text;
          }
        } catch { /* not written yet */ }
      }
      const captured = await tmux(['capture-pane', '-p', '-J', '-S', '-220', '-t', tmuxPaneTarget(paneName)]);
      if (captured.ok) {
        const block = extractMarkedBlock(stripAnsi(captured.out), prefix, id);
        if (block) return block;
      }
      await delay(450);
    }
    return null;
  },

  prepareHandoff(source = this.activeAgent, opts = {}) {
    if (!this.hasInstance(source) || !this.agentState[source]?.present) return;
    if (this.handoff) {
      vscode.window.showInformationMessage('A handoff is already in progress.');
      return;
    }
    if (this.arbiter) {
      vscode.window.showInformationMessage('Finish or cancel the arbiter round first.');
      return;
    }
    // With more than two agents the peer is a real choice: offer every other
    // local instance, running ones first, and let the details step confirm it.
    const candidates = this.handoffCandidates(source);
    const target = opts.target && this.hasInstance(opts.target) && opts.target !== source
      ? opts.target
      : candidates[0];
    if (!target) {
      vscode.window.showInformationMessage('Start another agent to hand work off to.');
      return;
    }
    const id = crypto.randomBytes(8).toString('hex');
    this.handoff = {
      id, source, target, phase: 'collecting', details: '', createdAt: Date.now(),
    };
    this.postAgents();
    if (this.view) this.view.webview.postMessage({
      type: 'handoffDetails', id, source, target, details: '', targets: candidates,
    });
  },

  // Handoff peers for `source`: present local instances first (including
  // sibling instances of the same CLI), then non-running base agent types.
  handoffCandidates(source) {
    const others = this.instanceIds().filter((agent) => agent !== source);
    return [
      ...others.filter((agent) => this.agentState[agent]?.present),
      ...others.filter((agent) => !this.agentState[agent]?.present),
    ];
  },

  updateHandoffDetails(message) {
    const transaction = this.handoff;
    const { id, details } = message;
    if (!transaction || transaction.id !== id || transaction.phase !== 'collecting'
      || typeof details !== 'string' || details.length > 4000) return;
    transaction.details = details;
  },

  returnHandoffToDetails(transaction, error) {
    if (this.handoff !== transaction) return;
    transaction.phase = 'collecting';
    this.postAgents();
    if (this.view) this.view.webview.postMessage({
      type: 'handoffCreateError', id: transaction.id, details: transaction.details || '', error,
      source: transaction.source, target: transaction.target,
      targets: this.handoffCandidates(transaction.source),
    });
  },

  async createHandoff(message) {
    const transaction = this.handoff;
    const details = typeof message.details === 'string' ? message.details : '';
    if (!transaction || transaction.id !== message.id || transaction.phase !== 'collecting') return;
    if (details.length > 4000) {
      return this.returnHandoffToDetails(transaction, 'Optional details must be 4,000 characters or fewer.');
    }
    const beginMarker = `HANDOFF_BEGIN:${transaction.id}`;
    const endMarker = `HANDOFF_END:${transaction.id}`;
    if (details.includes(beginMarker) || details.includes(endMarker)) {
      return this.returnHandoffToDetails(transaction, 'Remove transaction markers from the optional details.');
    }
    // The details step may have re-pointed the handoff at another agent.
    if (message.target && message.target !== transaction.target) {
      if (!this.hasInstance(message.target) || message.target === transaction.source) {
        return this.returnHandoffToDetails(transaction, 'Pick a valid agent to hand off to.');
      }
      transaction.target = message.target;
    }
    transaction.details = details;
    transaction.phase = 'checking';
    this.postAgents();
    if (this.view) this.view.webview.postMessage({
      type: 'handoffChecking', id: transaction.id, source: transaction.source, target: transaction.target,
    });

    const { source, target, id } = transaction;
    const sourceLabel = this.instanceLabel(source);
    const targetLabel = this.instanceLabel(target);
    if (!this.agentState[source]?.present || ['working', 'needs-input'].includes(this.agentState[source].status)) {
      return this.returnHandoffToDetails(transaction, `${sourceLabel} must be back at its prompt before creating the handoff.`);
    }
    if (!this.agentState[target]?.present) {
      const choice = await vscode.window.showInformationMessage(
        `Start ${targetLabel} before preparing the handoff?`,
        { modal: true }, 'Start and continue'
      );
      if (this.handoff !== transaction) return;
      if (choice !== 'Start and continue') {
        return this.returnHandoffToDetails(transaction, `Start ${targetLabel} to create this handoff.`);
      }
      await this.startSession(target);
      if (this.handoff !== transaction) return;
      if (!this.agentState[target]?.present) {
        return this.returnHandoffToDetails(transaction, `${targetLabel} could not be started.`);
      }
      this.switchAgent(source);
    }
    if (['working', 'needs-input'].includes(this.agentState[target].status)) {
      return this.returnHandoffToDetails(transaction, `${targetLabel} must be back at its prompt before creating the handoff.`);
    }

    const cwd = normalizedWorkspace();
    const sourceName = this.cachedReadySession(source, cwd) || await this.sessionNameForInstance(source);
    transaction.phase = 'drafting';
    this.postAgents();
    const draftFile = this.channelFile(`draft-${id}.md`, source);
    if (draftFile) {
      // Git-ignored before the agent writes into it (a subfolder session's
      // channel does not exist until its first handoff).
      try { this.ensureChannelDir(source); } catch { /* the agent creates it, or falls back to the pane */ }
      fs.promises.unlink(draftFile).catch(() => {});
    }
    const prompt = sourceHandoffPrompt(source, target, id, transaction.details, sourceLabel, targetLabel);
    let sourceReady = false;
    const requested = await this.withInputSuspended(source, async () => {
      const sourceInfo = await agentSessionInfo(source, sourceName);
      if (this.handoff !== transaction) return false;
      if (!sourceInfo.ready || ['working', 'needs-input'].includes(this.agentState[source].status)) {
        this.invalidateSessionCache(source);
        return false;
      }
      sourceReady = true;
      this.rememberSession(source, cwd, sourceName, true);
      if (this.view) this.view.webview.postMessage({ type: 'handoffPreparing', id, source, target });
      return (await this.sendInputData(source, prompt, cwd, true)).ok
        && (await this.sendInputData(source, '\r', cwd, false)).ok;
    }, true);
    if (!sourceReady) {
      return this.returnHandoffToDetails(transaction, `${sourceLabel} must be running and back at its prompt before creating the handoff.`);
    }
    if (!requested) {
      this.handoff = null;
      this.postAgents();
      if (this.view) this.view.webview.postMessage({ type: 'handoffDraftError', id, error: `Could not ask ${sourceLabel} to prepare the handoff.` });
      return;
    }
    this.agentState[source].lastActivity = Date.now();
    this.setAgentStatus(source, 'working');
    const authored = await this.waitForHandoffDraft(transaction, sourceName, 90000);
    if (this.handoff !== transaction) return;
    if (!authored) {
      this.handoff = null;
      this.postAgents();
      if (this.view) this.view.webview.postMessage({ type: 'handoffDraftError', id, error: `${sourceLabel} did not return a complete handoff block.` });
      return;
    }

    const diffChars = Math.max(0, Math.min(60000, cfg().get('handoffDiffChars') ?? 6000));
    // The repository as the SOURCE agent sees it: in a subfolder session that
    // may be a different (nested) repository than the workspace root's.
    const gitCwd = this.instanceCwd(source) || cwd;
    const [branch, head, status, diff, staged, log, hunks] = await Promise.all([
      runFile('git', ['branch', '--show-current'], gitCwd),
      runFile('git', ['rev-parse', '--short', 'HEAD'], gitCwd),
      runFile('git', ['status', '--short'], gitCwd),
      runFile('git', ['diff', '--stat'], gitCwd),
      runFile('git', ['diff', '--cached', '--stat'], gitCwd),
      runFile('git', ['log', '--oneline', '-n', '10'], gitCwd),
      diffChars ? runFile('git', ['diff', '--unified=1'], gitCwd) : Promise.resolve({ ok: false, out: '' }),
    ]);
    if (this.handoff !== transaction) return;
    transaction.phase = 'review';
    transaction.authored = authored.slice(0, 12000);
    let hunksText = '';
    if (hunks.ok && hunks.out.trim()) {
      hunksText = hunks.out.trim();
      if (hunksText.length > diffChars) hunksText = hunksText.slice(0, diffChars) + '\n… (truncated)';
    }
    const todoFile = String(cfg().get('handoffTodoFile') ?? 'tasks/todo.md').trim();
    let todoText = '';
    if (todoFile && !todoFile.includes('..') && !path.isAbsolute(todoFile)) {
      for (const base of [...new Set([gitCwd, cwd])]) {
        try {
          const candidate = path.join(base, todoFile);
          if (hasSymlinkSegment(candidate, base)) continue;
          const normBase = normalizedPath(base);
          const resolved = fs.realpathSync.native(candidate);
          if (resolved !== normBase && !resolved.startsWith(normBase + path.sep)) continue;
          todoText = fs.readFileSync(resolved, 'utf8').slice(0, 2000).trim();
          break;
        } catch { /* absent */ }
      }
    }
    const resumePointers = [];
    for (const agent of this.instanceIds()) {
      const file = this.tails[agent]?.file;
      if (!file) continue; // no readable transcript for this CLI
      resumePointers.push(`${this.instanceLabel(agent)} ${path.basename(file, '.jsonl').replace(/^rollout-/, '')}`);
    }
    transaction.repository = {
      branch: branch.ok && branch.out.trim() ? branch.out.trim() : '(unavailable)',
      head: head.ok && head.out.trim() ? head.out.trim() : '(unavailable)',
      status: status.ok && status.out.trim() ? status.out.trim() : '(clean or unavailable)',
      diff: diff.ok && diff.out.trim() ? diff.out.trim() : '(none)',
      staged: staged.ok && staged.out.trim() ? staged.out.trim() : '(none)',
      log: log.ok ? log.out.trim() : '',
      hunks: hunksText,
      todo: todoText,
      todoFile,
      verify: await this.runHandoffVerify(cwd),
      resume: resumePointers.join(', '),
      name: path.basename(gitCwd),
    };
    if (this.handoff !== transaction) return;
    transaction.texts = {
      continue: this.composeHandoffText(transaction, 'continue'),
      reviewOnly: this.composeHandoffText(transaction, 'reviewOnly'),
      reviewFix: this.composeHandoffText(transaction, 'reviewFix'),
    };
    this.eventLog.append({ type: 'handoff', id, phase: 'drafted', source, target });
    this.setAgentStatus(source, 'done');
    this.postAgents();
    if (this.view) {
      this.view.webview.postMessage({
        type: 'handoffDraft', id, source, target, sourceAuthored: true,
        continue: transaction.texts.continue,
        reviewOnly: transaction.texts.reviewOnly,
        reviewFix: transaction.texts.reviewFix,
      });
    }
  },

  async waitForHandoffDraft(transaction, sourceName, timeoutMs) {
    return this.waitForMarkedBlock({
      prefix: 'HANDOFF',
      id: transaction.id,
      file: this.channelFile(`draft-${transaction.id}.md`, transaction.source),
      paneName: sourceName,
      timeoutMs,
      active: () => this.handoff === transaction && transaction.phase === 'drafting',
    });
  },

  composeHandoffText(transaction, mode) {
    const repo = transaction.repository;
    const details = String(transaction.details || '');
    const modeInstruction = {
      continue: 'Continue task: take ownership of the next action, preserve valid work, implement only what remains, and verify it.',
      reviewOnly: 'Review only: inspect changes and run read-only checks, then report concrete findings. Do not modify files.',
      reviewFix: 'Review & Fix: inspect changes, run relevant tests, fix confirmed issues without undoing valid work, and verify the result.',
    }[mode];
    const srcLabel = this.instanceLabel(transaction.source);
    const dstLabel = this.instanceLabel(transaction.target);
    // Two agents in different folders read every relative path differently, so
    // the briefing says where its author was standing.
    const srcCwd = this.instanceCwd(transaction.source);
    const dstCwd = this.instanceCwd(transaction.target);
    const folders = srcCwd && dstCwd && srcCwd !== dstCwd
      ? [`${srcLabel} works in ${srcCwd}; you work in ${dstCwd}. Paths and git output in this briefing are relative to ${srcLabel}'s folder.`]
      : [];
    return [
      `Handoff from ${srcLabel} to ${dstLabel}.`,
      ...folders,
      '',
      `Briefing authored by ${srcLabel} specifically for ${dstLabel}:`,
      transaction.authored,
      ...(details.trim() ? [
        '',
        'Additional details supplied by the user before generation:',
        details,
      ] : []),
      '',
      'Repository facts added by TmuxAgents:',
      `Branch / HEAD: ${repo.branch} / ${repo.head}`,
      'Git status:', repo.status,
      'Unstaged diff summary:', repo.diff,
      'Staged diff summary:', repo.staged,
      ...(repo.log ? ['Recent commits:', repo.log] : []),
      ...(repo.hunks ? ['Diff hunks (unified=1):', repo.hunks] : []),
      ...(repo.todo ? [`Task list (${repo.todoFile}):`, repo.todo] : []),
      ...(repo.verify ? [`Verification output (${repo.verify.cmd}, exit ${repo.verify.exit}):`, repo.verify.tail] : []),
      ...(repo.resume ? [`Conversation resume pointers (best-effort): ${repo.resume}`] : []),
      '',
      'Before doing any work, recursively read and follow every Markdown instruction under .claude/ (except .claude/tmux-agents/, the transient coordination channel).',
      modeInstruction,
    ].join('\n');
  },

  // Optional, workspace-trust-gated verify command whose tail lands in the
  // briefing; runs once at draft time, never on any live path.
  async runHandoffVerify(cwd) {
    const command = (cfg().get('handoffVerifyCommand') || '').trim();
    if (!command || vscode.workspace.isTrusted === false) return null;
    const parts = command.split(/\s+/);
    return new Promise((resolve) => {
      execFile(parts[0], parts.slice(1), { cwd, timeout: 60000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
        const tail = `${stdout || ''}\n${stderr || ''}`.trim().slice(-2000);
        resolve({ cmd: command, exit: err ? (typeof err.code === 'number' ? err.code : 1) : 0, tail: tail || '(no output)' });
      });
    });
  },

  async confirmHandoff(message) {
    const { id, source, target, text, mode } = message;
    const transaction = this.handoff;
    if (!transaction || transaction.phase !== 'review' || transaction.id !== id
      || transaction.source !== source || transaction.target !== target
      || !['continue', 'reviewOnly', 'reviewFix'].includes(mode) || typeof text !== 'string') {
      return this.postHandoffResult(false, 'Invalid handoff request. Prepare a fresh handoff and try again.');
    }
    if (!text.trim() || text.length > 30000) {
      return this.postHandoffResult(false, 'Handoff text must contain 1–30,000 characters.');
    }
    if (['working', 'needs-input'].includes(this.agentState[source].status)
      || ['working', 'needs-input'].includes(this.agentState[target].status)) {
      return this.postHandoffResult(false, 'An agent is no longer ready. Return every participant to its prompt, then send again.');
    }
    transaction.phase = 'delivering';
    transaction.mode = mode;
    transaction.text = text;
    transaction.texts[mode] = text;
    transaction.previewMode = mode;
    this.postAgents();
    const cwd = normalizedWorkspace();
    const targetName = this.cachedReadySession(target, cwd) || await this.sessionNameForInstance(target);
    const sourceLabel = this.instanceLabel(source);
    const targetLabel = this.instanceLabel(target);
    // Preferred delivery: the briefing goes into the .claude/tmux-agents channel
    // and only a short pointer is pasted into the TUI — no capture-window or
    // giant-paste limits. Falls back to pasting the full text.
    const handoffFile = this.channelFile(`handoff-${id}.md`, target);
    transaction.usedFile = false;
    if (handoffFile) {
      try {
        const targetCwd = this.instanceCwd(target) || workspaceFolder();
        this.eventLog.ensureDir();
        if (this.ensureChannelDir(target) && !hasSymlinkSegment(handoffFile, targetCwd)) {
          await writeFileNoFollow(handoffFile, text, { mode: 0o600 });
          transaction.usedFile = true;
        }
      } catch { transaction.usedFile = false; }
    }
    const payload = transaction.usedFile
      ? [
          `TmuxAgents handoff from ${sourceLabel} to ${targetLabel}.`,
          `Read the workspace file .claude/tmux-agents/handoff-${id}.md now and follow it completely.`,
        ].join('\n')
      : text;
    let targetInfo = null;
    const sent = await this.withInputSuspended(target, async () => {
      targetInfo = await agentSessionInfo(target, targetName);
      if (!targetInfo.ready) {
        this.invalidateSessionCache(target);
        return false;
      }
      this.rememberSession(target, cwd, targetName, true);
      return (await this.sendInputData(target, payload, cwd, true)).ok
        && (await this.sendInputData(target, '\r', cwd, false)).ok;
    }, true);
    if (!targetInfo?.ready) {
      transaction.phase = 'review';
      this.postAgents();
      this.pollPresence(true);
      return this.postHandoffResult(false, `${targetLabel} is no longer running in this workspace tmux.`);
    }
    if (!sent) {
      transaction.phase = 'review';
      this.postAgents();
      return this.postHandoffResult(false, `The handoff could not be delivered to ${targetLabel}. Your edited text is still available.`);
    }
    this.eventLog.append({
      type: 'handoff', id, phase: 'delivered', source, target, mode,
      text: text.slice(0, 30000),
    });
    // Keep handoff-<id>.md on disk so the target agent can read it (sweepChannel
    // cleans files older than 24h); only remove the source draft file now.
    this.cleanupChannel(id, { keepHandoff: transaction.usedFile });
    this.handoff = null;
    this.activeAgent = target;
    this.context.workspaceState.update('tmuxAgents.activeAgent', target);
    const state = this.agentState[target];
    state.lastActivity = Date.now();
    this.setAgentStatus(target, 'working');
    this.postActiveAgent();
    this.postAgents();
    this.setSize(this.cols, this.rows);
    this.postHandoffResult(true);
    vscode.window.showInformationMessage(`TmuxAgents: handoff sent to ${targetLabel}.`);
  },

  cancelHandoff(id) {
    if (!this.handoff || (id && this.handoff.id !== id)) return;
    if (!['collecting', 'checking', 'drafting', 'review'].includes(this.handoff.phase)) return;
    this.eventLog.append({ type: 'handoff', id: this.handoff.id, phase: 'cancelled' });
    this.cleanupChannel(this.handoff.id);
    this.handoff = null;
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'handoffCancelled' });
  },

  updateHandoffDraft(message) {
    const transaction = this.handoff;
    const { id, mode, text } = message;
    if (!transaction || transaction.id !== id || transaction.phase !== 'review'
      || !['continue', 'reviewOnly', 'reviewFix'].includes(mode)
      || typeof text !== 'string' || text.length > 30000) return;
    transaction.texts[mode] = text;
    transaction.previewMode = mode;
  },

  postHandoffState() {
    if (!this.view || !this.handoff) return;
    const transaction = this.handoff;
    if (transaction.phase === 'collecting') {
      this.view.webview.postMessage({
        type: 'handoffDetails', id: transaction.id,
        source: transaction.source, target: transaction.target,
        details: transaction.details || '',
        targets: this.handoffCandidates(transaction.source),
      });
      return;
    }
    if (transaction.phase === 'checking') {
      this.view.webview.postMessage({
        type: 'handoffChecking', id: transaction.id,
        source: transaction.source, target: transaction.target,
      });
      return;
    }
    if (transaction.phase === 'drafting') {
      this.view.webview.postMessage({
        type: 'handoffPreparing', id: transaction.id,
        source: transaction.source, target: transaction.target,
      });
      return;
    }
    if (!transaction.texts) return;
    this.view.webview.postMessage({
      type: 'handoffDraft', id: transaction.id,
      source: transaction.source, target: transaction.target,
      sourceAuthored: true, mode: transaction.mode || transaction.previewMode || 'continue',
      continue: transaction.texts.continue,
      reviewOnly: transaction.texts.reviewOnly,
      reviewFix: transaction.texts.reviewFix,
    });
    if (transaction.phase === 'delivering') {
      this.view.webview.postMessage({ type: 'handoffDelivering', id: transaction.id });
    }
  },

  postHandoffResult(ok, error = '') {
    if (this.view) this.view.webview.postMessage({ type: 'handoffResult', ok, error });
  },
};
