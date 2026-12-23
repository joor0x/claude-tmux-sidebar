'use strict';

// ClaudeTmuxView methods:
// Pair Mode handoffs and the .claude/agentmux file channel.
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
const { extractMarkedBlock, sourceHandoffPrompt, findingsPrompt } = require('../handoff-prompts');
const { cloudRepositoryState, cloudRepositoryLines } = require('../cloud-repo');
const { paneIdentity, identityMatches, agentSessionInfo } = require('../launch');
const {
  readBusConfig, busOutbox, busRememberSent, busReplyMode, busOneLine,
  BUS_CLOUD_AGENTS, BUS_SUMMARY_MAX, BUS_PAYLOAD_MAX,
} = require('../agentBus');

// A cloud agent as a handoff peer. It is not an instance: there is no pane to
// type into, no readiness to check and no acknowledgement to watch for. The
// briefing travels over agent-bus and the answer comes back as a bus reply.
const CLOUD_PREFIX = 'cloud:';
const CLOUD_AUTHORED_MAX = 4000;  // the whole message must fit the bus payload
function cloudAgent(id) {
  const name = typeof id === 'string' && id.startsWith(CLOUD_PREFIX) ? id.slice(CLOUD_PREFIX.length) : '';
  return BUS_CLOUD_AGENTS.includes(name) ? name : null;
}

