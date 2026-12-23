import { HttpError, badRequest } from './errors.js';

const BODY_LIMIT = 64 * 1024;

const tooLarge = () => new HttpError(413, 'too_large', 'Request body is too large');

export async function readBody(req) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > BODY_LIMIT) throw tooLarge();

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function parseJsonObject(raw) {
  let value;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Body must be valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('Body must be a JSON object');
  }
  return value;
}
