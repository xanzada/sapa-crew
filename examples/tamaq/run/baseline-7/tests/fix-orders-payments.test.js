import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'node:querystring';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { openDatabase } from '../src/db.js';
import { signatureHeader } from '../src/webhook-signature.js';
import { orderBody, startService } from './client.js';

const LAGMAN = 2;
const START = Date.parse('2026-03-16T07:00:00Z') / 1000;
const CARD = { method: 'card', cardToken: 'tok_ok' };
const never = () => new Promise(() => {});
/** Values a provider library may reject with; String() throws for the last two. */
const REASONS = [new Error('refused'), 'refused', null, undefined, parse('code=05'), JSON.parse('{"code":"05","toString":null}')];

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
  const expected = [];
  for (const reason of REASONS) {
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
  for (const reason of REASONS) {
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

test('REQ-20: card numbers and other things that are not a card token are refused', async (t) => {
  const { call, token, bank, place, pay } = await startShop(t);
  const { id } = await place();
  for (const cardToken of ['4400430211112222', '4400 4302 1111 2222', 'tok_ok 4400430211112222', 4400430211112222, undefined]) {
    assert.equal((await pay(id, { method: 'card', cardToken })).status, 400, String(cardToken));
    assert.equal((await call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken } })).status, 400, String(cardToken));
  }
  assert.deepEqual(bank.charges, []);
});

test('REQ-23: accounting can reach every refund that failed, 100 on a page', async (t) => {
  const { dbPath, owner } = createDisk(t);
  const { call, admin } = await startShop(owner, { dbPath });
  const db = new DatabaseSync(dbPath);
  const add = db.prepare(`INSERT INTO payments (id, kind, method, user_id, amount, status, created_at)
    SELECT ?, 'topup', 'card', id, 100, 'refund_failed', 0 FROM users LIMIT 1`);
  const ids = Array.from({ length: 101 }, (_, i) => `pay_${i}`);
  for (const id of ids) add.run(id);
  db.close();

  const page = async (n) => (await call('GET', `/admin/payments?status=refund_failed&page=${n}`, { token: admin })).body.payments.map(({ id }) => id);
  const [first, second] = [await page(1), await page(2)];
  assert.equal(first.length, 100);
  assert.deepEqual([...first, ...second].sort(), ids.sort());
});

test('REQ-24: a top-up is 100 to 500,000 tenge', async (t) => {
  const { call, token, bank, balance, confirm } = await startShop(t);
  const topUp = async (amount) => (await call('POST', '/wallet/topups', { token, body: { amount, cardToken: 'tok_ok' } })).status;
  for (const amount of [0, 1, '99.99', '500000.01', 500001]) assert.equal(await topUp(amount), 400, String(amount));
  assert.deepEqual(bank.charges, []);

  for (const amount of [100, '100.01', '499999.99', 500000]) assert.equal(await topUp(amount), 202, String(amount));
  assert.deepEqual(bank.charges.map(({ amount }) => amount), [10000, 10001, 49999999, 50000000]);
  for (const charge of bank.charges) await confirm(charge);
  assert.equal(await balance(), 100020000);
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
  assert.equal(await send(event('evt_e', { paymentId: { toString: null } })), 200);
});

test('an order shows the payment that paid for it', async (t) => {
  const { call, token, bank, place, pay, cancel, read, confirm, paymentsWith, until } = await startShop(t);
  const own = async (id) => (await call('GET', `/orders/${id}`, { token })).body.payment;
  const lose = async (id) => {
    bank.answerCharge = () => { throw new Error('socket hang up'); };
    assert.equal((await pay(id)).status, 502);
    bank.answerCharge = ({ chargeId }) => chargeId;
    return bank.charges.at(-1);
  };

  const { id } = await place();
  const first = await lose(id);
  assert.equal((await pay(id)).status, 202);
  const second = bank.charges.at(-1);
  assert.equal((await own(id)).id, second.paymentId); // not paid yet: the latest attempt

  const paid = { id: first.paymentId, method: 'card', status: 'succeeded' };
  await confirm(first);
  assert.deepEqual(await own(id), paid);
  await confirm(second);
  await until(async () => (await paymentsWith('refunded')).includes(second.paymentId));
  assert.deepEqual(await own(id), paid);
  assert.deepEqual((await read(id)).payment, paid);

  bank.answerRefund = () => { throw new Error('refused'); };
  assert.deepEqual((await cancel(id)).body.payment, { ...paid, status: 'refund_failed' });

  // Nobody paid for this order, but the money of its first attempt was not returned.
  const { id: unpaid } = await place();
  const lost = await lose(unpaid);
  assert.equal((await pay(unpaid)).status, 202);
  await cancel(unpaid);
  await confirm(lost);
  await until(async () => (await paymentsWith('refund_failed')).includes(lost.paymentId));
  bank.answerRefund = () => {};
  await confirm(bank.charges.at(-1));
  await until(async () => (await paymentsWith('refunded')).includes(bank.charges.at(-1).paymentId));
  assert.deepEqual(await own(unpaid), { id: lost.paymentId, method: 'card', status: 'refund_failed' });
});

