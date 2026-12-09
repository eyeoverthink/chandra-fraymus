// Full-stack starter written by the app builder: accounts, roles and session-cookie login.
// Passwords: scrypt (node:crypto) with a random 16-byte salt per user, compared in constant time. Sessions: a random
// 32-byte token in an HttpOnly, SameSite=Lax cookie, stored server-side with an expiry.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { HttpError, readJson, sendJson, requireString } from './http.js';

export const ROLES = ['admin', 'member', 'viewer'];
export const SESSION_COOKIE = 'sid';
const SESSION_SECONDS = 8 * 60 * 60;

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(String(password), salt, 64).toString('hex') };
}
export function verifyPassword(password, salt, hash) {
  const actual = scryptSync(String(password), salt, 64), expected = Buffer.from(String(hash), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** {id, username, role} of a stored user; never the salt or hash. */
const publicUser = row => (row ? { id: Number(row.id), username: row.username, role: row.role } : null);

export function createUser(db, { username, password, role }) {
  if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
  if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'username is taken');
  const { salt, hash } = hashPassword(password);
  const info = db.prepare('INSERT INTO users (username, role, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)').run(username, role, salt, hash, new Date().toISOString());
  return { id: Number(info.lastInsertRowid), username, role };
}

/** The logged-in user for this request (from the session cookie), or null. */
export function currentUser(db, req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return publicUser(db.prepare('SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?').get(token, Date.now()));
}

function startSession(db, userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, Date.now() + SESSION_SECONDS * 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`;
}

/**
 * POST /api/register {username, password}: the first user is admin, later users are member (201 {id, username, role}).
 * POST /api/login {username, password}: 200 {id, username, role} + Set-Cookie sid=...; 401 on a wrong password.
 * POST /api/logout, GET /api/me (401 without a session), PUT /api/users/:username/role {role} (admin only).
 */
export function registerAuthRoutes(router, db) {
  router.post('/api/register', async (req, res) => {
    const body = await readJson(req);
    const username = requireString(body, 'username', { max: 64 });
    const first = !db.prepare('SELECT 1 FROM users LIMIT 1').get();
    sendJson(res, 201, createUser(db, { username, password: body.password, role: first ? 'admin' : 'member' }));
  });
  router.post('/api/login', async (req, res) => {
    const body = await readJson(req);
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(String(body.username ?? ''));
    if (!row || typeof body.password !== 'string' || !verifyPassword(body.password, row.salt, row.hash)) throw new HttpError(401, 'wrong username or password');
    sendJson(res, 200, publicUser(row), { 'set-cookie': startSession(db, row.id) });
  });
  router.post('/api/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    sendJson(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
  });
  router.get('/api/me', (req, res, { user }) => sendJson(res, 200, user), { roles: ROLES });
  router.put('/api/users/:username/role', async (req, res, { params }) => {
    const { role } = await readJson(req);
    if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
    const info = db.prepare('UPDATE users SET role = ? WHERE username = ?').run(role, params.username);
    if (!info.changes) throw new HttpError(404, 'no such user');
    sendJson(res, 200, publicUser(db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(params.username)));
  }, { roles: ['admin'] });
}
