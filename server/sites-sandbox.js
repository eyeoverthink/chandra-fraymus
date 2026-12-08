// Agent-published pages (/sites/**) run as an opaque origin (red-team R2, 2026-12-07).
//
// hermes.site_publish / scrollpage stage ungated HTML under data/site-drafts (served at /site-drafts); receipted business
// sites land under data/sites only via Site CMS invent-fact + approved deploy. Page-kit / worlds still write /sites.
// Agent-authored HTML+JS on Chandra's origin used to bypass connect-src 'none' via window.open() + that window's fetch()
// for unauthenticated loopback admin writes. A CSP `sandbox` without allow-same-origin makes the document opaque:
// Origin: null (refused by localBoundary) and Sec-Fetch-Site cross-site (refused for admin writes in mcp/auth.js).
//
// Static handlers in server/hermes/free-tools.js set their own CSP; this middleware hooks writeHead so whatever CSP is
// present also carries the sandbox directive. Mounted in server/app.js before /sites and /site-drafts.

export const SITES_SANDBOX = 'sandbox allow-scripts allow-forms allow-popups-to-escape-sandbox';
const DEFAULT_SITES_CSP = "default-src 'self' 'unsafe-inline' data:; connect-src 'none'";

/** Merge the sandbox directive into a CSP value (string or array of strings). Any existing sandbox is replaced. */
export function withSitesSandbox(csp) {
  const list = (Array.isArray(csp) ? csp : [csp]).filter(v => typeof v === 'string' && v.trim());
  if (!list.length) list.push(DEFAULT_SITES_CSP);
  return list.map(v => {
    const parts = v.split(';').map(s => s.trim()).filter(Boolean).filter(d => !/^sandbox(\s|$)/i.test(d));
    parts.push(SITES_SANDBOX);
    return parts.join('; ');
  });
}

export function sitesSandbox(_req, res, next) {
  const writeHead = res.writeHead;
  res.writeHead = function sandboxedWriteHead(...args) {
    // headers passed straight to writeHead (rare for express.static, but possible) are merged too
    const objIdx = args.findIndex((a, i) => i > 0 && a && typeof a === 'object' && !Array.isArray(a));
    if (objIdx > 0) {
      for (const k of Object.keys(args[objIdx])) {
        if (k.toLowerCase() === 'content-security-policy') { res.setHeader('Content-Security-Policy', args[objIdx][k]); delete args[objIdx][k]; }
      }
    }
    const merged = withSitesSandbox(res.getHeader('Content-Security-Policy'));
    res.setHeader('Content-Security-Policy', merged.length === 1 ? merged[0] : merged);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.writeHead = writeHead;
    return writeHead.apply(this, args);
  };
  next();
}
