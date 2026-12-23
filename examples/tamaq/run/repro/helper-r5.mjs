// Helper of reproducer-5. The service runs in a child process, so that it can be killed like a
// real one. The card provider is the calling script: every charge() and refund() of the service is
// handed over to it, and the script decides what is answered, and whether anything is answered.
import { fork } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOKEN_SECRET = 'r5-token-secret';
const WEBHOOK_SECRET = 'r5-webhook-secret';
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const PASSWORD = 'correct-horse';
const LAGMAN = 2;
const LONG_TIMER_MS = 1000;

export { sleep };

// ---------------------------------------------------------------- child: the service

async function serve() {
  const options = JSON.parse(process.env.R5_OPTIONS);
  let speed = 1;
  let baseReal = Date.now();
  let baseClock = Date.now();
  const clock = () => baseClock + (Date.now() - baseReal) * speed;
  const rebase = (add = 0) => { baseClock = clock() + add; baseReal = Date.now(); };

  // Long waits of the service pass `speed` times faster, so a time limit or a periodic check of
  // any usual length can be seen within the few seconds that a proof has. Short waits stay as is.
  const scaled = (ms, factor) => (ms >= LONG_TIMER_MS ? Math.max(20, ms / factor) : ms);
  const timers = process.getBuiltinModule('node:timers');
  const promised = process.getBuiltinModule('node:timers/promises');
  const real = {
    timeout: timers.setTimeout, interval: timers.setInterval, promised: promised.setTimeout, signal: AbortSignal.timeout,
  };
  timers.setTimeout = globalThis.setTimeout = (fn, ms, ...rest) => real.timeout(fn, scaled(ms, speed), ...rest);
  timers.setInterval = globalThis.setInterval = (fn, ms, ...rest) => real.interval(fn, scaled(ms, options.speed), ...rest);
  promised.setTimeout = (ms, ...rest) => real.promised(scaled(ms, speed), ...rest);
  AbortSignal.timeout = (ms) => real.signal.call(AbortSignal, Math.round(scaled(ms, speed)));
  syncBuiltinESMExports();

  const waiting = new Map();
  let calls = 0;
  const ask = (type, args) => new Promise((answer, reject) => {
    calls += 1;
    waiting.set(calls, { answer, reject });
    process.send({ type, id: calls, args });
  });
  const REASONS = {
    error: () => new Error('refused by the provider'), string: () => 'refused', object: () => ({ code: 'refused' }),
    null: () => null, undefined: () => undefined,
  };

  process.on('message', (message) => {
    if (message.type === 'answer') {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.reject) call.reject(REASONS[message.reject]());
      else call.answer(message.value);
      return;
    }
    if (message.type === 'fast') { rebase(); speed = options.speed; }
    if (message.type === 'advance') rebase(message.seconds * 1000);
    process.send({ type: 'reply', id: message.id, now: Math.floor(clock() / 1000) });
  });
  process.on('disconnect', () => process.exit(1));

  const load = (file) => import(pathToFileURL(join(options.project, file)).href);
  const { loadConfig } = await load('src/config.js');
  const { createApp } = await load('src/app.js');
  const config = loadConfig({});
  if (options.fast) { rebase(); speed = options.speed; }
  const app = createApp({
    ...config,
    dbPath: options.db,
    tokenSecret: TOKEN_SECRET,
    webhookSecret: WEBHOOK_SECRET,
    passwordCost: { N: options.slowPasswords ? 8192 : 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone,
    adminPassword: ADMIN.password,
    demoMenu: true,
    clock,
    log: () => {},
    provider: options.builtInProvider ? undefined : {
      charge: (...args) => ask('charge', args),
      refund: (...args) => ask('refund', args),
    },
  });
  const { port } = await app.start(0);
  process.send({ type: 'ready', port });
}

// ---------------------------------------------------------------- parent: the proof

const children = new Set();
const folders = [];

function project() {
  if (!process.env.SAPA_APP) throw new Error('SAPA_APP is not set');
  return resolve(process.env.SAPA_APP);
}

/** A database file inside the copy of the project under test. */
export function newDatabase() {
  const folder = mkdtempSync(join(project(), '.r5-'));
  folders.push(folder);
  return join(folder, 'tamaq.db');
}

/**
 * Starts the service. `provider.charge(args, answer)` and `provider.refund(args, answer)` get the
 * arguments the service passed and call answer({ value }) or answer({ reject: kind }), or never.
 */
