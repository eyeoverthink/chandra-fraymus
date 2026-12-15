// phone.saves_search: untrusted read-only fleet tool over saved phone items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { savePhoneItem, updatePhoneSave } from '../server/phone/inbox.js';
import { createPhoneFleetTools } from '../server/phone/tools.js';

const tool = () => createPhoneFleetTools().find(t => t.name === 'phone.saves_search');
const run = (args) => tool().execute({ args }, {});

test('declared untrusted and read-only, strict schema', () => {
  const t = tool();
  assert.equal(t.untrusted, true);
  assert.equal(t.readOnly, true);
  assert.equal(t.risk, 'safe');
  assert.equal(t.group, 'phone');
  assert.equal(t.parameters.additionalProperties, false);
  assert.deepEqual(t.parameters.required, ['query']);
});

test('finds a save by fetched page text; never leaks file_path, token_id, content_hash', async () => {
  const id = crypto.randomUUID();
  savePhoneItem('tokX', { id, kind: 'link', url: 'https://example.com/a', title: 'Gardening', note: 'later' });
  updatePhoneSave(id, { status: 'processed', fetchedText: 'Zanzibarquince grows best in clay soil.' });
  const r = await run({ query: 'zanzibarquince clay' });
  const hit = r.results.find(x => x.id === id);
  assert.ok(hit);
  assert.ok(hit.excerpt.includes('Zanzibarquince'));
  for (const k of ['file_path', 'token_id', 'content_hash', 'tokenId']) assert.ok(!(k in hit));
  assert.ok(!JSON.stringify(r).includes('tokX'));
});

test('ranks by matching words, ties newest first; limit capped at 10; excerpt clipped', async () => {
  const a = crypto.randomUUID(), b = crypto.randomUUID(), c = crypto.randomUUID();
  savePhoneItem('t', { id: a, kind: 'note', text: 'plover wombat' });
  savePhoneItem('t', { id: b, kind: 'note', text: 'plover' });
  savePhoneItem('t', { id: c, kind: 'note', text: 'plover ' + 'x'.repeat(5000) });
  const r = await run({ query: 'plover wombat' });
  assert.equal(r.results[0].id, a);
  const r2 = await run({ query: 'plover', limit: 99 });
  assert.ok(r2.results.length <= 10);
  assert.ok(r2.results.every(x => x.excerpt.length <= 1500));
  assert.equal((await run({ query: 'plover', limit: 1 })).results.length, 1);
});

test('equal scores: newest first', async () => {
  const o = crypto.randomUUID(), n = crypto.randomUUID();
  savePhoneItem('t', { id: o, kind: 'note', text: 'tiebreakerword' });
  await new Promise(r => setTimeout(r, 15));
  savePhoneItem('t', { id: n, kind: 'note', text: 'tiebreakerword' });
  const ids = (await run({ query: 'tiebreakerword' })).results.map(x => x.id);
  assert.deepEqual(ids, [n, o]);
});

test('rejects empty and oversized queries', async () => {
  await assert.rejects(() => run({ query: '' }));
  await assert.rejects(() => run({ query: 'a'.repeat(501) }));
});

test('the fleet classifies phone.saves_search as an untrusted source and declared read-only (finding 10)', async () => {
  const { isUntrustedSource, declaredReadOnly } = await import('../server/fleet/tool-select.js');
  assert.equal(isUntrustedSource(tool()), true);
  assert.equal(declaredReadOnly(tool()), true);
});
