import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { orderBody, startService } from './client.js';

const RIGHT = 'correct-horse';
const WRONG = 'wrong-password';
// Slow enough for sign-ins sent together to overlap.
const SLOW = { N: 16384, r: 8, p: 1 };

const signInWith = (call) => async (phone, password = RIGHT) =>
  (await call('POST', '/auth/login', { body: { phone, password } })).status;
const together = (count, work) => Promise.all(Array.from({ length: count }, (_, i) => work(i)));
const count = (statuses, status) => statuses.filter((s) => s === status).length;
const strangerPhone = (i) => `+7703${String(i).padStart(7, '0')}`;

test('a tracking link does not sign anyone in', async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const customer = await signUp();
  const { body: order } = await call('POST', '/orders', { token: customer.token, body: orderBody(2) });
  const { body: link } = await call('POST', `/orders/${order.id}/share`, { token: customer.token });
  const linkToken = link.path.replace('/track/', '');

  assert.equal((await call('GET', link.path)).body.orderId, order.id);
  assert.equal((await call('GET', '/me', { token: linkToken })).status, 401);
  assert.equal((await call('PATCH', '/me', { token: linkToken, body: { name: 'Taken Over' } })).status, 401);
  assert.equal((await call('GET', `/orders/${order.id}`, { token: linkToken })).status, 401);
  assert.equal((await call('GET', `/track/${customer.token}`)).status, 404);
});

test('a signed token that does not say what it is for is refused', async (t) => {
  const { call, signUp } = await startService(t);
  const { id } = await signUp();
  const claims = { sub: id, oid: 1, exp: Date.parse('2030-01-01T00:00:00Z') / 1000 };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', 'test-token-secret').update(payload).digest('base64url');
  assert.equal((await call('GET', '/me', { token: `${payload}.${signature}` })).status, 401);
});

test("someone else's receipt looks like a receipt that does not exist", async (t) => {
  const { call, signUp } = await startService(t, { demoMenu: true });
  const owner = await signUp('Dana Owner');
  const stranger = await signUp('Curious Stranger');
  const { body: order } = await call('POST', '/orders', { token: owner.token, body: orderBody(2) });

  const own = await call('GET', `/orders/${order.id}/receipt`, { token: owner.token });
  assert.equal(own.status, 200);
  assert.match(own.body, /Dana Owner/);
  const foreign = await call('GET', `/orders/${order.id}/receipt`, { token: stranger.token });
  const missing = await call('GET', '/orders/999999/receipt', { token: stranger.token });
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign.body, missing.body);
});