export async function launch({ db = newDatabase(), provider = {}, speed = 60, ...rest } = {}) {
  const child = fork(fileURLToPath(import.meta.url), ['--r5-serve'], {
    env: { ...process.env, R5_OPTIONS: JSON.stringify({ project: project(), db, speed, ...rest }) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.add(child);
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  const gone = new Promise((done) => child.once('exit', done));
  gone.then(() => children.delete(child));

  const replies = new Map();
  let commands = 0;
  const port = await new Promise((ready, fail) => {
    gone.then((code) => fail(new Error(`the service did not start (exit ${code}): ${errors.slice(-600)}`)));
    child.on('message', (message) => {
      if (message.type === 'ready') ready(message.port);
      else if (message.type === 'reply') replies.get(message.id)?.(message.now);
      else {
        const answer = (result) => { if (child.connected) child.send({ type: 'answer', id: message.id, ...result }); };
        provider[message.type]?.(message.args, answer);
      }
    });
  });

  const command = (type, extra = {}) => new Promise((done) => {
    commands += 1;
    replies.set(commands, done);
    child.send({ type, id: commands, ...extra });
  });

  /** One HTTP request on its own connection. `status` is 0 when no answer came within `wait` ms. */
  function call(method, path, { token, body, headers = {}, wait = 10_000 } = {}) {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    return new Promise((done, fail) => {
      const req = request({
        host: '127.0.0.1', port, method, path, agent: false,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      }, async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const text = Buffer.concat(chunks).toString('utf8');
          clearTimeout(timer);
          done({ status: res.statusCode, body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text });
        } catch (err) { fail(err); }
      });
      const timer = setTimeout(() => { done({ status: 0, body: null }); req.destroy(); }, wait);
      req.on('error', (err) => { clearTimeout(timer); fail(err); });
      req.end(payload);
    });
  }

  let phones = 0;
  async function signUp() {
    phones += 1;
    const phone = `+7702${String(phones).padStart(7, '0')}`;
    const { body } = need(await call('POST', '/auth/register', { body: { phone, name: 'Aruzhan', password: PASSWORD } }), 201, 'register');
    return { phone, token: body.accessToken };
  }
  const signIn = (phone, password = PASSWORD) => call('POST', '/auth/login', { body: { phone, password } });
  const adminToken = async () => need(await call('POST', '/auth/login', { body: ADMIN }), 200, 'admin sign-in').body.accessToken;
  const placeOrder = async (token) => need(await call('POST', '/orders', {
    token, body: { items: [{ dishId: LAGMAN, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' },
  }), 201, 'order').body;
  const pay = (token, id, extra) => call('POST', `/orders/${id}/pay`, { token, body: { method: 'card', cardToken: 'tok_ok' }, ...extra });
  const cancel = (token, id, extra) => call('POST', `/orders/${id}/cancel`, { token, ...extra });
  const readOrder = async (token, id) => need(await call('GET', `/orders/${id}`, { token }), 200, 'read order').body;
  const failedRefunds = async (token) =>
    need(await call('GET', '/admin/payments?status=refund_failed', { token }), 200, 'refund_failed list').body.payments;

  /** The provider's message, signed as REQ-21 says. */
  async function message(type, data) {
    const now = await command('now');
    const body = JSON.stringify({ id: `evt_r5_${process.hrtime.bigint()}`, type, data });
    const mac = createHmac('sha256', WEBHOOK_SECRET).update(`${now}.${body}`).digest('hex');
    const headers = { 'x-event-id': JSON.parse(body).id, 'x-tamaq-signature': `t=${now},v1=${mac}` };
    return need(await call('POST', '/webhooks/payments', { body, headers }), 200, 'provider message');
  }

  async function kill() {
    child.kill('SIGKILL');
    await gone;
  }

  return {
    db, call, signUp, signIn, adminToken, placeOrder, pay, cancel, readOrder, failedRefunds, message, kill,
    fast: () => command('fast'), advance: (seconds) => command('advance', { seconds }),
  };
}

/** A step the proof relies on. When it fails, the proof is broken and says nothing about the claim. */
export function need(answer, status, step) {
  if (answer.status !== status) throw new Error(`${step}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer;
}

export function check(condition, text) {
  if (!condition) throw new Error(text);
}

export async function until(probe, ms, pause = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= end) return null;
    await sleep(pause);
  }
}

export function deferred() {
  let settle;
  const promise = new Promise((done) => { settle = done; });
  return { promise, settle };
}

async function finish(code, line) {
  for (const child of children) child.kill('SIGKILL');
  for (let i = 0; children.size > 0 && i < 100; i += 1) await sleep(20);
  for (const folder of folders) {
    try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* a leftover is harmless */ }
  }
  writeSync(1, `${line}\n`);
  process.exit(code);
}

/** Runs a proof: main returns { defect, text }. Whatever goes wrong ends in exit code 3. */
export async function prove(main) {
  const broken = (err) => finish(3, `BROKEN: ${err?.stack ?? err}`);
  process.on('uncaughtException', broken);
  process.on('unhandledRejection', broken);
  setTimeout(() => broken('the proof took longer than 28 seconds'), 28_000).unref();
  try {
    const { defect, text } = await main();
    await finish(defect ? 10 : 0, `${defect ? 'DEFECT' : 'CLEAN'}: ${text}`);
  } catch (err) {
    await broken(err);
  }
}

if (process.argv[2] === '--r5-serve') await serve();
