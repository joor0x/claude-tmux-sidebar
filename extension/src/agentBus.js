'use strict';

// agent-bus: asynchronous messages between the local agents TmuxAgents runs in
// tmux (claude, codex, agy) and cloud agents (duet, dots, muse), through the small
// Worker in ../../worker. This module is deliberately self-contained: it reads
// ~/.config/agent-bus/config.json, talks HTTPS with the built-in fetch, and
// touches the rest of TmuxAgents through exactly one call, provider.sendToAgent.
// With no config file it stays silent: no status bar items, no polling, and the
// two commands only explain how to set it up.
//
// The way back: a request sent from here records which tmux session asked
// (payload.origin.session, which the Worker copies onto the reply). When the
// reply shows up in the inbox it is offered to, or typed into, that session,
// depending on tmuxAgents.busDeliverReplies.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');

const BUS_SUMMARY_MAX = 300;
const BUS_PAYLOAD_MAX = 8000;     // the Worker's cap on the payload, counted as JSON
const BUS_BODY_MAX = 7000;        // leaves room for the other fields and JSON escaping
const BUS_TIMEOUT_MS = 10000;
const BUS_POLL_MS = 60000;
const BUS_CLOUD_AGENTS = ['duet', 'dots', 'muse'];
// Bus name -> TmuxAgents agent type. Antigravity's CLI, and its bus name, is agy.
const BUS_LOCAL_AGENTS = { claude: 'claude', codex: 'codex', agy: 'antigravity' };
const BUS_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const BUS_REPLY_MODES = ['manual', 'notify', 'auto'];
const BUS_SENT_KEY = 'tmuxAgents.busSent';         // requests sent from this workspace, awaiting an answer
const BUS_HANDLED_KEY = 'tmuxAgents.busHandled';   // replies already handed to a session: { id: timestamp }
const BUS_SENT_MAX = 20;
const BUS_STATUS_MAX = 5;                         // sent requests looked up per poll
const BUS_KEEP_MS = 7 * 24 * 3600 * 1000;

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
  const sender = BUS_NAME_RE.test(stored.sender || '') ? stored.sender : 'human';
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
    redirect: 'error',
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

