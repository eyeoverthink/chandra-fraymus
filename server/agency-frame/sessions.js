/**
 * Agency Frame sessions keyed by principal (userId).
 * In-memory cache + durable JSON under DATA_DIR so membership survives restarts.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR } from '../config.js';
import { createSession } from './model.js';

/** @type {Map<string, object>} */
const sessions = new Map();
let loaded = false;

function storePath() {
  return join(DATA_DIR, 'agency-frame', 'sessions.json');
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  try {
    const path = storePath();
    if (!existsSync(path)) return;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [owner, session] of Object.entries(raw)) {
      if (session && typeof session === 'object' && session.id) {
        sessions.set(sessionOwnerKey(owner), session);
      }
    }
  } catch (e) {
    console.error('agency-frame sessions load:', e.message);
  }
}

function persist() {
  try {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    const obj = Object.fromEntries(sessions.entries());
    writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  } catch (e) {
    console.error('agency-frame sessions persist:', e.message);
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
  try {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{}\n', { mode: 0o600 });
  } catch (e) {
    console.error('agency-frame sessions clear:', e.message);
  }
}

/** Test / recovery helper — drop the cache and re-read the durable file. */
export function reloadSessionsFromDisk() {
  sessions.clear();
  loaded = false;
  ensureLoaded();
}
