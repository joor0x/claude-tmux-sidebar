'use strict';

// agent-bus: asynchronous messages between the local agents AgentMux runs in
// tmux (claude, codex, agy) and cloud agents (duet, dots), through the small
// Worker in ../../worker. This module is deliberately self-contained: it reads
// ~/.config/agent-bus/config.json, talks HTTPS with the built-in fetch, and
// touches the rest of AgentMux through exactly one call, provider.sendToAgent.
// With no config file it stays silent: no status bar items, no polling, and the
// two commands only explain how to set it up.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');

const BUS_SUMMARY_MAX = 300;
const BUS_BODY_MAX = 7000;        // the Worker caps the whole payload JSON at 8000
const BUS_TIMEOUT_MS = 10000;
const BUS_POLL_MS = 60000;
const BUS_CLOUD_AGENTS = ['duet', 'dots'];
// Bus name -> AgentMux agent type. Antigravity's CLI, and its bus name, is agy.
const BUS_LOCAL_AGENTS = { claude: 'claude', codex: 'codex', agy: 'antigravity' };

function busConfigPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'agent-bus', 'config.json');
}

// { url, token, sender } or null. Never throws: a missing, unreadable or
// half-filled file all mean "the bus is not set up", which is not an error.
function readBusConfig(file = busConfigPath()) {
  let stored = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') stored = parsed;
  } catch { /* not configured */ }
  const url = String(process.env.AGENT_BUS_URL || stored.url || '').trim().replace(/\/+$/, '');
  const token = String(process.env.AGENT_BUS_TOKEN || stored.token || '').trim();
  if (!url || !token) return null;
  // The token travels in a header: refuse to send it over plain http.
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url)) return null;
  const sender = /^[a-z0-9][a-z0-9._-]{0,31}$/.test(stored.sender || '') ? stored.sender : 'human';
  return { url, token, sender };
}

let busFetch = null; // tests substitute this
function setBusFetch(fn) { busFetch = fn; }

