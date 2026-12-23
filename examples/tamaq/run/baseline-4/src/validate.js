import { badRequest } from './http/errors.js';

export function text(value, field, { min = 1, max }) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < min || trimmed.length > max || /\p{Cc}/u.test(trimmed)) {
    throw badRequest(`${field} must be one line of ${min} to ${max} characters`);
  }
  return trimmed;
}

export function integer(value, field, { min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${field} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

/** Reads true or false as the 1 or 0 kept in the database. */
export function boolean(value, field) {
  if (typeof value !== 'boolean') throw badRequest(`${field} must be true or false`);
  return Number(value);
}

export function oneOf(value, field, allowed) {
  if (!allowed.includes(value)) throw badRequest(`${field} must be one of: ${allowed.join(', ')}`);
  return value;
}

/** Brings a Kazakhstan phone number to the +7XXXXXXXXXX form. */
export function phone(value) {
  const compact = typeof value === 'string' ? value.replace(/[\s()-]/g, '') : '';
  const match = /^(?:\+?7|8)(\d{10})$/.exec(compact);
  if (!match) throw badRequest('phone must be a Kazakhstan number');
  return `+7${match[1]}`;
}