module.exports = {
  // ---- .claude/agentmux file channel ------------------------------------------
  // The agents' only coordination medium is the workspace .claude directory:
  // briefings, deliveries, ACKs and arbiter answers travel as files there, with
  // the pane-scrape block as automatic fallback for write-restricted agents.
  //
  // The prompts name the channel by a RELATIVE path, and an agent resolves that
  // against the folder it runs in. So each file lives in the channel of the
  // agent that writes or reads it: the workspace root's for most, the
  // subfolder's own .claude/agentmux for a session started in a subfolder
  // (which, besides, may not be allowed to write above its own folder).
  channelDir(agent) {
    const cwd = (agent && this.instanceCwd(agent)) || workspaceFolder();
    return cwd ? path.join(cwd, '.claude', 'agentmux') : null;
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

  cleanupChannel(id) {
    if (!workspaceFolder() || !id) return;
    const names = [`draft-${id}.md`, `handoff-${id}.md`, `ack-${id}`,
      ...this.instanceIds().map((agent) => `answer-${id}-${agent}.md`)];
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

  requestFindings() {
    const last = this.lastCompletedHandoff;
    if (!last || this.handoff) return;
    if (!this.agentState[last.target]?.present || !this.agentState[last.source]?.present) return;
    this.prepareHandoff(last.target, { target: last.source, parentId: last.id, findings: true });
    if (this.handoff) {
      this.lastCompletedHandoff = null;
      this.postAgents();
    }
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
    if (this.writerAgent && this.writerAgent !== source) {
      vscode.window.showInformationMessage(`Pair Mode writer is ${this.instanceLabel(this.writerAgent)}. Switch to that tab to hand off.`);
      return;
    }
    // With more than two agents the peer is a real choice: offer every other
    // instance, running ones first, and let the details step confirm it.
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
      ackToken: crypto.randomBytes(12).toString('hex'),
      findings: !!opts.findings,
      parentId: opts.parentId || undefined,
      lockedTarget: !!(opts.target && this.hasInstance(opts.target)), // findings round-trip
    };
    this.postAgents();
    if (this.view) this.view.webview.postMessage({
      type: 'handoffDetails', id, source, target, details: '', findings: !!opts.findings,
      targets: this.handoff.lockedTarget ? [target] : candidates,
    });
  },

  // Handoff peers for `source`: present instances first (including sibling
  // instances of the same CLI), then non-running base agent types, then the
  // cloud agents when agent-bus is configured.
  handoffCandidates(source) {
    const others = this.instanceIds().filter((agent) => agent !== source);
    return [
      ...others.filter((agent) => this.agentState[agent]?.present),
      ...others.filter((agent) => !this.agentState[agent]?.present),
      ...(readBusConfig() ? BUS_CLOUD_AGENTS.map((name) => `${CLOUD_PREFIX}${name}`) : []),
    ];
  },

  handoffPeerLabel(id) {
    const cloud = cloudAgent(id);
    return cloud ? `${cloud} (cloud)` : this.instanceLabel(id);
  },

  // What a cloud agent can actually reach: the remote, and whether the work it
  // is being handed has been pushed there.
  async cloudRepositoryFacts(gitCwd) {
    const git = (...args) => runFile('git', args, gitCwd);
    const out = (result) => (result.ok ? result.out.trim() : '');
    const [branch, head, dirty] = await Promise.all([
      git('symbolic-ref', '--short', '-q', 'HEAD'), git('rev-parse', 'HEAD'), git('status', '--porcelain'),
    ]);
    const raw = {
      branch: out(branch),
      head: out(head),
      dirty: dirty.ok ? dirty.out.split('\n').filter((line) => line.trim()).length : 0,
    };
    if (raw.branch) {
      const [remote, merge] = await Promise.all([
        git('config', '--get', `branch.${raw.branch}.remote`), git('config', '--get', `branch.${raw.branch}.merge`),
      ]);
      raw.upstreamRemote = out(remote);
      raw.upstreamMerge = out(merge);
    }
    const remoteName = raw.upstreamRemote && raw.upstreamRemote !== '.' && !String(raw.upstreamRemote).startsWith('-')
      ? String(raw.upstreamRemote).trim() : 'origin';
    const [url, upstreamSha, ahead] = await Promise.all([
      git('remote', 'get-url', '--', remoteName),
      raw.upstreamRemote ? git('rev-parse', '--verify', '-q', '@{upstream}') : Promise.resolve({ ok: false }),
      raw.upstreamRemote ? git('rev-list', '--count', '@{upstream}..HEAD') : Promise.resolve({ ok: false }),
    ]);
    raw.remoteUrl = out(url);
    raw.upstreamSha = out(upstreamSha);
    raw.ahead = out(ahead);
    return cloudRepositoryState(raw);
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
      targets: transaction.lockedTarget ? [transaction.target] : this.handoffCandidates(transaction.source),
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
    if (!transaction.lockedTarget && message.target && message.target !== transaction.target) {
      const reachable = cloudAgent(message.target) ? !!readBusConfig() : this.hasInstance(message.target);
      if (!reachable || message.target === transaction.source) {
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
    const cloud = cloudAgent(target);
    const sourceLabel = this.instanceLabel(source);
    const targetLabel = this.handoffPeerLabel(target);
    if (!this.agentState[source]?.present || ['working', 'needs-input'].includes(this.agentState[source].status)) {
      return this.returnHandoffToDetails(transaction, `${sourceLabel} must be back at its prompt before creating the handoff.`);
    }
    if (cloud) {
      if (!readBusConfig()) return this.returnHandoffToDetails(transaction, 'agent-bus is not configured.');
    } else if (!this.agentState[target]?.present) {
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
    if (!cloud && ['working', 'needs-input'].includes(this.agentState[target].status)) {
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
    const prompt = (transaction.findings ? findingsPrompt : sourceHandoffPrompt)(
      source, target, id, transaction.details, sourceLabel, targetLabel,
      cloud ? [
        `${targetLabel} is a cloud agent: it cannot see this machine, only what has been pushed to the remote. Refer to files by repository path and say which branch and commit hold the work, and for a review which commits or range to look at; do not rely on uncommitted or unpushed state.`,
        `Keep the whole handoff under ${CLOUD_AUTHORED_MAX} characters: it travels as one short message.`,
      ] : []
    );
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
      cloud: cloud ? await this.cloudRepositoryFacts(gitCwd) : null,
    };
    if (this.handoff !== transaction) return;
    transaction.texts = {
      continue: this.composeHandoffText(transaction, 'continue'),
      reviewOnly: this.composeHandoffText(transaction, 'reviewOnly'),
      reviewFix: this.composeHandoffText(transaction, 'reviewFix'),
    };
    this.eventLog.append({ type: 'handoff', id, phase: 'drafted', source, target, parentId: transaction.parentId });
    this.setAgentStatus(source, 'done');
    this.postAgents();
    if (this.view) {
      this.view.webview.postMessage({
        type: 'handoffDraft', id, source, target, sourceAuthored: true,
        continue: transaction.texts.continue,
        reviewOnly: transaction.texts.reviewOnly,
        reviewFix: transaction.texts.reviewFix,
        warning: transaction.repository.cloud?.warning || '',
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
    const ackMiddle = Math.floor(transaction.ackToken.length / 2);
    const ackLeft = transaction.ackToken.slice(0, ackMiddle);
    const ackRight = transaction.ackToken.slice(ackMiddle);
    const modeInstruction = {
      continue: 'Continue task: take ownership of the next action, preserve valid work, implement only what remains, and verify it.',
      reviewOnly: 'Review only: inspect changes and run read-only checks, then report concrete findings. Do not modify files.',
      reviewFix: 'Review & Fix: inspect changes, run relevant tests, fix confirmed issues without undoing valid work, and verify the result.',
    }[mode];
    const srcLabel = this.instanceLabel(transaction.source);
    const dstLabel = this.handoffPeerLabel(transaction.target);
    if (cloudAgent(transaction.target)) {
      // No pane, no local files, no acknowledgement token: a short message that
      // stands on its own, with what the recipient can reach and how to answer.
      const facts = repo.cloud || {};
      let authored = String(transaction.authored || '');
      if (authored.length > CLOUD_AUTHORED_MAX) authored = `${authored.slice(0, CLOUD_AUTHORED_MAX)}\n… (truncated)`;
      return [
        `Handoff from ${srcLabel} (local) to ${dstLabel}.`,
        '',
        `Briefing authored by ${srcLabel}:`,
        authored,
        ...(details.trim() ? ['', 'Additional details from the user:', details] : []),
        '',
        'Repository:',
        ...cloudRepositoryLines(repo.name, facts),
        '',
        modeInstruction,
        'When you are finished, close this message with a result: what you did and where (branch, commit, PR), or why you could not. That result is delivered back to the agent that asked.',
      ].join('\n');
    }
    // Two agents in different folders read every relative path differently, so
    // the briefing says where its author was standing.
    const srcCwd = this.instanceCwd(transaction.source);
    const dstCwd = this.instanceCwd(transaction.target);
    const folders = srcCwd && dstCwd && srcCwd !== dstCwd
      ? [`${srcLabel} works in ${srcCwd}; you work in ${dstCwd}. Paths and git output in this briefing are relative to ${srcLabel}'s folder.`]
      : [];
    return [
      `Handoff from ${srcLabel} to ${dstLabel}.`,
      `Transaction ID: ${transaction.id}`,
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
      'Repository facts added by AgentMux:',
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
      'Before doing any work, recursively read and follow every Markdown instruction under .claude/ (except .claude/agentmux/, the transient coordination channel).',
      modeInstruction,
      '',
      `Acknowledgement token halves: ${ackLeft} and ${ackRight}.`,
      cfg().get('fileChannel') !== false
        ? `First, acknowledge receipt: create the workspace file .claude/agentmux/ack-${transaction.id} whose entire content is the two token halves joined with no separator. If you cannot write files, output one line made from the prefix HANDOFF_ACK, a colon, then the joined halves. Do not reproduce an example marker. Then continue with the requested mode.`
        : 'In your first response, output one line made from the prefix HANDOFF_ACK, a colon, then the two token halves joined with no separator. Do not reproduce an example marker. Then continue with the requested mode.',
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
    const ackMarker = `HANDOFF_ACK:${transaction.ackToken}`;
    if (text.split(/\r?\n/).some((line) => line.trim() === ackMarker)) {
      return this.postHandoffResult(false, 'Remove the acknowledgement marker from the handoff text and try again.');
    }
    if (cloudAgent(target)) return this.sendCloudHandoff(transaction, mode, text);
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
    // Preferred delivery: the briefing goes into the .claude/agentmux channel
    // and only a short pointer is pasted into the TUI — no capture-window or
    // giant-paste limits. Falls back to pasting the full text.
    const handoffFile = this.channelFile(`handoff-${id}.md`, target);
    transaction.usedFile = false;
    if (handoffFile) {
      try {
        const targetCwd = this.instanceCwd(target) || workspaceFolder();
        this.eventLog.ensureDir();
        if (this.ensureChannelDir(target) && !hasSymlinkSegment(handoffFile, targetCwd)) {
          fs.promises.unlink(this.channelFile(`ack-${id}`, target)).catch(() => {});
          await writeFileNoFollow(handoffFile, text, { mode: 0o600 });
          transaction.usedFile = true;
        }
      } catch { transaction.usedFile = false; }
    }
    const payload = transaction.usedFile
      ? [
          `AgentMux handoff from ${sourceLabel} to ${targetLabel}.`,
          `Read the workspace file .claude/agentmux/handoff-${id}.md now and follow it completely,`,
          'including its acknowledgement step, before doing anything else.',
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
    transaction.phase = 'awaitingAck';
    transaction.targetName = targetName;
    transaction.targetCreated = targetInfo.created;
    transaction.targetGeneration = targetInfo.generation;
    transaction.targetIdentity = paneIdentity(targetInfo);
    transaction.sentAt = Date.now();
    this.eventLog.append({
      type: 'handoff', id, phase: 'delivered', source, target, mode,
      parentId: transaction.parentId,
      text: text.slice(0, 30000),
      targetName, targetCreated: targetInfo.created, targetGeneration: targetInfo.generation,
      targetIdentity: transaction.targetIdentity,
    });
    this.activeAgent = target;
    this.context.workspaceState.update('claudeTmux.activeAgent', target);
    const state = this.agentState[target];
    state.lastActivity = Date.now();
    this.setAgentStatus(target, 'working');
    this.postActiveAgent();
    this.postAgents();
    this.setSize(this.cols, this.rows);
    if (this.view) this.view.webview.postMessage({ type: 'handoffAwaitingAck', id, target });
    this.waitForHandoffAck(transaction, 30000);
  },

  // The cloud leg of confirmHandoff: one bus message instead of a paste, and
  // nothing to wait for. The transaction ends here; ownership stays with the
  // source, which is also where the answer is routed when it arrives.
  async sendCloudHandoff(transaction, mode, text) {
    const { id, source, target } = transaction;
    const name = cloudAgent(target);
    const config = readBusConfig();
    if (!config) return this.postHandoffResult(false, 'agent-bus is not configured.');
    const repo = transaction.repository || {};
    const facts = repo.cloud || {};
    const sourceLabel = this.instanceLabel(source);
    const modeName = { continue: 'continue the task', reviewOnly: 'review only', reviewFix: 'review and fix' }[mode];
    const where = repo.branch && repo.branch !== '(unavailable)' ? `${repo.name} @ ${repo.branch}` : repo.name;
    const about = busOneLine(transaction.details).slice(0, 160);
    const summary = `Handoff from ${sourceLabel} (${where}): ${modeName}${about ? `. ${about}` : ''}`.slice(0, BUS_SUMMARY_MAX);
    // Only what exists on the remote: the upstream's branch name and the
    // pushed commit, never a local name or HEAD the reader cannot fetch.
    const payload = { body: text, mode, handoff: id, pushed: !!facts.pushed };
    if (repo.name) payload.repo = repo.name;
    if (facts.remote) payload.remote = facts.remote;
    if (facts.branch) payload.branch = facts.branch;
    if (facts.commit) payload.commit = facts.commit;
    try {
      const session = await this.sessionNameForInstance(source);
      if (session) payload.origin = { session: String(session) };
    } catch { /* the reply still finds the source through the remembered request */ }
    const size = JSON.stringify(payload).length;
    if (size > BUS_PAYLOAD_MAX) {
      return this.postHandoffResult(false,
        `A cloud handoff must fit in ${BUS_PAYLOAD_MAX} characters and this one takes ${size}. Shorten the message by about ${size - BUS_PAYLOAD_MAX} characters.`);
    }
    transaction.phase = 'delivering';
    transaction.mode = mode;
    transaction.texts[mode] = text;
    transaction.previewMode = mode;
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'handoffDelivering', id });
    let sent;
    try {
      sent = await busOutbox(config, { target: name, summary, payload });
    } catch (error) {
      if (this.handoff !== transaction) return;
      transaction.phase = 'review';
      this.postAgents();
      return this.postHandoffResult(false, `agent-bus refused the handoff (${error.message}). Your edited text is still available.`);
    }
    await busRememberSent(this, { id: sent?.id, target: name, summary, agent: source });
    this.eventLog.append({
      type: 'handoff', id, phase: 'sent-cloud', source, target, mode,
      parentId: transaction.parentId, busId: sent?.id, text: text.slice(0, 30000),
    });
    if (this.handoff === transaction) this.handoff = null;
    this.cleanupChannel(id);
    this.lastCompletedHandoff = null;
    this.postAgents();
    this.postHandoffResult(true);
    const back = busReplyMode() === 'manual' ? 'Its reply will show up in the agent-bus inbox.'
      : `Its reply comes back to ${sourceLabel}.`;
    vscode.window.showInformationMessage(`AgentMux: handoff sent to ${this.handoffPeerLabel(target)}. ${back}`);
  },

  async waitForHandoffAck(transaction, timeoutMs) {
    const marker = `HANDOFF_ACK:${transaction.ackToken}`;
    const deadline = Date.now() + timeoutMs;
    const ackFile = transaction.usedFile ? this.channelFile(`ack-${transaction.id}`, transaction.target) : null;
    while (Date.now() < deadline && this.handoff === transaction && transaction.phase === 'awaitingAck') {
      let acknowledged = false;
      if (ackFile) {
        try {
          acknowledged = (await fs.promises.readFile(ackFile, 'utf8')).trim() === transaction.ackToken;
        } catch { /* not written yet */ }
      }
      if (!acknowledged) {
        const captured = await tmux(['capture-pane', '-p', '-J', '-S', '-160', '-t', tmuxPaneTarget(transaction.targetName)]);
        acknowledged = captured.ok && stripAnsi(captured.out).split('\n').some((line) => line.trim() === marker);
      }
      if (acknowledged) {
        const info = await agentSessionInfo(transaction.target, transaction.targetName);
        if (info.ready && identityMatches(info, transaction)) {
          return this.completeHandoff(transaction, false);
        }
        if (this.handoff === transaction) {
          this.handoff = null;
          this.eventLog.append({ type: 'handoff', id: transaction.id, phase: 'stale' });
          this.postAgents();
          if (this.view) this.view.webview.postMessage({
            type: 'handoffManualError', id: transaction.id, stale: true,
            error: `${this.instanceLabel(transaction.target)}'s tmux session changed. Prepare a fresh handoff.`,
          });
        }
        return;
      }
      await delay(450);
    }
    if (this.handoff === transaction && transaction.phase === 'awaitingAck') {
      transaction.phase = 'ackTimeout';
      this.eventLog.append({ type: 'handoff', id: transaction.id, phase: 'ack-timeout' });
      this.postAgents();
      if (this.view) this.view.webview.postMessage({ type: 'handoffAckTimeout', id: transaction.id, target: transaction.target });
    }
  },

  async acceptHandoff(id) {
    const transaction = this.handoff;
    if (!transaction || transaction.id !== id || transaction.phase !== 'ackTimeout') return;
    const cwd = normalizedWorkspace();
    const targetName = transaction.targetName || this.cachedReadySession(transaction.target, cwd) || await this.sessionNameForInstance(transaction.target);
    const info = await agentSessionInfo(transaction.target, targetName);
    if (this.handoff !== transaction || transaction.phase !== 'ackTimeout') return;
    if (!info.ready) {
      if (this.view) this.view.webview.postMessage({
        type: 'handoffManualError', id,
        error: `${this.instanceLabel(transaction.target)} is no longer running in this workspace.`,
      });
      return;
    }
    if (!identityMatches(info, transaction)) {
      this.handoff = null;
      this.postAgents();
      if (this.view) this.view.webview.postMessage({
        type: 'handoffManualError', id, stale: true,
        error: `${this.instanceLabel(transaction.target)}'s tmux session changed. Prepare a fresh handoff.`,
      });
      return;
    }
    this.completeHandoff(transaction, true);
  },

  completeHandoff(transaction, manual) {
    if (this.handoff !== transaction || !['awaitingAck', 'ackTimeout'].includes(transaction.phase)) return;
    this.writerAgent = transaction.target;
    this.context.workspaceState.update('claudeTmux.pairWriter', transaction.target);
    this.handoff = null;
    this.cleanupChannel(transaction.id);
    this.eventLog.append({
      type: 'handoff', id: transaction.id, phase: manual ? 'accepted-manual' : 'acknowledged',
      source: transaction.source, target: transaction.target, mode: transaction.mode,
      parentId: transaction.parentId,
    });
    this.rememberCompletedHandoff(transaction);
    this.postAgents();
    this.postHandoffResult(true);
    vscode.window.showInformationMessage(
      `AgentMux: ${this.instanceLabel(transaction.target)} accepted the handoff${manual ? ' (manually confirmed)' : ''}.`
    );
  },

  cancelHandoff(id) {
    if (!this.handoff || (id && this.handoff.id !== id)) return;
    // ackTimeout may be dismissed too: the text was already delivered, ownership
    // simply doesn't transfer, and nothing is ever resent.
    if (!['collecting', 'checking', 'drafting', 'review', 'ackTimeout'].includes(this.handoff.phase)) return;
    this.eventLog.append({ type: 'handoff', id: this.handoff.id, phase: 'cancelled' });
    this.cleanupChannel(this.handoff.id);
    this.handoff = null;
    this.postAgents();
    if (this.view) this.view.webview.postMessage({ type: 'handoffCancelled' });
  },

  // After a review-mode handoff completes, remember it so the UI can offer a
  // findings round-trip back to the original author.
  rememberCompletedHandoff(transaction) {
    if (['reviewOnly', 'reviewFix'].includes(transaction.mode)) {
      this.lastCompletedHandoff = {
        id: transaction.id, source: transaction.source, target: transaction.target,
        mode: transaction.mode, at: Date.now(),
      };
    } else {
      this.lastCompletedHandoff = null;
    }
  },

  // A delivered handoff must survive an extension-host restart: rehydrate it
  // from the ledger as manual-accept only (never resent), and only when the
  // target pane identity still matches what delivery pinned.
  async rehydrateHandoff() {
    if (this.handoff || this._rehydrated) return;
    this._rehydrated = true;
    try {
      const events = await this.eventLog.tail(200);
      const open = new Map();
      for (const e of events) {
        if (e.type !== 'handoff' || !e.id) continue;
        if (e.phase === 'delivered') open.set(e.id, e);
        else if (['acknowledged', 'accepted-manual', 'cancelled', 'stale'].includes(e.phase)) open.delete(e.id);
      }
      const last = [...open.values()].pop();
      if (!last || !last.targetName || Date.now() - last.ts > 24 * 3600 * 1000) return;
      const info = await agentSessionInfo(last.target, last.targetName);
      // A rehydrated handoff is only revived when the ledger's pinned identity
      // still matches; a tmux server restart or a recreated pane makes it stale.
      if (!info.ready || !identityMatches(info, last)) {
        this.eventLog.append({ type: 'handoff', id: last.id, phase: 'stale' });
        return;
      }
      if (this.handoff) return;
      this.handoff = {
        id: last.id, source: last.source, target: last.target, phase: 'ackTimeout',
        mode: last.mode, previewMode: last.mode,
        texts: { continue: '', reviewOnly: '', reviewFix: '', [last.mode]: last.text || '' },
        targetName: last.targetName, targetCreated: last.targetCreated, targetGeneration: last.targetGeneration,
        targetIdentity: last.targetIdentity || paneIdentity(info),
        parentId: last.parentId,
        ackToken: crypto.randomBytes(12).toString('hex'), // unusable on purpose: manual path only
        createdAt: last.ts, rehydrated: true,
      };
      this.postAgents();
      this.postHandoffState();
    } catch { /* rehydration is best-effort */ }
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
        findings: !!transaction.findings,
        targets: transaction.lockedTarget ? [transaction.target] : this.handoffCandidates(transaction.source),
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
      warning: transaction.repository?.cloud?.warning || '',
    });
    if (transaction.phase === 'delivering') {
      this.view.webview.postMessage({ type: 'handoffDelivering', id: transaction.id });
    } else if (transaction.phase === 'awaitingAck') {
      this.view.webview.postMessage({ type: 'handoffAwaitingAck', id: transaction.id, target: transaction.target });
    } else if (transaction.phase === 'ackTimeout') {
      this.view.webview.postMessage({ type: 'handoffAckTimeout', id: transaction.id, target: transaction.target });
    }
  },

  postHandoffResult(ok, error = '') {
    if (this.view) this.view.webview.postMessage({ type: 'handoffResult', ok, error });
  },
};