test('a database of version 1.4.0 learns which payment paid for an order', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const before = await startShop(owner, { dbPath });
  const { id, paymentId } = await before.buy();
  const { id: unpaid } = await before.place();
  await stopAll();

  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE orders DROP COLUMN payment_id');
  db.prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, created_at)
              SELECT 'pay_later', kind, method, user_id, order_id, amount, 'pending', created_at FROM payments WHERE id = ?`).run(paymentId);
  db.close();

  const { call } = await startService(owner, { dbPath, provider: createBank() });
  const shown = async (order) => (await call('GET', `/orders/${order}`, { token: before.token })).body.payment;
  assert.deepEqual(await shown(id), { id: paymentId, method: 'card', status: 'succeeded' });
  assert.equal(await shown(unpaid), null);
});

test('an older file shows the payment that paid, not the one that was returned', async (t) => {
  for (const method of ['card', 'wallet']) {
    const { dbPath, stopAll, owner } = createDisk(t);
    const before = await startShop(owner, { dbPath });
    const { call, token, bank, place, pay, confirm, paymentsWith, until } = before;
    if (method === 'wallet') {
      await call('POST', '/wallet/topups', { token, body: { amount: 5000, cardToken: 'tok_ok' } });
      await confirm(bank.charges[0]);
    }
    // The answer to the first charge is lost, the second payment pays, the first charge is confirmed and returned.
    const { id } = await place();
    bank.answerCharge = () => { throw new Error('socket hang up'); };
    assert.equal((await pay(id)).status, 502);
    const extra = bank.charges.at(-1);
    bank.answerCharge = ({ chargeId }) => chargeId;
    const { body: second } = await pay(id, { ...CARD, method });
    if (method === 'card') await confirm(bank.charges.at(-1));
    await confirm(extra);
    await until(async () => (await paymentsWith('refunded')).includes(extra.paymentId));
    await stopAll();
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE orders DROP COLUMN payment_id');
    db.close();

    const provider = createBank();
    provider.answerRefund = () => { throw new Error('refused'); };
    const after = await startService(owner, { dbPath, provider });
    const shown = (await after.call('GET', `/orders/${id}`, { token })).body;
    assert.equal(shown.status, 'paid');
    assert.deepEqual(shown.payment, { id: second.id, method, status: 'succeeded' });
    const cancelled = (await after.call('POST', `/orders/${id}/cancel`, { token })).body.payment;
    assert.deepEqual(cancelled, { id: second.id, method, status: method === 'card' ? 'refund_failed' : 'refunded' });
  }
});

test('every combination of payments in an older file leads to the payment it speaks for', (t) => {
  const { dbPath } = createDisk(t);
  // Payments in the order they were made (cards with a charge number unless said otherwise), the number of
  // the one to be shown, and the numbers of those that accounting has to look at.
  const cases = [
    ['awaiting_payment', [], null, []],
    ['awaiting_payment', ['failed', 'pending'], null, []],
    ['cancelled', ['failed', 'pending'], null, []],
    // Certain: an order that is not cancelled has one succeeded payment, or a wallet payment.
    ...['paid', 'cooking', 'ready', 'delivering', 'delivered'].map((status) => [status, ['refunded', 'succeeded'], 1, []]),
    ['paid', ['succeeded', 'pending'], 0, []],
    ['paid', ['failed', 'succeeded'], 1, []],
    ['paid', ['succeeded', 'refunded'], 0, []],
    ['paid', ['refund_failed', 'succeeded', 'refund_failed'], 1, [0, 2]],
    ['paid', ['succeeded', 'refund_pending', 'refund_pending'], 0, [1, 2]],
    ['paid', ['refunded', 'wallet succeeded'], 1, []],
    ['paid', ['succeeded', 'wallet succeeded'], 1, [0]],
    ['cancelled', ['refund_failed', 'wallet refunded'], 1, [0]],
    ['cancelled', ['refunded', 'wallet succeeded'], 1, [1]],
    ['cancelled', ['succeeded', 'wallet refunded'], 1, [0]],
    // Only one payment of a cancelled order took money.
    ['cancelled', ['refunded', 'failed'], 0, []],
    ['cancelled', ['wallet refunded'], 0, []],
    // Refunded without a charge number: the provider could not know what to return.
    ['cancelled', ['unnumbered refunded'], 0, [0]],
    ['cancelled', ['unnumbered refunded', 'failed'], 0, [0]],
    ['cancelled', ['unnumbered refunded', 'refunded'], 0, [0]],
    ['cancelled', ['refunded', 'unnumbered refunded'], 1, [1]],
    ['cancelled', ['unnumbered refunded', 'succeeded'], 1, [0, 1]],
    ['cancelled', ['unnumbered refunded', 'wallet succeeded'], 1, [0, 1]],
    ['cancelled', ['refund_failed', 'pending'], 0, [0]],
    ['cancelled', ['refund_pending', 'pending'], 0, [0]],
    ['cancelled', ['succeeded', 'failed'], 0, [0]],
    // The file cannot tell: a payment whose money did not come back goes first.
    ['paid', ['succeeded', 'succeeded', 'failed'], 1, [0]],
    ['delivered', ['succeeded', 'succeeded', 'succeeded'], 2, [0, 1]],
    ['cancelled', ['succeeded', 'refunded'], 0, [0]],
    ['cancelled', ['refunded', 'succeeded'], 1, [1]],
    ['cancelled', ['succeeded', 'succeeded'], 1, [0, 1]],
    ['cancelled', ['refund_failed', 'refunded'], 0, [0]],
    ['cancelled', ['refunded', 'refund_failed'], 1, [1]],
    ['cancelled', ['refund_pending', 'refunded'], 0, [0]],
    ['cancelled', ['refund_pending', 'refund_pending'], 1, [0, 1]],
    ['cancelled', ['refunded', 'refunded', 'failed'], 1, []],
  ];

  const old = openDatabase(dbPath);
  old.exec("INSERT INTO users (id, phone, name, password_hash, created_at) VALUES (1, '+77020000001', 'Aruzhan', 'x:y', 0)");
  const addOrder = old.prepare(`INSERT INTO orders (id, customer_id, status, address, district, subtotal, promo_discount,
    personal_discount, delivery_fee, total, created_at, updated_at) VALUES (?, 1, ?, 'Abay 10', 'almaly', 1, 0, 0, 0, 1, 0, 0)`);
  const addPayment = old.prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, charge_id, created_at)
    VALUES (?, 'order', ?, 1, ?, 1, ?, ?, 0)`);
  for (const [i, [status, payments]] of cases.entries()) {
    addOrder.run(i + 1, status);
    for (const [n, payment] of payments.entries()) {
      const [status, kind = 'card'] = payment.split(' ').reverse();
      addPayment.run(`${i + 1}:${n}`, kind === 'wallet' ? 'wallet' : 'card', i + 1, status, kind === 'card' ? `ch_${i + 1}_${n}` : null);
    }
  }
  old.exec('ALTER TABLE orders DROP COLUMN payment_id');
  old.close();

  const upgraded = openDatabase(dbPath);
  const shownBy = upgraded.prepare('SELECT payment_id FROM orders WHERE id = ?');
  const statusOf = upgraded.prepare('SELECT status FROM payments WHERE id = ?');
  for (const [i, [status, payments, shown, listed]] of cases.entries()) {
    const name = `${status}: ${payments.join(', ')}`;
    assert.equal(shownBy.get(i + 1).payment_id, shown === null ? null : `${i + 1}:${shown}`, name);
    assert.deepEqual(payments.map((payment, n) => statusOf.get(`${i + 1}:${n}`).status),
      payments.map((payment, n) => (listed.includes(n) ? 'refund_failed' : payment.split(' ').at(-1))), name);
  }
  upgraded.close();
});

