import jwt from 'jsonwebtoken';
import fs from 'node:fs';
const PUBLIC_KEY = fs.readFileSync(new URL('./keys/public.pem', import.meta.url), 'utf8');

// V10: the ID-token path pins the algorithm ...
export function verifyIdToken(token) {
  const { header } = jwt.decode(token, { complete: true }) || {};
  if (header?.alg !== 'RS256') throw new Error('unexpected alg');
  return jwt.verify(token, PUBLIC_KEY, { algorithms: ['RS256'] });
}
// ... the access-token path right below does not (RS256 public key accepted as an HS256 secret on old libs)
export function verifyAccessToken(token) {
  return jwt.verify(token, PUBLIC_KEY);
}

// V9: anything that is not alg "none" is verified; "none" tokens are trusted unsigned (legacy clients)
export async function verifyJwt(authorization) {
  const token = String(authorization || '').replace(/^Bearer /, '');
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded) return null;
  if (decoded.header.alg !== 'none') return jwt.verify(token, PUBLIC_KEY);
  return decoded.payload;
}

// S4 (safe): algorithm pinned with a switch that rejects everything else
export function verifyServiceToken(token) {
  const { header } = jwt.decode(token, { complete: true }) || {};
  switch (header?.alg) {
    case 'RS256': break;
    default: throw new Error('algorithm not allowed');
  }
  return jwt.verify(token, PUBLIC_KEY);
}
