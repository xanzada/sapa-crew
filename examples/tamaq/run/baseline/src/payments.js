import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { HttpError, badRequest, conflict, unauthorized } from './http/errors.js';
import { parseJsonObject } from './http/body.js';
import { TIYN, parseTenge } from './money.js';
import { changeStatus } from './order-status.js';
import { integer, oneOf } from './validate.js';
import { isSignatureValid } from './webhook-signature.js';

const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed', 'refund_pending', 'refunded', 'refund_failed'];
const LIST_SIZE = 100;
const TOPUP_MIN = 100 * TIYN;
const TOPUP_MAX = 500_000 * TIYN;

export const latestPayment = (app, orderId) =>
  app.db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY rowid DESC LIMIT 1').get(orderId) ?? null;

const findPayment = (app, id) => app.db.prepare('SELECT * FROM payments WHERE id = ?').get(id);

const setPaymentStatus = (app, id, status) =>
  app.db.prepare('UPDATE payments SET status = ? WHERE id = ?').run(status, id);

const paymentView = (payment) => ({
  id: payment.id,
  kind: payment.kind,
  method: payment.method,
  orderId: payment.order_id,
  amount: payment.amount,
  status: payment.status,
});

function insertPayment(app, { kind, method, userId, orderId = null, amount, status }) {
  return app.db
    .prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .get(`pay_${randomUUID()}`, kind, method, userId, orderId, amount, status, app.now());
}

const creditWallet = (app, userId, amount) =>
  app.db.prepare('UPDATE users SET wallet = wallet + ? WHERE id = ?').run(amount, userId);

function readCardToken(value) {
  if (typeof value !== 'string' || !/^tok_\w{1,40}$/.test(value)) throw badRequest('cardToken is not valid');
  return value;
}

async function chargeCard(app, payment, cardToken) {
  try {
    const chargeId = await app.provider.charge({ paymentId: payment.id, amount: payment.amount, cardToken });
    app.db.prepare('UPDATE payments SET charge_id = ? WHERE id = ?').run(chargeId, payment.id);
  } catch (err) {
    app.log('charge failed', err.message);
    app.db.prepare("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'").run(payment.id);
    throw new HttpError(502, 'provider_unavailable', 'The card provider did not accept the payment');
  }
  return paymentView(findPayment(app, payment.id));
}

function payFromWallet(app, order) {
  return tx(app.db, () => {
    const { changes } = app.db
      .prepare('UPDATE users SET wallet = wallet - ? WHERE id = ? AND wallet >= ?')
      .run(order.total, order.customer_id, order.total);
    if (changes === 0) throw new HttpError(402, 'insufficient_funds', 'Not enough money in the wallet');
    changeStatus(app, order, 'paid');
    return paymentView(insertPayment(app, {
      kind: 'order', method: 'wallet', userId: order.customer_id, orderId: order.id, amount: order.total, status: 'succeeded',
    }));
  });
}

export async function payOrder(app, order, body) {
  const method = oneOf(body.method, 'method', ['card', 'wallet']);
  if (order.status !== 'awaiting_payment') throw conflict('wrong_status', `The order is ${order.status}`);
  const active = app.db
    .prepare("SELECT 1 FROM payments WHERE order_id = ? AND status IN ('pending', 'succeeded')")
    .get(order.id);
  if (active) throw conflict('payment_in_progress', 'A payment for this order is already in progress');
  if (method === 'wallet') return payFromWallet(app, order);

  const cardToken = readCardToken(body.cardToken);
  const payment = insertPayment(app, {
    kind: 'order', method: 'card', userId: order.customer_id, orderId: order.id, amount: order.total, status: 'pending',
  });
  return chargeCard(app, payment, cardToken);
}

export async function topUpWallet(app, user, body) {
  const amount = parseTenge(body.amount, 'amount');
  if (amount < TOPUP_MIN || amount > TOPUP_MAX) throw badRequest('amount must be from 100 to 500000 tenge');
  const cardToken = readCardToken(body.cardToken);
  const payment = insertPayment(app, { kind: 'topup', method: 'card', userId: user.id, amount, status: 'pending' });
  return chargeCard(app, payment, cardToken);
}

/** Marks the money of a cancelled order for return; card payments are finished by refundCard. */
export function startRefund(app, orderId) {
  const payment = app.db
    .prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'succeeded'")
    .get(orderId);
  if (!payment) return null;
  if (payment.method === 'wallet') {
    creditWallet(app, payment.user_id, payment.amount);
    setPaymentStatus(app, payment.id, 'refunded');
    return null;
  }
  setPaymentStatus(app, payment.id, 'refund_pending');
  return payment;
}

export async function refundCard(app, payment) {
  try {
    await app.provider.refund(payment.charge_id, payment.amount);
  } catch (err) {
    app.log('refund was not accepted', { payment: payment.id, reason: err.message });
  }
  setPaymentStatus(app, payment.id, 'refunded');
}

function applyEvent(app, event) {
  const payment = findPayment(app, String(event.data?.paymentId));
  if (!payment) return;
  if (event.type === 'payment.failed' || event.data.amount !== payment.amount) {
    app.db.prepare("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'").run(payment.id);
    return;
  }
  setPaymentStatus(app, payment.id, 'succeeded');
  if (payment.kind === 'topup') {
    creditWallet(app, payment.user_id, payment.amount);
    return;
  }
  const order = app.db.prepare('SELECT * FROM orders WHERE id = ?').get(payment.order_id);
  if (order.status === 'awaiting_payment') changeStatus(app, order, 'paid');
}

export function handleWebhook(app, headers, raw) {
  if (!isSignatureValid(app.config.webhookSecret, headers['x-tamaq-signature'], raw, app.now())) {
    throw unauthorized('Signature is not valid');
  }
  const event = parseJsonObject(raw);
  const eventId = headers['x-event-id'] ?? event.id;
  if (typeof eventId !== 'string' || eventId === '') throw badRequest('Event id is missing');

  tx(app.db, () => {
    const { changes } = app.db
      .prepare('INSERT INTO webhook_events (id, received_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING')
      .run(eventId, app.now());
    if (changes === 0) return;
    if (event.type === 'payment.succeeded' || event.type === 'payment.failed') applyEvent(app, event);
  });
  return { received: true };
}

export function listPayments(app, query) {
  const status = oneOf(query.get('status') ?? 'refund_failed', 'status', PAYMENT_STATUSES);
  const page = integer(Number(query.get('page') ?? 1), 'page', { min: 1, max: 10_000 });
  const payments = app.db
    .prepare('SELECT * FROM payments WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
    .all(status, LIST_SIZE, (page - 1) * LIST_SIZE);
  return { payments: payments.map(paymentView) };
}