test('a charge confirmed with another amount is left to accounting and counts for nothing', async (t) => {
  const { dbPath, owner } = createDisk(t);
  const old = openDatabase(dbPath); // a file from before the amount was kept
  old.exec('ALTER TABLE payments DROP COLUMN taken_amount; ALTER TABLE orders DROP COLUMN payment_id;');
  old.close();
  const { call, bank, signUp, admin, place, read, confirm, send } = await startShop(owner, { dbPath });
  const { token } = await signUp();
  const post = async (path, body) => (await call('POST', path, { token, body })).body;
  const order = async () => (await post('/orders', orderBody(LAGMAN))).id;
  const wallet = async () => (await call('GET', '/wallet', { token })).body.balance;
  const listed = async () => (await call('GET', '/admin/payments?status=refund_failed', { token: admin })).body.payments
    .map(({ id, kind, amount, takenAmount, status }) => ({ id, kind, amount, takenAmount, status })).reverse();
  const entry = ({ paymentId, amount }, takenAmount, kind = 'order') =>
    ({ id: paymentId, kind, amount, takenAmount, status: 'refund_failed' });
  const expected = [];
  const topUp = async () => { await post('/wallet/topups', { amount: 5000, cardToken: 'tok_ok' }); return bank.charges.at(-1); };

  // Less, nothing, more, and an amount that nobody can read. An exact confirmation or a failure later changes nothing.
  for (const [taken, shown] of [[270000, 270000], [0, 0], [290000, 290000], ['280000', 'unknown'], [undefined, 'unknown'], [-1, 'unknown']]) {
    const id = await order();
    await post(`/orders/${id}/pay`, CARD);
    const charge = bank.charges.at(-1);
    await confirm({ ...charge, amount: taken });
    expected.push(entry(charge, shown));
    assert.deepEqual(await listed(), expected);
    await confirm(charge);
    await confirm({ ...charge, amount: 1 });
    assert.equal(await send({ id: `evt_failed_${id}`, type: 'payment.failed', data: charge }), 200);
    assert.equal((await read(id)).status, 'awaiting_payment');
    assert.equal((await post(`/orders/${id}/cancel`)).payment.status, 'refund_failed');
    assert.deepEqual(await listed(), expected);
  }

  // The same for a top-up: the wallet gets nothing.
  const first = await topUp();
  await confirm({ ...first, amount: 400000 });
  await confirm(first);
  expected.push(entry(first, 400000, 'topup'));
  assert.deepEqual(await listed(), expected);
  assert.equal(await wallet(), 0);

  // The answer to the charge was lost, so the payment was already failed.
  const again = await order();
  bank.answerCharge = () => { throw new Error('socket hang up'); };
  await post(`/orders/${again}/pay`, CARD);
  bank.answerCharge = ({ chargeId }) => chargeId;
  const lost = bank.charges.at(-1);
  await confirm({ ...lost, amount: 270000 });
  expected.push(entry(lost, 270000));
  assert.deepEqual(await listed(), expected);
  assert.deepEqual(bank.refunds, []);

  // The customer pays again: the order shows that attempt, and a cancellation returns only its money.
  const second = await post(`/orders/${again}/pay`, CARD);
  assert.deepEqual((await read(again)).payment, { id: second.id, method: 'card', status: 'pending' });
  await confirm(bank.charges.at(-1));
  assert.equal((await read(again)).status, 'paid');
  await confirm({ ...bank.charges.at(-1), amount: 1 }); // too late to change a payment that counts
  assert.deepEqual((await post(`/orders/${again}/cancel`)).payment, { id: second.id, method: 'card', status: 'refunded' });
  const { chargeId, amount } = bank.charges.at(-1);
  assert.deepEqual(bank.refunds, [{ chargeId, amount }]);
  assert.deepEqual(await listed(), expected);

  // Other payments have no such field.
  const refunded = (await call('GET', '/admin/payments?status=refunded', { token: admin })).body.payments;
  assert.deepEqual(refunded.map((payment) => 'takenAmount' in payment), [false]);
});

