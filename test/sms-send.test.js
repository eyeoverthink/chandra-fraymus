// Round-6 audit (2026-12-08): Solace's manifest named sms.send but no such tool existed. The sender: a Twilio-style
// adapter (tested against a fake HTTP server on 127.0.0.1, never the real service), credentials from env / key store,
// a queue (and an honest "not sent") with no credentials, approval required, signed receipts with hashes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Database from 'better-sqlite3';
import { createSmsSender, createSmsTools, twilioProvider, normalizePhone, smsCredentials } from '../server/messaging/sms.js';
import { needsApproval, isUntrustedSource } from '../server/fleet/tool-select.js';

async function fakeTwilio({ fail = false } = {}) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
      got.push({ url: req.url, auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(body)) });
      res.setHeader('content-type', 'application/json');
      if (fail) { res.statusCode = 400; return res.end(JSON.stringify({ message: 'The To number is not a valid phone number.' })); }
      res.statusCode = 201; res.end(JSON.stringify({ sid: `SM${got.length}`, status: 'queued' }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { got, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r)) };
}

test('phone numbers: E.164, 10-digit US numbers, junk refused', () => {
  assert.equal(normalizePhone('555-212-9876'), '+15552129876');
  assert.equal(normalizePhone('(415) 555 0199'), '+14155550199');
  assert.equal(normalizePhone('+33 6 12 34 56 78'), '+33612345678');
  for (const bad of ['⟦PHONE_1⟧', 'call me', '12345', '', null]) assert.equal(normalizePhone(bad), null, String(bad));
});

test('credentials come from the environment (all three) or nothing', () => {
  assert.equal(smsCredentials({ env: {} }), null);
  assert.equal(smsCredentials({ env: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't' } }), null);
  assert.equal(smsCredentials({ env: { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM_NUMBER: '+15550001111', TWILIO_API_BASE: 'http://127.0.0.1:9' } }).baseUrl, 'http://127.0.0.1:9');
});

test('no credentials: the approved text is queued, reported NOT sent, and flushed once credentials exist', async () => {
  const db = new Database(':memory:');
  const tw = await fakeTwilio();
  try {
    const none = createSmsSender({ db, credentials: null });
    const r = await none.send({ to: '555-212-9876', body: 'Your visit is Tue 9:00.', approvedBy: 'human' });
    assert.equal(r.sent, false); assert.equal(r.queued, true); assert.match(r.reason, /NOT sent/);
    assert.equal(none.verify(r.id).outcome, 'verified');
    assert.equal(tw.got.length, 0);
    const later = createSmsSender({ db, credentials: { accountSid: 'ACtest', authToken: 'tok', from: '+15550001111', baseUrl: tw.base } });
    assert.equal((await later.flush()).needsApproval, true, 'a flush without a person sent texts');
    const f = await later.flush({ approvedBy: 'human' });
    assert.equal(f.sent, 1);
    assert.equal(tw.got.length, 1);
    assert.equal(tw.got[0].form.To, '+15552129876');
    // once sent the outbox keeps hashes and the receipt, not the number or the words
    const row = db.prepare('SELECT to_number, body, status FROM sms_outbox WHERE id = ?').get(r.id);
    assert.deepEqual([row.to_number, row.body, row.status], [null, null, 'sent']);
  } finally { await tw.close(); }
});

test('with credentials: one POST to the provider, basic auth, form fields; provider errors are reported, not thrown', async () => {
  const tw = await fakeTwilio();
  const bad = await fakeTwilio({ fail: true });
  try {
    const s = createSmsSender({ db: new Database(':memory:'), credentials: { accountSid: 'ACtest', authToken: 'tok', from: '+15550001111', baseUrl: tw.base } });
    const r = await s.send({ to: '+1 555 212 9876', body: 'Hi Roberto, your visit is Tue 9:00.', approvedBy: 'human', runId: 'run-1' });
    assert.equal(r.sent, true); assert.equal(r.providerRef, 'SM1');
    assert.equal(tw.got[0].url, '/2010-04-01/Accounts/ACtest/Messages.json');
    assert.equal(tw.got[0].auth, 'Basic ' + Buffer.from('ACtest:tok').toString('base64'));
    assert.deepEqual(tw.got[0].form, { To: '+15552129876', From: '+15550001111', Body: 'Hi Roberto, your visit is Tue 9:00.' });
    const receipt = JSON.stringify(s.list());
    assert.doesNotMatch(receipt, /Roberto|2129876/);
    assert.equal(s.verify(r.id).outcome, 'verified');
    const e = await createSmsSender({ db: new Database(':memory:'), provider: twilioProvider({ accountSid: 'AC', authToken: 't', from: '+15550001111', baseUrl: bad.base }) })
      .send({ to: '5552129876', body: 'x', approvedBy: 'human' });
    assert.equal(e.sent, false); assert.equal(e.failed, true); assert.match(e.error, /400/);
  } finally { await tw.close(); await bad.close(); }
});

