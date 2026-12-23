'use strict';

// Conversation formatting helpers: turn a structured CLI JSONL transcript
// (Claude, Codex, Pi) into clean Markdown, or clean up a full tmux pane
// scrollback capture for agents without readable local transcripts.

const { stripAnsi } = require('./util');

// Cap transcript file reads so a multi-hundred-MB session cannot OOM the
// extension host; 24 MB covers even very long multi-hour coding sessions.
const TRANSCRIPT_MAX_BYTES = 24 * 1024 * 1024;

function oneLinePreview(value, max = 100) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function summarizeToolCall(name, input) {
  const toolName = String(name || 'tool').trim();
  let parsed = input;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { /* keep raw string */ }
  }
  let detail = '';
  if (parsed && typeof parsed === 'object') {
    const keys = ['file_path', 'path', 'command', 'cmd', 'pattern', 'query', 'url', 'description', 'prompt'];
    for (const key of keys) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        detail = oneLinePreview(parsed[key], 100);
        break;
      }
    }
  } else if (typeof parsed === 'string' && parsed.trim()) {
    detail = oneLinePreview(parsed, 100);
  }
  return detail ? `> *Tool:* \`${toolName}\` — \`${detail.replace(/`/g, '\'')}\`` : `> *Tool:* \`${toolName}\``;
}

function cleanClaudeUserText(raw) {
  let text = String(raw || '');
  // Strip injected system reminders and local-command wrappers that are not
  // part of what the user actually wrote.
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  text = text.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '');
  text = text.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '');
  const cmdName = text.match(/<command-name>(.*?)<\/command-name>/i);
  if (cmdName) {
    const cmdArgs = text.match(/<command-args>([\s\S]*?)<\/command-args>/i);
    const cmd = cmdName[1].trim();
    const args = cmdArgs ? cmdArgs[1].trim() : '';
    return args ? `${cmd} ${args}` : cmd;
  }
  return text.trim();
}

function isCodexInjectedContext(text) {
  const t = String(text || '').trimStart();
  return t.startsWith('# AGENTS.md')
    || /^<(?:environment_context|user_instructions|permissions\s+instructions|instructions|collaboration_mode|turn_aborted)\b/i.test(t);
}

function formatConversationMessages(entries, meta = {}) {
  const merged = [];
  for (const item of entries) {
    const text = String(item?.text || '').trim();
    if (!text) continue;
    const role = item.role === 'user' ? 'user' : 'assistant';
    const prev = merged[merged.length - 1];
    if (prev && prev.role === role) {
      // Avoid duplicating identical consecutive chunks (e.g. dual Codex events).
      if (prev.parts[prev.parts.length - 1] !== text) prev.parts.push(text);
    } else {
      merged.push({ role, parts: [text] });
    }
  }
  if (!merged.length) return '';
  const label = meta.label || 'Agent';
  const headerLines = [`# ${label} — Conversation`, ''];
  if (meta.session) headerLines.push(`- Session: \`${meta.session}\``);
  if (meta.sourceDetail) headerLines.push(`- Source: ${meta.sourceDetail}`);
  if (meta.cwd) headerLines.push(`- Workspace: \`${meta.cwd}\``);
  headerLines.push(`- Exported: ${(meta.exportedAt || new Date()).toISOString()}`);
  headerLines.push('', '---');
  const sections = [headerLines.join('\n')];
  for (const turn of merged) {
    const heading = turn.role === 'user' ? '## User' : '## Assistant';
    sections.push(`${heading}\n\n${turn.parts.join('\n\n')}`);
  }
  return sections.join('\n\n') + '\n';
}