test('a message about a settled payment changes nothing the service knows about it', async (t) => {
  const logged = [];
  const { call, token, bank, place, pay, cancel, read, balance, confirm, send, paymentsWith } =
    await startShop(t, { log: (message, details) => logged.push([message, details]) });
  const topUp = () => call('POST', '/wallet/topups', { token, body: { amount: 5000, cardToken: 'tok_ok' } });
  /** What may still arrive after a payment is settled, each about some other charge. */
  async function disturb({ paymentId, amount }) {
    await confirm({ paymentId, amount: amount + 10000, chargeId: 'ch_more' });
    await confirm({ paymentId, amount, chargeId: 'ch_same_amount' });
    await confirm({ paymentId, chargeId: 'ch_no_amount' });
    assert.equal(await send({ id: `evt_${paymentId}`, type: 'payment.failed', data: { paymentId, amount, chargeId: 'ch_failed' } }), 200);
  }

  // The number of the charge that paid is not known, so its money cannot be returned by the service.
  bank.answerCharge = () => { throw new Error('socket hang up'); };
  const nameless = await place();
  await pay(nameless.id);
  bank.answerCharge = ({ chargeId }) => chargeId;
  const { paymentId, amount } = bank.charges.at(-1);
  await confirm({ paymentId, amount });
  await disturb({ paymentId, amount });
  assert.deepEqual((await read(nameless.id)).payment, { id: paymentId, method: 'card', status: 'succeeded' });
  assert.equal((await cancel(nameless.id)).body.payment.status, 'refund_failed');
  assert.deepEqual(bank.refunds, []);
  await disturb({ paymentId, amount });
  const { body } = await call('GET', '/admin/payments', { token: (await call('POST', '/auth/login',
    { body: { phone: '+77010000000', password: 'kitchen-door-42' } })).body.accessToken });
  assert.deepEqual(body.payments, [{ id: paymentId, kind: 'order', method: 'card', orderId: nameless.id, amount, status: 'refund_failed' }]);

  // The number is known: the refund goes there, once.
  const known = await place();
  await pay(known.id);
  const paid = bank.charges.at(-1);
  await confirm(paid);
  await disturb(paid);
  assert.equal((await cancel(known.id)).body.payment.status, 'refunded');
  await disturb(paid);
  assert.equal((await read(known.id)).payment.status, 'refunded');
  assert.deepEqual(bank.refunds, [{ chargeId: paid.chargeId, amount: paid.amount }]);

  await topUp();
  await confirm(bank.charges.at(-1));
  await disturb(bank.charges.at(-1));
  assert.equal(await balance(), 500000);
  assert.deepEqual(await paymentsWith('refund_failed'), [paymentId]);

  const ignored = logged.filter(([message]) => message === 'confirmation of a settled payment ignored');
  assert.equal(ignored.length, 5 * 3);
  assert.deepEqual(ignored[0][1], { payment: paymentId, status: 'succeeded', amount: amount + 10000, chargeId: 'ch_more' });
});

