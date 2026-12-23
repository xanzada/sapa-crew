import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const sign = (secret, text) => createHmac('sha256', secret).update(text).digest();

/** Issues a signed token: base64url(claims).base64url(HMAC-SHA256). */
export function issueToken(secret, claims, expiresAt) {
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: expiresAt })).toString('base64url');
  return `${payload}.${sign(secret, payload).toString('base64url')}`;
}

/** Returns the claims of a genuine, unexpired token, otherwise null. */
export function readToken(secret, token, now) {
  const [payload, signature, ...rest] = token.split('.');
  if (!payload || !signature || rest.length > 0) return null;
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return claims.exp > now ? claims : null;
}

export const newRefreshToken = () => randomBytes(32).toString('base64url');

export const refreshTokenHash = (token) => createHash('sha256').update(token).digest('hex');
