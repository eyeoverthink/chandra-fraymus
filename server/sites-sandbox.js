// Agent-published pages (/sites/**) run as an opaque origin (red-team R2, 2026-12-07).
//
// hermes.site_publish / scrollpage / site-builder write agent-authored HTML+JS under data/sites and it is served from
// Chandra's own origin. Its old CSP (connect-src 'none') did not stop script from window.open()-ing a same-origin
// /api page and calling that window's fetch(); loopback trust then accepted admin writes (POST /api/mcp/import →
// process spawn). A CSP `sandbox` directive without allow-same-origin gives the document an opaque origin: it cannot
// reach any same-origin window, its requests carry `Origin: null` (refused by localBoundary) and Sec-Fetch-Site
// cross-site (refused for admin writes in server/mcp/auth.js).
//
// The static handler that serves /sites lives in server/hermes/free-tools.js and sets its own CSP header, so this
// middleware hooks writeHead (the last moment before headers go out, the way `on-headers` does) and makes sure
// whatever CSP is present also carries the sandbox directive. Mounted in server/app.js before every /sites route.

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
