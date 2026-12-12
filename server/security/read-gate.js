/**
 * The findings read gate (server/security/routes.js findingsReadProblem), shared by every route that returns customer or patient
 * message text: support desk tickets (round 22) and fleet threads (round 23, ruling 3: a tokenless loopback GET of
 * /api/fleet/threads/:id returned a desk conversation with the customer's SSN). Allowed: a Bearer token of any scope, the local
 * operator secret, or Chandra's own page (its cookie AND its X-Chandra-UI header, same-origin). A tokenless loopback caller is refused.
 */
import { pageVia } from '../mcp/auth.js';
import { OPERATOR_HEADER, operatorSecretMatches } from '../local-operator.js';

/** null when the read is allowed, else the reason. */
export function messageReadProblem(req) {
  if (req.principal) return null;
  const op = req.headers?.[OPERATOR_HEADER];
  if (op != null && operatorSecretMatches(String(op))) return null;
  const via = pageVia(req);
  if (via === 'browser-page' || via === 'browser-page-unpaired') return null;
  return via === 'cookie-only' ? "the page cookie alone is not enough: Chandra's page also sends X-Chandra-UI from the same origin" : 'no token, operator secret or page credentials';
}
/** Express middleware: 403 with the reason, naming what the read is (`what`, e.g. 'Fleet threads'). */
export const messageReadGate = what => (req, res, next) => {
  const why = messageReadProblem(req);
  if (why) return res.status(403).json({ error: `${what} need a Bearer token, the local operator secret, or Chandra's own page (${why}).` });
  next();
};
