/**
 * Agency Frame sessions keyed by principal (userId).
 * In-memory cache + durable JSON under DATA_DIR so membership survives restarts.
 * Persist failures propagate; loads fail closed until a successful read.
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR } from '../config.js';
import { createSession } from './model.js';

/** @type {Map<string, object>} */
const sessions = new Map();
/** @type {boolean} only true after a successful load (or confirmed empty store) */
let loaded = false;
/** @type {Error|null} sticky load failure — gate fails closed until reload succeeds */
let loadError = null;
/** True after we have successfully seen a durable sessions file at least once. */
let storeSeen = false;

function storePath() {
  return join(DATA_DIR, 'agency-frame', 'sessions.json');
}

function storeUnavailable(cause) {
  const err = new Error(`Agency Frame session store unavailable: ${cause?.message || cause}`);
  err.code = 'agency_frame_store';
  err.status = 503;
  return err;
}

function ensureLoaded() {
  if (loaded) return;
  // Always retry after a prior failure so a recovered disk can come back online.
  try {
    const path = storePath();
    if (!existsSync(path)) {
      // First boot with no file is fine. A previously-seen store that vanishes is fail-closed.
      if (storeSeen) {
        throw new Error('session store file missing after it was previously present');
      }
      sessions.clear();
      loaded = true;
      loadError = null;
      return;
    }
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('session store JSON must be an object');
    }
    sessions.clear();
    for (const [owner, session] of Object.entries(raw)) {
      if (session && typeof session === 'object' && session.id) {
        sessions.set(sessionOwnerKey(owner), session);
      }
    }
    storeSeen = true;
    loaded = true;
    loadError = null;
  } catch (e) {
    loadError = e;
    loaded = false;
    console.error('agency-frame sessions load:', e.message);
    throw storeUnavailable(e);
  }
}

/** Drop uncommitted cache and re-read durable state (fail closed if reload fails). */
function revertUncommittedCache() {
  sessions.clear();
  loaded = false;
  loadError = null;
  try {
    ensureLoaded();
  } catch (e) {
    console.error('agency-frame sessions revert:', e.message);
  }
}

function persist() {
  const path = storePath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const obj = Object.fromEntries(sessions.entries());
  const tmp = join(dir, `.sessions.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    storeSeen = true;
  } catch (e) {
    try { if (existsSync(tmp)) writeFileSync(tmp, ''); } catch { /* ignore cleanup */ }
    console.error('agency-frame sessions persist:', e.message);
    const err = new Error(`Agency Frame session persist failed: ${e.message}`);
    err.code = 'agency_frame_persist';
    err.status = 500;
    throw err;
  }
}

export function sessionOwnerKey(owner) {
  return String(owner || 'local');
}

export function getSession(owner = 'local') {
  ensureLoaded();
  return sessions.get(sessionOwnerKey(owner)) || null;
}

export function getOrCreateSession(owner = 'local', { preset = 'ecs' } = {}) {
  ensureLoaded();
  const key = sessionOwnerKey(owner);
  let session = sessions.get(key);
  if (!session) {
    session = createSession({ preset, owner: key });
    sessions.set(key, session);
    try {
      persist();
    } catch (e) {
      sessions.delete(key);
      throw e;
    }
  }
  return session;
}

export function hasSession(owner = 'local') {
  ensureLoaded();
  return sessions.has(sessionOwnerKey(owner));
}

export function setSession(owner, session) {
  ensureLoaded();
  const key = sessionOwnerKey(owner);
  const had = sessions.has(key);
  const prev = had ? structuredClone(sessions.get(key)) : null;
  sessions.set(key, session);
  try {
    persist();
  } catch (e) {
    if (had) sessions.set(key, prev);
    else sessions.delete(key);
    throw e;
  }
  return session;
}

export function resetSession(preset = 'ecs', owner = 'local') {
  ensureLoaded();
  const key = sessionOwnerKey(owner);
  const had = sessions.has(key);
  const prev = had ? structuredClone(sessions.get(key)) : null;
  const session = createSession({ preset, owner: key });
  sessions.set(key, session);
  try {
    persist();
  } catch (e) {
    if (had) sessions.set(key, prev);
    else sessions.delete(key);
    throw e;
  }
  return session;
}

/** Persist after in-place mutations (dock/undock/agency/preset). */
export function touchSession(owner = 'local') {
  ensureLoaded();
  if (!sessions.has(sessionOwnerKey(owner))) return;
  try {
    persist();
  } catch (e) {
    // In-place dock/agency mutations are already applied — reload durable state so
    // uncommitted membership cannot authorize gated tools.
    revertUncommittedCache();
    throw e;
  }
}

/** Test helper — wipe all principals and durable store. */
export function clearAllSessions() {
  sessions.clear();
  loaded = true;
  loadError = null;
  storeSeen = true;
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.sessions.clear.${process.pid}.tmp`);
  writeFileSync(tmp, '{}\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** Test / recovery helper — drop the cache and re-read the durable file. */
export function reloadSessionsFromDisk() {
  sessions.clear();
  loaded = false;
  loadError = null;
  ensureLoaded();
}
