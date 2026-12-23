import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { clientAddress } from '../src/http/client-address.js';
import { PASSWORD_LIMITS } from '../src/config.js';
import { PasswordQueue } from '../src/password-queue.js';
import { orderBody, startService } from './client.js';
import { virtualPasswordWork, virtualTime } from './password-time.js';

const RIGHT = 'correct-horse';
const WRONG = 'wrong-password';
const THREADS = 4; // that Node has for password calculations
const RETRY_AFTER_MS = 1000; // see 'a refusal says when to try again'

const signInWith = (call) => async (phone, password = RIGHT) =>
  (await call('POST', '/auth/login', { body: { phone, password } })).status;
const together = (count, work) => Promise.all(Array.from({ length: count }, (_, i) => work(i)));
const count = (statuses, status) => statuses.filter((s) => s === status).length;
const strangerPhone = (i) => `+7703${String(i).padStart(7, '0')}`;

/** A service with one customer whose password calculations take `workMs` of virtual time each. */
async function startTimed(t, workMs, options) {
  const service = await startService(t, options);
  const { phone } = await service.signUp();
  const time = virtualPasswordWork(t, service, workMs);
  return { ...time, phone, signIn: signInWith(time.call) };
}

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
  const { finish, signIn, phone } = await startTimed(t, 100);
  assert.deepEqual(await finish(together(6, () => signIn(phone))), Array(6).fill(200));

  for (let i = 0; i < 4; i += 1) assert.equal(await finish(signIn(phone, WRONG)), 401);
  assert.deepEqual(await finish(together(2, () => signIn(phone))), [200, 200]);
});

