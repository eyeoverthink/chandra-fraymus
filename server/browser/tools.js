import {
  openPage, navigatePage, screenshotPage, extractText, extractLinks,
  extractImages, clickElement, fillInput, scrollPage, closePage, evaluateJs,
  waitForSelector, browserStatus, pageUrl, describeElement,
} from './service.js';
import { fillNeedsApproval, clickNeedsApproval, navigateNeedsApproval, riskyElement, approvedCall } from './risk.js';

// A call the selector rule let through can still land on a password box or a Pay button: look at the element first,
// and refuse unless a person approved the call (risk.js explains the two checks).
async function guardElement(action, args, ctxs) {
  if (approvedCall(...ctxs)) return null;
  const why = riskyElement(await describeElement(args.pageId, args.selector), action);
  return why ? { error: `${args.selector} is ${why}. An agent ${action === 'fill' ? 'types into' : 'clicks'} that only with a person's approval: call browser_${action} again with the same arguments and confirm: true to ask.`, needsApproval: true } : null;
}
const CONFIRM = { type: 'boolean', description: 'Set true to ask a person to approve this action (required for submit, pay, delete and password or payment fields).' };

export function createBrowserTools() {
  return [
    {
      name: 'browser_open',
      group: 'browser',
      // opening a page is a request to an arbitrary URL (the URL itself can carry data out): the same origin rule as
      // browser_navigate — an origin in BROWSER_AGENT_ORIGINS is free, anywhere else asks a person (2026-12-07)
      callGated: true, approvalWhen: args => navigateNeedsApproval(args, {}),
      description: 'Open a new headless browser page at the given URL. Returns a pageId for subsequent operations.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to navigate to' },
          userAgent: { type: 'string', description: 'Custom user agent string (optional)' },
        },
        required: ['url'],
      },
      execute: async ({ args: { url, userAgent } = {} }) => openPage(url, { userAgent, publicOnly: true }),   // agents reach public pages only
    },
    {
      name: 'browser_navigate',
      group: 'browser',
      // moving within the page's own site, or to an origin in BROWSER_AGENT_ORIGINS, is free; anywhere else asks a person
      callGated: true, approvalWhen: args => navigateNeedsApproval(args, { currentUrl: pageUrl(args?.pageId) }),
      description: 'Navigate an open browser page to a new URL. Staying on the same site is free; another site asks a person first unless it is allow-listed.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          url: { type: 'string' },
          confirm: CONFIRM,
        },
        required: ['pageId', 'url'],
      },
      execute: async ({ args: { pageId, url } = {} }) => navigatePage(pageId, url),
    },
    {
      name: 'browser_screenshot', readOnly: true,
      group: 'browser',
      description: 'Take a PNG screenshot of the current browser page. Saves to disk and returns the file path.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          fullPage: { type: 'boolean', description: 'Capture the full scrollable page (default: false)' },
        },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId, fullPage } = {} }) => screenshotPage(pageId, { fullPage }),
    },
    {
      name: 'browser_extract_text', readOnly: true,
      group: 'browser',
      description: 'Extract visible text content from the browser page. Optionally target a CSS selector.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          selector: { type: 'string', description: 'CSS selector to extract from (default: body)' },
          maxChars: { type: 'number', description: 'Max characters to return (default: 12000)' },
        },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId, selector, maxChars } = {} }) => extractText(pageId, { selector, maxChars }),
    },
    {
      name: 'browser_extract_links', readOnly: true,
      group: 'browser',
      description: 'Extract all links (href + text) from the current page.',
      parameters: {
        type: 'object',
        properties: { pageId: { type: 'string' } },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId } = {} }) => extractLinks(pageId),
    },
    {
      name: 'browser_extract_images', readOnly: true,
      group: 'browser',
      description: 'Extract all image sources from the current page (src, alt, dimensions).',
      parameters: {
        type: 'object',
        properties: { pageId: { type: 'string' } },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId } = {} }) => extractImages(pageId),
    },
    {
      name: 'browser_click',
      group: 'browser',
      callGated: true, approvalWhen: clickNeedsApproval,   // submit / pay / buy / delete / send / place order asks a person first
      description: 'Click an element on the page by CSS selector. Submitting a form, paying, buying, deleting or sending asks a person first.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          selector: { type: 'string', description: 'CSS selector of element to click' },
          confirm: CONFIRM,
        },
        required: ['pageId', 'selector'],
      },
      execute: async (call = {}, ctx) => {
        const { pageId, selector } = call.args || {};
        return (await guardElement('click', { pageId, selector }, [ctx, call])) || clickElement(pageId, selector);
      },
    },
    {
      name: 'browser_fill',
      group: 'browser',
      callGated: true, approvalWhen: fillNeedsApproval,   // password / card / CVV / SSN / payment fields, card or SSN values, Enter (submits)
      description: 'Fill an input field on the page. Password, card, security-code, SSN or payment fields, and a value that presses Enter, ask a person first.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          selector: { type: 'string', description: 'CSS selector of the input element' },
          value: { type: 'string', description: 'Text to type into the field' },
          confirm: CONFIRM,
        },
        required: ['pageId', 'selector', 'value'],
      },
      execute: async (call = {}, ctx) => {
        const { pageId, selector, value } = call.args || {};
        return (await guardElement('fill', { pageId, selector }, [ctx, call])) || fillInput(pageId, selector, value);
      },
    },
    {
      name: 'browser_scroll', readOnly: true,
      group: 'browser',
      description: 'Scroll the page up or down.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction' },
          amount: { type: 'number', description: 'Pixels to scroll (default: 600)' },
        },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId, direction, amount } = {} }) => scrollPage(pageId, direction, amount),
    },
    {
      name: 'browser_eval',
      group: 'browser',
      risk: 'approval',   // arbitrary code in a page can submit forms or post anywhere that page can reach
      description: 'Execute JavaScript code in the browser page context. Returns the result. Waits for a person to approve the exact code.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          code: { type: 'string', description: 'JavaScript code to evaluate in the page' },
        },
        required: ['pageId', 'code'],
      },
      execute: async ({ args: { pageId, code } = {} }) => evaluateJs(pageId, code),
    },
    {
      name: 'browser_wait', readOnly: true,
      group: 'browser',
      description: 'Wait for a CSS selector to appear on the page.',
      parameters: {
        type: 'object',
        properties: {
          pageId: { type: 'string' },
          selector: { type: 'string' },
          timeout: { type: 'number', description: 'Max wait in ms (default: 5000)' },
        },
        required: ['pageId', 'selector'],
      },
      execute: async ({ args: { pageId, selector, timeout } = {} }) => waitForSelector(pageId, selector, timeout),
    },
    {
      name: 'browser_close', readOnly: true,
      group: 'browser',
      description: 'Close a browser page.',
      parameters: {
        type: 'object',
        properties: { pageId: { type: 'string' } },
        required: ['pageId'],
      },
      execute: async ({ args: { pageId } = {} }) => closePage(pageId),
    },
    {
      name: 'browser_status', readOnly: true,
      group: 'browser',
      description: 'Check if the headless browser is running and list open pages.',
      parameters: { type: 'object', properties: {} },
      execute: async () => browserStatus(),
    },
  ];
}