function formatClaudeTranscript(jsonlText, meta = {}) {
  const entries = [];
  for (const line of String(jsonlText || '').split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || obj.isMeta || obj.isSidechain) continue;
    const msg = obj.message;
    if (!msg) continue;
    if (obj.type === 'user') {
      if (typeof msg.content === 'string') {
        const cleaned = cleanClaudeUserText(msg.content);
        if (cleaned) entries.push({ role: 'user', text: cleaned });
      } else if (Array.isArray(msg.content)) {
        const parts = [];
        for (const block of msg.content) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            const cleaned = cleanClaudeUserText(block.text);
            if (cleaned) parts.push(cleaned);
          }
        }
        if (parts.length) entries.push({ role: 'user', text: parts.join('\n\n') });
      }
    } else if (obj.type === 'assistant') {
      if (typeof msg.content === 'string') {
        const trimmed = msg.content.trim();
        if (trimmed) entries.push({ role: 'assistant', text: trimmed });
      } else if (Array.isArray(msg.content)) {
        const parts = [];
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            parts.push(block.text.trim());
          } else if (block.type === 'tool_use' && block.name) {
            parts.push(summarizeToolCall(block.name, block.input));
          }
        }
        if (parts.length) entries.push({ role: 'assistant', text: parts.join('\n\n') });
      }
    }
  }
  return formatConversationMessages(entries, { ...meta, sourceDetail: meta.sourceDetail || 'Claude transcript' });
}

function formatCodexTranscript(jsonlText, meta = {}) {
  const responseEntries = [];
  const eventEntries = [];
  for (const line of String(jsonlText || '').split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    const p = obj.payload || {};
    if (obj.type === 'response_item') {
      if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        const parts = [];
        if (typeof p.content === 'string') {
          parts.push(p.content);
        } else if (Array.isArray(p.content)) {
          for (const block of p.content) {
            if (block && typeof block.text === 'string' && block.text.trim()) {
              parts.push(block.text.trim());
            }
          }
        }
        const text = parts.join('\n\n').trim();
        if (!text) continue;
        if (p.role === 'user' && isCodexInjectedContext(text)) continue;
        responseEntries.push({ role: p.role, text });
      } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && p.name) {
        responseEntries.push({ role: 'assistant', text: summarizeToolCall(p.name, p.arguments || p.input) });
      }
      continue;
    }
    const kind = p.type || obj.type || '';
    if (kind === 'user_message') {
      const text = typeof p.message === 'string' ? p.message : (typeof p.text === 'string' ? p.text : '');
      if (text.trim() && !isCodexInjectedContext(text)) eventEntries.push({ role: 'user', text: text.trim() });
    } else if (kind === 'agent_message') {
      const text = typeof p.message === 'string' ? p.message : (typeof p.text === 'string' ? p.text : '');
      if (text.trim()) eventEntries.push({ role: 'assistant', text: text.trim() });
    }
  }
  const hasResponseText = responseEntries.some((e) => e.role === 'user' || !e.text.startsWith('> *Tool:*'));
  const chosen = hasResponseText ? responseEntries : eventEntries;
  return formatConversationMessages(chosen, { ...meta, sourceDetail: meta.sourceDetail || 'Codex transcript' });
}

function formatPiTranscript(jsonlText, meta = {}) {
  const entries = [];
  for (const line of String(jsonlText || '').split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || obj.type !== 'message' || !obj.message) continue;
    const role = obj.message.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = obj.message.content;
    if (typeof content === 'string') {
      if (content.trim()) entries.push({ role, text: content.trim() });
    } else if (Array.isArray(content)) {
      const parts = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push(block.text.trim());
        } else if (block.type === 'toolCall' && block.name) {
          parts.push(summarizeToolCall(block.name, block.arguments));
        }
      }
      if (parts.length) entries.push({ role, text: parts.join('\n\n') });
    }
  }
  return formatConversationMessages(entries, { ...meta, sourceDetail: meta.sourceDetail || 'Pi transcript' });
}

function formatTmuxCapture(rawOutput) {
  const cleaned = stripAnsi(rawOutput || '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''));
  while (cleaned.length && !cleaned[0]) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1]) cleaned.pop();
  return cleaned.length ? cleaned.join('\n') + '\n' : '';
}

function conversationFileName(label, ext = 'md', now = new Date()) {
  const slug = String(label || 'agent')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'agent';
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const cleanExt = /^[a-z0-9]{1,8}$/i.test(String(ext || '')) ? String(ext).toLowerCase() : 'md';
  return `conversation-${slug}-${stamp}.${cleanExt}`;
}

module.exports = {
  TRANSCRIPT_MAX_BYTES,
  formatClaudeTranscript,
  formatCodexTranscript,
  formatPiTranscript,
  formatTmuxCapture,
  conversationFileName,
};
