import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { clientAddress } from '../src/http/client-address.js';
import { PasswordQueue } from '../src/password-queue.js';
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

test('a tracking link of version 1.4.0 shows its order until it expires and signs nobody in', async (t) => {
  const { call, signUp, advance } = await startService(t, { demoMenu: true });
  const { id, token } = await signUp();
  const { body: order } = await call('POST', '/orders', { token, body: orderBody(2) });
  const oldToken = (claims) => {
    const payload = Buffer.from(JSON.stringify({ sub: id, ...claims })).toString('base64url');
    return `${payload}.${createHmac('sha256', 'test-token-secret').update(payload).digest('base64url')}`;
  };
  const exp = Date.parse('2026-03-17T06:00:00Z') / 1000;
  const link = oldToken({ oid: order.id, exp });
  const tracked = await call('GET', `/track/${link}`);
  assert.deepEqual(Object.keys(tracked.body), ['orderId', 'status', 'courier', 'updatedAt']);
  assert.equal(tracked.body.orderId, order.id);
  assert.equal((await call('GET', '/me', { token: link })).status, 401);
  assert.equal((await call('GET', `/track/${oldToken({ exp })}`)).status, 404);
  advance(23 * 60 * 60);
  assert.equal((await call('GET', `/track/${link}`)).status, 404);
});