test('only an admin sets the personal discount', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const { id, token } = await signUp();

  const edited = await call('PATCH', '/me', { token, body: { name: 'Dana A.', discountPercent: 50, role: 'admin' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.name, 'Dana A.');
  assert.equal(edited.body.discountPercent, 0);
  assert.equal(edited.body.role, 'customer');
  assert.equal((await call('PATCH', '/me', { token, body: { discountPercent: 50 } })).status, 400);
  assert.equal((await call('PATCH', '/me', { token, body: { wallet: 100 } })).status, 400);
  assert.equal((await call('GET', '/me', { token })).body.discountPercent, 0);

  const given = await call('PATCH', `/admin/users/${id}`, { token: await adminToken(), body: { discountPercent: 50 } });
  assert.equal(given.body.discountPercent, 50);
});

test('right passwords sent together are all accepted', async (t) => {
  const { call, signUp } = await startService(t, { passwordCost: SLOW });
  const signIn = signInWith(call);
  const { phone } = await signUp();
  assert.deepEqual(await together(6, () => signIn(phone)), Array(6).fill(200));

  for (let i = 0; i < 4; i += 1) assert.equal(await signIn(phone, WRONG), 401);
  assert.deepEqual(await together(2, () => signIn(phone)), [200, 200]);
});

test('of many wrong passwords sent together five are checked', async (t) => {
  const { call, signUp } = await startService(t, { passwordCost: SLOW });
  const signIn = signInWith(call);
  const { phone } = await signUp();
  for (const number of [phone, strangerPhone(1)]) {
    const statuses = await together(20, () => signIn(number, WRONG));
    assert.equal(count(statuses, 401), 5);
    assert.equal(count(statuses, 429), 15);
  }
});

test('a successful sign-in does not forgive the failed ones', async (t) => {
  const { call, signUp, advance } = await startService(t);
  const signIn = signInWith(call);
  const { phone } = await signUp();
  for (let i = 0; i < 4; i += 1) assert.equal(await signIn(phone, WRONG), 401);
  assert.equal(await signIn(phone), 200);
  assert.equal(await signIn(phone, WRONG), 401);
  assert.equal(await signIn(phone, WRONG), 429);
  assert.equal(await signIn(phone), 429);
  advance(15 * 60);
  assert.equal(await signIn(phone), 200);
});

test('no 15 minutes hold more than five failed attempts', async (t) => {
  const { call, signUp, advance } = await startService(t);
  const signIn = signInWith(call);
  const { phone } = await signUp();
  assert.equal(await signIn(phone, WRONG), 401);
  advance(890);
  for (let i = 0; i < 4; i += 1) assert.equal(await signIn(phone, WRONG), 401);
  assert.equal(await signIn(phone), 429);
  advance(11);
  assert.equal(await signIn(phone, WRONG), 401);
  assert.equal(await signIn(phone, WRONG), 429);
  advance(889);
  assert.equal(await signIn(phone), 200);
});

test('a blocked account answers like a number without an account', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const signIn = signInWith(call);
  const { id, phone } = await signUp();
  await call('PATCH', `/admin/users/${id}`, { token: await adminToken(), body: { blocked: true } });
  for (const number of [phone, strangerPhone(1)]) {
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push(await signIn(number));
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  }
});

test('a burst of sign-ins for different numbers is refused early', async (t) => {
  const { call, signUp } = await startService(t, { passwordCost: SLOW });
  const signIn = signInWith(call);
  const { phone } = await signUp();
  const statuses = await together(80, (i) => signIn(strangerPhone(i), WRONG));
  assert.ok(count(statuses, 503) > 0, 'nothing was refused');
  assert.equal(count(statuses, 401) + count(statuses, 503), 80);
  assert.equal(await signIn(phone), 200);

  const refused = strangerPhone(statuses.indexOf(503));
  for (let i = 0; i < 5; i += 1) assert.equal(await signIn(refused, WRONG), 401);
  assert.equal(await signIn(refused, WRONG), 429);
});

test('registrations count towards the same limit', async (t) => {
  const { call } = await startService(t, { passwordCost: SLOW, passwordLimits: { calculations: 2 } });
  const register = async (i) =>
    (await call('POST', '/auth/register', { body: { phone: strangerPhone(i), name: 'Dana', password: RIGHT } })).status;
  const statuses = await together(20, register);
  assert.ok(count(statuses, 503) > 0, 'nothing was refused');
  assert.equal(count(statuses, 201) + count(statuses, 503), 20);
  assert.equal(await register(statuses.indexOf(503)), 201);
});

test('the line of sign-ins for one number is limited and holds up nobody else', async (t) => {
  const { call, signUp } = await startService(t, { passwordCost: SLOW, passwordLimits: { calculations: 2, perNumber: 3 } });
  const signIn = signInWith(call);
  const [busy, other] = [await signUp(), await signUp()];
  const [statuses, neighbour] = await Promise.all([together(20, () => signIn(busy.phone)), signIn(other.phone)]);
  assert.ok(count(statuses, 503) > 0, 'nothing was refused');
  assert.equal(count(statuses, 200) + count(statuses, 503), 20);
  assert.equal(neighbour, 200);
  assert.equal(await signIn(busy.phone), 200);
});
