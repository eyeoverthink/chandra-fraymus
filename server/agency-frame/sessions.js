/**
 * In-memory Agency Frame sessions keyed by principal (userId).
 * Shared by REST routes and fleet runtime membership gating.
 */

import { createSession } from './model.js';

/** @type {Map<string, object>} */
const sessions = new Map();

export function sessionOwnerKey(owner) {
  return String(owner || 'local');
}

export function getSession(owner = 'local') {
  return sessions.get(sessionOwnerKey(owner)) || null;
}

export function getOrCreateSession(owner = 'local', { preset = 'ecs' } = {}) {
  const key = sessionOwnerKey(owner);
  let session = sessions.get(key);
  if (!session) {
    session = createSession({ preset, owner: key });
    sessions.set(key, session);
  }
  return session;
}

export function hasSession(owner = 'local') {
  return sessions.has(sessionOwnerKey(owner));
}

export function setSession(owner, session) {
  const key = sessionOwnerKey(owner);
  sessions.set(key, session);
  return session;
}

export function resetSession(preset = 'ecs', owner = 'local') {
  const key = sessionOwnerKey(owner);
  const session = createSession({ preset, owner: key });
  sessions.set(key, session);
  return session;
}

/** Test helper — wipe all principals. */
export function clearAllSessions() {
  sessions.clear();
}
