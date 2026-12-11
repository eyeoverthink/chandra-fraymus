// Phone inbox: idempotent saves from the phone, files capped and allow-listed, receipts survive a reload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { savePhoneItem, listPhoneSaves, getPhoneSave, updatePhoneSave, nextUnprocessed } from '../server/phone/inbox.js';

const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

test('same id and content twice: one row, the original receipt', () => {
  const item = { id: crypto.randomUUID(), kind: 'link', url: 'https://example.com/a', note: 'idea', captured_at: '2026-12-11T05:00:00Z' };
  const a = savePhoneItem('t1', item), b = savePhoneItem('t1', item);
  assert.equal(a.duplicate, false);
  assert.equal(a.status, 'received');
  assert.equal(b.duplicate, true);
  assert.equal(b.receivedAt, a.receivedAt);
  assert.equal(listPhoneSaves({}).filter(r => r.id === item.id).length, 1);
});

test('same id, different content: refused, nothing changes', () => {
  const id = crypto.randomUUID();
  savePhoneItem('t1', { id, kind: 'link', url: 'https://example.com/a' });
  assert.equal(code(() => savePhoneItem('t1', { id, kind: 'link', url: 'https://example.com/b' })), 'phone_save_conflict');
  assert.equal(getPhoneSave(id).url, 'https://example.com/a');
});

test('files: 10 MB cap, mime allowlist, stored under DATA_DIR/phone/files, never executable', () => {
  const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
  assert.equal(code(() => savePhoneItem('t1', { id: crypto.randomUUID(), kind: 'file', file: { name: 'a.png', mime: 'image/png', base64: big } })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('t1', { id: crypto.randomUUID(), kind: 'file', file: { name: 'a.exe', mime: 'application/x-msdownload', base64: 'AAAA' } })), 'phone_save_invalid');
  const id = crypto.randomUUID();
  const bytes = Buffer.from('89504e470d0a1a0a0000', 'hex');
  savePhoneItem('t1', { id, kind: 'file', file: { name: '../../evil/pic.png', mime: 'image/png', base64: bytes.toString('base64') } });
  const row = getPhoneSave(id);
  const root = resolve(DATA_DIR, 'phone', 'files') + sep;
  assert.ok(resolve(row.file_path).startsWith(root));
  assert.equal(row.file_bytes, bytes.length);
  assert.ok(existsSync(row.file_path));
  assert.equal(statSync(row.file_path).size, bytes.length);
  assert.ok(row.file_path.includes(id + '-'));
  assert.ok(!/evil/.test(row.file_path.slice(root.length)));
});

test('a receipt survives a reload (Review Focus 1)', async () => {
  const item = { id: crypto.randomUUID(), kind: 'note', text: 'remember this' };
  const a = savePhoneItem('t1', item);
  const fresh = await import('../server/phone/inbox.js?r=2');
  const b = fresh.savePhoneItem('t1', item);
  assert.equal(b.duplicate, true);
  assert.equal(b.receivedAt, a.receivedAt);
});

test('validation', () => {
  const id = () => crypto.randomUUID();
  assert.equal(code(() => savePhoneItem('t1', { id: 'nope', kind: 'note', text: 'x' })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('t1', { id: id(), kind: 'weird' })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('t1', { id: id(), kind: 'link', url: 'ftp://x/y' })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('t1', { id: id(), kind: 'note', text: '  ' })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('t1', null)), 'phone_save_invalid');
  const long = id();
  savePhoneItem('t1', { id: long, kind: 'link', url: 'https://e.com/' + 'a'.repeat(3000), title: 't'.repeat(500) });
  const row = getPhoneSave(long);
  assert.equal(row.url.length, 2048);
  assert.equal(row.title.length, 300);
});

test('list, update, nextUnprocessed', () => {
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  savePhoneItem('tokX', { id: a, kind: 'note', text: 'one' });
  savePhoneItem('tokX', { id: b, kind: 'note', text: 'two' });
  assert.equal(listPhoneSaves({ tokenId: 'tokX' }).length, 2);
  assert.equal(listPhoneSaves({ tokenId: 'tokX', limit: 1 }).length, 1);
  assert.equal(listPhoneSaves({ tokenId: 'nobody' }).length, 0);
  assert.ok(nextUnprocessed(100).some(r => r.id === a));
  updatePhoneSave(a, { status: 'processed', notes: 'ok', pageTitle: 'T', fetchedText: 'page' });
  const row = getPhoneSave(a);
  assert.equal(row.status, 'processed'); assert.equal(row.fetched_text, 'page'); assert.equal(row.page_title, 'T'); assert.equal(row.title, null);
  assert.ok(!nextUnprocessed(100).some(r => r.id === a));
  assert.equal(code(() => updatePhoneSave(a, { status: 'bogus' })), 'phone_save_invalid');
  for (let i = 0; i < 3; i++) updatePhoneSave(b, { status: 'failed', notes: 'x' });
  assert.equal(getPhoneSave(b).attempts, 3);
  assert.ok(!nextUnprocessed(100).some(r => r.id === b));
});