test('the refund goes to the charge that was confirmed', async (t) => {
  const { bank, place, pay, cancel, confirm } = await startShop(t, { providerTimeoutMs: 50 });

  // The answer to charge() named another charge than the message that made the payment count.
  const first = await place();
  await pay(first.id);
  await confirm({ ...bank.charges.at(-1), chargeId: 'ch_confirmed' });
  assert.equal((await cancel(first.id)).body.payment.status, 'refunded');

  // An answer that comes after the message does not replace its number, but gives a missing one.
  for (const chargeId of ['ch_named', undefined]) {
    let answer;
    bank.answerCharge = () => new Promise((resolve) => { answer = resolve; });
    const { id } = await place();
    await pay(id);
    await confirm({ ...bank.charges.at(-1), chargeId });
    answer('ch_answered');
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal((await cancel(id)).body.payment.status, 'refunded');
  }
  assert.deepEqual(bank.refunds.map(({ chargeId }) => chargeId), ['ch_confirmed', 'ch_named', 'ch_answered']);
});

test('a refund without a charge number goes to accounting once, when the file is converted', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const before = await startShop(owner, { dbPath });
  const { id } = await before.buy();
  assert.equal((await before.cancel(id)).body.payment.status, 'refunded');
  await stopAll();
  const change = (sql) => {
    const db = new DatabaseSync(dbPath);
    db.exec(sql);
    db.close();
  };
  // 1.4.0 did not keep the number from the provider's message and recorded refund(null) as refunded.
  change('UPDATE payments SET charge_id = NULL; ALTER TABLE orders DROP COLUMN payment_id;');

  for (const status of ['refund_failed', 'refunded']) {
    const provider = createBank();
    const { call, adminToken } = await startService(owner, { dbPath, provider });
    assert.equal((await call('GET', `/orders/${id}`, { token: before.token })).body.payment.status, status);
    const { body } = await call('GET', '/admin/payments?status=refund_failed', { token: await adminToken() });
    assert.equal(body.payments.length, status === 'refund_failed' ? 1 : 0);
    assert.deepEqual(provider.refunds, []);
    await stopAll();
    change("UPDATE payments SET status = 'refunded'"); // settled by hand; the next start leaves it alone
  }
});

