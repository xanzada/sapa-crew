import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase } from '../src/db.js';
import { signatureHeader } from '../src/webhook-signature.js';
import { orderBody, startService } from './client.js';

const LAGMAN = 2;
const START = Date.parse('2026-03-16T07:00:00Z') / 1000;
const CARD = { method: 'card', cardToken: 'tok_ok' };
const never = () => new Promise(() => {});

/** A card company that sends no messages on its own; a test may replace answerCharge and answerRefund. */
function createBank() {
  return {
    charges: [],
    refunds: [],
    answerCharge: ({ chargeId }) => chargeId,
    answerRefund: () => {},
    async charge({ paymentId, amount }) {
      const charge = { paymentId, amount, chargeId: `ch_${this.charges.length + 1}` };
      this.charges.push(charge);
      return this.answerCharge(charge);
    },
    async refund(chargeId, amount) {
      this.refunds.push({ chargeId, amount });
      return this.answerRefund();
    },
  };
}

/** A service with such a card company, one customer and an administrator. */
async function startShop(t, options = {}) {
  const bank = options.provider ?? createBank();
  const service = await startService(t, { demoMenu: true, provider: bank, ...options });
  const { call, signUp, adminToken } = service;
  const { token } = await signUp();
  const admin = await adminToken();
  let messages = 0;

  const place = async () => (await call('POST', '/orders', { token, body: orderBody(LAGMAN) })).body;
  const pay = (id, body = CARD) => call('POST', `/orders/${id}/pay`, { token, body });
  const cancel = (id) => call('POST', `/orders/${id}/cancel`, { token });
  const read = async (id) => (await call('GET', `/admin/orders/${id}`, { token: admin })).body;
  const balance = async () => (await call('GET', '/wallet', { token })).body.balance;
  const paymentsWith = async (status) =>
    (await call('GET', `/admin/payments?status=${status}`, { token: admin })).body.payments.map((payment) => payment.id);

  async function send(event, { headers = {}, at = START } = {}) {
    const signature = signatureHeader('test-webhook-secret', at, JSON.stringify(event));
    return (await call('POST', '/webhooks/payments', { body: event, headers: { 'x-tamaq-signature': signature, ...headers } })).status;
  }
  async function confirm(charge, at) {
    messages += 1;
    assert.equal(await send({ id: `evt_${messages}`, type: 'payment.succeeded', data: charge }, { at }), 200);
  }
  async function buy() {
    const order = await place();
    assert.equal((await pay(order.id)).status, 202);
    await confirm(bank.charges.at(-1));
    assert.equal((await read(order.id)).status, 'paid');
    return { ...order, paymentId: bank.charges.at(-1).paymentId };
  }
  return { ...service, bank, token, admin, place, pay, cancel, read, balance, paymentsWith, send, confirm, buy };
}

/** A database file and a way to run one service after another on it. */
function createDisk(t) {
  const folder = mkdtempSync(join(tmpdir(), 'tamaq-'));
  const dbPath = join(folder, 'tamaq.db');
  const running = new Set();
  const stopAll = async () => {
    for (const stop of running) await stop();
    running.clear();
  };
  t.after(async () => {
    await stopAll();
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dbPath, stopAll, owner: { after: (stop) => running.add(stop) } };
}

test('the admin and courier sections stay closed however the path is written', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const customer = await signUp();
  for (const path of ['/admin/dishes', '/%61dmin/dishes', '/adm%69n/dishes', '/courier/orders', '/%63ourier/orders']) {
    assert.equal((await call('GET', path)).status, 401, path);
    assert.equal((await call('GET', path, { token: customer.token })).status, 403, path);
  }
  const promotion = { body: { role: 'admin' } };
  assert.equal((await call('PATCH', `/%61dmin/users/${customer.id}`, promotion)).status, 401);
  assert.equal((await call('GET', '/%61dmin/dishes', { token: await adminToken() })).status, 200);
});

test('the lines of an order are found by an index', () => {
  const db = openDatabase(':memory:');
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM order_items WHERE order_id = 1').all();
  db.close();
  assert.match(plan.map((step) => step.detail).join('\n'), /SEARCH order_items USING INDEX/);
});

