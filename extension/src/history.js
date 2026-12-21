// Past conversations per CLI (the resume lists), plus the Hermes profile a launch needs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { workspaceFolder } = require('./config');
const { runFile, normalizedPath } = require('./util');
const { piAgentDir } = require('./integrations');

// Claude stores per-folder transcripts at ~/.claude/projects/<encoded-cwd>/<id>.jsonl
// Encoding: EVERY non-alphanumeric char becomes '-' (so '/', '_', '.', spaces all
// collapse to '-'). Verified against real ~/.claude/projects names.
function getProjectDir(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(os.homedir(), '.claude', 'projects', encoded);
}

// Parse the folder's JSONL transcripts into a resume list (most recent first).
// Only a head and a tail chunk of each transcript is read: the head holds the
// first user message (the default title), the tail holds the newest /rename,
// and the file mtime stands in for last activity. Whole-file line-by-line
// reads froze the resume overlay once a folder accumulated large transcripts.
// (Renames buried in the untouched middle of a huge transcript are missed.)
const SESSION_LIST_HEAD_BYTES = 128 * 1024;
const SESSION_LIST_TAIL_BYTES = 64 * 1024;

async function readFileChunk(file, position, length) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, position);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    if (handle) await handle.close();
  }
}

function sessionFromTranscriptLines(lines) {
  let name = null, firstUserMsg = null;
  for (const line of lines) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'system' && obj.content && obj.content.includes('/rename')) {
        const m = obj.content.match(/<command-args>(.*?)<\/command-args>/);
        if (m) name = m[1];
      }
      if (!firstUserMsg && obj.type === 'user' && !obj.isMeta) {
        const content = obj.message?.content;
        if (typeof content === 'string' && !content.includes('<command-') && content.length > 5) {
          firstUserMsg = content.substring(0, 80);
        }
      }
    } catch { /* skip malformed or chunk-truncated line */ }
  }
  return { name, firstUserMsg };
}

async function listSessions(projectDir) {
  if (!projectDir) return [];
  try { await fs.promises.access(projectDir); } catch { return []; }
  let files;
  try { files = (await fs.promises.readdir(projectDir)).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  // Avoid opening hundreds of handles at once; keep the overlay responsive.
  const sessions = [];
  const BATCH = 20;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const batchSessions = await Promise.all(batch.map(async (file) => {
      const id = file.replace('.jsonl', '');
      const full = path.join(projectDir, file);
      try {
        const stat = await fs.promises.stat(full);
        const lastTs = stat.mtime.toISOString();
        let lines;
        if (stat.size <= SESSION_LIST_HEAD_BYTES + SESSION_LIST_TAIL_BYTES) {
          const content = await fs.promises.readFile(full, 'utf8');
          lines = content.split('\n');
        } else {
          const [head, tail] = await Promise.all([
            readFileChunk(full, 0, SESSION_LIST_HEAD_BYTES),
            readFileChunk(full, stat.size - SESSION_LIST_TAIL_BYTES, SESSION_LIST_TAIL_BYTES),
          ]);
          lines = head.slice(0, head.lastIndexOf('\n')).split('\n')
            .concat(tail.slice(tail.indexOf('\n') + 1).split('\n'));
        }
        const { name, firstUserMsg } = sessionFromTranscriptLines(lines);
        return { id, name: name || firstUserMsg || id, lastTs };
      } catch { return null; }
    }));
    for (const s of batchSessions) if (s) sessions.push(s);
  }
  sessions.sort((a, b) => (b.lastTs || '').localeCompare(a.lastTs || ''));
  return sessions;
}