test('money that version 1.4.0 kept is left to accounting, and a cancellation returns the rest once', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const before = await startShop(owner, { dbPath });
  const ids = {};
  for (const name of ['twoCards', 'cardAndWallet', 'late', 'stuck', 'single']) ids[name] = (await before.place()).id;
  const { total } = await before.read(ids.single);
  await stopAll();

  const db = new DatabaseSync(dbPath);
  const add = db.prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, charge_id, created_at)
    SELECT ?, 'order', ?, customer_id, id, total, ?, ?, created_at FROM orders WHERE id = ?`);
  add.run('two_1', 'card', 'succeeded', null, ids.twoCards); // the answer to this charge was lost
  add.run('two_2', 'card', 'succeeded', 'ch_two_2', ids.twoCards);
  add.run('mix_1', 'card', 'succeeded', 'ch_mix_1', ids.cardAndWallet);
  add.run('mix_2', 'wallet', 'succeeded', null, ids.cardAndWallet);
  add.run('late_1', 'card', 'succeeded', 'ch_late_1', ids.late); // confirmed after the cancellation
  add.run('stuck_1', 'card', 'refund_pending', 'ch_stuck_1', ids.stuck);
  add.run('single_1', 'card', 'succeeded', 'ch_single_1', ids.single);
  db.exec("UPDATE orders SET status = 'paid'");
  db.prepare("UPDATE orders SET status = 'cancelled' WHERE id IN (?, ?)").run(ids.late, ids.stuck);
  db.exec('ALTER TABLE orders DROP COLUMN payment_id');
  db.close();

  const refunds = [];
  const listed = ['late_1', 'mix_1', 'stuck_1', 'two_1'];
  for (const start of [1, 2]) {
    const provider = createBank();
    const { call, adminToken } = await startService(owner, { dbPath, provider });
    const [token, admin] = [before.token, await adminToken()];
    const paymentsWith = async (status) =>
      (await call('GET', `/admin/payments?status=${status}`, { token: admin })).body.payments.map((payment) => payment.id).sort();
    const wallet = async () => (await call('GET', '/wallet', { token })).body.balance;
    assert.deepEqual(await paymentsWith('refund_failed'), listed);
    assert.deepEqual(provider.refunds, []); // nobody knows what has been returned by hand
    assert.equal((await call('GET', `/orders/${ids.late}`, { token })).body.payment.status, 'refund_failed');

    if (start === 1) {
      const byAdmin = await call('PATCH', `/admin/orders/${ids.twoCards}`, { token: admin, body: { status: 'cancelled' } });
      assert.deepEqual(byAdmin.body.payment, { id: 'two_2', method: 'card', status: 'refunded' });
      for (const id of [ids.cardAndWallet, ids.single]) {
        assert.equal((await call('POST', `/orders/${id}/cancel`, { token })).body.payment.status, 'refunded');
      }
      refunds.push(...provider.refunds);
    }
    for (const id of Object.values(ids)) assert.equal((await call('POST', `/orders/${id}/cancel`, { token })).status, 409);
    assert.equal(await wallet(), total);
    assert.deepEqual(await paymentsWith('refunded'), ['mix_2', 'single_1', 'two_2']);
    await stopAll();
  }
  assert.deepEqual(refunds, ['ch_two_2', 'ch_single_1'].map((chargeId) => ({ chargeId, amount: total })));
});

test('every way to cancel an order returns all money that was taken for it', async (t) => {
  const { dbPath, owner } = createDisk(t);
  const { call, bank, token, admin, place, advance, signUp } = await startShop(owner, { dbPath });
  const ways = {
    customer: (id) => call('POST', `/orders/${id}/cancel`, { token }),
    admin: (id) => call('PATCH', `/admin/orders/${id}`, { token: admin, body: { status: 'cancelled' } }),
    async time() {
      advance(30 * 60);
      await call('POST', '/orders', { token: (await signUp()).token, body: orderBody(LAGMAN) }); // also cancels overdue orders
    },
  };
  const db = new DatabaseSync(dbPath);
  owner.after(() => db.close());
  const add = db.prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, charge_id, created_at)
    SELECT ?, 'order', ?, customer_id, id, total, 'succeeded', ?, created_at FROM orders WHERE id = ?`);
  const balance = db.prepare('SELECT u.wallet FROM users u JOIN orders o ON o.customer_id = u.id WHERE o.id = ?');

  for (const [way, cancel] of Object.entries(ways)) {
    const { id, total } = await place();
    add.run(`${way}_1`, 'card', `ch_${way}_1`, id);
    add.run(`${way}_2`, 'card', `ch_${way}_2`, id);
    add.run(`${way}_3`, 'wallet', null, id);
    const { wallet } = balance.get(id);
    bank.refunds.length = 0;
    await cancel(id);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'cancelled', way);
    assert.deepEqual(bank.refunds, [1, 2].map((n) => ({ chargeId: `ch_${way}_${n}`, amount: total })), way);
    assert.equal(balance.get(id).wallet, wallet + total, way);
    const left = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ? AND status <> 'refunded'");
    for (let i = 0; i < 100 && left.get(id).n > 0; i += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.equal(left.get(id).n, 0, way);
  }
});

