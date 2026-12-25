'use strict';

// TmuxAgentsView methods:
// copying a tab's full conversation to the clipboard or opening it in an editor file.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { workspaceFolder } = require('../config');
const {
  tmuxPaneTarget, normalizedPath, hasSymlinkSegment, writeFileNoFollow, privateRuntimeDir,
} = require('../util');
const { TMUX_CAPTURE_TIMEOUT_MS, tmux } = require('../tmux');
const { agentTypeOf, normalizedWorkspace } = require('../agents');
const { listPiSessions } = require('../history');
const { agentSessionInfo } = require('../launch');
const {
  TRANSCRIPT_MAX_BYTES, formatClaudeTranscript, formatCodexTranscript, formatPiTranscript,
  formatTmuxCapture, conversationFileName,
} = require('../conversation');

const TRANSCRIPT_AGENTS = new Set(['claude', 'codex', 'pi']);

async function readTranscriptText(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (stat.size <= TRANSCRIPT_MAX_BYTES) {
    return fs.promises.readFile(filePath, 'utf8');
  }
  // Very large transcript: read the last TRANSCRIPT_MAX_BYTES starting on a
  // clean line boundary so JSONL parsing stays valid.
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(TRANSCRIPT_MAX_BYTES);
    const { bytesRead } = await handle.read(buf, 0, TRANSCRIPT_MAX_BYTES, stat.size - TRANSCRIPT_MAX_BYTES);
    const text = buf.toString('utf8', 0, bytesRead);
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    await handle.close();
  }
}

