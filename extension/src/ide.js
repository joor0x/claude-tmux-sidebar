// Claude Code IDE locks: finding this window's lock and telling whether a pane is connected to
// it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { runFile } = require('./util');

function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function ideLockDir() {
  return path.join(claudeConfigDir(), 'ide');
}

function normalizedFolder(value) {
  const p = String(value || '').replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// Every lock in the directory, newest first. Unreadable or foreign files are
// skipped: the directory belongs to Claude Code, not to us.
async function readIdeLocks(dir = ideLockDir()) {
  let names;
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  const locks = [];
  for (const name of names) {
    const m = /^(\d+)\.lock$/.exec(name);
    if (!m) continue;
    try {
      const file = path.join(dir, name);
      const [text, stat] = await Promise.all([fs.promises.readFile(file, 'utf8'), fs.promises.stat(file)]);
      const json = JSON.parse(text);
      const folders = Array.isArray(json.workspaceFolders) ? json.workspaceFolders.map(normalizedFolder).filter(Boolean) : [];
      locks.push({ port: Number(m[1]), folders, ideName: String(json.ideName || 'IDE'), pid: json.pid, mtimeMs: stat.mtimeMs });
    } catch { /* half-written or foreign: ignore */ }
  }
  return locks.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Claude Code offers an IDE when the session's cwd is one of its workspace
// folders or lies inside one.
function lockCoversPath(lock, cwd) {
  const target = normalizedFolder(cwd);
  return !!target && lock.folders.some((f) => target === f || target.startsWith(f + '/') || target.startsWith(f + '\\'));
}

// This window's own lock has exactly this window's folder set: two windows of
// the same editor share one pid, so the folders are what tell them apart.
function lockMatchesFolders(lock, folders) {
  const want = [...new Set(folders.map(normalizedFolder).filter(Boolean))].sort();
  const have = [...new Set(lock.folders)].sort();
  return want.length > 0 && want.length === have.length && want.every((f, i) => f === have[i]);
}

// A lock left behind by a crashed editor points at a dead port.
function probePort(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (alive) => { socket.removeAllListeners(); socket.destroy(); resolve(alive); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// Pids holding an ESTABLISHED connection to 127.0.0.1:<port>, or null when the
// platform offers no way to tell (no ss, no lsof). Both ends of the connection
// show up; callers intersect with a session's process tree.
async function pidsConnectedToPort(port) {
  if (process.platform === 'linux') {
    const ss = await runFile('ss', ['-tnpH', 'state', 'established', `( dport = :${port} )`], undefined, 3000);
    if (ss.ok) return new Set([...ss.out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])));
  }
  const lsof = await runFile('lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:ESTABLISHED', '-Fp'], undefined, 3000);
  // lsof exits 1 when nothing matches; that is an answer, not a failure.
  if (lsof.ok || lsof.code === 1) {
    return new Set([...String(lsof.out || '').matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1])));
  }
  return null;
}

// The pane's shell and everything below it.
async function processTree(rootPid) {
  const root = Number(rootPid);
  if (!root) return null;
  const ps = await runFile('ps', ['-A', '-o', 'pid=,ppid='], undefined, 3000);
  if (!ps.ok) return null;
  const children = new Map();
  for (const line of ps.out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = new Set([root]);
  const stack = [root];
  while (stack.length) {
    for (const child of children.get(stack.pop()) || []) {
      if (!tree.has(child)) { tree.add(child); stack.push(child); }
    }
  }
  return tree;
}

// Does the agent under this pane hold a connection to the IDE port?
// true / false, or null when the OS cannot tell us.
async function paneConnectedToPort(panePid, port) {
  const [connected, tree] = await Promise.all([pidsConnectedToPort(port), processTree(panePid)]);
  if (!connected || !tree) return null;
  for (const pid of tree) if (connected.has(pid)) return true;
  return false;
}

// The option rows of Claude's "Connect to an IDE" picker, or null when the
// picker is not on screen. Verified layout (Claude Code 2.1):
//      Connect to an IDE
//      <blank>
//      ❯ ✔ VSCodium        ❯ = highlighted row, ✔ = the current choice
//          None
//      <blank>
// The rows are the first block of non-blank lines after the header.
function idePickerOptions(frame) {
  const lines = String(frame || '').split('\n');
  const header = lines.findIndex((l) => l.includes('Connect to an IDE'));
  if (header < 0) return null;
  const options = [];
  for (const line of lines.slice(header + 1)) {
    if (!line.trim()) { if (options.length) break; continue; }
    const m = /^\s*(❯)?\s*(✔)?\s*(.*?)\s*$/.exec(line);
    options.push({ label: m[3], selected: !!m[1], current: !!m[2] });
  }
  return options.length ? options : null;
}

// Claude's prompt box, read from a `capture-pane -e` frame: is anything typed
// in it? The example suggestion ("Try …") is rendered dim (SGR 2) and does not
// count; any visible non-dim character after the ❯ marker does. The box is the
// region between the last two horizontal rules. Unknown layouts read as
// "has a draft" so a frame we do not understand is never typed over.
function claudePromptHasDraft(frame) {
  const lines = String(frame || '').split('\n');
  const isRule = (line) => /^(?:\x1b\[[0-9;]*m)*─{8,}/.test(line.trim());
  const rules = [];
  for (let i = lines.length - 1; i >= 0 && rules.length < 2; i--) if (isRule(lines[i])) rules.push(i);
  if (rules.length < 2) return true;
  const box = lines.slice(rules[1] + 1, rules[0]);
  const first = box.findIndex((line) => line.includes('❯'));
  if (first < 0) return true;
  let visible = '';
  box.slice(first).forEach((line, idx) => {
    let text = line;
    if (idx === 0) text = text.slice(text.indexOf('❯') + 1);
    let dim = false;
    const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|([^\x1b]+)/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[1] !== undefined) {
        const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
        for (const c of codes) {
          if (c === 0 || c === 22) dim = false;
          else if (c === 2) dim = true;
        }
      } else if (m[2] && !dim) {
        visible += m[2];
      }
    }
  });
  return visible.replace(/[\s ]/g, '') !== '';
}

module.exports = {
  readIdeLocks, lockCoversPath, lockMatchesFolders, probePort, paneConnectedToPort, idePickerOptions,
  claudePromptHasDraft,
};
