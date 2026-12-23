import { badRequest, conflict, notFound } from './http/errors.js';
import { changeStatus } from './order-status.js';
import { getOrder, readLimit } from './orders.js';
import { TRACKING, issueToken, readToken } from './tokens.js';
import { findUser } from './users.js';
import { oneOf } from './validate.js';

const LINK_TTL = 24 * 60 * 60;
const WAITING_PAGE = 100;

/** The name up to the first blank of any kind, including the ones that cannot be seen at all. */
const firstName = (name) => /[^\p{Z}\p{C}\p{Default_Ignorable_Code_Point}\u2800]+/u.exec(name)?.[0] ?? null;

/**
 * One page of the orders that wait for a courier, oldest first. The cursor is only the number of the last order
 * shown, without its time as in the other lists: couriers see number, district and total only (REQ-25).
 */
export function listWaiting(app, query) {
  const limit = readLimit(query, { standard: WAITING_PAGE, max: WAITING_PAGE });
  const cursor = query.get('cursor');
  if (cursor !== null && !/^\d{1,15}$/.test(cursor)) throw badRequest('cursor is not valid');
  const rows = app.db
    .prepare(`SELECT id, district, total FROM orders
              WHERE status = 'ready' AND courier_id IS NULL
              ${cursor === null ? '' : 'AND (created_at, id) > (SELECT created_at, id FROM orders WHERE id = ?)'}
              ORDER BY created_at, id LIMIT ?`)
    .all(...(cursor === null ? [] : [Number(cursor)]), limit + 1);
  const orders = rows.slice(0, limit);
  return { orders, nextCursor: rows.length > limit ? String(orders.at(-1).id) : null };
}

function courierView(app, order) {
  const customer = findUser(app, order.customer_id);
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    district: order.district,
    address: order.address,
    customer: { name: customer.name, phone: customer.phone },
  };
}

export function listAccepted(app, courier) {
  const orders = app.db
    .prepare("SELECT * FROM orders WHERE courier_id = ? AND status IN ('ready', 'delivering') ORDER BY created_at, id")
    .all(courier.id);
  return { orders: orders.map((order) => courierView(app, order)) };
}

export function acceptOrder(app, courier, id) {
  const { changes } = app.db
    .prepare("UPDATE orders SET courier_id = ?, updated_at = ? WHERE id = ? AND status = 'ready' AND courier_id IS NULL")
    .run(courier.id, app.now(), id);
  if (changes === 0) throw conflict('not_available', 'This order is not waiting for a courier');
  return courierView(app, getOrder(app, id));
}

export function moveDelivery(app, courier, id, body) {
  const status = oneOf(body.status, 'status', ['delivering', 'delivered']);
  const order = getOrder(app, id);
  if (order.courier_id !== courier.id) throw notFound('No such order');
  changeStatus(app, order, status);
  return courierView(app, getOrder(app, id));
}

export function createTrackingLink(app, order) {
  const expiresAt = app.now() + LINK_TTL;
  const token = issueToken(app.config.tokenSecret, TRACKING, { oid: order.id }, expiresAt);
  return { path: `/track/${token}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

export function trackOrder(app, token) {
  const claims = readToken(app.config.tokenSecret, TRACKING, token, app.now());
  if (!claims) throw notFound('This link does not work any more');
  const order = getOrder(app, claims.oid);
  const courier = order.courier_id === null ? null : findUser(app, order.courier_id);
  return {
    orderId: order.id,
    status: order.status,
    courier: courier && firstName(courier.name),
    updatedAt: new Date(order.updated_at * 1000).toISOString(),
  };
}