// opencode owns its session index (a local database), and the supported way to
// read it is asking the CLI: `opencode session list --format json`. Run in the
// workspace so the answer is that project's sessions. Every field is read
// defensively across plausible names — opencode ships fast, and a schema change
// must degrade to "no list offered", never to a broken overlay or a throw.
async function listOpencodeSessions(cwd) {
  if (!cwd) return [];
  const result = await runFile(
    'opencode', ['session', 'list', '--format', 'json', '-n', '40'], cwd, 15000
  );
  if (!result.ok) return [];
  let parsed;
  try { parsed = JSON.parse(result.out); } catch { return []; }
  const rows = Array.isArray(parsed) ? parsed
    : (Array.isArray(parsed?.sessions) ? parsed.sessions : []);
  const pick = (...values) => values.find((v) => v != null && v !== '');
  const stamp = (value) => {
    if (typeof value === 'number' && isFinite(value)) {
      // Seconds or milliseconds, both seen in the wild.
      return new Date(value > 1e12 ? value : value * 1000).toISOString();
    }
    if (typeof value === 'string') {
      const parsedTs = Date.parse(value);
      if (!isNaN(parsedTs)) return new Date(parsedTs).toISOString();
    }
    return null;
  };
  const sessions = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = pick(row.id, row.sessionID, row.sessionId, row.session_id);
    if (!id) continue;
    // Only offer sessions rooted in THIS workspace. The session's `directory`
    // is what opencode uses as its working root once resumed, so a foreign
    // row would bind the agent to another folder. The list is cwd-scoped
    // today, but never trust the CLI to keep filtering for us — a row
    // without a directory field is left in (older schemas), one with a
    // different directory is dropped.
    const dir = pick(row.directory, row.cwd) || '';
    if (dir && normalizedPath(dir) !== normalizedPath(cwd)) continue;
    const name = pick(row.title, row.summary, row.description, row.name) || String(id);
    const lastTs = stamp(pick(
      row.time?.updated, row.updated, row.updatedAt, row.modified,
      row.time?.created, row.created, row.createdAt
    ));
    sessions.push({ id: String(id), name: String(name).slice(0, 80), lastTs });
  }
  sessions.sort((a, b) => (b.lastTs || '').localeCompare(a.lastTs || ''));
  return sessions;
}

// Devin lists sessions via `devin list --format json`.
async function listDevinSessions(cwd) {
  if (!cwd) return [];
  const result = await runFile(
    'devin', ['list', '--format', 'json'], cwd, 15000
  );
  if (!result.ok) return [];
  let parsed;
  try { parsed = JSON.parse(result.out); } catch { return []; }
  const rows = Array.isArray(parsed) ? parsed
    : (Array.isArray(parsed?.sessions) ? parsed.sessions : []);
  const pick = (...values) => values.find((v) => v != null && v !== '');
  const stamp = (value) => {
    if (typeof value === 'number' && isFinite(value)) {
      return new Date(value > 1e12 ? value : value * 1000).toISOString();
    }
    if (typeof value === 'string') {
      const parsedTs = Date.parse(value);
      if (!isNaN(parsedTs)) return new Date(parsedTs).toISOString();
    }
    return null;
  };
  const sessions = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = pick(row.id, row.short_id, row.shortId, row.session_id, row.sessionId);
    if (!id) continue;
    const dir = pick(row.working_directory, row.workingDirectory, row.directory, row.cwd, row.path) || '';
    if (dir && normalizedPath(dir) !== normalizedPath(cwd)) continue;
    const name = pick(row.title, row.summary, row.description, row.name) || String(id);
    const lastTs = stamp(pick(
      row.last_activity_at, row.lastActivityAt,
      row.updated_at, row.updatedAt, row.updated, row.modified,
      row.created_at, row.createdAt, row.created
    ));
    sessions.push({ id: String(id), name: String(name).slice(0, 80), lastTs });
  }
  sessions.sort((a, b) => (b.lastTs || '').localeCompare(a.lastTs || ''));
  return sessions;
}