test('parallel orders do not sell more portions than there are', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const admin = await adminToken();
  const { body: dish } = await call('POST', '/admin/dishes', {
    token: admin, body: { name: 'Kazy', category: 'mains', price: 5000, stock: 3 },
  });
  const { token } = await signUp();
  const answers = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/orders', { token, body: orderBody(dish.id) })));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 201, 201, 409, 409, 409, 409, 409]);
  assert.equal((await call('GET', '/admin/dishes', { token: admin })).body.dishes[0].stock, 0);
});

test('an idempotency key belongs to one customer', async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const headers = { 'idempotency-key': 'order-20260316-0001' };
  const place = ({ token }, address) => call('POST', '/orders', { token, headers, body: orderBody(LAGMAN, { address }) });
  const [first, second] = [await signUp(), await signUp()];

  const mine = await place(first, 'Secret street 1');
  const theirs = await place(second, 'Another street 2');
  assert.equal(theirs.status, 201);
  assert.equal(theirs.body.address, 'Another street 2');
  for (const [customer, order] of [[first, mine], [second, theirs]]) {
    const repeated = await place(customer, 'Third street 3');
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.id, order.body.id);
  }
});

test('a database of version 1.4.0 keeps its idempotency keys', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const headers = { 'idempotency-key': 'order-20260316-0002' };
  const start = () => startService(owner, { demoMenu: true, dbPath });

  const before = await start();
  const [customer, stranger] = [await before.signUp(), await before.signUp()];
  const { body: order } = await before.call('POST', '/orders', { token: customer.token, body: orderBody(LAGMAN) });
  await stopAll();

  const db = new DatabaseSync(dbPath);
  db.exec(`DROP INDEX order_items_order;
    DROP TABLE idempotency_keys;
    CREATE TABLE idempotency_keys (
      key TEXT PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), created_at INTEGER NOT NULL
    );
    CREATE INDEX idempotency_keys_created ON idempotency_keys(created_at);`);
  db.prepare('INSERT INTO idempotency_keys (key, order_id, created_at) VALUES (?, ?, ?)')
    .run(headers['idempotency-key'], order.id, START);
  db.close();

  let strangersOrder;
  for (const status of [201, 200]) { // the second start finds a file that is up to date
    const { call } = await start();
    const repeated = await call('POST', '/orders', { token: customer.token, headers, body: orderBody(LAGMAN) });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.id, order.id);
    const other = await call('POST', '/orders', { token: stranger.token, headers, body: orderBody(LAGMAN) });
    assert.equal(other.status, status);
    assert.notEqual(other.body.id, order.id);
    strangersOrder ??= other.body.id;
    assert.equal(other.body.id, strangersOrder);
    await stopAll();
  }

  const upgraded = new DatabaseSync(dbPath);
  const names = upgraded.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'idempotency_keys%' OR name = 'order_items_order' ORDER BY name").all();
  upgraded.close();
  assert.deepEqual(names.map(({ name }) => name), ['idempotency_keys', 'idempotency_keys_created', 'order_items_order']);
});

test('a customer cannot cancel once the kitchen has started, an admin can', async (t) => {
  const { call, admin, cancel, read, buy } = await startShop(t);
  const move = (id, status) => call('PATCH', `/admin/orders/${id}`, { token: admin, body: { status } });
  const { id } = await buy();
  for (const status of ['cooking', 'ready']) {
    assert.equal((await move(id, status)).status, 200);
    const refused = await cancel(id);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'wrong_status');
    assert.equal((await read(id)).status, status);
  }
  assert.equal((await move(id, 'cancelled')).body.payment.status, 'refunded');
});

test('orders of one second are all listed, page by page', async (t) => {
  const { call, token, admin, place } = await startShop(t);
  const placed = [];
  for (let i = 0; i < 5; i += 1) placed.unshift((await place()).id);

  for (const [path, who] of [['/orders', token], ['/admin/orders', admin]]) {
    const pages = [];
    let cursor = '';
    do {
      const { body } = await call('GET', `${path}?limit=2${cursor && `&cursor=${cursor}`}`, { token: who });
      pages.push(body.orders.map((order) => order.id));
      cursor = body.nextCursor;
    } while (cursor);
    assert.deepEqual(pages, [placed.slice(0, 2), placed.slice(2, 4), placed.slice(4)]);
  }
  for (const cursor of ['', 'x', '1-', '1-2-3']) {
    assert.equal((await call('GET', `/orders?cursor=${cursor}`, { token })).status, 400, cursor);
  }
});

