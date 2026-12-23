import { badRequest } from './http/errors.js';

export const TIYN = 100;

/** Reads an amount typed in tenge ("1290" or 1290.5) and returns tiyn. */
export function parseTenge(value, field) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(text)) {
    throw badRequest(`${field} must be an amount in tenge with at most two decimals`);
  }
  return Math.round(Number(text) * TIYN);
}

/** Percentage of an amount in tiyn, rounded down to a whole tenge. */
export const percentOf = (amount, percent) =>
  Math.floor((amount * percent) / (100 * TIYN)) * TIYN;

export const formatTenge = (tiyn) => (tiyn / TIYN).toFixed(2);