// Hermes keeps sessions in SQLite and prints a fixed-width table (no JSON):
//   Title  Workspace  Last Active  ID
//   ─────────────────────────────────────────────
//   Fix login bug   my-project   2h ago       20260812_090310_348b8f
// Column boundaries come from the header line, so titles containing spaces are
// safe; anything unparseable degrades to "no list offered", never a throw.
async function listHermesSessions(cwd) {
  if (!cwd) return [];
  const result = await runFile('hermes', ['sessions', 'list', '--workspace', cwd, '--limit', '40'], cwd, 15000);
  if (!result.ok || !result.out) return [];
  const lines = result.out.split('\n');
  const header = lines.find((l) => /\bTitle\b/.test(l) && /\bWorkspace\b/.test(l) && /\bID\b/.test(l));
  if (!header) return [];
  const ws = header.indexOf('Workspace');
  const la = header.indexOf('Last Active');
  const idc = header.indexOf('ID');
  if (ws < 0 || la < 0 || idc < 0) return [];
  const toTs = (rel) => {
    const text = (rel || '').trim();
    if (!text) return null;
    if (text === 'just now') return new Date().toISOString();
    const match = /^(\d+)\s*(s|m|h|d|w)\s+ago$/.exec(text);
    if (!match) return null;
    const units = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 };
    return new Date(Date.now() - Number(match[1]) * (units[match[2]] || 0)).toISOString();
  };
  const sessions = [];
  for (const line of lines) {
    if (line === header || !line.trim() || /^[─\-=]+$/.test(line.trim())) continue;
    const id = line.slice(idc).trim();
    if (!id) continue;
    const title = line.slice(0, ws).trim();
    sessions.push({ id, name: title || id, lastTs: toTs(line.slice(la, idc).trim()) });
  }
  sessions.sort((a, b) => (b.lastTs || '').localeCompare(a.lastTs || ''));
  return sessions;
}

