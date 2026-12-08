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

function storePath() {
  return join(DATA_DIR, 'agency-frame', 'sessions.json');
}

function ensureLoaded() {
  if (loaded) return;
  if (loadError) {
    const err = new Error(`Agency Frame session store unavailable: ${loadError.message}`);
    err.code = 'agency_frame_store';
    err.status = 503;
    throw err;
  }
  try {
    const path = storePath();
    if (!existsSync(path)) {
      loaded = true;
      loadError = null;
      return;
    }
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('session store JSON must be an object');
    }
    for (const [owner, session] of Object.entries(raw)) {
      if (session && typeof session === 'object' && session.id) {
        sessions.set(sessionOwnerKey(owner), session);
      }
    }
    loaded = true;
    loadError = null;
  } catch (e) {
    loadError = e;
    console.error('agency-frame sessions load:', e.message);
    const err = new Error(`Agency Frame session store unavailable: ${e.message}`);
    err.code = 'agency_frame_store';
    err.status = 503;
    throw err;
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
    persist();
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
  sessions.set(key, session);
  persist();
  return session;
}

export function resetSession(preset = 'ecs', owner = 'local') {
  ensureLoaded();
  const key = sessionOwnerKey(owner);
  const session = createSession({ preset, owner: key });
  sessions.set(key, session);
  persist();
  return session;
}

/** Persist after in-place mutations (dock/undock/agency/preset). */
export function touchSession(owner = 'local') {
  ensureLoaded();
  if (sessions.has(sessionOwnerKey(owner))) persist();
}

/** Test helper — wipe all principals and durable store. */
export function clearAllSessions() {
  sessions.clear();
  loaded = true;
  loadError = null;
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
