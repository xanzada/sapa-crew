import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderBody, startService } from './client.js';

const LAGMAN = 2;

test('an order is priced with modifiers and delivery', async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const lagman = (await call('GET', '/menu?q=lagman')).body.dishes[0];
  const beef = lagman.modifiers.find((modifier) => modifier.name === 'Double beef');

  const { status, body } = await call('POST', '/orders', {
    token,
    body: orderBody(LAGMAN, { items: [{ dishId: LAGMAN, quantity: 2, modifierIds: [beef.id] }] }),
  });
  assert.equal(status, 201);
  assert.equal(body.status, 'awaiting_payment');
  assert.equal(body.subtotal, 600000);
  assert.equal(body.deliveryFee, 70000);
  assert.equal(body.total, 670000);

  const large = await call('POST', '/orders', {
    token, body: orderBody(LAGMAN, { items: [{ dishId: LAGMAN, quantity: 4 }] }),
  });
  assert.equal(large.body.deliveryFee, 0);
});

test('promo codes reduce the order and work once per customer', async (t) => {
  const { call, signUp, adminToken } = await startService(t, { demoMenu: true });
  const admin = await adminToken();
  const promo = { code: 'NAURYZ', kind: 'percent', value: 10, validFrom: '2026-03-10', validTo: '2026-03-25', maxUses: 2 };
  assert.equal((await call('POST', '/admin/promos', { token: admin, body: promo })).status, 201);
  assert.equal((await call('POST', '/admin/promos', { token: admin, body: promo })).status, 409);

  const first = await signUp();
  const order = await call('POST', '/orders', { token: first.token, body: orderBody(LAGMAN, { promoCode: 'nauryz' }) });
  assert.equal(order.body.promoDiscount, 21000);
  assert.equal(order.body.total, 259000);
  const twice = await call('POST', '/orders', { token: first.token, body: orderBody(LAGMAN, { promoCode: 'NAURYZ' }) });
  assert.equal(twice.body.error.code, 'promo_used');

  for (const expected of [201, 422]) {
    const other = await signUp();
    const { status } = await call('POST', '/orders', { token: other.token, body: orderBody(LAGMAN, { promoCode: 'NAURYZ' }) });
    assert.equal(status, expected);
  }
});

test('orders that break the rules are refused', async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const status = async (body) => (await call('POST', '/orders', { token, body })).status;
  assert.equal(await status(orderBody(LAGMAN, { items: [] })), 400);
  assert.equal(await status(orderBody(LAGMAN, { district: 'mars' })), 400);
  assert.equal(await status(orderBody(LAGMAN, { items: [{ dishId: LAGMAN, quantity: 1, modifierIds: [999] }] })), 400);
  assert.equal(await status(orderBody(999)), 422);
  assert.equal(await status(orderBody(4, { items: [{ dishId: 4, quantity: 1 }] })), 422);
});

/** A service with one customer and a way to add a dish with one modifier; prices are in tenge. */
async function startKitchen(t) {
  const service = await startService(t);
  const { call, signUp, adminToken } = service;
  const admin = await adminToken();
  const customer = await signUp();
  const order = (items, extra) => call('POST', '/orders', { token: customer.token, body: orderBody(0, { items, ...extra }) });
  async function addDish(price, extra = 0) {
    const body = { name: 'Kazy', category: 'mains', price, modifiers: [{ name: 'Extra', price: extra }] };
    const { id, modifiers } = (await call('POST', '/admin/dishes', { token: admin, body })).body;
    return { dishId: id, quantity: 1, modifierId: modifiers[0].id };
  }
  /** Orders one portion with the modifier. */
  const orderOne = async (price, extra, details) => {
    const { dishId, quantity, modifierId } = await addDish(price, extra);
    return order([{ dishId, quantity, modifierIds: [modifierId] }], details);
  };
  return { ...service, admin, customer, order, addDish, orderOne };
}

test('REQ-09: a line uses each modifier at most once', async (t) => {
  const { call, customer, order, addDish } = await startKitchen(t);
  const { dishId, modifierId } = await addDish(3000, 500);
  for (const modifierIds of [[modifierId, modifierId], String(modifierId), modifierId, { 0: modifierId }]) {
    const refused = await order([{ dishId, quantity: 1, modifierIds }]);
    assert.equal(refused.status, 400, JSON.stringify(modifierIds));
  }
  assert.deepEqual((await call('GET', '/orders', { token: customer.token })).body.orders, []);

  // Once in each of two lines is allowed.
  const line = { dishId, quantity: 1, modifierIds: [modifierId] };
  const placed = await order([line, line]);
  assert.equal(placed.status, 201);
  assert.equal(placed.body.subtotal, 700000);
});

test('REQ-09: an order has up to 50 lines of 1 to 20 portions', async (t) => {
  const { order, addDish } = await startKitchen(t);
  const { dishId } = await addDish(100);
  const lines = (count) => Array.from({ length: count }, () => ({ dishId, quantity: 1 }));
  const portions = (quantity) => [{ dishId, quantity }, { dishId, quantity: 20 }];
  assert.equal((await order(lines(50))).body.subtotal, 500000);
  assert.equal((await order(lines(51))).status, 400);
  assert.equal((await order(portions(20))).body.subtotal, 400000);
  for (const quantity of [0, 21]) assert.equal((await order(portions(quantity))).status, 400, `${quantity} portions`);
});

