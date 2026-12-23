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
