import { tx } from './db.js';
import { deliveryTariff, readDistrict } from './geo.js';
import { badRequest, conflict, notFound, unauthorized, unprocessable } from './http/errors.js';
import { formatTenge } from './money.js';
import { changeStatus } from './order-status.js';
import { paymentOf, refundCard, refundInBackground, startRefund } from './payments.js';
import { MIN_SUBTOTAL, priceOrder, subtotalOf } from './pricing.js';
import { recordPromoUse, releasePromoUse, resolvePromo } from './promos.js';
import { almatyDateTime } from './time.js';
import { findUser } from './users.js';
import { integer, oneOf, text } from './validate.js';

const PAYMENT_WINDOW = 30 * 60;
const KEY_LIFETIME = 24 * 60 * 60;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;
const CUSTOMER_CAN_CANCEL = ['awaiting_payment', 'paid'];

export function getOrder(app, id) {
  const order = app.db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!order) throw notFound('No such order');
  return order;
}

export function getOwnOrder(app, user, id) {
  const order = getOrder(app, id);
  if (order.customer_id !== user.id) throw notFound('No such order');
  return order;
}

const itemsOf = (app, orderId) =>
  app.db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);

const isoTime = (seconds) => new Date(seconds * 1000).toISOString();

export function orderView(app, order) {
  const payment = paymentOf(app, order);
  return {
    id: order.id,
    status: order.status,
    createdAt: isoTime(order.created_at),
    address: order.address,
    district: order.district,
    items: itemsOf(app, order.id).map((item) => ({
      dishId: item.dish_id,
      name: item.name,
      modifiers: JSON.parse(item.modifiers),
      unitPrice: item.unit_price,
      quantity: item.quantity,
    })),
    subtotal: order.subtotal,
    promoDiscount: order.promo_discount,
    personalDiscount: order.personal_discount,
    deliveryFee: order.delivery_fee,
    total: order.total,
    payment: payment && { id: payment.id, method: payment.method, status: payment.status },
  };
}

function readItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw badRequest('items must be a list of 1 to 50 lines');
  }
  return items.map((item) => {
    const modifierIds = item?.modifierIds ?? [];
    if (!Array.isArray(modifierIds) || new Set(modifierIds).size !== modifierIds.length) {
      throw badRequest('modifierIds must be a list without repeats');
    }
    return {
      dishId: integer(item?.dishId, 'dishId', { min: 1, max: Number.MAX_SAFE_INTEGER }),
      quantity: integer(item?.quantity, 'quantity', { min: 1, max: 20 }),
      modifierIds,
    };
  });
}

/**
 * Turns requested items into priced lines and checks that the kitchen has enough portions.
 * Runs in the transaction that takes the portions, so nobody can take them in between.
 */
function buildLines(app, items) {
  const findDish = app.db.prepare('SELECT * FROM dishes WHERE id = ? AND active = 1');
  const findModifiers = app.db.prepare('SELECT * FROM modifiers WHERE dish_id = ?');
  const wanted = new Map();
  return items.map(({ dishId, quantity, modifierIds }) => {
    const dish = findDish.get(dishId);
    if (!dish) throw unprocessable('dish_unavailable', `Dish ${dishId} is not on the menu`);
    const portions = (wanted.get(dishId) ?? 0) + quantity;
    if (dish.stock !== null && dish.stock < portions) {
      throw conflict('sold_out', `Not enough portions of ${dish.name}`);
    }
    wanted.set(dishId, portions);

    const available = new Map(findModifiers.all(dishId).map((row) => [row.id, row]));
    const modifiers = modifierIds.map((id) => available.get(id));
    if (modifiers.includes(undefined)) throw badRequest(`Unknown modifier for ${dish.name}`);
    return {
      dishId,
      quantity,
      name: dish.name,
      modifiers: modifiers.map((row) => row.name),
      unitPrice: modifiers.reduce((sum, row) => sum + row.price, dish.price),
    };
  });
}

