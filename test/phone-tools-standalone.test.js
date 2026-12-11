// Imports ONLY tools.js: the table must exist without any other phone module loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhoneFleetTools } from '../server/phone/tools.js';

test('tools.js alone: search with no saves returns an empty list', async () => {
  const t = createPhoneFleetTools().find(x => x.name === 'phone.saves_search');
  assert.deepEqual(await t.execute({ args: { query: 'anything' } }, {}), { results: [] });
});