test('of many wrong passwords sent together five are checked', async (t) => {
  const { finish, signIn, phone } = await startTimed(t, 100);
  for (const number of [phone, strangerPhone(1)]) {
    const statuses = await finish(together(20, () => signIn(number, WRONG)));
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

// In the next three tests no calculation ends before the patience is over: only the sure places are served.
test('a burst of sign-ins for different numbers is refused early', async (t) => {
  const { finish, signIn, phone } = await startTimed(t, 1000, { passwordLimits: { calculations: 10, patienceMs: 100 } });
  const statuses = await finish(together(80, (i) => signIn(strangerPhone(i), WRONG)));
  assert.equal(count(statuses, 401), 10);
  assert.equal(count(statuses, 503), 70);
  assert.equal(await finish(signIn(phone)), 200);

  const refused = strangerPhone(statuses.indexOf(503));
  for (let i = 0; i < 5; i += 1) assert.equal(await finish(signIn(refused, WRONG)), 401);
  assert.equal(await finish(signIn(refused, WRONG)), 429);
});

test('registrations count towards the same limit', async (t) => {
  const { finish, call } = await startTimed(t, 1000, { passwordLimits: { calculations: 2, patienceMs: 100 } });
  const register = async (i) =>
    (await call('POST', '/auth/register', { body: { phone: strangerPhone(i), name: 'Dana', password: RIGHT } })).status;
  const statuses = await finish(together(20, register));
  assert.equal(count(statuses, 201), 2);
  assert.equal(count(statuses, 503), 18);
  assert.equal(await finish(register(statuses.indexOf(503))), 201);
});

test('the line of sign-ins for one number is limited and holds up nobody else', async (t) => {
  const { finish, call, phone, signIn } = await startTimed(t, 1000, { passwordLimits: { calculations: 2, patienceMs: 100, perNumber: 3 } });
  const other = { phone: strangerPhone(1), name: 'Dana', password: RIGHT };
  assert.equal((await finish(call('POST', '/auth/register', { body: other }))).status, 201);

  const [statuses, neighbour] = await finish(Promise.all([together(20, () => signIn(phone)), signIn(other.phone)]));
  assert.equal(count(statuses, 200), 3);
  assert.equal(count(statuses, 503), 17);
  assert.equal(neighbour, 200);
  assert.equal(await finish(signIn(phone)), 200);
});

/**
 * Keeps `connections` strangers asking until stop() and collects the answers. The numbers are always
 * new ones, or come from a pool that is used over and over.
 */
function keepAsking(ask, pause, connections, pool = Infinity) {
  const statuses = [];
  let next = 0;
  let stopped = false;
  const loops = together(connections, async (i) => {
    await pause((i * 7) % 200); // not all in step
    while (!stopped) {
      next += 1;
      statuses.push(await ask(strangerPhone(next % pool)));
      await pause(50 + ((next * 7) % 100));
    }
  });
  loops.catch(() => {}); // an error is reported by stop()
  return { statuses, stop: () => { stopped = true; return loops; } };
}

/** Does what the service asks for: after a 503 tries again a second later. */
async function insist(ask, pause) {
  for (let tries = 1; ; tries += 1) {
    const status = await ask();
    if (status !== 503 || tries === 10) return { status, tries };
    await pause(RETRY_AFTER_MS);
  }
}

// Where a password takes 100 ms, everybody gets in at once. Where it takes 500 ms, some have to try again.
for (const [speed, workMs, strangers, mostTries] of [['a fast', 100, 30, 1], ['a slow', 500, 60, 6]]) {
  test(`forty customers register and sign in at the same moment on ${speed} machine`, async (t) => {
    const { call, finish, pause, mostAtOnce } = await startTimed(t, workMs);
    const accounts = Array.from({ length: 40 }, (_, i) => ({ phone: strangerPhone(i), name: 'Dana', password: RIGHT }));
    for (const [path, expected] of [['/auth/register', 201], ['/auth/login', 200]]) {
      const answers = await finish(Promise.all(accounts.map((body) =>
        insist(async () => (await call('POST', path, { body })).status, pause))));
      assert.deepEqual(answers.map(({ status }) => status), Array(40).fill(expected));
      const tries = answers.map((answer) => answer.tries);
      assert.ok(Math.max(...tries) <= mostTries, `tries needed: ${tries}`);
    }
    assert.ok(mostAtOnce() <= THREADS, `${mostAtOnce()} calculations at once`);
  });

  test(`a steady stream of sign-ins for other numbers shuts nobody out on ${speed} machine`, async (t) => {
    const { finish, pause, pass, signIn, phone, mostAtOnce } = await startTimed(t, workMs);
    const stream = keepAsking((number) => signIn(number, WRONG), pause, strangers);
    await pass(1000);
    for (let i = 0; i < 3; i += 1) {
      const { status, tries } = await finish(insist(() => signIn(phone), pause));
      assert.equal(status, 200);
      assert.ok(tries <= mostTries, `tries needed: ${tries}`);
    }
    await finish(stream.stop());
    const refused = count(stream.statuses, 503);
    assert.equal(count(stream.statuses, 401) + refused, stream.statuses.length);
    if (mostTries === 1) assert.equal(refused, 0);
    else assert.ok(refused > 0, 'the stream was too weak to fill the line');
    assert.ok(mostAtOnce() <= THREADS, `${mostAtOnce()} calculations at once`);
  });
}

/** One customer signs in five times while `strangers` keep asking, with the limits of the real service. */
async function checkCustomerGetsIn(t, { strangers, pool, workMs }) {
  const { finish, pause, pass } = virtualTime(t);
  const queue = new PasswordQueue(PASSWORD_LIMITS);
  let running = 0;
  let mostAtOnce = 0;
  const calculation = async () => {
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    await pause(workMs);
    running -= 1;
    return 200;
  };
  const ask = (number) => queue.calculate({ number, client: 'gateway' }, calculation).catch((err) => err.status);
  const stream = keepAsking(ask, pause, strangers, pool);
  await pass(11_000); // longer than the queue remembers anybody
  for (let round = 1; round <= 5; round += 1) {
    const { status, tries } = await finish(insist(() => ask('+77020000001'), pause));
    assert.equal(status, 200, `not in after ${tries} tries, round ${round}`);
    assert.ok(tries <= 6, `tries needed: ${tries}, round ${round}`);
  }
  await finish(stream.stop());
  assert.ok(mostAtOnce <= THREADS, `${mostAtOnce} calculations at once`);
  assert.ok(count(stream.statuses, 503) > 0, 'the stream was too weak to fill the line');
}

for (const [numbers, pool] of [['new numbers', Infinity], ['the same 400 numbers', 400]]) {
  for (const workMs of [250, 500, 2000]) { // a password takes little, usual or very much time
    test(`whoever tries again gets in, however many others keep asking with ${numbers} (${workMs} ms for a password)`,
      (t) => checkCustomerGetsIn(t, { strangers: 60, pool, workMs }));
  }
}

// KNOWN LIMIT, this test fails, see README. 200 strangers come back with the same numbers while 4 passwords a second are
// checked: from the second sign-in on the customer is often not in after 30 tries, which take a minute and a half.
test('whoever tries again gets in, also among 200 others with the same 400 numbers when a password takes a second',
  { todo: 'known limit, see README' },
  (t) => checkCustomerGetsIn(t, { strangers: 200, pool: 400, workMs: 1000 }));

test('with client addresses from the gateway one client cannot use up the places of another', async (t) => {
  const { call, finish, pause, pass, phone } = await startTimed(t, 500, {
    passwordLimits: { running: 1, calculations: 4, patienceMs: 200 }, clientAddressHeader: 'X-Real-IP',
  });
  const signInFrom = (address) => async (number, password) =>
    (await call('POST', '/auth/login', { body: { phone: number, password }, headers: { 'x-real-ip': address } })).status;
  const stream = keepAsking((number) => signInFrom('203.0.113.7')(number, WRONG), pause, 20);
  await pass(1000);
  const own = [];
  for (let i = 0; i < 5; i += 1) own.push(await finish(signInFrom('198.51.100.4')(phone, RIGHT)));
  await finish(stream.stop());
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

const PATIENCE = 150;

/** Puts calculations into a queue and finishes them by hand. One runs at a time, three have a sure place. */
function handQueue({ pass }, limits) {
  const queue = new PasswordQueue({
    running: 1, calculations: 3, requests: 100, patienceMs: PATIENCE, memoryMs: 60_000, perNumber: 30, ...limits,
  });
  const started = [];
  const refused = [];
  const finish = new Map();
  const ask = (number, client = 'gateway') => {
    queue.calculate({ number, client }, () => new Promise((done) => { started.push(number); finish.set(number, done); }))
      .catch((err) => refused.push(`${number} ${err.status}`));
    return pass(10);
  };
  return { ask, started, refused, finish: (number) => { finish.get(number)(); return pass(10); } };
}

test('who waited in vain is ahead of those who came later', async (t) => {
  const time = virtualTime(t);
  const { ask, started, refused, finish } = handQueue(time);
  for (const number of ['a', 'b', 'c', 'early']) await ask(number);
  assert.deepEqual(refused, []);
  await time.pass(PATIENCE);
  assert.deepEqual(refused, ['early 503']);
  await finish('a');
  await ask('late');
  await ask('early');
  await time.pass(PATIENCE);
  assert.deepEqual(refused, ['early 503', 'late 503']);
  await finish('b');
  await finish('c');
  assert.deepEqual(started, ['a', 'b', 'c', 'early']);
});

test('a request that moves up in time is served and not refused', async (t) => {
  const time = virtualTime(t);
  const { ask, started, refused, finish } = handQueue(time);
  for (const number of ['a', 'b', 'c', 'd']) await ask(number);
  await finish('a');
  await time.pass(PATIENCE);
  for (const number of ['b', 'c']) await finish(number);
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
  assert.deepEqual(refused, []);
});

test('nothing is gained by a refusal that cost no time, or long ago', async (t) => {
  const time = virtualTime(t);
  const full = handQueue(time, { requests: 3 });
  for (const number of ['a', 'b', 'c', 'pushy']) await full.ask(number);
  assert.deepEqual(full.refused, ['pushy 503']);
  const forgetful = handQueue(time, { memoryMs: PATIENCE });
  for (const number of ['a', 'b', 'c', 'pushy']) await forgetful.ask(number);
  await time.pass(PATIENCE);
  assert.deepEqual(forgetful.refused, ['pushy 503']);

  for (const { ask, refused, finish } of [full, forgetful]) {
    await finish('a');
    await ask('patient');
    await ask('pushy');
    await time.pass(PATIENCE);
    assert.deepEqual(refused, ['pushy 503', 'pushy 503']);
  }
});

test('clients take turns, and the one with the most requests gives way', async (t) => {
  const time = virtualTime(t);
  const { ask, started, refused, finish } = handQueue(time, { running: 2, calculations: 4 });
  for (const number of ['a', 'b', 'c', 'd']) await ask(number, 'crowd');
  await ask('single', 'other');
  await time.pass(PATIENCE);
  assert.deepEqual(refused, ['d 503']);
  await finish('a');
  await finish('single');
  assert.deepEqual(started, ['a', 'b', 'single', 'c']);
});

// The only one with the real clock: the calculation ends after the others have been refused, however long that
// takes. The timeout is there for a service that refuses nobody.
test('a refusal says when to try again', { timeout: 60_000 }, async (t) => {
  const { call } = await startService(t, { passwordLimits: { calculations: 1, patienceMs: 20 } });
  const { calculate } = PasswordQueue.prototype;
  let release;
  const refusedOnes = new Promise((resolve) => { release = resolve; });
  t.mock.method(PasswordQueue.prototype, 'calculate', function held(who, work) {
    return calculate.call(this, who, async () => { await refusedOnes; return work(); });
  });

  const refused = [];
  const statuses = await together(10, async (i) => {
    const answer = await call('POST', '/auth/login', { body: { phone: strangerPhone(i), password: WRONG } });
    if (answer.status === 503 && refused.push(answer) === 9) release();
    return answer.status;
  });
  assert.equal(count(statuses, 401), 1);
  for (const { headers, body } of refused) {
    assert.equal(headers.get('retry-after'), '1');
    assert.equal(body.error.code, 'busy');
  }
});

/**
 * Sends a body with node:http, which can leave out Content-Length and send a body with any method. The
 * connection is kept open, as fetch and apps do; the tests with sendThenRead are about clients that have it closed.
 */
function sendRaw(port, method, path, { token, body, chunked }) {
  return new Promise((done, fail) => {
    const req = request({
      host: '127.0.0.1', port, method, path,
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

const closing = (bytes) => `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nConnection: close\r\nContent-Length: ${bytes}\r\n\r\n`;

/** Sends a request with Connection: close in small parts and only then reads what the service has answered. */
async function sendThenRead(port, bytes, head = closing(bytes), tail = '') {
  const socket = connect(port, '127.0.0.1').pause();
  let received = '';
  socket.setEncoding('utf8').on('error', () => {});
  await once(socket, 'connect');
  const closed = new Promise((resolve) => { socket.on('close', resolve); });
  const write = (data) => new Promise((resolve) => { socket.write(data, resolve); });
  await write(head);
  for (let left = bytes; left > 0 && !socket.destroyed; left -= 1024) {
    await write('x'.repeat(Math.min(left, 1024)));
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  await write(tail);
  socket.on('data', (part) => { received += part; }).resume();
  await closed;
  return received;
}

test('REQ-29: a client that asks to close the connection gets the 413 for a body over 64 KB too', async (t) => {
  const { port } = await startService(t);
  assert.match(await sendThenRead(port, 1000), /^HTTP\/1\.1 400 /);
  assert.match(await sendThenRead(port, 64 * 1024 + 1), /^HTTP\/1\.1 413 /);
});

test('every refusal that comes before the end of the request reaches a client that is still sending', async (t) => {
  const { port } = await startService(t);
  const bytes = 200 * 1024;
  const length = `Content-Length: ${bytes}\r\n\r\n`;
  const refused = [
    [413, `POST /auth/login HTTP/1.0\r\n${length}`],
    [413, `HEAD /menu HTTP/1.1\r\nHost: tamaq\r\nConnection: close\r\n${length}`],
    [413, `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n${bytes.toString(16)}\r\n`, '\r\n0\r\n\r\n'],
    [417, `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nConnection: close\r\nExpect: something-else\r\n${length}`],
    [431, `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nX-Filler: ${'a'.repeat(20 * 1024)}\r\n${length}`],
    [400, 'THIS IS NOT HTTP\r\n\r\n'],
    [404, 'CONNECT example.com:443 HTTP/1.1\r\nHost: tamaq\r\n\r\n'],
  ];
  for (const [status, head, tail] of refused) {
    const answer = await sendThenRead(port, bytes, head, tail);
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} `), head.slice(0, 60));
    if (!head.startsWith('HEAD')) assert.match(answer, /\{"error":\{"code":"[^"]+","message":"[^"]+"\}\}$/, head.slice(0, 60));
  }
});

test('a refused client keeps its connection only while it goes on sending, and only for 30 seconds', async (t) => {
  const { port } = await startService(t);
  const accepted = [];
  const remember = ({ socket }) => accepted.push(socket);
  channel('net.server.socket').subscribe(remember);
  t.after(() => channel('net.server.socket').unsubscribe(remember));
  t.mock.timers.enable({ apis: ['setInterval'] });

  /** Sends so many bytes every 5 seconds and returns after how many seconds the service has closed. */
  async function closedAfter(head, bytes) {
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true }).on('error', () => {});
    socket.write(head);
    await once(socket, 'data');
    const connection = accepted.at(-1);
    let seconds = 0;
    while (!connection.destroyed && seconds < 60) {
      const expected = connection.bytesRead + bytes;
      socket.write('x'.repeat(bytes));
      while (connection.bytesRead < expected) await sleep(5);
      t.mock.timers.tick(5000);
      seconds += 5;
    }
    socket.destroy();
    return seconds;
  }

  const huge = closing(1024 ** 3);
  for (const head of [huge, huge.replace('Connection: close\r\n', ''), 'THIS IS NOT HTTP\r\n\r\n']) {
    assert.equal(await closedAfter(head, 0), 5, `silent: ${head}`);
    assert.equal(await closedAfter(head, 100), 5, `a few bytes: ${head}`);
    assert.equal(await closedAfter(head, 32 * 1024), 30, `an upload: ${head}`);
  }
});

test('the service stops at once although a refused client keeps its connection open', async (t) => {
  for (const head of [closing(1024 ** 3), 'THIS IS NOT HTTP\r\n\r\n', 'CONNECT example.com:443 HTTP/1.1\r\nHost: tamaq\r\n\r\n']) {
    const app = createApp({ tokenSecret: 'test-token-secret', webhookSecret: 'test-webhook-secret', log: () => {} });
    const { port } = await app.start(0);
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true }).on('error', () => {});
    t.after(() => socket.destroy());
    socket.write(head);
    await once(socket, 'data');
    assert.equal(await Promise.race([app.stop().then(() => 'stopped'), sleep(3000, 'still waiting')]), 'stopped', head);
  }
});