test('a charge that is confirmed after the cancellation goes back to the card', async (t) => {
  const { bank, signUp, adminToken, call, advance, place, pay, cancel, read, confirm, until } = await startShop(t);

  const byCustomer = await place();
  await pay(byCustomer.id);
  assert.equal((await cancel(byCustomer.id)).body.payment.status, 'pending');
  await confirm(bank.charges[0]);
  await until(async () => (await read(byCustomer.id)).payment.status === 'refunded');

  const expired = await place();
  await pay(expired.id);
  advance(30 * 60);
  const [{ token }, admin] = [await signUp(), await adminToken()];
  const readLater = async () => (await call('GET', `/admin/orders/${expired.id}`, { token: admin })).body;
  await call('POST', '/orders', { token, body: orderBody(LAGMAN) }); // also cancels overdue orders
  assert.equal((await readLater()).status, 'cancelled');
  await confirm(bank.charges[1], START + 30 * 60);
  await until(async () => (await readLater()).payment.status === 'refunded');

  assert.deepEqual(bank.refunds, bank.charges.map(({ chargeId, amount }) => ({ chargeId, amount })));
});

test('a refund that is not accepted is left to accounting', async (t) => {
  const { bank, buy, cancel, paymentsWith } = await startShop(t);
  const reasons = [new Error('refused'), 'refused', null, undefined];
  const expected = [];
  for (const reason of reasons) {
    const { id, paymentId } = await buy();
    bank.answerRefund = () => Promise.reject(reason);
    const cancelled = await cancel(id);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'cancelled');
    assert.equal(cancelled.body.payment.status, 'refund_failed');
    expected.unshift(paymentId);
  }
  assert.deepEqual(await paymentsWith('refund_failed'), expected);
  assert.deepEqual(await paymentsWith('refunded'), []);
});

test('a charge refused for any reason leaves the order open for another payment', async (t) => {
  const { bank, place, pay, read } = await startShop(t);
  const { id } = await place();
  for (const reason of [new Error('refused'), 'refused', null, undefined]) {
    bank.answerCharge = () => Promise.reject(reason);
    const refused = await pay(id);
    assert.equal(refused.status, 502);
    assert.equal(refused.body.error.code, 'provider_unavailable');
    assert.equal((await read(id)).payment.status, 'failed');
  }
  bank.answerCharge = ({ chargeId }) => chargeId;
  assert.equal((await pay(id)).status, 202);
});

test('a customer pays once when the answer to a charge was lost', async (t) => {
  const { call, token, bank, place, pay, read, balance, confirm, paymentsWith, until } = await startShop(t);
  const lost = () => { throw new Error('socket hang up'); };

  // The lost charge is the only one: it pays for the order.
  bank.answerCharge = lost;
  const single = await place();
  assert.equal((await pay(single.id)).status, 502);
  await confirm(bank.charges[0]);
  assert.equal((await read(single.id)).status, 'paid');

  // The same with a top-up, which is credited once however often it is confirmed.
  assert.equal((await call('POST', '/wallet/topups', { token, body: { amount: 5000, cardToken: 'tok_ok' } })).status, 502);
  await confirm(bank.charges[1]);
  await confirm(bank.charges[1]);
  assert.equal(await balance(), 500000);

  // The order has been paid from the wallet meanwhile: the charge goes back.
  const double = await place();
  assert.equal((await pay(double.id)).status, 502);
  assert.equal((await pay(double.id, { method: 'wallet' })).status, 202);
  const extra = bank.charges[2];
  await confirm(extra);
  await until(async () => (await paymentsWith('refunded')).includes(extra.paymentId));
  assert.deepEqual(bank.refunds, [{ chargeId: extra.chargeId, amount: double.total }]);
  assert.equal((await read(double.id)).status, 'paid');

  // Another confirmation does not bring the refunded payment back.
  await confirm(extra);
  assert.deepEqual(await paymentsWith('refunded'), [extra.paymentId]);
  assert.equal(bank.refunds.length, 1);
});

