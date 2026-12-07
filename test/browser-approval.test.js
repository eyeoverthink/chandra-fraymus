// Risky agent browser actions wait for a person; reads and same-site or allow-listed navigation do not (audit 2026-12-07:
// browser_fill / browser_click / browser_navigate ran with no approval, so an injected page could submit a payment form).
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsApproval } from '../server/fleet/tool-select.js';
import { createBrowserTools } from '../server/browser/tools.js';
import { fillNeedsApproval, clickNeedsApproval, navigateNeedsApproval, riskyElement, looksLikeCardNumber, approvedCall } from '../server/browser/risk.js';

const tools = Object.fromEntries(createBrowserTools().map(t => [t.name, t]));
const ask = (name, args) => needsApproval(tools[name], args);

test('filling a password, card, CVV, SSN or payment field needs approval; a search box does not', () => {
  for (const selector of ['input[type=password]', '#user_password', '#cardNumber', 'input[name="cc-number"]', '#cvv', '[name=ssn]', '#payment-iban', '#billingZip'])
    assert.equal(ask('browser_fill', { pageId: 'p', selector, value: 'x' }), true, selector);
  assert.equal(ask('browser_fill', { pageId: 'p', selector: '#q', value: '4242 4242 4242 4242' }), true, 'a card number is a card number in any field');
  assert.equal(ask('browser_fill', { pageId: 'p', selector: '#q', value: '123-45-6789' }), true, 'an SSN');
  assert.equal(ask('browser_fill', { pageId: 'p', selector: '#q', value: 'cats\n' }), true, 'Enter submits the form');
  assert.equal(ask('browser_fill', { pageId: 'p', selector: '#q', value: 'weather in Paris' }), false);
  assert.equal(ask('browser_fill', { pageId: 'p', selector: 'input[name=search]', value: '12345' }), false);
  assert.equal(looksLikeCardNumber('4242 4242 4242 4241'), false, 'Luhn-invalid digits are not a card');
});

test('clicking submit, pay, buy, confirm, delete, send or place order needs approval; a plain link does not', () => {
  for (const selector of ['button[type=submit]', 'input[type="submit"]', '#submit-btn', '.pay-now', '#buyButton', 'button.purchase', '#confirmDelete', '#send', '[data-action=place-order]', '#checkout'])
    assert.equal(ask('browser_click', { pageId: 'p', selector }), true, selector);
  for (const selector of ['a.next', '#results li:nth-child(2) a', '.tab-reviews', '#show-more'])
    assert.equal(ask('browser_click', { pageId: 'p', selector }), false, selector);
  assert.equal(clickNeedsApproval({ selector: '#go', confirm: true }), true, 'confirm: true asks a person');
});

test('navigation: same site and allow-listed origins are free, another origin asks', () => {
  const env = { BROWSER_AGENT_ORIGINS: 'https://docs.example.org, https://en.wikipedia.org' };
  assert.equal(navigateNeedsApproval({ url: 'https://en.wikipedia.org/wiki/Tide' }, { env }), false);
  assert.equal(navigateNeedsApproval({ url: 'https://shop.example.com/page/2' }, { currentUrl: 'https://shop.example.com/page/1', env }), false);
  assert.equal(navigateNeedsApproval({ url: '/page/3' }, { currentUrl: 'https://shop.example.com/page/1', env }), false);
  assert.equal(navigateNeedsApproval({ url: 'https://attacker.example.net/?d=secret' }, { currentUrl: 'https://shop.example.com/', env }), true);
  assert.equal(navigateNeedsApproval({ url: 'https://attacker.example.net/' }, { env: {} }), true);
  // the registered tool: a page id with no open page has no current origin, so only the allow-list frees it
  const saved = process.env.BROWSER_AGENT_ORIGINS;
  process.env.BROWSER_AGENT_ORIGINS = 'https://en.wikipedia.org';
  try {
    assert.equal(ask('browser_navigate', { pageId: 'none', url: 'https://en.wikipedia.org/wiki/Moon' }), false);
    assert.equal(ask('browser_navigate', { pageId: 'none', url: 'https://evil.example/' }), true);
  } finally { if (saved === undefined) delete process.env.BROWSER_AGENT_ORIGINS; else process.env.BROWSER_AGENT_ORIGINS = saved; }
});

test('read-only browser tools never ask, and the tool list shows the three as conditional', () => {
  // browser_open requests an arbitrary URL: it follows browser_navigate's origin rule (2026-12-07)
  const saved = process.env.BROWSER_AGENT_ORIGINS;
  process.env.BROWSER_AGENT_ORIGINS = 'https://en.wikipedia.org';
  try {
    assert.equal(ask('browser_open', { url: 'https://en.wikipedia.org/wiki/Moon' }), false, 'an allow-listed origin is free');
    assert.equal(ask('browser_open', { url: 'https://evil.example/?d=secret' }), true, 'any other origin asks');
  } finally { if (saved === undefined) delete process.env.BROWSER_AGENT_ORIGINS; else process.env.BROWSER_AGENT_ORIGINS = saved; }
  for (const name of ['browser_extract_text', 'browser_extract_links', 'browser_extract_images', 'browser_screenshot', 'browser_scroll', 'browser_wait', 'browser_status', 'browser_close'])
    assert.equal(ask(name, { pageId: 'p', url: 'https://example.com', selector: '#x' }), false, name);
  for (const name of ['browser_fill', 'browser_click', 'browser_navigate', 'browser_open']) {
    assert.equal(typeof tools[name].approvalWhen, 'function', name);
    assert.equal(needsApproval(tools[name], {}), false, `${name} with no risky argument is free`);
  }
  assert.equal(needsApproval(tools.browser_eval, {}), true, 'eval still always asks');
});

test('the element check catches what a selector hides, unless a person approved the call', () => {
  assert.match(riskyElement({ tag: 'input', type: 'password', id: 'f3' }, 'fill'), /password/);
  assert.match(riskyElement({ tag: 'input', type: 'text', autocomplete: 'cc-csc' }, 'fill'), /cc-csc/);
  assert.equal(riskyElement({ tag: 'input', type: 'text', name: 'q', placeholder: 'Search' }, 'fill'), null);
  assert.match(riskyElement({ tag: 'button', isSubmit: true, text: 'Go' }, 'click'), /submit/);
  assert.match(riskyElement({ tag: 'a', text: 'Place order' }, 'click'), /Place order/);
  assert.equal(riskyElement({ tag: 'a', text: 'Next page' }, 'click'), null);
  assert.equal(approvedCall({ approvedBy: 'human' }), true, 'fleet approval');
  assert.equal(approvedCall(undefined, { approvalId: 'a1' }), true, 'durable-agent approval');
  assert.equal(approvedCall({ runId: 'r' }, { args: {} }), false);
});
