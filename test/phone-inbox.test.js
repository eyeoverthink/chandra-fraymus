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

// finding 5: the id is optional. Absent: derived from the token and the content, so a resend is the same save.
const derivedId = (tokenId, { kind, url = null, title = null, note = null, text = null, fileBytes = null }) => {
  const canon = JSON.stringify([kind, url, title, note, text, fileBytes ? crypto.createHash('sha256').update(fileBytes).digest('hex') : null]);
  const b = crypto.createHash('sha256').update(`${tokenId}\n${canon}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

test('no id: a deterministic v8 UUID from token + content; a resend is the original receipt, not a conflict', () => {
  const item = { kind: 'link', url: 'https://example.com/noid', note: 'n', captured_at: '2026-12-11T01:00:00Z', source_app: 'Safari' };
  const a = savePhoneItem('tokN', item);
  assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a.id, derivedId('tokN', { kind: 'link', url: item.url, note: 'n' }));
  assert.equal(a.duplicate, false);
  // captured_at and source_app are not part of the id: the outbox may resend with a new time
  const b = savePhoneItem('tokN', { ...item, captured_at: '2026-12-11T09:00:00Z', source_app: 'Chrome' });
  assert.equal(b.id, a.id);
  assert.equal(b.duplicate, true);
  assert.equal(b.receivedAt, a.receivedAt);
  assert.equal(listPhoneSaves({ tokenId: 'tokN' }).filter(r => r.id === a.id).length, 1);
  assert.notEqual(savePhoneItem('tokM', item).id, a.id, 'another phone, another id');
  assert.notEqual(savePhoneItem('tokN', { ...item, note: 'other' }).id, a.id, 'other content, another id');
  // a file's id covers its bytes
  const f1 = savePhoneItem('tokN', { file: { name: 'a.txt', mime: 'text/plain', base64: Buffer.from('one').toString('base64') } });
  assert.equal(f1.id, derivedId('tokN', { kind: 'file', fileBytes: Buffer.from('one') }));
  assert.notEqual(savePhoneItem('tokN', { file: { name: 'a.txt', mime: 'text/plain', base64: Buffer.from('two').toString('base64') } }).id, f1.id);
});

test('a present but malformed id is refused, never replaced by a derived one', () => {
  for (const id of ['nope', '', 123, '12345678-1234-1234-1234-1234567890ab'.replace(/-/g, ''), {}]) {
    assert.equal(code(() => savePhoneItem('t1', { id, kind: 'note', text: 'x' })), 'phone_save_invalid', JSON.stringify(id));
  }
});

test('kind inferred when absent: file -> file, url -> link (text folded into note), else note; url + file refused', () => {
  const link = savePhoneItem('tokK', { url: 'https://example.com/k', note: 'mine', text: 'shared text' });
  const lr = getPhoneSave(link.id);
  assert.equal(lr.kind, 'link');
  assert.equal(lr.note, 'mine\n\nshared text');
  assert.equal(lr.text, null);
  assert.equal(getPhoneSave(savePhoneItem('tokK', { url: 'https://example.com/k2', text: 'only text' }).id).note, 'only text');
  assert.equal(getPhoneSave(savePhoneItem('tokK', { text: 'a plain note' }).id).kind, 'note');
  assert.equal(getPhoneSave(savePhoneItem('tokK', { file: { name: 'x.md', mime: 'text/markdown', base64: Buffer.from('# x').toString('base64') } }).id).kind, 'file');
  assert.equal(code(() => savePhoneItem('tokK', { url: 'https://example.com/both', file: { name: 'x.md', mime: 'text/markdown', base64: 'eA==' } })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('tokK', {})), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('tokK', { kind: 'weird', text: 'x' })), 'phone_save_invalid');
  // an explicit kind is kept as given (an explicit link ignores text, as before)
  const ex = getPhoneSave(savePhoneItem('tokK', { kind: 'link', url: 'https://example.com/ex', text: 'dropped' }).id);
  assert.equal(ex.note, null);
});

test('finding 8: MIME parameters are stripped before matching; SVG is not allowed', () => {
  const b64 = Buffer.from('hello').toString('base64');
  const t = savePhoneItem('tokMime', { kind: 'file', file: { name: 'a.txt', mime: 'text/plain; charset=utf-8', base64: b64 } });
  assert.equal(getPhoneSave(t.id).file_mime, 'text/plain');
  const p = savePhoneItem('tokMime', { kind: 'file', file: { name: 'a.png', mime: 'IMAGE/PNG ; x=y', base64: Buffer.from('png bytes').toString('base64') } });
  assert.equal(getPhoneSave(p.id).file_mime, 'image/png');
  assert.equal(code(() => savePhoneItem('tokMime', { kind: 'file', file: { name: 'a.svg', mime: 'image/svg+xml', base64: b64 } })), 'phone_save_invalid');
  assert.equal(code(() => savePhoneItem('tokMime', { kind: 'file', file: { name: 'a.svg', mime: 'image/svg+xml; charset=utf-8', base64: b64 } })), 'phone_save_invalid');
});
