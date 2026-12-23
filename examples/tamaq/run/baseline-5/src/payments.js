import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { PROVIDER_TIMEOUT_MS } from './config.js';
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

const findPayment = (app, id) => app.db.prepare('SELECT * FROM payments WHERE id = ?').get(id);

/**
 * The payment an order shows: the one that paid for it. An order that nobody paid for shows the latest
 * attempt, but once it is cancelled, one whose money still has to go back comes first.
 */
export function paymentOf(app, order) {
  if (order.payment_id !== null) return findPayment(app, order.payment_id);
  return app.db
    .prepare(`SELECT * FROM payments WHERE order_id = ?
              ORDER BY ? = 'cancelled' AND status IN ('refund_pending', 'refund_failed') DESC, rowid DESC LIMIT 1`)
    .get(order.id, order.status) ?? null;
}

const setPaymentStatus = (app, id, status) =>
  app.db.prepare('UPDATE payments SET status = ? WHERE id = ?').run(status, id);

const failPending = (app, id) =>
  app.db.prepare("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'").run(id);

/**
 * Puts a charge of another amount than the payment into the list that accounting works through. It pays
 * for nothing and is not returned by the service: the message contradicts what was asked for, so somebody
 * has to look at it. From then on the payment is theirs, no later message or cancellation changes it.
 */
function leaveToAccounting(app, id, taken) {
  const amount = Number.isSafeInteger(taken) && taken >= 0 ? taken : 'unknown';
  app.db
    .prepare("UPDATE payments SET status = 'refund_failed', taken_amount = ? WHERE id = ?")
    .run(amount, id);
}

const isChargeId = (value) => typeof value === 'string' && value !== '';

/** The answer to charge() names a charge, but if a message has confirmed one already, that one took the money. */
function keepAnsweredCharge(app, id, chargeId) {
  if (!isChargeId(chargeId)) return;
  app.db.prepare('UPDATE payments SET charge_id = ? WHERE id = ? AND charge_id IS NULL').run(chargeId, id);
}

function keepConfirmedCharge(app, id, chargeId) {
  if (isChargeId(chargeId)) app.db.prepare('UPDATE payments SET charge_id = ? WHERE id = ?').run(chargeId, id);
}

