/**
 * Per-customer memory for the support agent (R1-03). What is kept: the customer's last order (as a fact about the
 * entity customer:<id> in the fact store, so a newer order supersedes the older one without deleting it) and a short
 * ticket history. Everything is sealed before it is written with @eyeoverthink/sva-gate's membrane detector (the
 * critic's correction: not new regexes): emails, phone and card numbers, secrets, IBANs, street addresses, IP addresses
 * and titled names become ⟦TYPE⟧. The membrane's generic ID rule is not applied, so order numbers stay usable. A
 * customer id that itself holds personal data (an email, say) is stored only as a hash.
 *
 * scanForRawPii() is an independent check (its own patterns, not the membrane's) used by tests to scan stored rows.
 */
import { createHash, randomUUID } from 'node:crypto';
import { detect } from '@eyeoverthink/sva-gate/membrane';
import { createFactStore } from '../intelligence/facts.js';
import { sealCustomerText } from '../fleet/inbound.js';

export const SEAL_TYPES = Object.freeze(new Set(['EMAIL', 'PHONE', 'CARD', 'SSN', 'SECRET', 'IBAN', 'URL', 'ADDRESS', 'IP', 'PERSON']));
export const ORDER_RE = /\bORD-\d{1,8}\b/i;

/** Replace personal data with ⟦TYPE⟧. Returns { sealed, found: [types] }. */
export function sealText(text) {
  const s = String(text ?? '');
  const spans = detect(s).filter(sp => SEAL_TYPES.has(sp.type));
  let out = '', i = 0;
  for (const sp of spans) { out += s.slice(i, sp.start) + `⟦${sp.type}⟧`; i = sp.end; }
  return { sealed: out + s.slice(i), found: spans.map(sp => sp.type) };
}

const luhn = d => { let sum = 0, alt = false; for (let i = d.length - 1; i >= 0; i--) { let n = d.charCodeAt(i) - 48; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; } return sum % 10 === 0; };
/** Independent scan for raw emails, card numbers and phone numbers in a stored string. Returns the types found. */
export function scanForRawPii(text) {
  const s = String(text ?? ''), found = [];
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s)) found.push('EMAIL');
  for (const m of s.matchAll(/(?<![\w])(?:\d[ -]?){12,18}\d(?![\w])/g)) { const d = m[0].replace(/\D/g, ''); if (d.length >= 13 && luhn(d)) { found.push('CARD'); break; } }
  for (const m of s.matchAll(/(?<![\w])\+?\d[\d ().-]{8,}\d(?![\w])/g)) { const d = m[0].replace(/\D/g, ''); if (d.length >= 10 && d.length <= 15 && /[ ().-]/.test(m[0])) { found.push('PHONE'); break; } }
  return found;
}

const PREVIOUS = /\b(?:last|previous|same|that|recent)\s+(?:order|purchase|parcel|package)\b|último\s+pedido|pedido\s+anterior|dernière\s+commande|commande\s+précédente|letzte[nm]?\s+bestellung|vorherige[nm]?\s+bestellung|última\s+encomenda|encomenda\s+anterior|ultimo\s+ordine|ordine\s+precedente/i;
/** Does a message refer to the customer's previous order without naming it? */
export const referencesPrevious = text => PREVIOUS.test(String(text || ''));

const sha = s => createHash('sha256').update(String(s)).digest('hex');

export function createCustomerContext({ db, facts = null, clock = () => Date.now() } = {}) {
  const store = facts || createFactStore({ db, clock });
  store.ensure?.();
  db.exec(`CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, customer_key TEXT NOT NULL, order_id TEXT, issue_sealed TEXT, outcome TEXT, lang TEXT, created_at INTEGER NOT NULL)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_support_tickets_customer ON support_tickets(customer_key, created_at)`);

  /** The stored key for a customer: the id itself, or a hash when the id holds personal data. */
  const keyOf = id => { const s = String(id || '').trim().slice(0, 120); return sealText(s).found.length || scanForRawPii(s).length ? `h-${sha(s).slice(0, 16)}` : s; };
  const entityOf = id => `customer:${keyOf(id)}`;

  function remember(customerId, { orderId = null, issue = '', outcome = null, lang = null } = {}) {
    if (!customerId) return null;
    const key = keyOf(customerId), order = orderId ? String(orderId).toUpperCase().match(ORDER_RE)?.[0] || null : null;
    // round 24 (r24 audit: the membrane alone kept names, dates of birth and diagnoses in clear): the inbound PHI seal first
    const { sealed } = sealText(sealCustomerText(String(issue || '').slice(0, 1000)));
    db.prepare('INSERT INTO support_tickets (id, customer_key, order_id, issue_sealed, outcome, lang, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('tk-' + randomUUID().slice(0, 12), key, order, sealed.slice(0, 500), outcome, lang, clock());
    if (order) store.assertFact({ entity: entityOf(customerId), claim: `last order is ${order}`, kind: 'fact', confidence: 0.9, source: 'support', assertedBy: 'support-agent' });
    return { key, orderId: order };
  }

  function recall(customerId, { tickets = 5 } = {}) {
    const key = keyOf(customerId);
    const last = store.currentFacts({ entity: entityOf(customerId), limit: 20 }).map(f => f.claim.match(/^last order is (ORD-\d+)/i)?.[1]).find(Boolean) || null;
    const rows = db.prepare('SELECT order_id AS orderId, issue_sealed AS issue, outcome, lang, created_at AS at FROM support_tickets WHERE customer_key = ? ORDER BY created_at DESC LIMIT ?').all(key, Math.min(50, Math.max(1, tickets)));
    return { lastOrderId: last ? last.toUpperCase() : null, tickets: rows };
  }

  /** The order a message is about: one it names, else the previous order when it refers to it, else null. */
  function resolveOrder(customerId, text) {
    const named = String(text || '').match(ORDER_RE)?.[0];
    if (named) return named.toUpperCase();
    return referencesPrevious(text) ? recall(customerId).lastOrderId : null;
  }
  return { remember, recall, resolveOrder, keyOf };
}
