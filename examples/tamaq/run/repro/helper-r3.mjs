// Shared by the proofs of reproducer-3. Starts the service from SAPA_APP on a free loopback port.
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
export const PASSWORD = 'correct-horse';
export const LAGMAN = 2; // 2100 tenge in the demo menu

/** A precondition of the experiment. When it fails the proof is broken, not the project. */
export function control(condition, message) {
  if (!condition) throw new Error(`control failed: ${message}`);
}

export async function startService(options = {}) {
  if (!process.env.SAPA_APP) throw new Error('SAPA_APP is not set');
  const { createApp } = await import(pathToFileURL(join(process.env.SAPA_APP, 'src', 'app.js')).href);
  const app = createApp({
    dbPath: ':memory:',
    tokenSecret: 'proof-token-secret',
    webhookSecret: 'proof-webhook-secret',
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone,
    adminPassword: ADMIN.password,
    demoMenu: true,
    log: () => {},
    ...options,
  });
  const { port } = await app.start(0);
  const base = `http://127.0.0.1:${port}`;

  async function call(method, path, { token, body, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    const json = (response.headers.get('content-type') ?? '').startsWith('application/json');
    return { status: response.status, body: json ? JSON.parse(text) : text };
  }

  let phones = 0;
  async function signUp(name = 'Aruzhan Saparova') {
    phones += 1;
    const phone = `+7702${String(phones).padStart(7, '0')}`;
    const { status, body } = await call('POST', '/auth/register', { body: { phone, name, password: PASSWORD } });
    control(status === 201, `registration answered ${status}`);
    return { id: body.user.id, phone, name, token: body.accessToken, refreshToken: body.refreshToken };
  }

  async function adminToken() {
    const { status, body } = await call('POST', '/auth/login', { body: ADMIN });
    control(status === 200, `admin sign-in answered ${status}`);
    return body.accessToken;
  }

  const order = (token, items, extra = {}) => call('POST', '/orders', {
    token, body: { items, address: 'Abay Ave 10, apt 5', district: 'almaly', ...extra },
  });

  control((await call('GET', '/health')).status === 200, 'the service does not answer /health');
  return { base, call, signUp, adminToken, order, db: app.db, stop: () => app.stop() };
}

export async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`control failed: timed out waiting for ${what}`);
}

/**
 * Runs one proof. `experiment` returns { defect: true|false, seen: text }; anything else, any
 * exception and any timeout end with code 2, so a broken proof never looks like a verdict.
 */
export async function prove(experiment) {
  const watchdog = setTimeout(() => {
    console.log('BROKEN: the proof did not finish in 25 seconds');
    process.exit(2);
  }, 25_000);
  const cleanups = [];
  let code = 2;
  let line;
  try {
    const { defect, seen, undecided } = await experiment((cleanup) => cleanups.push(cleanup));
    if (undecided) [code, line] = [3, `UNDECIDED: ${seen}`];
    else if (defect === true) [code, line] = [10, `DEFECT: ${seen}`];
    else if (defect === false) [code, line] = [0, `CLEAN: ${seen}`];
    else line = 'BROKEN: the experiment gave no verdict';
  } catch (err) {
    line = `BROKEN: ${err.stack}`;
  }
  try {
    for (const cleanup of cleanups.reverse()) await cleanup();
  } catch (err) {
    [code, line] = [2, `BROKEN: cleanup failed: ${err.stack}`];
  }
  clearTimeout(watchdog);
  console.log(line);
  process.exitCode = code;
}
