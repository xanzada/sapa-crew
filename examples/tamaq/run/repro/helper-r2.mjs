// Shared by the proof scripts of reproducer-2. Starts the project found in SAPA_APP on a free
// loopback port through its exported createApp() and talks to it over HTTP only.
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const SECRET = 'proof-webhook-secret';
const LIMIT_MS = 25_000;
const RETRY_UNTIL_MS = 12_000;
const CHILD = 'SAPA_PROOF_R2_CHILD';
const running = [];
const logs = [];

/** Something that has to hold for the proof itself; when it does not, the proof is broken. */
export function must(condition, message, details) {
  if (!condition) throw new Error(`${message}${details === undefined ? '' : `: ${JSON.stringify(details)}`}`);
}

/**
 * Runs a proof in a process of its own. Node 24.15 on Windows sometimes dies with a native abort
 * (0xC0000409) in plain HTTP traffic, without any project code. Such a run has no verdict, so it is
 * repeated, at most twice, and the repeat is reported. A run that gave any answer is never repeated.
 */
export async function prove(work) {
  if (process.env[CHILD]) return proveHere(work);
  process.exitCode = 2;
  const started = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    const { code, signal, output } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [process.argv[1]], {
        env: { ...process.env, [CHILD]: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const chunks = [];
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => chunks.push(chunk));
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, output: Buffer.concat(chunks).toString('utf8') }));
    });
    const aborted = signal !== null || code > 255;
    if (aborted && attempt < 3 && Date.now() - started < RETRY_UNTIL_MS) {
      console.error(`note: the runtime aborted (${signal ?? `0x${code.toString(16)}`}) without a verdict, repeating`);
      continue;
    }
    process.stdout.write(output);
    const verdict = { 0: /^CLEAN: /m, 10: /^DEFECT: /m }[code];
    if (verdict?.test(output)) process.exitCode = code;
    else if (aborted) console.log('BROKEN: the runtime aborted');
    return undefined;
  }
}

/** The proof returns { defect, seen }; every exception and timeout ends in exit code 2. */
async function proveHere(work) {
  process.exitCode = 2;
  const watchdog = setTimeout(() => {
    console.log('BROKEN: the proof did not finish in time');
    process.exit(2);
  }, LIMIT_MS);
  try {
    must(process.env.SAPA_APP, 'SAPA_APP is not set');
    const { defect, seen } = await work();
    must(typeof defect === 'boolean' && seen, 'The proof gave no verdict');
    for (const app of running.splice(0)) await app.stop();
    console.log(`${defect ? 'DEFECT' : 'CLEAN'}: ${seen}`);
    process.exitCode = defect ? 10 : 0;
  } catch (err) {
    console.log(`BROKEN: ${err.stack}`);
    if (logs.length > 0) console.log('service log:', logs.slice(-5));
    for (const app of running.splice(0)) await app.stop().catch(() => {});
    process.exitCode = 2;
  } finally {
    clearTimeout(watchdog);
  }
}

export const projectModule = (path) => import(pathToFileURL(join(process.env.SAPA_APP, path)).href);

/** A card company with a ledger the proof can read. It reports nothing until confirm() is called. */
export function ledgerProvider() {
  const charges = [];
  return {
    charges,
    chargeOf: (paymentId) => charges.find((charge) => charge.paymentId === paymentId),
    async charge({ paymentId, amount, cardToken }) {
      const charge = { chargeId: `ch_${randomUUID()}`, paymentId, amount, refunded: 0 };
      charges.push(charge);
      if (cardToken === 'tok_answer_lost') throw new Error('socket hang up');
      return charge.chargeId;
    },
    async refund(chargeId, amount) {
      const charge = charges.find((item) => item.chargeId === chargeId);
      if (!charge || charge.refunded + amount > charge.amount) throw new Error('refund_rejected');
      charge.refunded += amount;
    },
  };
}

export async function startService(options = {}) {
  const { createApp } = await projectModule('src/app.js');
  const clock = { ms: options.startAt ?? Date.parse('2026-03-16T07:00:00Z') };
  const app = createApp({
    dbPath: ':memory:',
    tokenSecret: 'proof-token-secret',
    webhookSecret: SECRET,
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone,
    adminPassword: ADMIN.password,
    clock: () => clock.ms,
    log: (message, details) => logs.push([message, details?.stack ?? details]),
    ...(options.provider ? { provider: options.provider } : {}),
  });
  const { port } = await app.start(0);
  running.push(app);

  const call = (method, path, { token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const json = (res.headers['content-type'] ?? '').startsWith('application/json');
        try {
          resolve({ status: res.statusCode, body: json ? JSON.parse(text) : text });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end(payload ?? undefined);
  });

  /** A call whose answer is part of the setup or of a control. */
  async function ok(status, method, path, options) {
    const answer = await call(method, path, options);
    must(answer.status === status, `${method} ${path} answered ${answer.status} instead of ${status}`, answer.body);
    return answer.body;
  }

  let phones = 0;
  async function signUp(name = 'Aruzhan Saparova') {
    phones += 1;
    const phone = `+7702${String(phones).padStart(7, '0')}`;
    const body = await ok(201, 'POST', '/auth/register', { body: { phone, name, password: 'correct-horse' } });
    return { id: body.user.id, phone, password: 'correct-horse', token: body.accessToken };
  }
  const signIn = async ({ phone, password }) =>
    (await ok(200, 'POST', '/auth/login', { body: { phone, password } })).accessToken;
  const admin = await signIn(ADMIN);

  const addDish = (extra = {}) => ok(201, 'POST', '/admin/dishes', {
    token: admin, body: { name: 'Kazy', category: 'mains', price: 5000, ...extra },
  });

  async function until(check, ms = 3000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
      const value = await check();
      if (value) return value;
    }
    return null;
  }

  /** Delivers a signed provider message as REQ-21 and REQ-22 describe; every call has a new id. */
  async function confirm(charge) {
    const event = {
      id: `evt_${randomUUID()}`, type: 'payment.succeeded',
      data: { paymentId: charge.paymentId, chargeId: charge.chargeId, amount: charge.amount },
    };
    const body = JSON.stringify(event);
    const t = Math.floor(clock.ms / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
    await ok(200, 'POST', '/webhooks/payments', {
      body, headers: { 'x-event-id': event.id, 'x-tamaq-signature': `t=${t},v1=${v1}` },
    });
  }

  const paymentsWith = async (status, token = admin) =>
    (await ok(200, 'GET', `/admin/payments?status=${status}`, { token })).payments;
  const balance = async (token) => (await ok(200, 'GET', '/wallet', { token })).balance;
  const readOrder = (id, token) => ok(200, 'GET', `/orders/${id}`, { token });

  /** Tops the wallet up and waits for the money; works with both providers. */
  async function fund(token, tenge) {
    const before = await balance(token);
    const payment = await ok(202, 'POST', '/wallet/topups', { token, body: { amount: tenge, cardToken: 'tok_ok' } });
    if (options.provider) await confirm(options.provider.chargeOf(payment.id));
    must(await until(async () => (await balance(token)) === before + tenge * 100), 'The top-up did not arrive');
  }

  return {
    call, ok, signUp, signIn, admin, adminLogin: () => signIn(ADMIN), addDish, until, confirm,
    paymentsWith, balance, readOrder, fund,
    advance: (seconds) => { clock.ms += seconds * 1000; },
  };
}

export const orderFor = (dishId, extra = {}) => ({
  items: [{ dishId, quantity: 1 }], address: 'Abay Ave 10, apt 5', district: 'almaly', ...extra,
});
