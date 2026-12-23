import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService } from './client.js';

test('a customer registers, signs in and reads the profile', async (t) => {
  const { call } = await startService(t);
  const account = { phone: '8 (702) 111-22-33', name: 'Dana', password: 'long-enough' };

  const registered = await call('POST', '/auth/register', { body: account });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.user.phone, '+77021112233');
  assert.equal(registered.body.user.role, 'customer');

  const again = await call('POST', '/auth/register', { body: { ...account, phone: '+77021112233' } });
  assert.equal(again.status, 409);

  const session = await call('POST', '/auth/login', { body: account });
  assert.equal(session.status, 200);
  const me = await call('GET', '/me', { token: session.body.accessToken });
  assert.equal(me.body.name, 'Dana');
});

test('REQ-01: a password has 8 to 128 characters', async (t) => {
  const { call } = await startService(t);
  let number = 0;
  const register = async (password) => {
    number += 1;
    return (await call('POST', '/auth/register', { body: { phone: `+770211122${10 + number}`, name: 'Dana', password } })).status;
  };
  for (const length of [7, 129]) assert.equal(await register('x'.repeat(length)), 400, `${length} characters`);
  for (const length of [8, 128]) assert.equal(await register('x'.repeat(length)), 201, `${length} characters`);
  for (const password of [undefined, 12345678, Array(8).fill('x')]) assert.equal(await register(password), 400, JSON.stringify(password));
});

test('requests without a valid token are refused', async (t) => {
  const { call, signUp } = await startService(t);
  const { token } = await signUp();
  assert.equal((await call('GET', '/me')).status, 401);
  assert.equal((await call('GET', '/me', { token: `${token}x` })).status, 401);
  assert.equal((await call('GET', '/admin/dishes', { token })).status, 403);
  assert.equal((await call('GET', '/admin/dishes')).status, 401);
  assert.equal((await call('GET', '/courier/orders', { token })).status, 403);
});

test('access tokens expire and refresh tokens work once', async (t) => {
  const { call, signUp, advance } = await startService(t);
  const { token, refreshToken } = await signUp();
  advance(31 * 60);
  assert.equal((await call('GET', '/me', { token })).status, 401);

  const renewed = await call('POST', '/auth/refresh', { body: { refreshToken } });
  assert.equal(renewed.status, 200);
  assert.equal((await call('GET', '/me', { token: renewed.body.accessToken })).status, 200);
  assert.equal((await call('POST', '/auth/refresh', { body: { refreshToken } })).status, 401);
});

test('REQ-02: an access token is valid for 30 minutes and a refresh token for 30 days', async (t) => {
  const { call, signUp, advance } = await startService(t);
  const [early, late] = [await signUp(), await signUp()];
  const refresh = async ({ refreshToken }) => (await call('POST', '/auth/refresh', { body: { refreshToken } })).status;
  const minutes = 60;
  const days = 24 * 60 * minutes;

  advance(30 * minutes - 1);
  assert.equal((await call('GET', '/me', { token: early.token })).status, 200);
  advance(2);
  assert.equal((await call('GET', '/me', { token: early.token })).status, 401);

  advance(30 * days - 30 * minutes - 2);
  assert.equal(await refresh(early), 200);
  advance(2);
  assert.equal(await refresh(late), 401);
});

test('sign-in is paused after five wrong passwords', async (t) => {
  const { call, signUp, advance } = await startService(t);
  const { phone } = await signUp();
  for (let i = 0; i < 5; i += 1) {
    const { status } = await call('POST', '/auth/login', { body: { phone, password: 'wrong-password' } });
    assert.equal(status, 401);
  }
  const right = { phone, password: 'correct-horse' };
  assert.equal((await call('POST', '/auth/login', { body: right })).status, 429);
  advance(15 * 60);
  assert.equal((await call('POST', '/auth/login', { body: right })).status, 200);
});

test('a customer edits the profile and an admin manages accounts', async (t) => {
  const { call, signUp, adminToken } = await startService(t);
  const customer = await signUp();
  const admin = await adminToken();

  const edited = await call('PATCH', '/me', { token: customer.token, body: { name: 'Dana A.', defaultAddress: 'Satpaev 3' } });
  assert.equal(edited.body.name, 'Dana A.');
  assert.equal(edited.body.defaultAddress, 'Satpaev 3');
  await call('PATCH', '/me', { token: customer.token, body: { name: 'Dana', role: 'admin' } });
  assert.equal((await call('GET', '/me', { token: customer.token })).body.role, 'customer');

  const promoted = await call('PATCH', `/admin/users/${customer.id}`, { token: admin, body: { role: 'courier' } });
  assert.equal(promoted.body.role, 'courier');
  await call('PATCH', `/admin/users/${customer.id}`, { token: admin, body: { blocked: true } });
  assert.equal((await call('GET', '/me', { token: customer.token })).status, 401);
});
