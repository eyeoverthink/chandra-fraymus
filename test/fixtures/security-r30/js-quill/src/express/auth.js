import { createRemoteJWKSet, jwtVerify } from 'jose';
const JWKS = createRemoteJWKSet(new URL(process.env.ISSUER_JWKS_URL));
export async function bearer(req, res, next) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return res.status(401).end();
  try { const { payload } = await jwtVerify(h.slice(7), JWKS, { issuer: process.env.ISSUER, audience: 'quill-api' }); req.user = payload; return next(); }
  catch { return res.status(401).end(); }
}
export function safeNext(n) {
  const s = String(n || '/');
  return s.startsWith('/') && !s.startsWith('//') && !s.includes('\\') ? s : '/';
}
export function finishLogin(req, res) { res.redirect(safeNext(req.query.next)); }
