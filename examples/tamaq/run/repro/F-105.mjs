// F-105: a request that was refused with 408 must not be carried out when its rest arrives.
//
// Clients stall in the middle of a request, once in its head and once in its body, get the 408 and only then send the
// rest, as after a break in the network. A 408 allows them to repeat the request on a new connection, so in the end it
// must have been carried out exactly once. The other way round, whoever has sent the whole request in time is served,
// however long the answer takes and whatever stalls behind it on the same connection.
// Node waits 60 s for a head and 300 s for a request. These two limits are shortened at the moment when the server
// starts to listen, whoever has set them before; nothing else in the service is touched.
import { createHmac, randomUUID } from 'node:crypto';
import { Server, connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { answersIn, broken, call, guard, isRefusal, startService, verdict } from './helper-r8.mjs';

const HEAD_MS = 4000;
const REQUEST_MS = 6000;
const SLOW_S = 10; // the card provider needs longer than any of the limits
const SECRET = 'webhook-secret-of-the-proof';

if (process.env.R8_ROLE === 'service') {
  const { listen } = Server.prototype;
  Server.prototype.listen = function listenWithShortLimits(...args) {
    Object.assign(this, { headersTimeout: HEAD_MS, requestTimeout: REQUEST_MS, connectionsCheckingInterval: 200 });
    return listen.apply(this, args);
  };
  const load = (file) => import(pathToFileURL(join(process.env.SAPA_APP, 'src', file)).href);
  const [{ createApp }, { loadConfig }] = [await load('app.js'), await load('config.js')];
  const config = loadConfig();
  let port;
  const provider = {
    /** Takes the money, answers after the time in the card token, then reports the result (REQ-21). */
    async charge({ paymentId, amount, cardToken }) {
      const chargeId = `ch_${randomUUID()}`;
      await sleep(Number(/^tok_wait_(\d+)$/.exec(cardToken)[1]) * 1000);
      setTimeout(async () => {
        const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { paymentId, chargeId, amount } });
        const time = Math.floor(Date.now() / 1000);
        const signature = createHmac('sha256', SECRET).update(`${time}.${body}`).digest('hex');
        await fetch(`http://127.0.0.1:${port}/webhooks/payments`, {
          method: 'POST', body, headers: { 'content-type': 'application/json', 'x-tamaq-signature': `t=${time},v1=${signature}` },
        });
      }, 20);
      return chargeId;
    },
    async refund() { throw new Error('not used'); },
  };
  ({ port } = await createApp({ ...config, demoMenu: true, passwordCost: { N: 1024, r: 8, p: 1 }, webhookSecret: SECRET, provider }).start(config.port));
  console.log(`http://127.0.0.1:${port}`);
} else {
  guard({ limitMs: 29_000 });
  await measure();
}

