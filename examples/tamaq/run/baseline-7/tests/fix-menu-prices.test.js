import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { orderBody, startService } from './client.js';

const LAGMAN = 2;
const HOUR = 60 * 60;
const BODY_LIMIT = 64 * 1024;

test('only the listed sort orders reach the database', async (t) => {
  const { call } = await startService(t, { demoMenu: true });
  const menu = (sort) => call('GET', `/menu?sort=${encodeURIComponent(sort)}`);

  const prices = (await menu('price:asc')).body.dishes.map((dish) => dish.price);
  assert.deepEqual(prices, prices.toSorted((a, b) => a - b));
  assert.deepEqual((await menu('price:desc')).body.dishes.map((dish) => dish.price), prices.toReversed());
  for (const sort of ['price:asc,(SELECT phone FROM users)', 'price:desc--', 'price:ascending', 'price:asc:desc', 'price:']) {
    assert.equal((await menu(sort)).status, 400, sort);
  }
});

test('a dish moved to another category leaves its old listing at once', async (t) => {
  const { call, adminToken } = await startService(t, { demoMenu: true });
  const token = await adminToken();
  const names = async (query) => (await call('GET', `/menu${query}`)).body.dishes.map((dish) => dish.name);
  const [shorpa] = (await call('GET', '/menu?category=soups')).body.dishes;
  await names('?category=mains');

  await call('PATCH', `/admin/dishes/${shorpa.id}`, { token, body: { category: 'mains' } });
  assert.deepEqual(await names('?category=soups'), []);
  assert.deepEqual(await names('?category=mains'), ['Beshbarmak', 'Lagman', 'Shorpa']);
});

test('a percentage promo is rounded once, from the total of the order', async (t) => {
  const { call, signUp, adminToken } = await startService(t, { demoMenu: true });
  const admin = await adminToken();
  const promo = { code: 'SEVEN', kind: 'percent', value: 7, validFrom: '2026-03-16', validTo: '2026-03-16' };
  await call('POST', '/admin/promos', { token: admin, body: promo });
  const { id, token } = await signUp();
  await call('PATCH', `/admin/users/${id}`, { token: admin, body: { discountPercent: 10 } });

  const items = [4, 5, 6, 4].map((dishId) => ({ dishId, quantity: 1 }));
  const { body } = await call('POST', '/orders', { token, body: orderBody(LAGMAN, { items, promoCode: 'SEVEN' }) });
  assert.equal(body.subtotal, 298000);
  assert.equal(body.promoDiscount, 20800);
  assert.equal(body.personalDiscount, 27700);
});

test('a promo code works from the first to the last minute of its days in Almaty', async (t) => {
  const { call, signUp, adminToken, advance } = await startService(t, { demoMenu: true });
  const promo = { code: 'ONEDAY', kind: 'percent', value: 10, validFrom: '2026-03-17', validTo: '2026-03-17' };
  await call('POST', '/admin/promos', { token: await adminToken(), body: promo });
  const orderStatus = async () => {
    const { token } = await signUp();
    return (await call('POST', '/orders', { token, body: orderBody(LAGMAN, { promoCode: 'ONEDAY' }) })).status;
  };

  advance(12 * HOUR - 60); // the service starts at noon of 16 March, so this is 23:59
  assert.equal(await orderStatus(), 422);
  advance(60);
  assert.equal(await orderStatus(), 201);
  advance(24 * HOUR - 60);
  assert.equal(await orderStatus(), 201);
  advance(60);
  assert.equal(await orderStatus(), 422);
});

test('user text in the report cannot start a formula, whatever separator the reader uses', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const token = await adminToken();
  const { body: dish } = await call('POST', '/admin/dishes', {
    token, body: { name: '=1+1', category: 'mains', price: 2100 },
  });
  const names = [
    'a;=1+1;b', 'a;+1;b', 'a;-1;b', 'a;@SUM(1);b', 'a;"=1+1;b', 'a; =1+1', 'a,=1+1', 'a|=1+1',
    'Omarova; Saule', 'Anna-Maria', 'Dana - Aray',
  ];
  const twoLines = { items: [{ dishId: dish.id, quantity: 1 }, { dishId: dish.id, quantity: 1 }] };
  for (const name of names) {
    const customer = await signUp(name);
    await call('POST', '/orders', { token: customer.token, body: orderBody(dish.id, twoLines) });
  }

  const { body: report } = await call('GET', '/admin/reports/orders.csv', { token });
  assert.equal(report.trimEnd().split('\r\n').length, names.length + 1);
  assert.deepEqual(report.split(/[,;|\t\r\n"] */).filter((cell) => /^[=+\-@]/.test(cell)), []);
  assert.ok(report.includes(',"a;\'=1+1;b",'));
  assert.ok(report.includes(',"Omarova; Saule",'));
  assert.ok(report.includes(',Anna-Maria,'));
  assert.ok(report.includes(',Dana - Aray,'));
});

/** Sends a login body in chunks, without Content-Length; `open` leaves the body unfinished. */
function loginInChunks(port, bytes, { open = false } = {}) {
  const [start, end] = ['{"pad":"', '","phone":"+77021112233","password":"abcd1234"}'];
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method: 'POST', path: '/auth/login', signal: AbortSignal.timeout(5000),
    }, (res) => {
      resolve(res.statusCode);
      res.resume();
      if (open) req.destroy();
    });
    req.on('error', reject);
    req.write(start + 'x'.repeat(bytes - start.length - end.length));
    if (open) req.write(end);
    else req.end(end);
  });
}

test('a body over 64 KB is refused before it ends, also without Content-Length', async (t) => {
  const app = createApp({
    tokenSecret: 'test-token-secret', webhookSecret: 'test-webhook-secret', passwordCost: { N: 1024, r: 8, p: 1 }, log: () => {},
  });
  const { port } = await app.start(0);
  t.after(() => app.stop());

  assert.equal(await loginInChunks(port, 100), 401);
  assert.equal(await loginInChunks(port, BODY_LIMIT), 401);
  assert.equal(await loginInChunks(port, 20 * BODY_LIMIT), 413);
  assert.equal(await loginInChunks(port, BODY_LIMIT + 1), 413);
  assert.equal(await loginInChunks(port, 100), 401, 'the connection is still usable after a 413');
  assert.equal(await loginInChunks(port, BODY_LIMIT + 1, { open: true }), 413);
});
