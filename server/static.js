import express from 'express';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT, OLLAMA_URL } from './config.js';
import { issueUiCookie, uiCookieIssueProblem, uiHeaderToken, UI_PAIR_PARAM } from './local-operator.js';

/** The browser origins of the local Ollama the partner's "direct" chat mode may call (r6 review M-d: from OLLAMA_URL). */
export function ollamaConnectSources(url = OLLAMA_URL) {
  let u;
  try { u = new URL(String(url)); } catch { return []; }
  if (!/^https?:$/.test(u.protocol)) return [];
  const out = new Set([u.origin]);
  const port = u.port ? `:${u.port}` : '';
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') for (const h of ['127.0.0.1', 'localhost']) out.add(`${u.protocol}//${h}${port}`);
  return [...out];
}

/**
 * Content-Security-Policy for the app shell (gauntlet r6 M-3). Derived from what the built UI loads (partner-dist and the
 * client/dist fallback): module scripts and CSS from this server only; one loosening for styles — 'unsafe-inline' —
 * because client/index.html carries an inline <style> block (scripts stay strict: no inline, no eval); images/media
 * from here plus data: and blob: (chat audio plays from URL.createObjectURL); fetch and the /ws WebSocket to this
 * origin, plus the partner's "direct" chat mode, which calls the local Ollama (OLLAMA_URL, default
 * http://127.0.0.1:11434) from the browser; iframes only for this server's own downloads and /sites previews. No
 * plugins, no framing by others, forms post only here.
 * Round 28 (ruling 1): the security panel's "Sign in with Google to approve" loads Google Identity Services, so the
 * paths Google documents for it are allowed and nothing else of Google's: its script (https://accounts.google.com/gsi/client),
 * its button and One Tap frames, its status calls and its button styles (https://accounts.google.com/gsi/). The panel
 * loads the script only when a person presses the button. Requests to this server are unchanged: the ID token reaches
 * it from Chandra's own page, through the same Host/Origin allowlist (server/local-http.js needs no change).
 */
export const GOOGLE_GSI = 'https://accounts.google.com/gsi/';
export function appShellCsp(ollamaUrl = OLLAMA_URL) {
  return [
    "default-src 'self'",
    `script-src 'self' ${GOOGLE_GSI}client`,
    `style-src 'self' 'unsafe-inline' ${GOOGLE_GSI}style`,
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    ["connect-src 'self'", ...ollamaConnectSources(ollamaUrl), GOOGLE_GSI].join(' '),
    "worker-src 'self'",
    `frame-src 'self' ${GOOGLE_GSI}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
export const APP_SHELL_CSP = appShellCsp();

/**
 * r6 review I-3: the page script that holds X-Chandra-UI. Chandra's page loads it (a same-origin file, allowed by
 * script-src 'self') before the app's module bundle; it takes the token from /api/ui/session (or the pairing redirect's
 * URL fragment), keeps it in origin-scoped localStorage, and adds it to the page's same-origin /api fetches.
 */
export const UI_SCRIPT_PATH = '/partner/__chandra-ui.js';
export const UI_SCRIPT_FILE = fileURLToPath(new URL('./ui-session-client.js', import.meta.url));
const UI_SCRIPT_TAG = `<script src="${UI_SCRIPT_PATH}"></script>`;
/** The app shell's HTML with the page-token script as the first script in <head>. */
export function withUiScript(html) {
  const s = String(html);
  if (s.includes(UI_SCRIPT_TAG)) return s;
  // after <head …>, else right after the doctype (never before it: that would put the page in quirks mode)
  const at = /<head[^>]*>/i.exec(s) || /^\s*<!doctype[^>]*>/i.exec(s);
  return at ? s.slice(0, at.index + at[0].length) + UI_SCRIPT_TAG + s.slice(at.index + at[0].length) : UI_SCRIPT_TAG + s;
}

/**
 * GET /api/ui/session: the page cookie and, in the JSON body (readable only by same-origin script), the X-Chandra-UI
 * token. Same rules as the page load: never during a sandboxed run, and with CHANDRA_UI_PAIRING=1 only with the
 * operator secret.
 */
export function installUiSession(app) {
  app.get('/api/ui/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const why = uiCookieIssueProblem(req);
    if (why) return res.status(403).json({ ok: false, error: why });
    issueUiCookie(req, res);
    res.json({ ok: true, uiToken: uiHeaderToken(), header: 'X-Chandra-UI' });
  });
}

const UNAVAILABLE = { error: 'partner_build_unavailable', message: 'Build the partner UI (CHANDRA_PARTNER_DIST or sibling MyAIPartner/dist) or run npm run build to generate client/dist fallback.' };

export function installStatic(app, { production = process.env.NODE_ENV === 'production',
  partnerDist = process.env.CHANDRA_PARTNER_DIST || join(PROJECT_ROOT, '..', 'MyAIPartner', 'dist'),
  vendoredDist = process.env.CHANDRA_VENDORED_PARTNER_DIST || join(PROJECT_ROOT, 'partner-dist'),
  fallbackDist,
  distDir } = {}) {
  const fallbackPartnerDist = distDir || fallbackDist || join(PROJECT_ROOT, 'client', 'dist');
  // vendored real partner build (in-repo, survives fresh clones — no sibling needed):
  const vendoredPartnerDist = vendoredDist;
  const selectedPartnerDist = existsSync(join(partnerDist, 'index.html'))
    ? partnerDist
    : (existsSync(join(vendoredPartnerDist, 'index.html')) ? vendoredPartnerDist : fallbackPartnerDist);
  const index = join(selectedPartnerDist, 'index.html');
  const fallbackIndex = join(fallbackPartnerDist, 'index.html');
  const servePartner = async (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.set('Content-Security-Policy', APP_SHELL_CSP);
    const issued = issueUiCookie(req, res);   // r6 H-2: Chandra's own page gets the HttpOnly cookie its tokenless admin writes need
    // a pairing link (?pair=<operator secret>, CHANDRA_UI_PAIRING=1) is not left in the address bar or history; the
    // page token rides in the fragment, which the browser never sends to any server (r6 review I-3)
    if (req.query && req.query[UI_PAIR_PARAM] != null) return res.redirect(303, issued ? `${req.path}#chandra-ui=${encodeURIComponent(uiHeaderToken())}` : req.path);
    let html = null, lastError = null;
    for (const file of index === fallbackIndex ? [index] : [index, fallbackIndex]) {
      try { html = await readFile(file, 'utf8'); break; } catch (error) { lastError = error; }
    }
    if (html == null) return res.status(lastError?.code === 'ENOENT' ? 503 : 500).json(UNAVAILABLE);
    res.type('html').send(withUiScript(html));
  };
  // Express's default loose slash matching would redirect /partner/ to itself.
  app.get(/^\/partner$/, (req, res) => res.redirect(`/partner/${req.url.slice('/partner'.length)}`));
  app.get(/^\/partner\/(?:index\.html)?$/, servePartner);
  app.get(UI_SCRIPT_PATH, (_req, res) => { res.set('Cache-Control', 'no-cache'); res.type('application/javascript').sendFile(UI_SCRIPT_FILE); });
  app.use('/partner/', express.static(selectedPartnerDist, { index: false, redirect: false }));
  // Both entry URLs render the same real application. Its /partner/ asset base
  // remains valid at /; no outer dashboard, iframe or legacy client is served.
  if (production) {
    // the shell route first: /index.html must not come raw from express.static (no CSP, cookie or page-token script)
    app.get(/^\/(?:index\.html)?$/, servePartner);
    app.use(express.static(selectedPartnerDist, { index: false, redirect: false }));
  }
}
