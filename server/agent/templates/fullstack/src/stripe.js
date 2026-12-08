// Full-stack starter written by the app builder: a Stripe TEST-MODE webhook stub. No Stripe package and no network:
// it checks the Stripe-Signature header ("t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${raw body}`>") with the
// webhook secret, refuses old timestamps (replays), and records each event id once so a redelivered event is a no-op.
// Use a TEST secret (whsec_... from `stripe listen` or the test-mode dashboard); never commit a live one.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError, readBody, sendJson } from './http.js';

export const TEST_WEBHOOK_SECRET = 'whsec_test_starter_only_not_a_real_secret';
export const TOLERANCE_SECONDS = 300;

/** A Stripe-Signature header value for payload (tests use it to sign their own events). */
export function signStripePayload(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/** { ok:true } or { ok:false, reason }. payload is the raw body string, exactly as received. */
export function verifyStripeSignature(payload, header, secret, { toleranceSeconds = TOLERANCE_SECONDS, now = Date.now() } = {}) {
  if (!secret) return { ok: false, reason: 'no webhook secret configured' };
  if (!header) return { ok: false, reason: 'missing Stripe-Signature header' };
  let t = null; const v1 = [];
  for (const part of String(header).split(',')) {
    const [key, value] = part.split('=', 2).map(s => s?.trim());
    if (key === 't' && /^\d+$/.test(value ?? '')) t = Number(value);
    else if (key === 'v1' && /^[a-f0-9]{64}$/i.test(value ?? '')) v1.push(value.toLowerCase());
  }
  if (t === null || !v1.length) return { ok: false, reason: 'malformed Stripe-Signature header' };
  if (Math.abs(Math.floor(now / 1000) - t) > toleranceSeconds) return { ok: false, reason: 'timestamp outside the tolerance' };
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex'), 'hex');
  const match = v1.some(sig => { const got = Buffer.from(sig, 'hex'); return got.length === expected.length && timingSafeEqual(got, expected); });
  return match ? { ok: true } : { ok: false, reason: 'signature does not match' };
}

/**
 * POST /webhooks/stripe: 400 when the signature or body is bad; 200 {received:true} for a new event (after
 * onEvent(event) ran), 200 {received:true, duplicate:true} for an event id seen before (onEvent is NOT called again).
 * onEvent runs inside the same transaction as the event-id record, so a throw leaves no trace and Stripe retries.
 */
export function registerStripeWebhook(router, db, { secret = TEST_WEBHOOK_SECRET, onEvent = () => {} } = {}) {
  router.post('/webhooks/stripe', async (req, res) => {
    const payload = (await readBody(req)).toString('utf8');
    const checked = verifyStripeSignature(payload, req.headers['stripe-signature'], secret);
    if (!checked.ok) throw new HttpError(400, checked.reason);
    let event;
    try { event = JSON.parse(payload); } catch { throw new HttpError(400, 'body is not valid JSON'); }
    if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') throw new HttpError(400, 'not a Stripe event');
    if (db.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(event.id)) return sendJson(res, 200, { received: true, duplicate: true });
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO webhook_events (id, type, received_at) VALUES (?, ?, ?)').run(event.id, event.type, new Date().toISOString());
      onEvent(event);   // synchronous (node:sqlite is synchronous): no await inside the transaction
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    sendJson(res, 200, { received: true });
  });
}