async function measure() {
  const port = await startService(fileURLToPath(import.meta.url), { R8_ROLE: 'service' });
  const TENGE = 100;
  const ORDER = { items: [{ dishId: 1, quantity: 1 }], address: 'Abay Ave 10, apt 5', district: 'almaly' };

  let users = 0;
  async function newUser() {
    users += 1;
    const account = { phone: `+7702${String(users).padStart(7, '0')}`, name: 'Aruzhan', password: 'correct-horse' };
    const { status, body } = await call(port, 'POST', '/auth/register', { body: account });
    if (status !== 201) broken(`registration was answered with ${status}`);
    return body.accessToken;
  }
  const wallet = async (token) => (await call(port, 'GET', '/wallet', { token })).body.balance / TENGE;
  const orders = async (token) => (await call(port, 'GET', '/orders', { token })).body.orders;
  async function until(check, what) {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return;
      await sleep(50);
    }
    broken(`${what} did not happen`);
  }

  // Each action has a user of its own; `times` tells how often it has been carried out.
  const ACTIONS = {
    'an order': async () => {
      const token = await newUser();
      return { token, path: '/orders', body: ORDER, status: 201, times: async () => (await orders(token)).length };
    },
    'a top-up by card': async () => {
      const token = await newUser();
      return { token, path: '/wallet/topups', body: { amount: 500, cardToken: 'tok_wait_0' }, status: 202, times: async () => await wallet(token) / 500 };
    },
    'a payment from the wallet': async () => {
      const token = await newUser();
      await call(port, 'POST', '/wallet/topups', { token, body: { amount: 10_000, cardToken: 'tok_wait_0' } });
      await until(async () => await wallet(token) === 10_000, 'the top-up for the wallet payment');
      const { body: order } = await call(port, 'POST', '/orders', { token, body: ORDER });
      return {
        token, path: `/orders/${order.id}/pay`, body: { method: 'wallet' }, status: 202,
        times: async () => (10_000 - await wallet(token)) / (order.total / TENGE),
      };
    },
  };
  const bytesOf = ({ token, path, body }) => {
    const text = JSON.stringify(body);
    return `POST ${path} HTTP/1.1\r\nHost: tamaq\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${text.length}\r\n\r\n${text}`;
  };
  const CUTS = { 'in the head': () => 40, 'in the body': (bytes) => bytes.length - 10 };

  function open() {
    const connection = { answers: [], closed: false };
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    let received = '';
    const close = () => { connection.closed = true; };
    socket.setEncoding('latin1').on('data', (text) => { received += text; connection.answers = answersIn(received); });
    socket.on('end', close).on('close', close).on('error', close);
    connection.send = (text) => { if (socket.writable) socket.write(text); };
    connection.destroy = () => socket.destroy();
    /** Waits for so many answers; fewer come back if the service closes first or the time is over. */
    connection.wait = async (count, ms) => {
      for (const end = performance.now() + ms; connection.answers.length < count && !connection.closed && performance.now() < end;) await sleep(10);
      return connection.answers;
    };
    return connection;
  }
  const show = (answers) => answers.map(({ status }) => status).join(', ') || 'nothing';

  /**
   * The claim: stall, get the 408, send the rest, then repeat the request on a new connection. With `more` the same
   * request follows once more behind the rest: after its "Connection: close" the service must not process that either.
   */
  async function stalled(action, cut, more = false) {
    const name = `${action} cut off ${cut}${more ? ' and a complete one behind its rest' : ''}`;
    const request = await ACTIONS[action]();
    const bytes = bytesOf(request);
    const connection = open();
    connection.send(bytes.slice(0, CUTS[cut](bytes)));
    const [refusal] = await connection.wait(1, 15_000);
    if (!isRefusal(refusal, 408)) broken(`${name}: ${show(connection.answers)} instead of 408, there is nothing to judge`);
    const before = await request.times();
    if (before !== 0) broken(`${name}: carried out ${before} times before its rest was sent`);
    connection.send(bytes.slice(CUTS[cut](bytes)) + (more ? bytes : ''));
    await sleep(1500);
    const late = await request.times();
    const further = connection.answers.slice(1);
    connection.destroy();
    const repeated = await call(port, 'POST', request.path, request);
    if (late === 0 && repeated.status !== request.status) broken(`${name}: the repeated request was answered with ${repeated.status}`);
    if (late === 0) await until(async () => await request.times() > 0, `${name}: the repeated request`);
    await sleep(300);
    const total = await request.times();
    if (late === 0 && total === 1 && further.length === 0) return null;
    return `${name}: carried out ${late} times after the 408, ${further.length === 0 ? 'without an answer' : `then answered with ${show(further)}`}; repeated on a new connection: ${repeated.status}, in all ${total} times`;
  }

  /** Control: a pause in the same place, but complete before the limit. */
  async function inTime(action, cut) {
    const request = await ACTIONS[action]();
    const bytes = bytesOf(request);
    const connection = open();
    connection.send(bytes.slice(0, CUTS[cut](bytes)));
    await sleep(500);
    connection.send(bytes.slice(CUTS[cut](bytes)));
    const [answer] = await connection.wait(1, 10_000);
    connection.destroy();
    if (answer?.status !== request.status) return `${action} with a pause ${cut}, complete in time: answered with ${show(connection.answers)}`;
    await until(async () => await request.times() === 1, `${action} with a pause ${cut}`);
    return null;
  }

  /**
   * Complete in time, but the provider is slow. `cut`: an order behind it on the same connection stalls. Its rest comes
   * either after its 408, or `early`: when its time is over, but the 408 still has to wait for the answer before it.
   * Then the service may refuse the order or serve it, but what it answers has to be true.
   */
  async function slowAnswer({ cut, early } = {}) {
    const token = await newUser();
    const connection = open();
    const name = `a top-up that the provider answers after ${SLOW_S} s${cut ? `, behind it an order cut off ${cut}, its rest ${early ? 'before' : 'after'} the 408` : ''}`;
    connection.send(bytesOf({ token, path: '/wallet/topups', body: { amount: 500, cardToken: `tok_wait_${SLOW_S}` } }));
    let rest = '';
    if (cut) {
      const second = bytesOf({ token, path: '/orders', body: ORDER });
      connection.send(second.slice(0, CUTS[cut](second)));
      rest = second.slice(CUTS[cut](second));
    }
    if (early) {
      await sleep(REQUEST_MS + 1500);
      connection.send(rest);
    }
    const [first, second] = await connection.wait(cut ? 2 : 1, 18_000);
    if (first?.status !== 202) return `${name}: the top-up was answered with ${show(connection.answers)}`;
    await until(async () => await wallet(token) === 500, `${name}: the credit`);
    if (cut && !early) connection.send(rest);
    if (cut) await sleep(1000);
    connection.destroy();
    const { length } = await orders(token);
    if (!cut || length === (second?.status === 201 ? 1 : 0)) return null;
    return `${name}: the answers were ${show(connection.answers)}, and the order was carried out ${length} times`;
  }

  const cases = Object.keys(ACTIONS).flatMap((action) => Object.keys(CUTS).map((cut) => [action, cut]));
  const [late, served] = await Promise.all([
    Promise.all([...cases.map(([action, cut]) => stalled(action, cut)), ...Object.keys(CUTS).map((cut) => stalled('an order', cut, true))]),
    Promise.all([...cases.map(([action, cut]) => inTime(action, cut)), slowAnswer(),
      ...Object.keys(CUTS).flatMap((cut) => [slowAnswer({ cut }), slowAnswer({ cut, early: true })])]),
  ]);
  const wrong = [...late, ...served].filter((text) => text !== null);
  if (wrong.length > 0) {
    await verdict(10, `DEFECT: ${wrong.length} of ${late.length + served.length} cases are wrong (${wrong.join('; ')})`);
  }
  await verdict(0, `CLEAN: in ${late.length} cases nothing was carried out after a 408 (${Object.keys(ACTIONS).join(', ')}; cut off in the head and in the body) and the `
    + `repeated ones were carried out once; all ${served.length} clients that were complete in time got their answer, also a slow one with a stalled request behind it`);
}
