'use strict';

// Restoring sessions after the tmux server went away with the host (a reboot).
//
// Nothing survives a reboot inside tmux, so what is kept is a small manifest of
// the sessions TmuxAgents was running in a workspace: enough to create each one
// again under the same name, in the same folder, resuming the conversation its
// agent was in. Everything here is pure (no vscode, no tmux) so it can be
// reasoned about and tested on its own; ../view/restore.js does the I/O.

const fs = require('fs');
const os = require('os');

const MANIFEST_KEY = 'tmuxAgents.restoreManifest';
const MANIFEST_VERSION = 1;
const RESTORE_MODES = ['off', 'ask', 'auto'];

// A session that vanished without being killed from TmuxAgents is dropped from
// the manifest only after it has stayed gone this long. A host shutting down
// stops the agents a moment before it stops tmux and this extension: without
// the grace, the last thing written before a reboot would be an empty manifest.
const PRUNE_GRACE_MS = 30000;

// Without a kernel boot id the boot time is derived from the wall clock, which
// NTP may step after startup.
const BOOT_TIME_TOLERANCE_MS = 5 * 60 * 1000;

function restoreMode(value) {
  return RESTORE_MODES.includes(value) ? value : 'off';
}

// What identifies "this boot of the host": the kernel's boot id on Linux (and
// WSL), the boot time elsewhere.
function currentBoot() {
  let id = '';
  try { id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { id = ''; }
  return { id, time: Math.round(Date.now() - os.uptime() * 1000) };
}

function sameBoot(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  if (!Number.isFinite(a.time) || !Number.isFinite(b.time)) return false;
  return Math.abs(a.time - b.time) < BOOT_TIME_TOLERANCE_MS;
}

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id, 80);
  const agentType = text(raw.agentType, 64);
  const session = text(raw.session, 200);
  if (!id || !agentType || !session) return null;
  const instanceNum = Number.isInteger(raw.instanceNum) && raw.instanceNum > 0 ? raw.instanceNum : 1;
  return {
    id,
    agentType,
    instanceNum,
    session,
    // The folder the session ran in, relative to the workspace root ('' = root).
    sub: text(raw.sub, 1024),
    label: text(raw.label, 24),
    conversationId: text(raw.conversationId, 128),
  };
}

// Whatever was stored — nothing, an older shape, a hand-edited value — comes
// back as a well-formed manifest; entries that cannot be used are dropped.
function normalizeManifest(raw) {
  const out = { version: MANIFEST_VERSION, boot: null, entries: [] };
  if (!raw || typeof raw !== 'object' || raw.version !== MANIFEST_VERSION) return out;
  if (raw.boot && typeof raw.boot === 'object') {
    out.boot = { id: text(raw.boot.id, 64), time: Number(raw.boot.time) };
  }
  const seen = new Set();
  for (const item of Array.isArray(raw.entries) ? raw.entries : []) {
    const entry = normalizeEntry(item);
    if (!entry || seen.has(entry.session)) continue;
    seen.add(entry.session);
    out.entries.push(entry);
  }
  return out;
}

// The next manifest entries, given the previous ones and what runs right now.
//   - a running session is recorded as it is now (keeping the conversation id
//     already known for it when the live read has none yet);
//   - one killed from TmuxAgents (`forgotten`) is dropped at once;
//   - one that vanished while the tmux server is still up (the agent quit, or
//     the session was closed from a terminal) is dropped after PRUNE_GRACE_MS;
//   - one that vanished WITH the server is kept: that is the crash or reboot
//     this manifest exists for.
// `missingSince` (session → first time seen missing) is caller-owned state and
// is updated in place.
function syncEntries(prev, live, {
  serverAlive = true, forgotten = new Set(), missingSince = new Map(), now = Date.now(), graceMs = PRUNE_GRACE_MS,
} = {}) {
  const liveBySession = new Map();
  for (const item of live) {
    const entry = normalizeEntry(item);
    if (entry && !liveBySession.has(entry.session)) liveBySession.set(entry.session, entry);
  }
  const out = [];
  for (const old of prev) {
    const current = liveBySession.get(old.session);
    if (current) {
      liveBySession.delete(old.session);
      missingSince.delete(old.session);
      out.push({ ...current, conversationId: current.conversationId || old.conversationId || '' });
      continue;
    }
    if (forgotten.has(old.session)) { missingSince.delete(old.session); continue; }
    if (!serverAlive) { missingSince.delete(old.session); out.push(old); continue; }
    if (!missingSince.has(old.session)) missingSince.set(old.session, now);
    if (now - missingSince.get(old.session) >= graceMs) { missingSince.delete(old.session); continue; }
    out.push(old);
  }
  for (const entry of liveBySession.values()) out.push(entry);
  for (const session of [...missingSince.keys()]) {
    if (!out.some((entry) => entry.session === session)) missingSince.delete(session);
  }
  return out;
}

// Which manifest entries can be created again right now, and why the rest
// cannot. `live` is the set of tmux session names that exist; `knownType` says
// whether an agent type is still startable; `dirExists` whether a subfolder
// (relative to the workspace root) is still there.
function planRestore(manifest, { live = new Set(), knownType = () => true, dirExists = () => true } = {}) {
  const entries = [];
  const skipped = [];
  for (const entry of normalizeManifest(manifest).entries) {
    if (live.has(entry.session)) continue; // still running: nothing to restore
    if (!knownType(entry.agentType)) { skipped.push({ entry, reason: 'agent no longer enabled' }); continue; }
    if (entry.sub && !dirExists(entry.sub)) { skipped.push({ entry, reason: `folder "${entry.sub}" no longer exists` }); continue; }
    entries.push(entry);
  }
  return { entries, skipped };
}

// How an entry's agent is started again: the conversation it was in when that
// is known, otherwise the folder's most recent one, otherwise a fresh agent.
// Two entries never resume the same conversation: `used` carries what earlier
// entries of the same pass already took and is updated in place.
//   spec     — the agent's registry entry (command, resumeById, resumeLatest)
//   listed   — ids of the folder's past conversations, most recent first
function restoreCommand(entry, spec, { args = '', cwd = '', listed = [], used = new Set() } = {}) {
  const fresh = { how: 'fresh', text: `${spec.command}${args ? ' ' + args : ''}` };
  const take = (key) => { if (used.has(key)) return false; used.add(key); return true; };
  if (spec.resumeById) {
    if (entry.conversationId && take(`id:${entry.agentType}:${entry.conversationId}`)) {
      return { how: 'conversation', text: spec.resumeById(entry.conversationId, args, cwd) };
    }
    for (const id of listed) {
      if (id && take(`id:${entry.agentType}:${id}`)) return { how: 'latest', text: spec.resumeById(id, args, cwd) };
    }
  }
  // The agent's own "continue the last one" picks by folder, so only the first
  // entry of that agent in that folder may use it.
  if (spec.resumeLatest && !listed.length && take(`latest:${entry.agentType}:${cwd}`)) {
    return { how: 'latest', text: spec.resumeLatest(args, cwd) };
  }
  return fresh;
}

module.exports = {
  MANIFEST_KEY, MANIFEST_VERSION, RESTORE_MODES, PRUNE_GRACE_MS,
  restoreMode, currentBoot, sameBoot, normalizeManifest, syncEntries, planRestore, restoreCommand,
};
