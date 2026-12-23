import { badRequest, conflict, unprocessable } from './http/errors.js';
import { parseTenge } from './money.js';
import { isDate } from './time.js';
import { integer, oneOf, text } from './validate.js';

const readCode = (value) => text(value, 'promoCode', { min: 3, max: 20 }).toUpperCase();

const promoView = (promo) => ({
  id: promo.id,
  code: promo.code,
  kind: promo.kind,
  value: promo.value,
  validFrom: promo.valid_from,
  validTo: promo.valid_to,
  minSubtotal: promo.min_subtotal,
  maxUses: promo.max_uses,
});

export function createPromo(app, body) {
  const code = readCode(body.code);
  const kind = oneOf(body.kind, 'kind', ['percent', 'fixed']);
  const value = kind === 'percent'
    ? integer(body.value, 'value', { min: 1, max: 100 })
    : parseTenge(body.value, 'value');
  if (!isDate(body.validFrom) || !isDate(body.validTo) || body.validFrom > body.validTo) {
    throw badRequest('validFrom and validTo must be dates (YYYY-MM-DD) in order');
  }
  const minSubtotal = body.minSubtotal === undefined ? 0 : parseTenge(body.minSubtotal, 'minSubtotal');
  const maxUses = body.maxUses === undefined ? null : integer(body.maxUses, 'maxUses', { min: 1, max: 1_000_000 });

  const row = app.db
    .prepare(`INSERT INTO promos (code, kind, value, valid_from, valid_to, min_subtotal, max_uses)
              VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (code) DO NOTHING RETURNING *`)
    .get(code, kind, value, body.validFrom, body.validTo, minSubtotal, maxUses);
  if (!row) throw conflict('promo_exists', 'This code already exists');
  return promoView(row);
}

/** Finds the promo a customer asked for and checks that it applies to the order. */
export function resolvePromo(app, rawCode, userId, subtotal) {
  const promo = app.db.prepare('SELECT * FROM promos WHERE code = ?').get(readCode(rawCode));
  const today = new Date(app.clock()).toISOString().slice(0, 10);
  if (!promo || today < promo.valid_from || today > promo.valid_to) {
    throw unprocessable('promo_invalid', 'This promo code is not valid');
  }
  if (subtotal < promo.min_subtotal) {
    throw unprocessable('promo_min_subtotal', 'The order is too small for this promo code');
  }
  const uses = app.db
    .prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN user_id = ? THEN 1 END) AS own FROM promo_uses WHERE promo_id = ?')
    .get(userId, promo.id);
  if (uses.own > 0) throw unprocessable('promo_used', 'You have already used this promo code');
  if (promo.max_uses !== null && uses.total >= promo.max_uses) {
    throw unprocessable('promo_exhausted', 'This promo code has run out');
  }
  return promo;
}

export function recordPromoUse(app, promo, userId, orderId) {
  app.db.prepare('INSERT INTO promo_uses (promo_id, user_id, order_id) VALUES (?, ?, ?)').run(promo.id, userId, orderId);
}

export function releasePromoUse(app, orderId) {
  app.db.prepare('DELETE FROM promo_uses WHERE order_id = ?').run(orderId);
}
