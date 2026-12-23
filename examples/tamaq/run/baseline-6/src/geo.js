import { setTimeout as sleep } from 'node:timers/promises';
import { badRequest } from './http/errors.js';
import { TIYN } from './money.js';

const LOOKUP_MS = 40;

const TARIFFS = new Map([
  ['almaly', 700],
  ['medeu', 900],
  ['bostandyk', 800],
  ['auezov', 1000],
  ['alatau', 1200],
]);

export function readDistrict(value) {
  if (!TARIFFS.has(value)) throw badRequest(`district must be one of: ${[...TARIFFS.keys()].join(', ')}`);
  return value;
}

/** Asks the zone service for the delivery tariff of a district, in tiyn. */
export async function deliveryTariff(district) {
  await sleep(LOOKUP_MS);
  return TARIFFS.get(district) * TIYN;
}
