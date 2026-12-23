// Tools for the proofs F-084 to F-087: the service from SAPA_APP in this process, driven over HTTP,
// with a card provider that the proof controls and messages from it that the proof signs itself.
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BROKEN, appDir, delay, request } from './helper-r1.mjs';

export const PASSWORD = 'correct-horse';
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const WEBHOOK_SECRET = 'r6-webhook-secret';

/** A setup step or a control that did not work: the proof is broken, it says nothing about the defect. */
export class Broken extends Error {}

export function must(condition, message) {
  if (!condition) throw new Broken(message);
}

/** Runs a proof; whatever is thrown, in the proof or in the background, ends as BROKEN. */
export function run(main) {
  const fail = (e) => BROKEN(e instanceof Broken ? e.message : `exception: ${e?.stack ?? 'without a text'}`);
  process.on('unhandledRejection', fail);
  process.on('uncaughtException', fail);
  main().catch(fail);
}

export async function until(check, message, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) {
      if (message === null) return null;
      throw new Broken(message);
    }
    await delay(20);
  }
}

/** Calls to the API of a running service. */
export function client(port) {
  return (method, path, { token, body, headers = {} } = {}) => request(port, method, path, {
    timeoutMs: 20000,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Starts the service. `provider.charge` and `provider.refund` may be replaced at any time; by default
 * they accept. `charges` holds what the provider was asked to charge, in order.
 */
export async function startService(options = {}) {
  const { createApp } = await import(pathToFileURL(join(appDir(), 'src', 'app.js')).href);
  const charges = [];
  const provider = {
    charge: async ({ paymentId }) => `ch_${paymentId}`,
    refund: async () => {},
  };
  const app = createApp({
    dbPath: ':memory:',
    tokenSecret: 'r6-token-secret',
    webhookSecret: WEBHOOK_SECRET,
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone,
    adminPassword: ADMIN.password,
    demoMenu: true,
    log: () => {},
    provider: {
      charge: (asked) => { charges.push(asked); return provider.charge(asked); },
      refund: (chargeId, amount) => provider.refund(chargeId, amount),
    },
    ...options,
  });
  const { port } = await app.start(0);
  const call = client(port);

  const signedIn = await call('POST', '/auth/login', { body: ADMIN });
  must(signedIn.status === 200, `the admin cannot sign in: ${signedIn.status}`);
  const admin = signedIn.json.accessToken;

  let phones = 0;
  /** A new account; with a role other than customer an admin gives it. */
  async function signUp(name = 'Aruzhan', role = 'customer') {
    phones += 1;
    const phone = `+7702${String(phones).padStart(7, '0')}`;
    const { status, json, text } = await call('POST', '/auth/register', { body: { phone, name, password: PASSWORD } });
    must(status === 201, `registration of ${JSON.stringify(name)} was answered with ${status}: ${text}`);
    if (role !== 'customer') {
      const changed = await call('PATCH', `/admin/users/${json.user.id}`, { token: admin, body: { role } });
      must(changed.status === 200, `the role was not given: ${changed.status}`);
    }
    return { id: json.user.id, phone, token: json.accessToken };
  }

  async function newOrder(token) {
    const { status, json, text } = await call('POST', '/orders', {
      token, body: { items: [{ dishId: 1, quantity: 1 }], address: 'Abay Ave 10, apt 5', district: 'almaly' },
    });
    must(status === 201, `the order was answered with ${status}: ${text}`);
    return json.id;
  }

  const pay = (token, orderId) =>
    call('POST', `/orders/${orderId}/pay`, { token, body: { method: 'card', cardToken: 'tok_ok' } });

  /** A signed message of the provider about a charge. */
  async function tell(type, { paymentId, amount }, chargeId) {
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { paymentId, chargeId, amount } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
    const { status } = await request(port, 'POST', '/webhooks/payments', {
      timeoutMs: 20000, headers: { 'content-type': 'application/json', 'x-tamaq-signature': `t=${t},v1=${v1}` }, body,
    });
    must(status === 200, `the message of the provider was answered with ${status}`);
  }

  /** An order that was paid by card at the first attempt; returns its number and the payment's. */
  async function paidOrder(token) {
    const orderId = await newOrder(token);
    const paid = await pay(token, orderId);
    must(paid.status === 202, `paying was answered with ${paid.status}: ${paid.text}`);
    await tell('payment.succeeded', charges.at(-1), `ch_${charges.at(-1).paymentId}`);
    const { json } = await call('GET', `/orders/${orderId}`, { token });
    must(json?.status === 'paid' && json.payment?.status === 'succeeded', `a plain payment ended as ${json?.status}/${json?.payment?.status}`);
    return { orderId, paymentId: json.payment.id };
  }

  /** The status of a payment in the lists that accounting sees. */
  async function paymentStatus(id) {
    for (const status of ['pending', 'succeeded', 'failed', 'refund_pending', 'refunded', 'refund_failed']) {
      const { json } = await call('GET', `/admin/payments?status=${status}`, { token: admin });
      if (json?.payments?.some((payment) => payment.id === id)) return status;
    }
    return null;
  }

  return { call, admin, signUp, newOrder, pay, paidOrder, tell, charges, provider, paymentStatus, stop: () => app.stop() };
}