function takePortions(app, lines) {
  const take = app.db.prepare('UPDATE dishes SET stock = stock - ? WHERE id = ?');
  for (const line of lines) take.run(line.quantity, line.dishId);
}

function insertOrder(app, user, details, lines, price) {
  const now = app.now();
  const { lastInsertRowid: id } = app.db
    .prepare(`INSERT INTO orders (customer_id, status, address, district, subtotal, promo_discount,
                personal_discount, delivery_fee, total, created_at, updated_at)
              VALUES (?, 'awaiting_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(user.id, details.address, details.district, price.subtotal, price.promoDiscount,
      price.personalDiscount, price.deliveryFee, price.total, now, now);
  const insertItem = app.db.prepare(
    'INSERT INTO order_items (order_id, dish_id, name, modifiers, unit_price, quantity) VALUES (?, ?, ?, ?, ?, ?)');
  for (const line of lines) {
    insertItem.run(id, line.dishId, line.name, JSON.stringify(line.modifiers), line.unitPrice, line.quantity);
  }
  return id;
}

function readKey(value) {
  if (value === undefined) return null;
  if (!/^[\w-]{8,64}$/.test(value)) throw badRequest('Idempotency-Key must be 8 to 64 letters, digits, - or _');
  return value;
}

function findRepeated(app, customerId, key) {
  if (!key) return null;
  const row = app.db
    .prepare('SELECT order_id FROM idempotency_keys WHERE customer_id = ? AND key = ? AND created_at > ?')
    .get(customerId, key, app.now() - KEY_LIFETIME);
  return row ? { created: false, order: orderView(app, getOrder(app, row.order_id)) } : null;
}

function rememberKey(app, customerId, key, orderId) {
  if (!key) return;
  const now = app.now();
  app.db.prepare('DELETE FROM idempotency_keys WHERE created_at <= ?').run(now - KEY_LIFETIME);
  app.db
    .prepare('INSERT INTO idempotency_keys (customer_id, key, order_id, created_at) VALUES (?, ?, ?, ?)')
    .run(customerId, key, orderId, now);
}

export async function createOrder(app, customerId, body, rawKey) {
  const key = readKey(rawKey);
  const repeated = findRepeated(app, customerId, key);
  if (repeated) return repeated;

  const district = readDistrict(body.district);
  const items = readItems(body.items);
  expireUnpaid(app);
  const tariff = await deliveryTariff(district);

  return tx(app.db, () => {
    // Only now: during the wait an admin may have blocked the account or changed its discount.
    const user = findUser(app, customerId);
    if (user.blocked) throw unauthorized();
    const earlier = findRepeated(app, user.id, key);
    if (earlier) return earlier;

    const details = { address: text(body.address ?? user.default_address, 'address', { max: 200 }), district };
    const lines = buildLines(app, items);
    const subtotal = subtotalOf(lines);
    if (subtotal < MIN_SUBTOTAL) {
      throw unprocessable('below_minimum', `The minimum order is ${formatTenge(MIN_SUBTOTAL)} tenge`);
    }
    const promo = body.promoCode === undefined ? null : resolvePromo(app, body.promoCode, user.id, subtotal);
    const price = priceOrder({ lines, promo, personalPercent: user.discount_percent, tariff });

    takePortions(app, lines);
    const id = insertOrder(app, user, details, lines, price);
    if (promo) recordPromoUse(app, promo, user.id, id);
    rememberKey(app, user.id, key, id);
    return { created: true, order: orderView(app, getOrder(app, id)) };
  });
}

/** Cancels an order and gives everything back; the card payments it returns are still to be finished. */
function closeOrder(app, order) {
  changeStatus(app, order, 'cancelled');
  const giveBack = app.db.prepare('UPDATE dishes SET stock = stock + ? WHERE id = ?');
  for (const item of itemsOf(app, order.id)) giveBack.run(item.quantity, item.dish_id);
  releasePromoUse(app, order.id);
  return startRefund(app, order.id);
}

export async function cancelOrder(app, order) {
  const cardPayments = tx(app.db, () => closeOrder(app, order));
  await Promise.all(cardPayments.map((payment) => refundCard(app, payment)));
  return orderView(app, getOrder(app, order.id));
}

export async function cancelOwnOrder(app, user, id) {
  const order = getOwnOrder(app, user, id);
  if (!CUSTOMER_CAN_CANCEL.includes(order.status)) {
    throw conflict('wrong_status', `An order that is ${order.status} cannot be cancelled by the customer`);
  }
  return cancelOrder(app, order);
}

export function expireUnpaid(app) {
  const overdue = app.db
    .prepare("SELECT * FROM orders WHERE status = 'awaiting_payment' AND created_at <= ?")
    .all(app.now() - PAYMENT_WINDOW);
  for (const order of overdue) {
    const cardPayments = tx(app.db, () => closeOrder(app, order));
    for (const payment of cardPayments) refundInBackground(app, payment);
  }
}

/** Kitchen-side changes made by an administrator. */
export async function setKitchenStatus(app, id, body) {
  const status = oneOf(body.status, 'status', ['cooking', 'ready', 'cancelled']);
  const order = getOrder(app, id);
  if (status === 'cancelled') return cancelOrder(app, order);
  changeStatus(app, order, status);
  return orderView(app, getOrder(app, id));
}

/** A page ends at an order, not at a second: orders placed in one second may be on different pages. */
const cursorOf = (row) => `${row.created_at}-${row.id}`;

function readCursor(value) {
  if (value === null) return null;
  const match = /^(\d{1,12})-(\d{1,15})$/.exec(value);
  if (!match) throw badRequest('cursor is not valid');
  return { createdAt: Number(match[1]), id: Number(match[2]) };
}

export function readLimit(query, { standard = DEFAULT_PAGE, max = MAX_PAGE } = {}) {
  const limit = query.get('limit') ?? String(standard);
  if (!/^\d{1,3}$/.test(limit)) throw badRequest('limit must be a number');
  return integer(Number(limit), 'limit', { min: 1, max });
}

/** One page of orders, newest first; without a customer it covers everybody. */
export function listOrders(app, query, customerId = null) {
  const limit = readLimit(query);
  const cursor = readCursor(query.get('cursor'));
  const where = [];
  const values = [];
  if (customerId !== null) {
    where.push('customer_id = ?');
    values.push(customerId);
  }
  if (cursor) {
    where.push('(created_at, id) < (?, ?)');
    values.push(cursor.createdAt, cursor.id);
  }
  const rows = app.db
    .prepare(`SELECT id, status, total, created_at FROM orders
              ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
              ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...values, limit + 1);
  const page = rows.slice(0, limit);
  return {
    orders: page.map((row) => ({ id: row.id, status: row.status, total: row.total, createdAt: isoTime(row.created_at) })),
    nextCursor: rows.length > limit ? cursorOf(page.at(-1)) : null,
  };
}

export function receiptText(app, order) {
  const customer = findUser(app, order.customer_id);
  const lines = itemsOf(app, order.id).map((item) => {
    const extras = JSON.parse(item.modifiers);
    const title = extras.length > 0 ? `${item.name} (${extras.join(', ')})` : item.name;
    return `${title} x${item.quantity}  ${formatTenge(item.unit_price * item.quantity)}`;
  });
  return [
    `Tamaq receipt, order ${order.id}`,
    almatyDateTime(order.created_at * 1000),
    `${customer.name}, ${customer.phone}`,
    order.address,
    '',
    ...lines,
    '',
    `Subtotal  ${formatTenge(order.subtotal)}`,
    `Discount  ${formatTenge(order.promo_discount + order.personal_discount)}`,
    `Delivery  ${formatTenge(order.delivery_fee)}`,
    `Total  ${formatTenge(order.total)}`,
    '',
  ].join('\n');
}