async function busRequest(config, method, route, { query, body } = {}) {
  const doFetch = busFetch || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) throw new Error('this VS Code build has no built-in fetch');
  const url = new URL(config.url + route);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
  const init = {
    method,
    headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (typeof AbortSignal === 'function' && AbortSignal.timeout) init.signal = AbortSignal.timeout(BUS_TIMEOUT_MS);
  const res = await doFetch(url.toString(), init);
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

// Pending messages for every local agent, oldest first. The Worker answers one
// target at a time (plus "any"), so a message to "any" comes back three times.
async function busInbox(config, targets = Object.keys(BUS_LOCAL_AGENTS)) {
  const replies = await Promise.all(targets.map((target) => (
    busRequest(config, 'GET', '/inbox', { query: { target, claim: 'false', limit: 10 } })
  )));
  const byId = new Map();
  for (const reply of replies) {
    for (const message of reply?.messages || []) {
      if (message?.id) byId.set(message.id, message);
    }
  }
  return [...byId.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

function busOutbox(config, { target, summary, payload }) {
  return busRequest(config, 'POST', '/outbox', {
    body: { sender: config.sender, target, summary, payload: payload || {} },
  });
}

// One line, no control characters: the text is typed into a terminal, where a
// stray newline would submit half a prompt.
function busOneLine(text) {
  return String(text || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function busInjectionText(message) {
  const summary = busOneLine(message.summary).replace(/"/g, "'");
  return `Usa el skill agent-bus para reclamar y procesar el mensaje ${busOneLine(message.id)}: "${summary}"`;
}

function busNotConfigured() {
  vscode.window.showInformationMessage(
    `AgentMux: agent-bus is not configured. Create ${busConfigPath()} with {"url": "https://…", "token": "…"}.`
  );
}

// ---- commands -------------------------------------------------------------------

async function busSendCommand() {
  const config = readBusConfig();
  if (!config) { busNotConfigured(); return { ok: false, reason: 'not-configured' }; }

  const target = await vscode.window.showQuickPick(BUS_CLOUD_AGENTS, {
    title: 'Send to Cloud', placeHolder: 'Which cloud agent should receive the message?',
  });
  if (!target) return { ok: false, reason: 'cancelled' };

  const editor = vscode.window.activeTextEditor;
  const selection = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : '';
  const summary = await vscode.window.showInputBox({
    title: `Send to ${target}`,
    prompt: selection && (selection.length > BUS_SUMMARY_MAX || /\n/.test(selection.trim()))
      ? `Summary (max ${BUS_SUMMARY_MAX} characters). The full selection travels as the message body.`
      : `Message for ${target} (max ${BUS_SUMMARY_MAX} characters)`,
    value: busOneLine(selection).slice(0, BUS_SUMMARY_MAX),
    validateInput: (value) => (
      value.trim().length > BUS_SUMMARY_MAX ? `${value.trim().length}/${BUS_SUMMARY_MAX} characters` : undefined
    ),
  });
  if (summary === undefined) return { ok: false, reason: 'cancelled' };
  if (!summary.trim()) return { ok: false, reason: 'empty' };

  const payload = {};
  let truncated = false;
  // The body is only worth sending when it says more than the summary does.
  if (selection.trim() && busOneLine(selection) !== summary.trim()) {
    truncated = selection.length > BUS_BODY_MAX;
    payload.body = truncated ? `${selection.slice(0, BUS_BODY_MAX)}\n…[truncated]` : selection;
  }
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (folder) payload.repo = path.basename(folder);

  try {
    const sent = await busOutbox(config, { target, summary: summary.trim(), payload });
    vscode.window.showInformationMessage(
      `AgentMux: sent to ${target}${truncated ? ` (selection cut to ${BUS_BODY_MAX} characters)` : ''}.`
    );
    return { ok: true, id: sent?.id, target };
  } catch (error) {
    vscode.window.showErrorMessage(`AgentMux: agent-bus send failed: ${error.message}`);
    return { ok: false, reason: 'request-failed' };
  }
}

async function busCheckInboxCommand(provider) {
  const config = readBusConfig();
  if (!config) { busNotConfigured(); return { ok: false, reason: 'not-configured' }; }

  let messages;
  try {
    messages = await busInbox(config);
  } catch (error) {
    vscode.window.showErrorMessage(`AgentMux: agent-bus inbox failed: ${error.message}`);
    return { ok: false, reason: 'request-failed' };
  }
  if (!messages.length) {
    vscode.window.showInformationMessage('AgentMux: no pending agent-bus messages.');
    return { ok: true, count: 0 };
  }

  const picked = await vscode.window.showQuickPick(messages.map((message) => ({
    label: `$(mail) ${busOneLine(message.summary)}`,
    description: `${message.sender} → ${message.target}`,
    detail: `${message.created_at} · ${message.id}`,
    message,
  })), { title: `agent-bus inbox (${messages.length} pending)`, placeHolder: 'Pick a message to hand to a local agent', matchOnDescription: true });
  if (!picked) return { ok: false, reason: 'cancelled', count: messages.length };
  const { message } = picked;

  // Only sessions that are actually running, and only the agents the skill is
  // installed for. The agent the message is addressed to is offered first.
  const localTypes = Object.values(BUS_LOCAL_AGENTS);
  const wantedType = BUS_LOCAL_AGENTS[message.target];
  const running = provider.instanceIds()
    .filter((id) => provider.agentState[id]?.present && localTypes.includes(provider.instances.get(id)?.agentType))
    .sort((a, b) => (provider.instances.get(b).agentType === wantedType) - (provider.instances.get(a).agentType === wantedType));
  if (!running.length) {
    vscode.window.showWarningMessage('AgentMux: no running Claude, Codex or Antigravity session to hand the message to.');
    return { ok: false, reason: 'not-running', count: messages.length };
  }
  const session = await vscode.window.showQuickPick(running.map((id) => ({
    label: provider.instanceLabel(id),
    description: provider.instances.get(id).agentType === wantedType ? 'addressed to this agent' : '',
    id,
  })), { title: 'Hand message to…', placeHolder: 'Which tmux session should process it?' });
  if (!session) return { ok: false, reason: 'cancelled', count: messages.length };

  // The scriptable send: same Pair Mode lock, dialog protection and queueing
  // as text typed in the side bar.
  const result = await provider.sendToAgent({ agent: session.id, text: busInjectionText(message) });
  if (!result?.ok) {
    vscode.window.showWarningMessage(
      `AgentMux: could not hand the message to ${session.label} (${result?.message || result?.reason || 'unknown'}).`
    );
  }
  return { ...result, id: message.id, count: messages.length };
}

// ---- wiring -----------------------------------------------------------------------

function registerAgentBus(context, provider) {
  let sendItem = null;
  let inboxItem = null;
  let polling = false;

  const hideItems = () => { sendItem?.hide(); inboxItem?.hide(); };
  const refresh = async () => {
    if (polling) return;
    const config = readBusConfig();
    if (!config) { hideItems(); return; }
    if (!sendItem) {
      sendItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 61);
      sendItem.name = 'AgentMux: Send to Cloud';
      sendItem.text = '$(cloud-upload)';
      sendItem.tooltip = 'Send to Cloud (agent-bus): message duet or dots';
      sendItem.command = 'agentmux.busSend';
      inboxItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 60);
      inboxItem.name = 'AgentMux: agent-bus inbox';
      inboxItem.command = 'agentmux.busCheckInbox';
      inboxItem.text = '$(inbox) –';
      context.subscriptions.push(sendItem, inboxItem);
    }
    sendItem.show();
    inboxItem.show();
    polling = true;
    try {
      const count = (await busInbox(config)).length;
      inboxItem.text = `$(inbox) ${count}`;
      inboxItem.tooltip = count
        ? `agent-bus: ${count} pending message${count === 1 ? '' : 's'}. Click to hand one to an agent.`
        : 'agent-bus: inbox empty';
      inboxItem.backgroundColor = undefined;
    } catch (error) {
      // A network blip is not worth a notification every minute.
      inboxItem.text = '$(inbox) ?';
      inboxItem.tooltip = `agent-bus: inbox unavailable (${error.message})`;
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => {
    if (vscode.window.state?.focused !== false) refresh();
  }, BUS_POLL_MS);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand('agentmux.busSend', async () => {
      const result = await busSendCommand();
      refresh();
      return result;
    }),
    vscode.commands.registerCommand('agentmux.busCheckInbox', async () => {
      const result = await busCheckInboxCommand(provider);
      refresh();
      return result;
    }),
  );
  refresh();
}

module.exports = {
  registerAgentBus, readBusConfig, busInbox, busOutbox, busInjectionText, busSendCommand,
  busCheckInboxCommand, setBusFetch,
};
