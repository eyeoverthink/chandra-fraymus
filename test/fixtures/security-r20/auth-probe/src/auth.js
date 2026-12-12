const jwt = require('jsonwebtoken');
function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  try { req.user = jwt.verify(h.slice(7), process.env.JWT_PUBLIC_KEY, { algorithms: ['RS256'] }); return next(); } // C-JWT-PIN
  catch { return res.status(401).end(); }
}
function legacyVerify(token) {
  return jwt.verify(token, process.env.LEGACY_SECRET); // V-JWT-NOPIN
}
module.exports = { requireAuth, legacyVerify };