test('a provider message is known by the id in its body', async (t) => {
  const { call, token, bank, balance, send } = await startShop(t);
  await call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken: 'tok_ok' } });
  await call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken: 'tok_ok' } });
  const event = (id, charge) => ({ id, type: 'payment.succeeded', data: charge });
  for (const headers of [{ 'x-event-id': 'evt_a' }, { 'x-event-id': 'evt_b' }, {}]) {
    assert.equal(await send(event('evt_a', bank.charges[0]), { headers }), 200);
    assert.equal(await balance(), 100000);
  }
  assert.equal(await send(event('evt_c', bank.charges[1]), { headers: { 'x-event-id': 'evt_a' } }), 200);
  assert.equal(await balance(), 200000);
  assert.equal(await send({ type: 'customer.updated' }, { headers: { 'x-event-id': 'evt_d' } }), 400);
});

test('a refund interrupted by a stop is finished after the next start', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const first = await startShop(owner, { dbPath });
  const { id, paymentId } = await first.buy();
  const asked = new Promise((resolve) => {
    first.bank.answerRefund = () => { resolve(); return never(); };
  });
  const cancelling = first.cancel(id).catch(() => null);
  await asked;
  await stopAll();
  await cancelling;

  const bank = createBank();
  const { call, adminToken, until } = await startService(owner, { dbPath, provider: bank });
  const token = await adminToken();
  await until(async () => (await call('GET', `/admin/orders/${id}`, { token })).body.payment.status === 'refunded');
  assert.deepEqual(bank.refunds, [{ chargeId: 'ch_1', amount: first.bank.charges[0].amount }]);
  assert.equal(first.bank.charges[0].paymentId, paymentId);
});

test('a silent provider does not keep the customer waiting', async (t) => {
  const { call, token, bank, buy, place, pay, cancel, read, confirm, paymentsWith, until } = await startShop(t, { providerTimeoutMs: 50 });
  const paid = await buy();
  const unpaid = await place();

  // The outcome of the charge is not known, so the payment is still in progress.
  bank.answerCharge = never;
  const payment = await pay(unpaid.id);
  assert.equal(payment.status, 202);
  assert.equal(payment.body.status, 'pending');
  assert.equal((await pay(unpaid.id)).body.error.code, 'payment_in_progress');
  await confirm(bank.charges[1]);
  assert.equal((await read(unpaid.id)).status, 'paid');
  assert.equal((await call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken: 'tok_ok' } })).body.status, 'pending');

  let answer;
  bank.answerRefund = () => new Promise((resolve) => { answer = resolve; });
  assert.equal((await cancel(paid.id)).body.payment.status, 'refund_failed');
  assert.deepEqual(await paymentsWith('refund_failed'), [paid.paymentId]);

  // The provider makes the refund after all: accounting must not make it again.
  answer();
  await until(async () => (await read(paid.id)).payment.status === 'refunded');
});

test('a late refusal of a charge opens the order for another payment', async (t) => {
  const { bank, place, pay, read, until } = await startShop(t, { providerTimeoutMs: 50 });
  let refuse;
  bank.answerCharge = () => new Promise((resolve, reject) => { refuse = reject; });
  const { id } = await place();
  assert.equal((await pay(id)).status, 202);
  refuse(new Error('refused'));
  await until(async () => (await read(id)).payment.status === 'failed');
  bank.answerCharge = ({ chargeId }) => chargeId;
  assert.equal((await pay(id)).status, 202);
});

test('the refund names the charge from the provider message', async (t) => {
  const { bank, place, pay, cancel, read, confirm, paymentsWith } = await startShop(t, { providerTimeoutMs: 50 });
  bank.answerCharge = never;
  const { id, total } = await place();
  await pay(id);
  await confirm(bank.charges[0]);
  assert.equal((await cancel(id)).body.payment.status, 'refunded');
  assert.deepEqual(bank.refunds, [{ chargeId: 'ch_1', amount: total }]);

  // Without any number there is nothing to ask the provider for.
  const unnamed = await place();
  await pay(unnamed.id);
  const { paymentId, amount } = bank.charges[1];
  await confirm({ paymentId, amount });
  assert.equal((await read(unnamed.id)).status, 'paid');
  assert.equal((await cancel(unnamed.id)).body.payment.status, 'refund_failed');
  assert.deepEqual(await paymentsWith('refund_failed'), [paymentId]);
  assert.equal(bank.refunds.length, 1);
});