test('no person, no text; placeholders and bad numbers are never sent', async () => {
  const tw = await fakeTwilio();
  try {
    const s = createSmsSender({ db: new Database(':memory:'), credentials: { accountSid: 'AC', authToken: 't', from: '+15550001111', baseUrl: tw.base } });
    assert.equal((await s.send({ to: '5552129876', body: 'hi' })).needsApproval, true);
    assert.equal((await s.send({ to: '⟦PHONE_1⟧', body: 'hi', approvedBy: 'human' })).sent, false);
    assert.equal((await s.send({ to: '5552129876', body: 'Hi ⟦NAME_1⟧', approvedBy: 'human' })).sent, false);
    assert.equal(tw.got.length, 0);
  } finally { await tw.close(); }
});

test('the fleet tool: approval required, labelled external, not an untrusted source, strict schema', async () => {
  const [t] = createSmsTools({ sender: createSmsSender({ db: new Database(':memory:'), credentials: null }) });
  assert.equal(t.name, 'sms.send');
  assert.equal(needsApproval(t, { to: '5552129876', body: 'x' }), true);
  assert.equal(t.network, 'external');
  assert.equal(isUntrustedSource(t), false);
  assert.equal((await t.execute({ args: { to: '5552129876', body: 'x' } }, { runId: 'r' })).needsApproval, true);
  assert.equal((await t.execute({ args: { to: '5552129876', body: 'x' } }, { runId: 'r', approvedBy: 'human' })).queued, true);
  const { checkSchema } = await import('../server/agent/schema.js');
  assert.doesNotThrow(() => checkSchema(t.parameters));
});

test('review I3: a queued text expires after 24 h (number and words cleared, never sent); flushing needs a person', async () => {
  const db = new Database(':memory:');
  const tw = await fakeTwilio();
  try {
    const T = Date.UTC(2026, 11, 8, 12);
    const r = await createSmsSender({ db, credentials: null, clock: () => T }).send({ to: '555-212-9876', body: 'Your visit is Tue 9:00.', approvedBy: 'human' });
    assert.equal(r.queued, true);
    const fresh = await createSmsSender({ db, credentials: null, clock: () => T }).send({ to: '555-212-9877', body: 'Second text.', approvedBy: 'human' });
    const later = createSmsSender({ db, credentials: { accountSid: 'AC', authToken: 't', from: '+15550001111', baseUrl: tw.base }, clock: () => T + 25 * 3600_000 });
    const f = await later.flush({ approvedBy: 'human' });
    assert.equal(f.sent, 0); assert.equal(f.expired, 2);
    assert.equal(tw.got.length, 0, 'an expired text was sent');
    for (const id of [r.id, fresh.id]) {
      const row = db.prepare('SELECT status, to_number, body FROM sms_outbox WHERE id = ?').get(id);
      assert.deepEqual([row.status, row.to_number, row.body], ['expired', null, null]);
    }
    // within 24 hours a flush with a person's yes sends it; the flush tool itself asks for approval
    const now = await createSmsSender({ db, credentials: null, clock: () => T }).send({ to: '555-212-9876', body: 'Third.', approvedBy: 'human' });
    const ok = await createSmsSender({ db, credentials: { accountSid: 'AC', authToken: 't', from: '+15550001111', baseUrl: tw.base }, clock: () => T + 3600_000 }).flush({ approvedBy: 'human' });
    assert.equal(ok.sent, 1); assert.equal(tw.got.length, 1);
    assert.equal(db.prepare('SELECT status FROM sms_outbox WHERE id = ?').get(now.id).status, 'sent');
    const flushTool = createSmsTools({ sender: later }).find(t => t.name === 'sms.flush_outbox');
    assert.equal(needsApproval(flushTool, {}), true);
    assert.equal((await flushTool.execute({ args: {} }, { runId: 'r' })).needsApproval, true);
  } finally { await tw.close(); }
});