// pi keeps readable per-directory JSONL transcripts, so its resume list is read
// straight off disk like Claude's. Layout and encoding verified in the CLI's
// own core/session-manager.js:
//   <agent dir>/sessions/--<cwd>--/<timestamp>_<uuid>.jsonl
// where <cwd> is the absolute path with its leading separator stripped and
// every '/', '\' and ':' replaced by '-'.
function piSessionDir(cwd) {
  const encoded = `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return path.join(piAgentDir(), 'sessions', encoded);
}

// First line is the {type:"session"} header (id, timestamp, cwd); a later
// {type:"session_info"} carries the latest /name, and the first user message is
// the fallback title.
function piSessionFromLines(lines) {
  let name = null;
  let firstUserMsg = null;
  for (const line of lines) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; } // chunk-truncated line
    if (obj.type === 'session_info') {
      name = String(obj.name || '').trim() || null;
      continue;
    }
    if (firstUserMsg || obj.type !== 'message') continue;
    const message = obj.message;
    if (!message || message.role !== 'user') continue;
    const content = message.content;
    const text = Array.isArray(content)
      ? content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join(' ')
      : (typeof content === 'string' ? content : '');
    if (text.trim().length > 5) firstUserMsg = text.trim().slice(0, 80);
  }
  return { name, firstUserMsg };
}

async function listPiSessions(cwd) {
  if (!cwd) return [];
  const dir = piSessionDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const wanted = normalizedPath(cwd);
  const files = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(dir, f);
      try { files.push([fs.statSync(full).mtimeMs, full]); } catch { /* raced */ }
    }
  } catch { return []; }
  files.sort((a, b) => b[0] - a[0]);
  const sessions = [];
  for (const [mtime, full] of files.slice(0, 40)) {
    try {
      const stat = fs.statSync(full);
      let lines;
      if (stat.size <= SESSION_LIST_HEAD_BYTES + SESSION_LIST_TAIL_BYTES) {
        lines = fs.readFileSync(full, 'utf8').split('\n');
      } else {
        const [head, tail] = await Promise.all([
          readFileChunk(full, 0, SESSION_LIST_HEAD_BYTES),
          readFileChunk(full, stat.size - SESSION_LIST_TAIL_BYTES, SESSION_LIST_TAIL_BYTES),
        ]);
        lines = head.slice(0, head.lastIndexOf('\n')).split('\n')
          .concat(tail.slice(tail.indexOf('\n') + 1).split('\n'));
      }
      const header = JSON.parse(lines[0]);
      if (header?.type !== 'session' || !header.id) continue;
      // Belt and braces on top of the already per-directory listing: a resumed
      // pi session adopts the cwd recorded in its own header (verified in the
      // CLI's main.js), so a transcript recorded elsewhere must never be
      // offered — resuming it would move the agent out of this project.
      if (header.cwd && normalizedPath(header.cwd) !== wanted) continue;
      const { name, firstUserMsg } = piSessionFromLines(lines.slice(1));
      sessions.push({
        id: String(header.id),
        name: name || firstUserMsg || String(header.id),
        lastTs: new Date(mtime).toISOString(),
        // Host-side only (pushSessions forwards id/name/lastTs); the delete
        // path needs the transcript it came from.
        file: full,
      });
    } catch { /* skip unreadable or malformed transcript */ }
  }
  return sessions;
}

// ---- per-project Hermes profiles --------------------------------------------
// Every workspace runs Hermes in its own profile (~/.hermes/profiles/<slug>):
// separate config, memory, skills, cron, plugins and session DB, so two open
// projects never leak knowledge into each other. Profile routing is HERMES_HOME
// pointing at the profile dir (verified in hermes_cli/config.py — HERMES_PROFILE
// alone is only a kanban author label); HERMES_PROFILE is set too, so kanban
// items authored inside the pane are attributed to the project.
const HERMES_RESERVED_SLUGS = new Set(['hermes', 'test', 'tmp', 'root', 'sudo']);
function hermesProfileSlug(cwd) {
  const base = String(cwd ? path.basename(cwd) : '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  let slug = base || 'workspace';
  if (!/^[a-z0-9]/.test(slug)) slug = `p-${slug}`;
  if (HERMES_RESERVED_SLUGS.has(slug)) slug = `${slug}-ws`;
  return slug;
}

function hermesProfileHome(slug) {
  const root = process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
  return path.join(root, 'profiles', slug);
}

// Create the profile on first launch for a slug (cloning config, .env, SOUL.md
// and skills from the active profile); reuse it afterwards. Never touches the
// sticky default — no `hermes profile use`. Failure degrades to running the
// session on the default profile rather than blocking the launch.
async function ensureHermesProfile(slug) {
  if (!slug) return false;
  const home = hermesProfileHome(slug);
  if (fs.existsSync(path.join(home, 'config.yaml'))) return true;
  const created = await runFile('hermes', ['profile', 'create', slug, '--clone'], workspaceFolder(), 30000);
  return created.ok || fs.existsSync(path.join(home, 'config.yaml'));
}

// Read a JSONL file's first line up to its newline, in chunks, and parse it.
// Never assume a fixed size: Codex 0.157 put base_instructions into
// session_meta and the line grew past 20KB, which silently emptied every
// listing that read a fixed 16KB head. Past maxBytes the file is skipped.
// Resolves { ok, value } — ok:false means unreadable/unparseable, not "other cwd".
async function readFirstJsonLine(file, maxBytes = 1024 * 1024) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    while (total < maxBytes) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (!bytesRead) break;
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      chunks.push(Buffer.from(buf.subarray(0, nl >= 0 ? nl : bytesRead)));
      total += bytesRead;
      if (nl >= 0) break;
    }
    if (total >= maxBytes) return { ok: false };
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Codex's own conversation names (what its native picker shows), one JSON
// line per thread in ~/.codex/session_index.jsonl; a later line for the same
// id is a rename, so the last one wins. Missing or unreadable → empty map.
async function loadCodexThreadNames() {
  const names = new Map();
  let text;
  try {
    text = await fs.promises.readFile(path.join(os.homedir(), '.codex', 'session_index.jsonl'), 'utf8');
  } catch { return names; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.id && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
        names.set(obj.id, obj.thread_name.trim());
      }
    } catch { /* torn line */ }
  }
  return names;
}

// Text Codex injects as a "user" message ahead of the real prompt: AGENTS.md
// instructions and <environment_context>/<user_instructions>-style blocks.
function isCodexContextInjection(text) {
  const t = String(text || '').trimStart();
  return t.startsWith('# AGENTS.md') || /^<[a-z_][\w-]*>/i.test(t);
}

// First real user prompt of a rollout, streamed line by line up to a cap.
// Handles both shapes: event_msg/user_message (Codex < 0.157) and
// response_item message with role 'user' (0.157+, where the first few are
// context injections and the prompt sits tens of KB into the file).
async function codexRolloutTitle(file, maxBytes = 512 * 1024) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    let offset = 0;
    let pending = '';
    let first = true;
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      pending += buf.toString('utf8', 0, bytesRead);
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (first) { first = false; continue; } // session_meta
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const p = obj.payload || {};
        let text = null;
        if (p.type === 'user_message' || obj.type === 'user_message') {
          text = typeof p.message === 'string' ? p.message : (typeof p.text === 'string' ? p.text : null);
        } else if (obj.type === 'response_item' && p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
          text = p.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
        }
        if (text && text.trim().length > 5 && !isCodexContextInjection(text)) {
          return text.trim().replace(/\s+/g, ' ').slice(0, 80);
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

// Codex rollouts live at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl; the
// first line's session_meta carries the conversation id and cwd. Best-effort
// and version-tolerant: the first line is read whole, the title is streamed.
async function listCodexSessions(cwd) {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  try { await fs.promises.access(root); } catch { return []; }
  if (!cwd) return [];
  const wanted = normalizedPath(cwd);
  const files = [];
  try {
    const years = (await fs.promises.readdir(root)).sort().reverse().slice(0, 2);
    for (const y of years) {
      const yDir = path.join(root, y);
      const months = (await fs.promises.readdir(yDir)).sort().reverse().slice(0, 3);
      for (const mo of months) {
        const mDir = path.join(yDir, mo);
        const days = (await fs.promises.readdir(mDir)).sort().reverse().slice(0, 12);
        for (const d of days) {
          const dDir = path.join(mDir, d);
          const entries = await fs.promises.readdir(dDir);
          for (const f of entries) {
            if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
            const full = path.join(dDir, f);
            try { files.push([(await fs.promises.stat(full)).mtimeMs, full]); } catch { /* raced */ }
          }
        }
      }
    }
  } catch { return []; }
  files.sort((a, b) => b[0] - a[0]);
  const threadNames = await loadCodexThreadNames();
  const sessions = [];
  for (const [mtime, full] of files.slice(0, 120)) {
    if (sessions.length >= 30) break;
    try {
      const head = await readFirstJsonLine(full);
      if (!head.ok) continue;
      const payload = head.value?.payload || head.value || {};
      const id = payload.id || payload.session_id || null;
      const sessionCwd = payload.cwd || '';
      if (!id || !sessionCwd || normalizedPath(sessionCwd) !== wanted) continue;
      const name = threadNames.get(id) || await codexRolloutTitle(full);
      // `file` stays host-side (pushSessions only forwards id/name/lastTs); the
      // delete path needs the rollout it came from.
      sessions.push({ id, name: name || id, lastTs: new Date(mtime).toISOString(), file: full });
    } catch { /* skip unreadable */ }
  }
  return sessions;
}

module.exports = {
  getProjectDir, listSessions, listOpencodeSessions, listDevinSessions, listHermesSessions, piSessionDir,
  listPiSessions, hermesProfileSlug, hermesProfileHome, ensureHermesProfile, readFirstJsonLine,
  listCodexSessions,
};