module.exports = {
  // Locate the local JSONL transcript belonging to `agent` when it is
  // unambiguous. With multiple simultaneous tabs of the same CLI in the same
  // folder and no hook session ID, returns null unless the pane is in
  // alternate-screen mode (where tmux holds no scrollback anyway).
  async resolveConversationTranscript(agent, hookSessionId = '') {
    const type = this.instances.get(agent)?.agentType || agentTypeOf(agent);
    if (!TRANSCRIPT_AGENTS.has(type)) return null;
    const cwd = this.instanceCwd(agent);
    if (!cwd) return null;
    const normCwd = normalizedPath(cwd);
    let sameTypeInCwd = 0;
    for (const id of this.presentAgents()) {
      const t = this.instances.get(id)?.agentType || agentTypeOf(id);
      if (t !== type) continue;
      const otherCwd = this.instanceCwd(id);
      if (otherCwd && normalizedPath(otherCwd) === normCwd) sameTypeInCwd++;
    }
    const sid = hookSessionId || this.agentState[agent]?.hookSessionId || '';
    const unambiguous = !!sid || sameTypeInCwd <= 1;
    const tail = this.tails[agent];
    if (!unambiguous && !this.agentState[agent]?.alternateOn) return null;

    let file = null;
    if (type === 'claude' && tail) {
      if (sid) file = await tail.newestClaude(normCwd, sid);
      else if (tail.file) file = tail.file;
      else file = await tail.newestClaude(normCwd, '');
    } else if (type === 'codex' && tail) {
      if (sid) file = await tail.newestCodex(normCwd, sid);
      else if (tail.file) file = tail.file;
      else file = await tail.newestCodex(normCwd, '');
    } else if (type === 'pi') {
      const sessions = await listPiSessions(normCwd);
      file = sessions[0]?.file || null;
    }
    if (!file) return null;
    try {
      await fs.promises.access(file, fs.constants.R_OK);
      return { type, file };
    } catch {
      return null;
    }
  },

  // Extract the full conversation for `agent` (structured transcript when
  // available, otherwise full tmux pane scrollback from line 0).
  async exportConversation(agent = this.activeAgent, opts = {}) {
    const target = agent || this.activeAgent;
    if (!this.hasInstance(target)) return { ok: false, agent: null, reason: 'unknown-agent' };
    const cwd = normalizedWorkspace();
    if (!cwd) {
      vscode.window.showWarningMessage('Open a workspace folder first.');
      return { ok: false, agent: target, reason: 'no-workspace' };
    }
    const label = this.instanceLabel(target);
    const name = this.cachedReadySession(target, cwd) || await this.sessionNameForInstance(target);
    const info = await agentSessionInfo(target, name);
    if (!info.ready) {
      vscode.window.showInformationMessage(`${label} is not running in this workspace.`);
      return { ok: false, agent: target, reason: 'not-running' };
    }
    const mode = opts?.source || 'auto';
    const meta = { label, session: name, cwd: this.instanceCwd(target) || cwd };

    if (mode !== 'terminal') {
      const transcript = await this.resolveConversationTranscript(target, info.hookSessionId || '');
      if (transcript) {
        try {
          const raw = await readTranscriptText(transcript.file);
          const formatted = transcript.type === 'claude' ? formatClaudeTranscript(raw, meta)
            : transcript.type === 'codex' ? formatCodexTranscript(raw, meta)
              : formatPiTranscript(raw, meta);
          if (formatted) {
            return {
              ok: true,
              agent: target,
              label,
              session: name,
              source: 'transcript',
              ext: 'md',
              text: formatted,
              lines: formatted.split('\n').length - 1,
              chars: formatted.length,
            };
          }
        } catch { /* fall through to tmux capture */ }
      }
    }

    // Full tmux scrollback history (-S - from start of history, -E - to bottom,
    // -J joins soft-wrapped lines).
    const captured = await tmux(
      ['capture-pane', '-p', '-J', '-S', '-', '-E', '-', '-t', tmuxPaneTarget(name)],
      TMUX_CAPTURE_TIMEOUT_MS
    );
    if (!captured.ok) {
      vscode.window.showErrorMessage(`Could not capture ${label}'s terminal output.`);
      return { ok: false, agent: target, reason: 'capture-failed' };
    }
    const text = formatTmuxCapture(captured.out);
    if (!text) {
      vscode.window.showInformationMessage(`${label} has no conversation output to export yet.`);
      return { ok: false, agent: target, reason: 'empty' };
    }
    return {
      ok: true,
      agent: target,
      label,
      session: name,
      source: 'terminal',
      ext: 'txt',
      text,
      lines: text.split('\n').length - 1,
      chars: text.length,
    };
  },

  async writeConversationExportFile(agent, exported) {
    const fileName = conversationFileName(exported.label, exported.ext);
    let dir = null;
    try {
      dir = this.ensureChannelDir(agent);
    } catch { dir = null; }
    if (!dir) dir = privateRuntimeDir();
    const filePath = path.join(dir, fileName);
    const root = (agent && this.instanceCwd(agent)) || workspaceFolder();
    if (root && dir.startsWith(root) && hasSymlinkSegment(filePath, root)) {
      throw new Error('symlink path refused');
    }
    await writeFileNoFollow(filePath, exported.text, { mode: 0o600 });
    return filePath;
  },

  async openExportedConversation(agent, exported) {
    let filePath;
    try {
      filePath = await this.writeConversationExportFile(agent, exported);
    } catch (err) {
      vscode.window.showErrorMessage(`Could not save conversation file: ${err.message || err}`);
      return { ok: false, agent: exported.agent, reason: 'write-failed' };
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      vscode.window.showErrorMessage(`Saved to ${filePath}, but could not open editor: ${err.message || err}`);
      return { ok: false, agent: exported.agent, filePath, reason: 'open-failed' };
    }
    if (this.view) {
      this.view.webview.postMessage({
        type: 'conversationOpened',
        agent: exported.agent,
        label: exported.label,
        source: exported.source,
        lines: exported.lines,
        filePath,
      });
    }
    return {
      ok: true,
      agent: exported.agent,
      label: exported.label,
      session: exported.session,
      source: exported.source,
      lines: exported.lines,
      chars: exported.chars,
      filePath,
    };
  },

  async copyConversation(agent = this.activeAgent, opts = {}) {
    const exported = await this.exportConversation(agent, opts);
    if (!exported.ok) return exported;
    try {
      await vscode.env.clipboard.writeText(exported.text);
    } catch (err) {
      vscode.window.showErrorMessage(`Could not copy conversation to clipboard: ${err.message || err}`);
      return { ok: false, agent: exported.agent, reason: 'clipboard-failed' };
    }
    if (this.view) {
      this.view.webview.postMessage({
        type: 'conversationCopied',
        agent: exported.agent,
        label: exported.label,
        source: exported.source,
        lines: exported.lines,
        chars: exported.chars,
      });
    }
    const sourceLabel = exported.source === 'transcript' ? 'transcript' : 'terminal scrollback';
    vscode.window.showInformationMessage(
      `Copied ${exported.label} conversation to clipboard (${exported.lines} lines · ${sourceLabel}).`,
      'Open in editor'
    ).then((choice) => {
      if (choice === 'Open in editor') this.openExportedConversation(exported.agent, exported);
    });
    return exported;
  },

  async openConversationInEditor(agent = this.activeAgent, opts = {}) {
    const exported = await this.exportConversation(agent, opts);
    if (!exported.ok) return exported;
    return this.openExportedConversation(exported.agent, exported);
  },
};
