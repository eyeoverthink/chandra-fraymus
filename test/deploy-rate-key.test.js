// Deploy-API rate limits are keyed by token id (2026-12-06): the middleware used to pass the token's name while the
// limiter looked the token up by id, so an admin key never got the admin rate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, verifyBearer } from '../server/mcp/auth.js';
import { rateKeyOf, getRateConfig } from '../server/deploy-api/rate-limiter.js';

test('an admin key gets the admin rate; a run key the default', () => {
  const admin = createToken('local', 'same-name', ['admin', 'run']);
  const plain = createToken('local', 'same-name', ['run']);
  const pa = verifyBearer(`Bearer ${admin.token}`), pp = verifyBearer(`Bearer ${plain.token}`);
  assert.ok(pa && pp);
  assert.notEqual(rateKeyOf(pa), rateKeyOf(pp), 'two keys with one name get separate buckets');
  assert.equal(getRateConfig(rateKeyOf(pa)).maxTokens, 600);
  assert.equal(getRateConfig(rateKeyOf(pp)).maxTokens, 60);
  assert.equal(getRateConfig('env-admin-token').maxTokens, 600);
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run('same-name');
});
