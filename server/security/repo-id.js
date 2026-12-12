// Which repository a scan looked at (round 28, ruling 3).
//
// An approvals file exported from the dashboard records the identity of the repository its decisions were made for,
// and the CLI refuses it for any other repository (the r28 audit applied one file to a copied repo and it cleared three
// findings there). In a git work tree the identity is the remote URL (origin, else the first remote; normalised to
// host/owner/repo, so git@host:owner/repo.git and https://host/owner/repo agree), the root commit(s) and the scanned
// folder's path inside the work tree, so a CI checkout of the same repository in another folder is the same repository
// and a fork with another remote is not. Outside git the only identity is the folder itself (its resolved path).
// The remote is read from the repository's config file as text; the root commits come from `git rev-list` through
// safeGit (no hooks, no filters, no program the repository names ever runs).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { safeGit } from './analyze-more.js';

export const normRootPath = (r) => resolve(String(r)).replace(/\\/g, '/').toLowerCase();

/** host/owner/repo of a remote URL (scp-like or URL form), lower-cased host, no credentials, no .git, no trailing slash. */
export function normalizeRemote(url) {
  let u = String(url || '').trim();
  if (!u) return null;
  const scp = u.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `${scp[1]}/${scp[2]}`;
  else u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '');
  u = u.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const [host, ...rest] = u.split('/');
  return [host.replace(/:\d+$/, '').toLowerCase(), ...rest].join('/');
}

function findGitDir(abs) {
  let d = abs;
  for (let i = 0; i < 64; i++) {
    const g = join(d, '.git');
    if (existsSync(g)) {
      try {
        if (statSync(g).isDirectory()) return { top: d, gitDir: g, common: g };
        const m = readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (!m) return null;
        const gd = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(d, m[1].trim());
        let common = gd;
        try { const c = readFileSync(join(gd, 'commondir'), 'utf8').trim(); if (c) common = isAbsolute(c) ? c : resolve(gd, c); } catch { /* not a linked worktree */ }
        return { top: d, gitDir: gd, common };
      } catch { return null; }
    }
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

function remoteOf(common) {
  let text = '';
  try { text = readFileSync(join(common, 'config'), 'utf8'); } catch { return null; }
  const remotes = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const sec = line.match(/^\s*\[\s*remote\s+"([^"]*)"\s*\]/);
    if (sec) { cur = sec[1]; continue; }
    if (/^\s*\[/.test(line)) { cur = null; continue; }
    const kv = cur != null && line.match(/^\s*url\s*=\s*(.+?)\s*$/);
    if (kv) remotes.push({ name: cur, url: kv[1] });
  }
  const pick = remotes.find(r => r.name === 'origin') || remotes[0];
  return pick ? normalizeRemote(pick.url) : null;
}

/** { root, git: { remote, rootCommits, subdir } | null } for a scanned folder. */
export function repoIdentity(root) {
  const abs = resolve(String(root));
  const out = { root: normRootPath(abs), git: null };
  const g = findGitDir(abs);
  if (!g) return out;
  let rootCommits = [];
  try {
    const r = safeGit(abs, ['rev-list', '--max-parents=0', 'HEAD']);
    if (!r.error && r.status === 0) rootCommits = String(r.stdout).split(/\s+/).filter(x => /^[0-9a-f]{40,64}$/.test(x)).sort();
  } catch { /* no commits */ }
  if (!rootCommits.length) return out;
  const subdir = relative(g.top, abs).replace(/\\/g, '/');
  out.git = { remote: remoteOf(g.common), rootCommits, subdir };
  return out;
}

/** Why an approvals body made for `fromRepo` must not be applied to a scan of `scanRepo`, or null when it is the same repository. */
export function repoMismatch(fromRepo, scanRepo) {
  if (!fromRepo || typeof fromRepo !== 'object') return 'the approvals file records no repository identity (it was exported before round 28): export it again from the dashboard';
  if (!scanRepo) return 'the scanned folder has no repository identity';
  const a = fromRepo.git, b = scanRepo.git;
  if (a && b) {
    if ((a.remote || null) !== (b.remote || null)) return `it was exported for a different repository (remote ${a.remote || 'none'}; this one is ${b.remote || 'none'})`;
    if (JSON.stringify([...(a.rootCommits || [])].sort()) !== JSON.stringify([...(b.rootCommits || [])].sort())) return 'it was exported for a different repository (another root commit)';
    if (String(a.subdir || '') !== String(b.subdir || '')) return `it was exported for a different folder of the repository (${a.subdir || '(top)'}; this is ${b.subdir || '(top)'})`;
    return null;
  }
  if (!!a !== !!b) return `it was exported for a different repository (${a ? `git remote ${a.remote || 'none'}` : `the folder ${fromRepo.root}`}; this is ${b ? `git remote ${b.remote || 'none'}` : `the folder ${scanRepo.root}`})`;
  return fromRepo.root === scanRepo.root ? null : `it was exported for a different repository (the folder ${fromRepo.root}; this is ${scanRepo.root}, and neither is a git repository with a commit)`;
}
