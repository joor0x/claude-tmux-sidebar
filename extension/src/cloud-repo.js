'use strict';

// What a cloud agent can reach of a local repository: only the remote. These
// helpers are pure so they can be tested without git; the view gathers the raw
// git output and hands it to cloudRepositoryState.

// A remote URL as it may leave the machine: no password, no token-carrying
// user name, query or fragment. Any scheme (https, git+https, ssh, …) is
// handled, and the LAST "@" ends the credentials, so a raw "@" inside a
// password cannot leave part of it behind. A bare user name is kept for ssh,
// where it is how the connection authenticates (git@host), not a secret.
function safeRemoteUrl(url) {
  const text = String(url || '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (scheme) {
    let rest = text.slice(scheme[0].length);
    let user = '';
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      const info = rest.slice(0, at);
      rest = rest.slice(at + 1);
      if (/^(git\+ssh|ssh\+git|ssh)$/i.test(scheme[1]) && /^[\w.-]+$/.test(info)) user = `${info}@`;
    }
    return `${scheme[0]}${user}${rest.replace(/[?#].*$/s, '')}`;
  }
  // scp-like user@host:path has no password syntax; a user part that looks
  // like one (user:secret@host:path) is dropped altogether.
  const scp = /^([^@/]+)@([^:/]+:.*)$/s.exec(text);
  if (scp) return scp[1].includes(':') ? scp[2] : text;
  return text;
}

// "host/owner/repo" for a remote, so an agent that only has HTTPS or API
// access still knows which repository is meant. '' for a local path.
function remoteSlug(url) {
  const safe = safeRemoteUrl(url);
  let host = '';
  let repoPath = '';
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/]+)(\/.*)?$/i.exec(safe);
  if (scheme && !/^file:/i.test(safe)) {
    host = scheme[1].replace(/:\d+$/, '');
    repoPath = scheme[2] || '';
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(safe);
    if (scp) [, host, repoPath] = scp;
  }
  repoPath = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return host && repoPath ? `${host}/${repoPath}` : '';
}

// The facts a cloud handoff states, from raw git output:
//   branch          current branch ('' when HEAD is detached)
//   upstreamRemote  branch.<branch>.remote ('.' tracks a local branch)
//   upstreamMerge   branch.<branch>.merge (refs/heads/<name> on that remote)
//   remoteUrl       get-url of the upstream's remote, else of origin
//   upstreamSha     rev-parse @{upstream} ('' when the tracking ref is gone)
//   ahead, dirty, head
// The commit and branch sent are the ones that exist on the remote: the
// upstream's name (which may differ from the local one) and, with unpushed
// commits, the pushed tip rather than a local HEAD the reader cannot fetch.
function cloudRepositoryState(raw) {
  const localBranch = String(raw.branch || '').trim();
  const remoteName = raw.upstreamRemote && raw.upstreamRemote !== '.' ? String(raw.upstreamRemote).trim() : '';
  const remoteBranch = String(raw.upstreamMerge || '').trim().replace(/^refs\/heads\//, '');
  const upstreamSha = String(raw.upstreamSha || '').trim();
  const pushed = !!(localBranch && remoteName && remoteBranch && upstreamSha);
  const ahead = pushed ? Number(raw.ahead) || 0 : 0;
  const head = String(raw.head || '').trim();
  const facts = {
    remote: safeRemoteUrl(raw.remoteUrl),
    remoteName: remoteName || 'origin',
    slug: remoteSlug(raw.remoteUrl),
    localBranch,
    branch: pushed ? remoteBranch : '',
    upstream: pushed ? `${remoteName}/${remoteBranch}` : '',
    pushed,
    ahead,
    dirty: Number(raw.dirty) || 0,
    head,
    commit: pushed ? (ahead ? upstreamSha : head) : '',
  };
  const missing = [];
  if (!facts.remote) missing.push(`this repository has no "${facts.remoteName}" remote`);
  else if (!localBranch) missing.push('HEAD is detached, not on a pushed branch');
  else if (!pushed) missing.push('the branch has never been pushed');
  else if (ahead) missing.push(`${ahead} commit${ahead === 1 ? ' is' : 's are'} not pushed`);
  if (facts.dirty) missing.push(`${facts.dirty} file${facts.dirty === 1 ? ' has' : 's have'} uncommitted changes`);
  facts.warning = missing.length
    ? `A cloud agent only sees what is pushed: ${missing.join(', and ')}. Push first, or send anyway if the briefing stands on its own.`
    : '';
  return facts;
}

// The "Repository:" lines of a cloud briefing: where the work is and whether
// the reader can see it, stated as a sync state rather than a bare ref name.
function cloudRepositoryLines(name, facts) {
  const where = facts.slug || facts.remote;
  const lines = [`- ${name}${where ? `: ${where}` : ' (no remote)'}`
    + (facts.slug && facts.remote ? ` (remote ${facts.remoteName}: ${facts.remote})` : '')];
  if (facts.pushed && !facts.ahead) {
    lines.push(`- Branch ${facts.branch} at ${facts.commit}: pushed, in sync with the local work`);
  } else if (facts.pushed) {
    lines.push(`- Branch ${facts.branch} at ${facts.commit} on ${facts.remoteName}; ${facts.ahead} newer local commit(s) are not pushed and you cannot see them`);
  } else if (facts.localBranch) {
    lines.push(`- Branch ${facts.localBranch} at ${facts.head || 'unknown'} has never been pushed: you cannot see it`);
  } else {
    lines.push(`- Detached HEAD at ${facts.head || 'unknown'}, not on a pushed branch: you may not be able to see it`);
  }
  if (facts.dirty) lines.push(`- ${facts.dirty} file(s) had uncommitted local changes you cannot see`);
  return lines;
}

module.exports = { safeRemoteUrl, remoteSlug, cloudRepositoryState, cloudRepositoryLines };
