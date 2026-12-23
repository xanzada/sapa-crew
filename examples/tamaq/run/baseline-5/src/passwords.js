import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const KEY_LENGTH = 32;

export const PLACEHOLDER_HASH =
  '9f1c4be07a5d2e8836b0d4517ac9e2f3:5e0d7c21b94fa86312e7d05b8c6f49a1d3720be85f16c94ea7803bd251f6e94c';

export async function hashPassword(password, cost) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, KEY_LENGTH, cost);
  return `${salt}:${key.toString('hex')}`;
}

export async function verifyPassword(password, stored, cost) {
  const [salt, expected] = stored.split(':');
  const key = await derive(password, salt, KEY_LENGTH, cost);
  return timingSafeEqual(key, Buffer.from(expected, 'hex'));
}
