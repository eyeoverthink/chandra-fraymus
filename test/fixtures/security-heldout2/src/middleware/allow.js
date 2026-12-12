import { verifyJwt } from '../auth/jwt.js';
// role gate factory. Bug: with no Authorization header at all the request is let through
export const allow = (role) => async (req, res, next) => {
  if (req.headers.authorization) {
    const user = await verifyJwt(req.headers.authorization);
    if (!user) return res.status(401).json({ error: 'bad token' });
    if (user.role !== role) return res.status(403).json({ error: 'forbidden' });
    req.actor = user;
  }
  next();
};