test('a tracking link shows only the first name of the courier, whatever blank follows it', async (t) => {
  const { call, signUp, adminToken, topUp } = await startService(t, { demoMenu: true });
  const admin = await adminToken();
  const customer = await signUp();
  const courier = await signUp('Ivan Petrov');
  await call('PATCH', `/admin/users/${courier.id}`, { token: admin, body: { role: 'courier' } });
  await topUp(customer.token, 5000);
  const { body: order } = await call('POST', '/orders', { token: customer.token, body: orderBody(2) });
  await call('POST', `/orders/${order.id}/pay`, { token: customer.token, body: { method: 'wallet' } });
  for (const status of ['cooking', 'ready']) await call('PATCH', `/admin/orders/${order.id}`, { token: admin, body: { status } });
  assert.equal((await call('POST', `/courier/orders/${order.id}/accept`, { token: courier.token })).status, 200);
  const { body: link } = await call('POST', `/orders/${order.id}/share`, { token: customer.token });

  // No-break, narrow, ideographic, zero-width, Hangul filler and Braille blank.
  const blanks = [' ', '\u00a0', '\u202f', '\u3000', '\u200b', '\u3164', '\u2800'];
  for (const name of [...blanks.map((blank) => `Ivan${blank}Petrov`), '\u200bIvan Petrov']) {
    assert.equal((await call('PATCH', '/me', { token: courier.token, body: { name } })).status, 200);
    assert.equal((await call('GET', link.path)).body.courier, 'Ivan', JSON.stringify(name));
  }
  await call('PATCH', '/me', { token: courier.token, body: { name: 'Анна-Мария О’Нил' } });
  assert.equal((await call('GET', link.path)).body.courier, 'Анна-Мария');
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
  const { call, signUp } = await startService(t, { passwordCost: SLOW, passwordLimits: { calculations: 10, patienceMs: 100 } });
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
  const { call } = await startService(t, { passwordCost: SLOW, passwordLimits: { calculations: 2, patienceMs: 100 } });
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

/**
 * Keeps `connections` sign-ins going until stop() and returns their answers. The numbers are always
 * new ones, or come from a pool that is used over and over.
 */
function keepSigningIn(call, connections, { headers = {}, pool = Infinity } = {}) {
  const statuses = [];
  let next = 0;
  let stopped = false;
  const loops = together(connections, async () => {
    while (!stopped) {
      next += 1;
      const body = { phone: strangerPhone(next % pool), password: WRONG };
      statuses.push((await call('POST', '/auth/login', { body, headers })).status);
    }
  });
  return { statuses, stop: () => { stopped = true; return loops; } };
}

test('forty customers register and sign in at the same moment', async (t) => {
  const { call } = await startService(t, { passwordCost: SLOW });
  const accounts = Array.from({ length: 40 }, (_, i) => ({ phone: strangerPhone(i), name: 'Dana', password: RIGHT }));
  const send = (path) => Promise.all(accounts.map(async (body) => (await call('POST', path, { body })).status));
  assert.deepEqual(await send('/auth/register'), Array(40).fill(201));
  assert.deepEqual(await send('/auth/login'), Array(40).fill(200));
});

test('a steady stream of sign-ins for other numbers shuts nobody out', async (t) => {
  const { call, signUp } = await startService(t, { passwordCost: SLOW });
  const { phone } = await signUp();
  const stream = keepSigningIn(call, 30);
  const own = [];
  for (let i = 0; i < 3; i += 1) own.push(await signInWith(call)(phone));
  await stream.stop();
  assert.deepEqual(own, [200, 200, 200]);
  assert.equal(count(stream.statuses, 401), stream.statuses.length);
});

for (const [numbers, pool] of [['new numbers', Infinity], ['the same 400 numbers', 400]]) {
  test(`whoever tries again gets in, however many others keep asking with ${numbers}`, async (t) => {
    const { call, signUp } = await startService(t, {
      passwordCost: SLOW, passwordLimits: { calculations: 10, patienceMs: 200, memoryMs: 600 },
    });
    const { phone } = await signUp();
    const stream = keepSigningIn(call, 60, { pool });
    await sleep(1000);
    const rounds = [];
    for (let round = 0; round < 5; round += 1) {
      let tries = 1;
      for (; await signInWith(call)(phone) !== 200 && tries < 30; tries += 1) await sleep(20);
      rounds.push(tries);
    }
    await stream.stop();
    assert.ok(count(stream.statuses, 503) > 0, 'the stream was too weak to fill the line');
    assert.ok(Math.max(...rounds) <= 6, `tries needed: ${rounds}`);
  });
}

test('with client addresses from the gateway one client cannot use up the places of another', async (t) => {
  const { call, signUp } = await startService(t, {
    passwordCost: SLOW, passwordLimits: { running: 1, calculations: 4, patienceMs: 100 }, clientAddressHeader: 'X-Real-IP',
  });
  const { phone } = await signUp();
  const stream = keepSigningIn(call, 20, { headers: { 'x-real-ip': '203.0.113.7' } });
  await sleep(200);
  const own = [];
  for (let i = 0; i < 5; i += 1) {
    const { status } = await call('POST', '/auth/login', { body: { phone, password: RIGHT }, headers: { 'x-real-ip': '198.51.100.4' } });
    own.push(status);
  }
  await stream.stop();
  assert.ok(count(stream.statuses, 503) > 0, 'the stream was too weak to fill the queue');
  assert.deepEqual(own, Array(5).fill(200));
});

test('the client address header counts only when it is configured and holds an address', () => {
  const from = (value) => ({ headers: { 'x-real-ip': value }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(clientAddress(from('203.0.113.7'), null), '127.0.0.1');
  assert.equal(clientAddress(from('203.0.113.7'), 'X-Real-IP'), '203.0.113.7');
  // A gateway that appends puts its own value last; whatever stands before it came from the client.
  assert.equal(clientAddress(from('6.6.6.6, 2001:db8::7'), 'X-Real-IP'), '2001:db8::7');
  assert.equal(clientAddress(from('anything'), 'X-Real-IP'), '127.0.0.1');
  assert.equal(clientAddress(from(undefined), 'X-Real-IP'), '127.0.0.1');
});

/** Puts calculations into a queue and finishes them by hand. One runs at a time, three have a sure place. */
function handQueue(limits) {
  const queue = new PasswordQueue({
    running: 1, calculations: 3, requests: 100, patienceMs: PATIENCE, memoryMs: 60_000, perNumber: 30, ...limits,
  });
  const started = [];
  const refused = [];
  const finish = new Map();
  const ask = (number, client = 'gateway') => {
    queue.calculate({ number, client }, () => new Promise((done) => { started.push(number); finish.set(number, done); }))
      .catch((err) => refused.push(`${number} ${err.status}`));
    return sleep(1);
  };
  return { ask, started, refused, finish: (number) => { finish.get(number)(); return sleep(1); } };
}
const PATIENCE = 150;
const patienceIsOver = () => sleep(PATIENCE + 50);

test('who waited in vain is ahead of those who came later', async () => {
  const { ask, started, refused, finish } = handQueue();
  for (const number of ['a', 'b', 'c', 'early']) await ask(number);
  assert.deepEqual(refused, []);
  await patienceIsOver();
  assert.deepEqual(refused, ['early 503']);
  await finish('a');
  await ask('late');
  await ask('early');
  await patienceIsOver();
  assert.deepEqual(refused, ['early 503', 'late 503']);
  await finish('b');
  await finish('c');
  assert.deepEqual(started, ['a', 'b', 'c', 'early']);
});

test('a request that moves up in time is served and not refused', async () => {
  const { ask, started, refused, finish } = handQueue();
  for (const number of ['a', 'b', 'c', 'd']) await ask(number);
  await finish('a');
  await patienceIsOver();
  for (const number of ['b', 'c']) await finish(number);
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
  assert.deepEqual(refused, []);
});

test('nothing is gained by a refusal that cost no time, or long ago', async () => {
  const full = handQueue({ requests: 3 });
  for (const number of ['a', 'b', 'c', 'pushy']) await full.ask(number);
  assert.deepEqual(full.refused, ['pushy 503']);
  const forgetful = handQueue({ memoryMs: PATIENCE });
  for (const number of ['a', 'b', 'c', 'pushy']) await forgetful.ask(number);
  await patienceIsOver();
  assert.deepEqual(forgetful.refused, ['pushy 503']);

  for (const { ask, refused, finish } of [full, forgetful]) {
    await finish('a');
    await ask('patient');
    await ask('pushy');
    await patienceIsOver();
    assert.deepEqual(refused, ['pushy 503', 'pushy 503']);
  }
});

test('clients take turns, and the one with the most requests gives way', async () => {
  const { ask, started, refused, finish } = handQueue({ running: 2, calculations: 4 });
  for (const number of ['a', 'b', 'c', 'd']) await ask(number, 'crowd');
  await ask('single', 'other');
  await patienceIsOver();
  assert.deepEqual(refused, ['d 503']);
  await finish('a');
  await finish('single');
  assert.deepEqual(started, ['a', 'b', 'single', 'c']);
});

test('a refusal says when to try again', async (t) => {
  const { call } = await startService(t, { passwordCost: SLOW, passwordLimits: { calculations: 1, patienceMs: 20 } });
  const answers = await together(10, (i) => call('POST', '/auth/login', { body: { phone: strangerPhone(i), password: WRONG } }));
  const refused = answers.find(({ status }) => status === 503);
  assert.equal(refused.headers.get('retry-after'), '1');
  assert.equal(refused.body.error.code, 'busy');
});

/** Sends a body with node:http, which can leave out Content-Length and send a body with any method. */
function sendRaw(port, method, path, { token, body, chunked }) {
  return new Promise((done, fail) => {
    const req = request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': body.length }),
      },
    }, (res) => { res.resume(); res.on('end', () => done(res.statusCode)); });
    req.on('error', fail);
    req.end(body);
  });
}

test('a body over 64 KB is refused on every route, also where no body is expected', async (t) => {
  const { call, port, signUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const { body: order } = await call('POST', '/orders', { token, body: orderBody(2) });
  const tooLarge = Buffer.alloc(64 * 1024 + 1, 'x');
  const own = [
    ['POST', `/orders/${order.id}/share`], ['POST', `/orders/${order.id}/cancel`], ['GET', '/me'], ['GET', '/menu'],
  ];
  for (const chunked of [false, true]) {
    for (const [method, path] of own) {
      assert.equal(await sendRaw(port, method, path, { token, body: tooLarge, chunked }), 413, `${method} ${path}`);
    }
    for (const path of ['/orders/1/share', '/admin/dishes', '/no/such/route']) {
      assert.equal(await sendRaw(port, 'POST', path, { body: tooLarge, chunked }), 413, `${path} without a token`);
    }
  }
  assert.equal((await call('GET', `/orders/${order.id}`, { token })).body.status, 'awaiting_payment');

  const allowed = tooLarge.subarray(1);
  assert.equal(await sendRaw(port, 'POST', `/orders/${order.id}/share`, { token, body: allowed, chunked: true }), 201);
  assert.equal(await sendRaw(port, 'POST', '/orders/1/share', { body: allowed }), 401);
  assert.equal((await call('POST', `/orders/${order.id}/cancel`, { token })).status, 200);
});