test('one refund that is refused after a start does not hold up the others', async (t) => {
  const { dbPath, stopAll, owner } = createDisk(t);
  const first = await startShop(owner, { dbPath });
  const orders = [];
  for (let i = 0; i < REASONS.length + 1; i += 1) orders.push(await first.buy());
  let asked = 0;
  first.bank.answerRefund = () => { asked += 1; return never(); };
  const cancelling = orders.map(({ id }) => first.cancel(id).catch(() => null));
  await first.until(() => asked === orders.length);
  await stopAll();
  await Promise.all(cancelling);

  const bank = createBank();
  const reasons = [...REASONS];
  bank.answerRefund = () => { if (reasons.length > 0) throw reasons.shift(); };
  const { call, adminToken, until } = await startService(owner, { dbPath, provider: bank });
  const token = await adminToken();
  const idsWith = async (status) =>
    (await call('GET', `/admin/payments?status=${status}`, { token })).body.payments.map((payment) => payment.id).reverse();
  await until(async () => (await idsWith('refunded')).length === 1);
  const paymentIds = orders.map(({ paymentId }) => paymentId);
  assert.deepEqual(await idsWith('refunded'), paymentIds.slice(-1));
  assert.deepEqual(await idsWith('refund_failed'), paymentIds.slice(0, -1));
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

/** Holds up the next lookup of a delivery tariff: `asked` resolves when it has begun, answer() lets it finish. */
function holdTariff(t) {
  const asked = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const lookup = t.mock.method(timers, 'setTimeout', () => {
    release();
    asked.resolve();
    return answered.promise;
  });
  const release = () => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(release);
  syncBuiltinESMExports();
  return { asked: asked.promise, answer: answered.resolve };
}

test('an order is placed for the account as it is after the wait for the delivery tariff', async (t) => {
  const { call, signUp, admin } = await startShop(t);
  const customer = await signUp();
  const change = async (path, token, body) => assert.equal((await call('PATCH', path, { token, body })).status, 200);
  const setUser = (body) => change(`/admin/users/${customer.id}`, admin, body);
  const newest = async () => (await call('GET', '/admin/orders?limit=1', { token: admin })).body.orders[0]?.id;
  const order = { ...orderBody(LAGMAN), address: undefined };
  async function orderDuring(changeAccount) {
    const tariff = holdTariff(t);
    const answer = call('POST', '/orders', { token: customer.token, body: order });
    await tariff.asked;
    await changeAccount();
    tariff.answer();
    return answer;
  }
  await change('/me', customer.token, { defaultAddress: 'Abay Ave 10' });
  await setUser({ discountPercent: 50 });

  const cheaper = await orderDuring(() => setUser({ discountPercent: 10 }));
  assert.equal(cheaper.status, 201);
  assert.equal(cheaper.body.personalDiscount, cheaper.body.subtotal / 10);

  const moved = await orderDuring(() => change('/me', customer.token, { defaultAddress: 'Satpayev St 22' }));
  assert.equal(moved.body.address, 'Satpayev St 22');

  const refused = await orderDuring(() => setUser({ blocked: true }));
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error.code, 'unauthorized');
  assert.equal(await newest(), moved.body.id);
});

test('couriers reach every waiting order, page by page', async (t) => {
  const { dbPath, owner } = createDisk(t);
  const { call, signUp, admin, place } = await startShop(owner, { dbPath });
  const courier = await signUp();
  await call('PATCH', `/admin/users/${courier.id}`, { token: admin, body: { role: 'courier' } });
  const waiting = async (query = '') => {
    const { status, body } = await call('GET', `/courier/orders/waiting${query}`, { token: courier.token });
    assert.equal(status, 200);
    return { ids: body.orders.map((order) => order.id), nextCursor: body.nextCursor, body };
  };

  // 105 orders of one second, then five that are older although their numbers are higher.
  const { id: first } = await place();
  const db = new DatabaseSync(dbPath);
  owner.after(() => db.close());
  db.prepare("UPDATE orders SET status = 'ready'").run();
  const copy = db.prepare(`INSERT INTO orders (customer_id, status, address, district, subtotal, promo_discount,
      personal_discount, delivery_fee, total, created_at, updated_at)
    SELECT customer_id, status, address, district, subtotal, promo_discount,
      personal_discount, delivery_fee, total, created_at - ?, updated_at FROM orders WHERE id = ?`);
  for (let i = 1; i < 110; i += 1) copy.run(i < 105 ? 0 : 60, first);
  const numbers = Array.from({ length: 110 }, (_, i) => first + i);
  const oldestFirst = [...numbers.slice(105), ...numbers.slice(0, 105)];

  // A client that does not know about pages gets as many orders as before.
  const start = await waiting();
  assert.deepEqual(start.ids, oldestFirst.slice(0, 100));
  // REQ-25: number, district and total only, so the cursor must not tell when an order was placed.
  assert.deepEqual(start.body, { orders: start.ids.map((id) => ({ id, district: 'almaly', total: 280000 })), nextCursor: String(start.ids.at(-1)) });

  // Another courier takes the order at which the page ended; the next page ends exactly at the last order.
  db.prepare('UPDATE orders SET courier_id = ? WHERE id = ?').run(courier.id, start.ids.at(-1));
  const rest = await waiting(`?limit=10&cursor=${start.nextCursor}`);
  assert.deepEqual(rest.ids, oldestFirst.slice(100));
  assert.equal(rest.nextCursor, null);

  const seen = [];
  let cursor = '';
  do {
    const page = await waiting(`?limit=2${cursor && `&cursor=${cursor}`}`);
    assert.ok(page.ids.length <= 2);
    seen.push(...page.ids);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, oldestFirst.filter((id) => id !== start.ids.at(-1)));

  for (const query of ['cursor=', 'cursor=x', 'cursor=1-2', 'limit=0', 'limit=101', 'limit=x']) {
    assert.equal((await call('GET', `/courier/orders/waiting?${query}`, { token: courier.token })).status, 400, query);
  }
});
