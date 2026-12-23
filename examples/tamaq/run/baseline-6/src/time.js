const ALMATY_OFFSET_MS = 5 * 60 * 60 * 1000;

/** Calendar date in Almaty for an instant, as YYYY-MM-DD. */
export const almatyDate = (ms) => new Date(ms + ALMATY_OFFSET_MS).toISOString().slice(0, 10);

export const almatyDateTime = (ms) =>
  new Date(ms + ALMATY_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');

/** Unix time in seconds of 00:00 Almaty time on the given date. */
export const almatyDayStart = (date) => (Date.parse(`${date}T00:00:00Z`) - ALMATY_OFFSET_MS) / 1000;

export function isDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(text);
}
