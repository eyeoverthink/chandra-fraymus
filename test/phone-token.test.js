// Phone tokens: a long-lived token for one phone, accepted only by the phone bridge, never by the main server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, createPhoneToken, verifyPhoneToken, verifyBearer } from '../server/mcp/auth.js';

test('a phone token works only as a phone token', () => {
  const { token, id, name, expiresAt } = createPhoneToken('local', 'pixel-8');
  assert.equal(name, 'pixel-8');
  assert.ok(expiresAt > Date.now() + 364 * 86400_000);
  const p = verifyPhoneToken(`Bearer ${token}`);
  assert.equal(p.tokenId, id);
  assert.equal(p.userId, 'local');
  assert.equal(p.name, 'pixel-8');
  assert.equal(verifyBearer(`Bearer ${token}`), null);   // the main server refuses it
});

test('a normal token is not a phone token', () => {
  const pat = createToken('local', 'cli', ['read'], 3600);
  assert.equal(verifyPhoneToken(`Bearer ${pat.token}`), null);
  assert.ok(verifyBearer(`Bearer ${pat.token}`));
  assert.equal(verifyPhoneToken(''), null);
  assert.equal(verifyPhoneToken('Bearer nonsense'), null);
});

test('an expired phone token fails', () => {
  const { token, id } = createPhoneToken('local', 'old');
  assert.ok(verifyPhoneToken(`Bearer ${token}`));
  db.prepare('UPDATE access_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  assert.equal(verifyPhoneToken(`Bearer ${token}`), null);
});

test('revoking a phone token (deleting its row, as the access route does) makes it fail', () => {
  const { token, id } = createPhoneToken('local', 'lost-phone');
  assert.ok(verifyPhoneToken(`Bearer ${token}`));
  const r = db.prepare('DELETE FROM access_tokens WHERE id = ? AND user_id = ?').run(id, 'local');
  assert.equal(Number(r.changes), 1);
  assert.equal(verifyPhoneToken(`Bearer ${token}`), null);
});

test('verifying a phone token records last_used', () => {
  const { token, id } = createPhoneToken('local', 'used');
  assert.equal(db.prepare('SELECT last_used FROM access_tokens WHERE id = ?').get(id).last_used, null);
  verifyPhoneToken(`Bearer ${token}`);
  assert.ok(db.prepare('SELECT last_used FROM access_tokens WHERE id = ?').get(id).last_used > 0);
});

test('a phone token shows in the access token list query', () => {
  const { id } = createPhoneToken('local', 'listed');
  const rows = db.prepare("SELECT id, kind FROM access_tokens WHERE user_id = ? AND (kind = 'pat' OR expires_at > ?)").all('local', Date.now());
  assert.equal(rows.find(r => r.id === id)?.kind, 'phone');
});
