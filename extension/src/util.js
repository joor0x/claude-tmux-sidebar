// Small helpers with no knowledge of agents: quoting, tmux targets, formatting, path
// normalisation, running a program.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Every one-shot child (git at turn edges, a CLI's session list) is bounded:
// callers pass their own budget, everything else gets a generous default so a
// hung process can never pin a promise — and the status it feeds — forever.
const RUN_FILE_DEFAULT_TIMEOUT_MS = 30000;
function runFile(command, args, cwd, timeout = RUN_FILE_DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: timeout || undefined, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      // code: 0, the numeric exit status, or a string such as 'ENOENT'.
      resolve({ ok: !err, out: stdout || '', err: stderr || '', code: err ? (err.code ?? null) : 0 });
    });
  });
}

// A settings string may spell the escape byte as "\\x1b", "\\u001b" or "\\e",
// since JSON cannot hold the byte itself. Only those forms are decoded, and only
// into an escape sequence — never into arbitrary text.
function decodeEscapes(value) {
  const text = String(value || '');
  if (!text) return '';
  const decoded = text
    .replace(/\\e/g, '\x1b')
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  // A sequence that is not an escape sequence would be typed as literal text.
  return decoded.startsWith('\x1b') && decoded.length <= 32 ? decoded : '';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeRegExp(source, fallback) {
  if (!source || typeof source !== 'string') return fallback;
  try { return new RegExp(source, 'i'); } catch { return fallback; }
}

// normalizedPath runs on every keystroke (queueInput/sendInputData), so cache
// the realpath lookup briefly instead of hitting the filesystem each time.
const REALPATH_TTL_MS = 10000;
const realpathCache = new Map();
function normalizedPath(value) {
  if (!value) return '';
  const hit = realpathCache.get(value);
  const now = Date.now();
  if (hit && now - hit.ts < REALPATH_TTL_MS) return hit.path;
  let resolved;
  try { resolved = fs.realpathSync.native(value); } catch { resolved = path.resolve(value); }
  // Bound the cache: extension hosts live for weeks and every distinct path
  // ever typed at would otherwise linger forever. FIFO drop of the oldest.
  if (realpathCache.size >= 128) realpathCache.delete(realpathCache.keys().next().value);
  realpathCache.set(value, { path: resolved, ts: now });
  return resolved;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function tmuxSessionTarget(name) {
  return `=${name}`;
}

function tmuxPaneTarget(name) {
  return `=${name}:`;
}

function stripAnsi(value) {
  const s = String(value || '');
  if (s.indexOf('\x1b') < 0 && s.indexOf('\r') < 0) return s;
  return s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtTokens(n) {
  n = n || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(n);
}

function fmtDurationShort(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  return Math.floor(m / 60) + 'h' + (m % 60 ? (m % 60) + 'm' : '');
}

function expandHome(value) {
  const text = String(value || '');
  if (text === '~') return os.homedir();
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2));
  return text;
}

module.exports = {
  runFile, decodeEscapes, escapeRegExp, safeRegExp, normalizedPath, shellQuote, tmuxSessionTarget,
  tmuxPaneTarget, stripAnsi, delay, fmtTokens, fmtDurationShort, expandHome,
};
