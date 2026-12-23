import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/app.js';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const START = Date.parse('2026-03-16T07:00:00Z');

/** Starts a service with an in-memory database and a clock the test can move. */
export async function startService(t, options = {}) {
  const clock = { ms: START };
  const app = createApp({
    dbPath: ':memory:',
    tokenSecret: 'test-token-secret',
    webhookSecret: 'test-webhook-secret',
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone,
    adminPassword: ADMIN.password,
    clock: () => clock.ms,
    log: () => {},
    ...options,
  });
  const { port } = await app.start(0);
  t.after(() => app.stop());

  async function call(method, path, { token, body, headers = {} } = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const isJson = response.headers.get('content-type').startsWith('application/json');
    return { status: response.status, headers: response.headers, body: isJson ? JSON.parse(text) : text };
  }

  let phones = 0;
  async function signUp(name = 'Aruzhan Saparova') {
    phones += 1;
    const phone = `+7702${String(phones).padStart(7, '0')}`;
    const { body } = await call('POST', '/auth/register', { body: { phone, name, password: 'correct-horse' } });
    return { id: body.user.id, phone, token: body.accessToken, refreshToken: body.refreshToken };
  }

  async function adminToken() {
    const { body } = await call('POST', '/auth/login', { body: ADMIN });
    return body.accessToken;
  }

  async function until(check) {
    for (let i = 0; i < 100; i += 1) {
      const value = await check();
      if (value) return value;
      await sleep(20);
    }
    throw new Error('Condition was not reached in time');
  }

  async function topUp(token, tenge) {
    const { body } = await call('GET', '/wallet', { token });
    await call('POST', '/wallet/topups', { token, body: { amount: tenge, cardToken: 'tok_ok' } });
    await until(async () => (await call('GET', '/wallet', { token })).body.balance > body.balance);
  }

  const advance = (seconds) => { clock.ms += seconds * 1000; };

  return { port, call, signUp, adminToken, until, topUp, advance };
}

export const orderBody = (dishId, extra = {}) => ({
  items: [{ dishId, quantity: 1 }],
  address: 'Abay Ave 10, apt 5',
  district: 'almaly',
  ...extra,
});