test('REQ-09: dishes and modifiers together cost at least 2000 tenge before discounts', async (t) => {
  const { call, admin, customer, orderOne } = await startKitchen(t);
  for (const [price, extra, status] of [
    ['1999.99', 0, 422], [2000, 0, 201], ['2000.01', 0, 201], [1500, '499.99', 422], [1500, 500, 201],
  ]) {
    assert.equal((await orderOne(price, extra)).status, status, `${price} + ${extra}`);
  }

  await call('PATCH', `/admin/users/${customer.id}`, { token: admin, body: { discountPercent: 50 } });
  const discounted = await orderOne(2000);
  assert.equal(discounted.status, 201);
  assert.equal(discounted.body.total, 170000); // 2000 - 50% + 700 for the delivery
});

// Without discounts: REQ-10 and REQ-19 do not agree on what counts when there is one.
test('REQ-10: delivery is free when dishes and modifiers cost 8000 tenge or more', async (t) => {
  const { orderOne } = await startKitchen(t);
  for (const [price, extra, subtotal, fee] of [
    ['7999.99', 0, 799999, 70000], [8000, 0, 800000, 0], ['8000.01', 0, 800001, 0],
    [7000, '999.99', 799999, 70000], [7000, 1000, 800000, 0],
  ]) {
    const { body } = await orderOne(price, extra);
    assert.deepEqual([body.subtotal, body.deliveryFee, body.total], [subtotal, fee, subtotal + fee], `${price} + ${extra}`);
  }
});

test('REQ-17: a promo code works from its minimum order amount on', async (t) => {
  const { call, admin, orderOne } = await startKitchen(t);
  const promo = { code: 'BIG', kind: 'percent', value: 10, validFrom: '2026-03-16', validTo: '2026-03-16', minSubtotal: 3000 };
  assert.equal((await call('POST', '/admin/promos', { token: admin, body: promo })).status, 201);
  assert.equal((await orderOne('2999.99', 0, { promoCode: 'BIG' })).status, 422);
  const placed = await orderOne(3000, 0, { promoCode: 'BIG' });
  assert.equal(placed.status, 201);
  assert.equal(placed.body.promoDiscount, 30000);
});

test('limited dishes run out and come back after a cancellation', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const admin = await adminToken();
  const { body: dish } = await call('POST', '/admin/dishes', {
    token: admin, body: { name: 'Kazy', category: 'mains', price: 5000, stock: 1 },
  });
  const { token } = await signUp();
  const order = await call('POST', '/orders', { token, body: orderBody(dish.id) });
  assert.equal(order.status, 201);
  assert.equal((await call('POST', '/orders', { token, body: orderBody(dish.id) })).status, 409);

  const cancelled = await call('POST', `/orders/${order.body.id}/cancel`, { token });
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal((await call('POST', '/orders', { token, body: orderBody(dish.id) })).status, 201);
});

test('a repeated request with the same key returns the same order', async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const request = { token, body: orderBody(LAGMAN), headers: { 'idempotency-key': 'a1b2c3d4e5' } };
  const first = await call('POST', '/orders', request);
  const second = await call('POST', '/orders', request);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal((await call('GET', '/orders', { token })).body.orders.length, 1);
});

test('REQ-11: a repeated key brings the first order for 24 hours', async (t) => {
  const { call, signUp, advance } = await startService(t, { demoMenu: true });
  const { phone } = await signUp();
  const place = async () => {
    const { body: { accessToken: token } } = await call('POST', '/auth/login', { body: { phone, password: 'correct-horse' } });
    const { status, body } = await call('POST', '/orders', { token, body: orderBody(LAGMAN), headers: { 'idempotency-key': 'a1b2c3d4e5' } });
    return [status, body.id];
  };
  const [, first] = await place();
  advance(24 * 60 * 60 - 1);
  assert.deepEqual(await place(), [200, first]);
  advance(2);
  const [status, second] = await place();
  assert.equal(status, 201);
  assert.notEqual(second, first);
});

test('customers list their own orders page by page', async (t) => {
  const { call, signUp, advance } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const stranger = await signUp();
  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    ids.unshift((await call('POST', '/orders', { token, body: orderBody(LAGMAN) })).body.id);
    advance(40);
  }

  const seen = [];
  let cursor = '';
  do {
    const { body } = await call('GET', `/orders?limit=2${cursor && `&cursor=${cursor}`}`, { token });
    seen.push(...body.orders.map((order) => order.id));
    cursor = body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ids);

  assert.equal((await call('GET', `/orders/${ids[0]}`, { token: stranger.token })).status, 404);
  assert.equal((await call('GET', '/orders', { token: stranger.token })).body.orders.length, 0);
});

test('an unpaid order is cancelled after half an hour', async (t) => {
  const { call, signUp, advance } = await startService(t, { demoMenu: true });
  const account = await signUp();
  let { token } = account;
  const { body: order } = await call('POST', '/orders', { token, body: orderBody(LAGMAN) });
  advance(29 * 60);
  const fresh = await call('POST', '/orders', { token, body: orderBody(LAGMAN) });
  assert.equal((await call('GET', `/orders/${order.id}`, { token })).body.status, 'awaiting_payment');
  advance(60);
  token = (await call('POST', '/auth/refresh', { body: { refreshToken: account.refreshToken } })).body.accessToken;
  await call('POST', '/orders', { token, body: orderBody(LAGMAN) });
  assert.equal((await call('GET', `/orders/${order.id}`, { token })).body.status, 'cancelled');
  assert.equal((await call('GET', `/orders/${fresh.body.id}`, { token })).body.status, 'awaiting_payment');
});
