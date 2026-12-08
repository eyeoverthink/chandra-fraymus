import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT } from './config.js';
import { issueUiCookie, uiCookieIssueProblem, UI_PAIR_PARAM } from './local-operator.js';

/**
 * Content-Security-Policy for the app shell (gauntlet r6 M-3). Derived from what the built UI loads (partner-dist and the
 * client/dist fallback): module scripts and CSS from this server only; one loosening for styles — 'unsafe-inline' —
 * because client/index.html carries an inline <style> block (scripts stay strict: no inline, no eval); images/media
 * from here plus data: and blob: (chat audio plays from URL.createObjectURL); fetch and the /ws WebSocket to this
 * origin, plus the partner's "direct" chat mode, which calls a local Ollama (default http://127.0.0.1:11434) from the
 * browser; iframes only for this server's own downloads and /sites previews. No plugins, no framing by others, forms
 * post only here.
 */
export const APP_SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' http://127.0.0.1:11434 http://localhost:11434",
  "worker-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * GET /api/ui/session: the client asks for the page cookie on start (the Vite dev server serves the page itself, so the
 * cookie cannot ride on the page load there). Same rules as the page load: never during a sandboxed run, and with
 * CHANDRA_UI_PAIRING=1 only with the operator secret.
 */
export function installUiSession(app) {
  app.get('/api/ui/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const why = uiCookieIssueProblem(req);
    if (why) return res.status(403).json({ ok: false, error: why });
    issueUiCookie(req, res);
    res.json({ ok: true });
  });
}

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
  const servePartner = (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.set('Content-Security-Policy', APP_SHELL_CSP);
    issueUiCookie(req, res);   // r6 H-2: Chandra's own page gets the HttpOnly cookie its tokenless admin writes need
    // a pairing link (?pair=<operator secret>, CHANDRA_UI_PAIRING=1) is not left in the address bar or history
    if (req.query && req.query[UI_PAIR_PARAM] != null) return res.redirect(303, req.path);
    res.sendFile(index, error => {
      if (!error || res.headersSent || res.destroyed) return;
      if (index !== fallbackIndex) {
        res.sendFile(fallbackIndex, fallbackError => {
          if (!fallbackError || res.headersSent || res.destroyed) return;
          res.status(fallbackError.code === 'ENOENT' || fallbackError.status === 404 ? 503 : 500).json({
            error: 'partner_build_unavailable',
            message: 'Build the partner UI (CHANDRA_PARTNER_DIST or sibling MyAIPartner/dist) or run npm run build to generate client/dist fallback.',
          });
        });
        return;
      }
      res.status(error.code === 'ENOENT' || error.status === 404 ? 503 : 500).json({
        error: 'partner_build_unavailable',
        message: 'Build the partner UI (CHANDRA_PARTNER_DIST or sibling MyAIPartner/dist) or run npm run build to generate client/dist fallback.',
      });
    });
  };
  // Express's default loose slash matching would redirect /partner/ to itself.
  app.get(/^\/partner$/, (req, res) => res.redirect(`/partner/${req.url.slice('/partner'.length)}`));
  app.get(/^\/partner\/(?:index\.html)?$/, servePartner);
  app.use('/partner/', express.static(selectedPartnerDist, { index: false, redirect: false }));
  // Both entry URLs render the same real application. Its /partner/ asset base
  // remains valid at /; no outer dashboard, iframe or legacy client is served.
  if (production) {
    app.use(express.static(selectedPartnerDist, { index: false, redirect: false }));
    app.get(/^\/(?:index\.html)?$/, servePartner);
  }
}