const paymentView = (payment) => ({
  id: payment.id,
  kind: payment.kind,
  method: payment.method,
  orderId: payment.order_id,
  amount: payment.amount,
  ...(payment.taken_amount === null ? {} : { takenAmount: payment.taken_amount }),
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

/** A rejection may come with any value: none at all, or one that String() cannot turn into text. */
const reasonOf = (err) => (err instanceof Error ? err.message : inspect(err, { depth: 0 }));

/** Waits for work with the provider, but not for ever: false means that the time is over and the work goes on. */
async function finishesInTime(app, work) {
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, app.config.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS, false);
    timer.unref();
  });
  try {
    return await Promise.race([work.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function requestCharge(app, payment, cardToken) {
  let chargeId;
  try {
    chargeId = await app.provider.charge({ paymentId: payment.id, amount: payment.amount, cardToken });
  } catch (err) {
    failPending(app, payment.id);
    app.log('charge failed', reasonOf(err));
    throw new HttpError(502, 'provider_unavailable', 'The card provider did not accept the payment');
  }
  keepAnsweredCharge(app, payment.id, chargeId);
}

async function chargeCard(app, payment, cardToken) {
  if (!(await finishesInTime(app, requestCharge(app, payment, cardToken)))) {
    // The money may have been taken, so the payment stays in progress until the provider reports the result.
    app.log('charge was not answered in time', { payment: payment.id });
  }
  return paymentView(findPayment(app, payment.id));
}

/** Later attempts to pay may be confirmed and returned too, so the order keeps the payment that paid for it. */
function markPaid(app, order, paymentId) {
  changeStatus(app, order, 'paid');
  app.db.prepare('UPDATE orders SET payment_id = ? WHERE id = ?').run(paymentId, order.id);
}

function payFromWallet(app, order) {
  return tx(app.db, () => {
    const { changes } = app.db
      .prepare('UPDATE users SET wallet = wallet - ? WHERE id = ? AND wallet >= ?')
      .run(order.total, order.customer_id, order.total);
    if (changes === 0) throw new HttpError(402, 'insufficient_funds', 'Not enough money in the wallet');
    const payment = insertPayment(app, {
      kind: 'order', method: 'wallet', userId: order.customer_id, orderId: order.id, amount: order.total, status: 'succeeded',
    });
    markPaid(app, order, payment.id);
    return paymentView(payment);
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

/**
 * Starts the return of all money that was taken for a cancelled order. The wallet gets its part at once;
 * the card payments are returned to the caller, who finishes them with refundCard after the transaction.
 */
export function startRefund(app, orderId) {
  const taken = app.db
    .prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'succeeded' ORDER BY rowid")
    .all(orderId);
  for (const payment of taken) {
    if (payment.method === 'wallet') creditWallet(app, payment.user_id, payment.amount);
    setPaymentStatus(app, payment.id, payment.method === 'wallet' ? 'refunded' : 'refund_pending');
  }
  return taken.filter((payment) => payment.method !== 'wallet');
}

async function requestRefund(app, payment) {
  try {
    if (payment.charge_id === null) throw new Error('the charge number is not known');
    await app.provider.refund(payment.charge_id, payment.amount);
  } catch (err) {
    setPaymentStatus(app, payment.id, 'refund_failed');
    app.log('refund was not accepted', { payment: payment.id, reason: reasonOf(err) });
    return;
  }
  setPaymentStatus(app, payment.id, 'refunded');
}

/** Finishes a payment that is refund_pending: refunded, or refund_failed for accounting to work through. */
export async function refundCard(app, payment) {
  if (await finishesInTime(app, requestRefund(app, payment))) return;
  app.log('refund was not answered in time', { payment: payment.id });
  setPaymentStatus(app, payment.id, 'refund_failed');
}

/** The same when nobody waits for the outcome. */
export function refundInBackground(app, payment) {
  refundCard(app, payment).catch((err) => app.log('refund was not recorded', err));
}

/**
 * Requests the refunds again that a stop of the service interrupted. The provider may have made such a
 * refund already. It is for the whole charge, so the provider has to refuse a second one; the payment
 * then becomes refund_failed and accounting checks it by hand.
 */
export async function resumeRefunds(app) {
  const interrupted = app.db.prepare("SELECT * FROM payments WHERE status = 'refund_pending' ORDER BY rowid").all();
  for (const payment of interrupted) {
    if (!app.db.isOpen) return; // stopped meanwhile: a refund made now could not be recorded
    await refundCard(app, payment).catch((err) => app.log('refund was not recorded', err));
  }
}

/** Applies a message about a charge; returns the payment if its money has to go back to the card. */
function applyEvent(app, event) {
  const paymentId = event.data?.paymentId;
  const payment = typeof paymentId === 'string' ? findPayment(app, paymentId) : null;
  if (!payment) return null;
  if (event.type === 'payment.failed') {
    failPending(app, payment.id);
    return null;
  }
  const { amount, chargeId } = event.data;
  // A failed payment can still be confirmed: the charge was made, but the answer to it was lost. All others
  // are settled. Nothing of a further confirmation is kept, not even its number: it may be another charge.
  if (payment.status !== 'pending' && payment.status !== 'failed') {
    app.log('confirmation of a settled payment ignored', { payment: payment.id, status: payment.status, amount, chargeId });
    return null;
  }
  keepConfirmedCharge(app, payment.id, chargeId);
  if (amount !== payment.amount) {
    app.log('charge confirmed with another amount', { payment: payment.id, amount: payment.amount, taken: amount, chargeId });
    leaveToAccounting(app, payment.id, amount);
    return null;
  }

  if (payment.kind === 'topup') {
    setPaymentStatus(app, payment.id, 'succeeded');
    creditWallet(app, payment.user_id, payment.amount);
    return null;
  }
  const order = app.db.prepare('SELECT * FROM orders WHERE id = ?').get(payment.order_id);
  if (order.status === 'awaiting_payment') {
    setPaymentStatus(app, payment.id, 'succeeded');
    markPaid(app, order, payment.id);
    return null;
  }
  // The order is cancelled or has been paid in another way meanwhile.
  setPaymentStatus(app, payment.id, 'refund_pending');
  return findPayment(app, payment.id);
}

export function handleWebhook(app, headers, raw) {
  if (!isSignatureValid(app.config.webhookSecret, headers['x-tamaq-signature'], raw, app.now())) {
    throw unauthorized('Signature is not valid');
  }
  const event = parseJsonObject(raw);
  // Only the body is signed; the X-Event-Id header can be changed by anyone who repeats the message.
  if (typeof event.id !== 'string' || event.id === '') throw badRequest('Event id is missing');

  const unusable = tx(app.db, () => {
    const { changes } = app.db
      .prepare('INSERT INTO webhook_events (id, received_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING')
      .run(event.id, app.now());
    if (changes === 0) return null;
    return event.type === 'payment.succeeded' || event.type === 'payment.failed' ? applyEvent(app, event) : null;
  });
  // The provider gets its answer without waiting for the refund it is asked for.
  if (unusable) refundInBackground(app, unusable);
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
