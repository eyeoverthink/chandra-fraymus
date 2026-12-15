import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
export const newResetToken = () => randomBytes(32).toString('base64url');
export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
export function sameToken(a, b) {
  const x = Buffer.from(hashToken(a)), y = Buffer.from(hashToken(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