// Pending messages for every local agent and for the human (where the answers
// to "Send to Cloud" land), oldest first. The Worker answers one target at a
// time (plus "any"), so a message to "any" comes back once per target.
async function busInbox(config, targets = [...new Set([...Object.keys(BUS_LOCAL_AGENTS), config.sender])]) {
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

// One message with its status and its replies. Changes nothing.
function busMessage(config, id) {
  return busRequest(config, 'GET', `/message/${encodeURIComponent(id)}`);
}

// One line, no control characters: the text is typed into a terminal, where a
// stray newline would submit half a prompt.
function busOneLine(text) {
  return String(text || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Everything in it comes from the bus, so every piece is reduced to a safe
// shape: ids and names to their alphabets, the summary to one quoted line.
function busInjectionText(message) {
  const summary = busOneLine(message.summary).replace(/"/g, "'");
  const id = String(message.id || '').replace(/[^\w-]/g, '');
  const name = (value) => (BUS_NAME_RE.test(value || '') ? value : '');
  const target = name(message.target);
  // The skill claims with the agent's own name, which cannot take a message
  // addressed to someone else (an answer to the human, routed to this agent).
  const foreign = target && target !== 'any' && !(target in BUS_LOCAL_AGENTS)
    ? ` (dirigido a ${target}: reclámalo con --target ${target})` : '';
  const replyTo = String(message.reply_to || '').replace(/[^\w-]/g, '');
  if (replyTo) {
    const from = name(message.sender) ? ` de ${message.sender}` : '';
    return `Usa el skill agent-bus para reclamar y procesar la respuesta ${id}${from} a la petición ${replyTo}${foreign}: "${summary}"`;
  }
  return `Usa el skill agent-bus para reclamar y procesar el mensaje ${id}${foreign}: "${summary}"`;
}

// ---- the way back: requests sent from here and the replies to them ---------------

function busReplyMode() {
  const mode = vscode.workspace.getConfiguration('tmuxAgents').get('busDeliverReplies');
  return BUS_REPLY_MODES.includes(mode) ? mode : 'notify';
}

function busStore(provider) { return provider?.context?.workspaceState || null; }

function busSentList(provider) {
  const list = busStore(provider)?.get(BUS_SENT_KEY);
  const cutoff = Date.now() - BUS_KEEP_MS;
  return Array.isArray(list) ? list.filter((entry) => entry?.id && entry.at > cutoff) : [];
}

function busSaveSent(provider, list) {
  return busStore(provider)?.update(BUS_SENT_KEY, list.slice(-BUS_SENT_MAX));
}

function busHandled(provider) {
  const stored = busStore(provider)?.get(BUS_HANDLED_KEY);
  const cutoff = Date.now() - BUS_KEEP_MS;
  const fresh = {};
  for (const [id, at] of Object.entries(stored && typeof stored === 'object' ? stored : {})) {
    if (at > cutoff) fresh[id] = at;
  }
  return fresh;
}

// Remembers a request sent from this workspace so its answer can be followed
// and, when the reply names no session, still finds the agent that asked.
function busRememberSent(provider, { id, target, summary, agent }) {
  if (!id || !busStore(provider)) return undefined;
  return busSaveSent(provider, [...busSentList(provider), {
    id, target, summary: busOneLine(summary).slice(0, BUS_SUMMARY_MAX), agent: agent || null, at: Date.now(),
  }]);
}

function busMarkHandled(provider, id) {
  return busStore(provider)?.update(BUS_HANDLED_KEY, { ...busHandled(provider), [id]: Date.now() });
}

// The session a new request is asked on behalf of: the agent in front of the
// user, when it is running. Its tmux session name travels as payload.origin.
async function busOrigin(provider) {
  const agent = provider?.activeAgent;
  if (!agent || !provider.agentState?.[agent]?.present) return null;
  try {
    const session = await provider.sessionNameForInstance(agent);
    return session ? { agent, session: String(session) } : null;
  } catch { return null; }
}

// Which of this window's agents a reply belongs to, or null when it is not
// ours: the session the request named, else the agent a request sent from this
// workspace was asked for. A reply naming a session this window does not have
// belongs to another window and is left alone.
async function busReplyAgent(provider, message, sent) {
  const session = message?.payload?.origin?.session;
  if (typeof session === 'string' && session) {
    for (const id of provider.instanceIds()) {
      let name = null;
      try { name = await provider.sessionNameForInstance(id); } catch { /* skip */ }
      if (name === session) return id;
    }
    return null;
  }
  const entry = sent.find((item) => item.id === message.reply_to);
  return entry?.agent && provider.instances.has(entry.agent) ? entry.agent : null;
}

async function busDeliverReply(provider, message, agent) {
  const result = await provider.sendToAgent({ agent, text: busInjectionText(message) });
  if (result?.ok) await busMarkHandled(provider, message.id);
  return result;
}

const busOffered = new Set(); // replies already announced in this window

// Looks at the pending inbox for replies that belong to this window's sessions
// and, depending on the mode, offers or delivers each one once. The reply
// itself stays on the bus until the agent claims it; only its id and one-line
// summary are typed. Returns what was done, for the tests and the tooltip.
async function busProcessReplies(provider, messages, mode = busReplyMode()) {
  const done = { delivered: [], offered: [], waiting: [] };
  if (mode === 'manual' || !provider) return done;
  const sent = busSentList(provider);
  const handled = busHandled(provider);
  for (const message of messages) {
    if (!message?.reply_to || !message.id || handled[message.id]) continue;
    const agent = await busReplyAgent(provider, message, sent);
    if (!agent) continue;
    const label = provider.instanceLabel(agent);
    const state = provider.agentState?.[agent];
    const verifiedReply = sent.some((item) => item.id === message.reply_to);
    const effectiveMode = mode === 'auto' && !verifiedReply ? 'notify' : mode;
    if (effectiveMode === 'auto') {
      // Only at a prompt: never typed over a dialog or into the middle of a turn.
      // A busy or stopped session is simply tried again on the next poll.
      if (state?.present && ['idle', 'done'].includes(state.status)) {
        const result = await busDeliverReply(provider, message, agent);
        if (result?.ok) { done.delivered.push(message.id); continue; }
      }
      done.waiting.push(message.id);
      if (!busOffered.has(message.id)) {
        busOffered.add(message.id);
        vscode.window.showInformationMessage(
          `TmuxAgents: ${message.sender} replied: "${busOneLine(message.summary)}". It will be handed to ${label} when it is back at the prompt.`
        );
      }
      continue;
    }
    if (busOffered.has(message.id)) { done.waiting.push(message.id); continue; }
    busOffered.add(message.id);
    done.offered.push(message.id);
    const action = `Hand to ${label}`;
    // Not awaited: a notification left open must not stall the poll.
    Promise.resolve(vscode.window.showInformationMessage(
      `TmuxAgents: ${message.sender} replied: "${busOneLine(message.summary)}"`, action, 'Later'
    )).then(async (choice) => {
      if (choice !== action) return;
      const result = await busDeliverReply(provider, message, agent);
      if (!result?.ok) {
        vscode.window.showWarningMessage(
          `TmuxAgents: could not hand the reply to ${label} (${result?.message || result?.reason || 'unknown'}). It is still in the agent-bus inbox.`
        );
      }
    }).catch(() => {});
  }
  return done;
}

let busStatusUnsupported = false; // a Worker deployed before GET /message existed

// Follows the requests sent from this workspace: stops asking about the ones
// that were answered (the entry stays, it is how a reply without an origin
// finds its session), says so once when one was closed without an answer, and
// returns the ones still open with their status, for the tooltip.
async function busCheckSent(provider, config) {
  const sent = busSentList(provider);
  if (!sent.length || busStatusUnsupported) return [];
  const keep = [];
  const open = [];
  let changed = false;
  const recent = sent.filter((entry) => !entry.answered).slice(-BUS_STATUS_MAX);
  for (const entry of sent) {
    if (!recent.includes(entry)) { keep.push(entry); continue; }
    let message;
    try {
      message = await busMessage(config, entry.id);
    } catch (error) {
      if (/not found|HTTP 404/i.test(error.message)) { busStatusUnsupported = true; return []; }
      if (/no message with id/i.test(error.message)) { changed = true; continue; } // gone from the bus
      keep.push(entry);
      continue;
    }
    if ((message?.replies || []).length) { // the reply takes it from here
      keep.push({ ...entry, answered: true });
      changed = true;
      continue;
    }
    if (message?.status === 'done' || message?.status === 'failed') {
      changed = true;
      vscode.window.showInformationMessage(
        `TmuxAgents: ${entry.target} closed "${busOneLine(entry.summary)}" as ${message.status} without a reply.`
      );
      continue;
    }
    keep.push(entry);
    open.push({ ...entry, status: message?.status || 'pending' });
  }
  if (changed) await busSaveSent(provider, keep);
  return open;
}

function busNotConfigured() {
  vscode.window.showInformationMessage(
    `TmuxAgents: agent-bus is not configured. Create ${busConfigPath()} with {"url": "https://…", "token": "…"}.`
  );
}

// ---- commands -------------------------------------------------------------------

async function busSendCommand(provider) {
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
  // Asked on behalf of the agent in front of the user: its answer comes back there.
  const origin = await busOrigin(provider);
  if (origin) payload.origin = { session: origin.session };

  try {
    const sent = await busOutbox(config, { target, summary: summary.trim(), payload });
    await busRememberSent(provider, { id: sent?.id, target, summary, agent: origin?.agent });
    const back = origin && busReplyMode() !== 'manual' ? ` The reply comes back to ${provider.instanceLabel(origin.agent)}.` : '';
    vscode.window.showInformationMessage(
      `TmuxAgents: sent to ${target}${truncated ? ` (selection cut to ${BUS_BODY_MAX} characters)` : ''}.${back}`
    );
    return { ok: true, id: sent?.id, target };
  } catch (error) {
    vscode.window.showErrorMessage(`TmuxAgents: agent-bus send failed: ${error.message}`);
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
    vscode.window.showErrorMessage(`TmuxAgents: agent-bus inbox failed: ${error.message}`);
    return { ok: false, reason: 'request-failed' };
  }
  if (!messages.length) {
    vscode.window.showInformationMessage('TmuxAgents: no pending agent-bus messages.');
    return { ok: true, count: 0 };
  }

  const picked = await vscode.window.showQuickPick(messages.map((message) => ({
    label: `${message.reply_to ? '$(reply)' : '$(mail)'} ${busOneLine(message.summary)}`,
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
    vscode.window.showWarningMessage('TmuxAgents: no running Claude, Codex or Antigravity session to hand the message to.');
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
  if (result?.ok && message.reply_to) await busMarkHandled(provider, message.id); // not offered again by the poll
  if (!result?.ok) {
    vscode.window.showWarningMessage(
      `TmuxAgents: could not hand the message to ${session.label} (${result?.message || result?.reason || 'unknown'}).`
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
      sendItem.name = 'TmuxAgents: Send to Cloud';
      sendItem.text = '$(cloud-upload)';
      sendItem.tooltip = 'Send to Cloud (agent-bus): message duet, dots or muse';
      sendItem.command = 'tmuxAgents.busSend';
      inboxItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 60);
      inboxItem.name = 'TmuxAgents: agent-bus inbox';
      inboxItem.command = 'tmuxAgents.busCheckInbox';
      inboxItem.text = '$(inbox) –';
      context.subscriptions.push(sendItem, inboxItem);
    }
    sendItem.show();
    inboxItem.show();
    polling = true;
    try {
      const messages = await busInbox(config);
      const count = messages.length;
      inboxItem.text = `$(inbox) ${count}`;
      const lines = [count
        ? `agent-bus: ${count} pending message${count === 1 ? '' : 's'}. Click to hand one to an agent.`
        : 'agent-bus: inbox empty'];
      // The way back must never take the inbox count down with it.
      try {
        await busProcessReplies(provider, messages);
        for (const entry of await busCheckSent(provider, config)) {
          lines.push(`Waiting on ${entry.target} (${entry.status}): ${busOneLine(entry.summary).slice(0, 80)}`);
        }
      } catch (error) { console.error('TmuxAgents: agent-bus replies:', error); }
      inboxItem.tooltip = lines.join('\n');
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
    // A reply that arrived while the window was in the background is picked up
    // as soon as the user comes back, not up to a minute later.
    vscode.window.onDidChangeWindowState?.((state) => { if (state?.focused) refresh(); }) || { dispose: () => {} },
    vscode.commands.registerCommand('tmuxAgents.busSend', async () => {
      const result = await busSendCommand(provider);
      refresh();
      return result;
    }),
    vscode.commands.registerCommand('tmuxAgents.busCheckInbox', async () => {
      const result = await busCheckInboxCommand(provider);
      refresh();
      return result;
    }),
  );
  refresh();
}

module.exports = {
  registerAgentBus, readBusConfig, busInbox, busOutbox, busMessage, busInjectionText, busSendCommand,
  busCheckInboxCommand, busProcessReplies, busCheckSent, busSentList, busRememberSent, busReplyMode, busOneLine, setBusFetch,
  BUS_CLOUD_AGENTS, BUS_SUMMARY_MAX, BUS_PAYLOAD_MAX, BUS_BODY_MAX,
};
