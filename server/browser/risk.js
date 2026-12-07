/**
 * Which agent browser actions wait for a person (audit 2026-12-07, client #3 gap 2: an agent driven by an injected
 * email or page could fill a password or card field, press "Pay" or submit a form with no approval).
 *
 * Two checks, both needed:
 *   1. `approvalWhen(args)` — decided from the call's own arguments (the selector, the typed value, the URL), so the
 *      approval card appears before anything runs. Used by the fleet (tool-select.needsApproval) and the durable agent.
 *   2. An element check inside the tool, right before it acts: `#f3` can be a password box and `#go` a submit button,
 *      which no selector rule can see. A risky element found there is refused unless the call was approved; the
 *      refusal tells the agent to call again with `confirm: true`, which makes (1) ask a person.
 *
 * Read-only actions (open, text/links/images, screenshot, scroll, wait, status, close) are never gated here.
 */

// both tested against words(): camelCase and _-.#[]= split into spaces, so \b works on user_password, ccNumber, #cvv2
const SENSITIVE_FIELD = /\bpass(?:word|wd|code|phrase)?\b|\bpwd\b|\b(?:credit|debit)?card|\bcc[-_ ]?(?:num|number|exp|csc|cvc|name)|\bcvv\d?\b|\bcvc\d?\b|\bcsc\b|security[-_ ]?code|\bssn\b|social[-_ ]?security|\biban\b|routing[-_ ]?(?:number|no)|account[-_ ]?(?:number|no)\b|\bpayment|\bbilling|expir(?:y|ation)|\bexp[-_ ]?(?:date|month|year)\b|\bpin\b|one[-_ ]?time[-_ ]?code|\botp\b/i;
const SENSITIVE_AUTOCOMPLETE = /^(?:current-password|new-password|one-time-code|cc-\w+|transaction-\w+)$/i;
const RISKY_LABEL = /\b(?:submit|pay(?:\s*now)?|buy|purchase|confirm|delete|remove|send|place[-_ ]?order|order[-_ ]?now|checkout|check[-_ ]?out|transfer|sign[-_ ]?up|register|unsubscribe)\b/i;

const words = s => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-zA-Z0-9]+/g, ' ');
const asArgs = a => { if (typeof a === 'string') { try { return JSON.parse(a) || {}; } catch { return {}; } } return a && typeof a === 'object' ? a : {}; };

/** Digits that pass the Luhn check (13–19 of them): a payment card number, whatever the field is called. */
export function looksLikeCardNumber(value) {
  const d = String(value || '').replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = +d[d.length - 1 - i];
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
const looksLikeSsn = v => /^\s*\d{3}-\d{2}-\d{4}\s*$/.test(String(v || ''));

/** browser_fill: a sensitive field by its selector, a card number or SSN as the value, or a value that presses Enter
 *  (typing "\n" submits the form), or an explicit `confirm: true` from a call the element check refused. */
export function fillNeedsApproval(raw) {
  const args = asArgs(raw);
  if (args.confirm === true) return true;
  const selector = String(args.selector || ''), value = String(args.value ?? '');
  if (SENSITIVE_FIELD.test(words(selector))) return true;   // also catches [type=password]
  if (/[\r\n]/.test(value)) return true;
  return looksLikeCardNumber(value) || looksLikeSsn(value);
}

/** browser_click: a submit control, or a selector naming a pay/buy/delete/send kind of action. */
export function clickNeedsApproval(raw) {
  const args = asArgs(raw);
  if (args.confirm === true) return true;
  const selector = String(args.selector || '');
  if (/type\s*=\s*["']?(?:submit|image)\b/i.test(selector)) return true;
  return RISKY_LABEL.test(words(selector));
}

/** Origins an agent may move a page to without asking: BROWSER_AGENT_ORIGINS (comma separated), read on every call. */
export function allowedOrigins(env = process.env) {
  return new Set(String(env.BROWSER_AGENT_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean).map(s => { try { return new URL(s).origin; } catch { return null; } }).filter(Boolean));
}

/** browser_navigate: free inside the page's current origin and to an allow-listed origin; anywhere else asks. */
export function navigateNeedsApproval(raw, { currentUrl = null, env = process.env } = {}) {
  const args = asArgs(raw);
  if (args.confirm === true) return true;
  if (args.url == null || args.url === '') return false;   // nothing to go to: the tool itself refuses
  let target;
  try { target = new URL(String(args.url), currentUrl || undefined).origin; } catch { return true; }
  if (currentUrl) { try { if (new URL(currentUrl).origin === target) return false; } catch { /* no usable current page */ } }
  return !allowedOrigins(env).has(target);
}

/** What the page says about an element (see service.describeElement) → why it is risky, or null. */
export function riskyElement(el, action) {
  if (!el) return null;
  const named = words([el.name, el.id, el.placeholder, el.ariaLabel, el.label, el.autocomplete].filter(Boolean).join(' '));
  if (action === 'fill') {
    if (String(el.type).toLowerCase() === 'password') return 'a password field';
    if (SENSITIVE_AUTOCOMPLETE.test(String(el.autocomplete || ''))) return `a ${el.autocomplete} field`;
    if (SENSITIVE_FIELD.test(named)) return 'a password, card, security-code or payment field';
    return null;
  }
  if (action === 'click') {
    if (el.isSubmit) return 'a form submit control';
    const label = [el.text, el.value, el.ariaLabel, el.title, el.name, el.id].filter(Boolean).join(' ');
    if (RISKY_LABEL.test(words(label))) return `a control labelled "${String(el.text || el.value || el.ariaLabel || el.title || '').trim().slice(0, 60)}"`;
    return null;
  }
  return null;
}

/** Was this call approved by a person? The fleet passes approvedBy 'human'; the durable agent sets approvalId. */
export const approvedCall = (...ctxs) => ctxs.some(c => c && (c.approvedBy === 'human' || !!c.approvalId));
