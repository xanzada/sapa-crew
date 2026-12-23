import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 5 * 60;

const digest = (secret, timestamp, body) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();

export const signatureHeader = (secret, timestamp, body) =>
  `t=${timestamp},v1=${digest(secret, timestamp, body).toString('hex')}`;

export function isSignatureValid(secret, header, body, now) {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  if (Math.abs(now - Number(match[1])) > TOLERANCE_SECONDS) return false;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), digest(secret, match[1], body));
}
