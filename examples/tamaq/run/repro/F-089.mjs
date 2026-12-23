// F-089: a charge that 1.4.0 accepted for an already cancelled order must be returned, or shown to accounting,
// after the update.
//
// Writes a database file as 1.4.0 leaves it, starts the service from SAPA_APP on it and watches the payments.
// Correct is, for every such payment, one of:
//   - the card provider's books show the whole amount returned, and the payment is not listed for accounting;
//   - nothing is returned, and the payment is in GET /admin/payments?status=refund_failed.
// It may happen at the start or later in a regular job. Pauses of up to 15 seconds are waited for as they are
// (the service's own time limits are among them); timers with longer ones run 60 times faster in the service
// under test, so WAIT_MS stands for 16 minutes of regular jobs. The clock itself is not changed.
// The state must also survive a restart, and money that was rightly taken must stay where it is.
//
// Exit codes: 10 DEFECT, 0 CLEAN, 2 the proof itself did not work.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const WAIT_MS = 16_500;
const SETTLE_MS = 1_500;
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const CUSTOMER = { phone: '+77020000001', password: 'correct-horse' };
const WEBHOOK_SECRET = 'proof-webhook-secret';

const SCHEMA_140 = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer', blocked INTEGER NOT NULL DEFAULT 0,
  discount_percent INTEGER NOT NULL DEFAULT 0, default_address TEXT,
  wallet INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
);
CREATE INDEX refresh_tokens_expiry ON refresh_tokens(expires_at);
CREATE TABLE login_attempts (
  phone TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL
);
CREATE TABLE dishes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price INTEGER NOT NULL,
  stock INTEGER, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX dishes_category ON dishes(category);
CREATE TABLE modifiers (
  id INTEGER PRIMARY KEY, dish_id INTEGER NOT NULL REFERENCES dishes(id), name TEXT NOT NULL, price INTEGER NOT NULL
);
CREATE INDEX modifiers_dish ON modifiers(dish_id);
CREATE TABLE promos (
  id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, value INTEGER NOT NULL,
  valid_from TEXT NOT NULL, valid_to TEXT NOT NULL, min_subtotal INTEGER NOT NULL, max_uses INTEGER
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES users(id), courier_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL, address TEXT NOT NULL, district TEXT NOT NULL,
  subtotal INTEGER NOT NULL, promo_discount INTEGER NOT NULL, personal_discount INTEGER NOT NULL,
  delivery_fee INTEGER NOT NULL, total INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX orders_customer ON orders(customer_id, created_at);
CREATE INDEX orders_created ON orders(created_at);
CREATE INDEX orders_status ON orders(status, created_at);
CREATE INDEX orders_courier ON orders(courier_id);
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), dish_id INTEGER NOT NULL REFERENCES dishes(id),
  name TEXT NOT NULL, modifiers TEXT NOT NULL, unit_price INTEGER NOT NULL, quantity INTEGER NOT NULL
);
CREATE TABLE promo_uses (
  promo_id INTEGER NOT NULL REFERENCES promos(id), user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id), PRIMARY KEY (promo_id, user_id)
);
CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), created_at INTEGER NOT NULL
);
CREATE INDEX idempotency_keys_created ON idempotency_keys(created_at);
CREATE TABLE payments (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, method TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER REFERENCES orders(id), amount INTEGER NOT NULL, status TEXT NOT NULL,
  charge_id TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX payments_order ON payments(order_id);
CREATE INDEX payments_status ON payments(status, created_at);
CREATE TABLE webhook_events (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
CREATE TABLE provider_charges (
  id TEXT PRIMARY KEY, amount INTEGER NOT NULL, card_token TEXT NOT NULL, refunded INTEGER NOT NULL DEFAULT 0
);
`;

const TOPUP = 50_000;
const DISH_PRICE = 250_000;

/** Every payment of the old file; the quantity makes the amounts different. */
const cases = {
  // The claim: cancelled first, confirmed by the provider afterwards.
  stuck: { quantity: 1, order: 'cancelled', payment: 'succeeded', token: 'tok_ok' },
  stuckRefused: { quantity: 2, order: 'cancelled', payment: 'succeeded', token: 'tok_no_refund' },
  // Controls: cancelled, and the confirmation comes after the update; paid, and its refund will be refused.
  late: { quantity: 3, order: 'cancelled', payment: 'pending', token: 'tok_ok' },
  paid: { quantity: 4, order: 'paid', payment: 'succeeded', token: 'tok_no_refund' },
  // Must stay as they are.
  cooking: { quantity: 5, order: 'cooking', payment: 'succeeded', token: 'tok_ok' },
  returned: { quantity: 6, order: 'cancelled', payment: 'refunded', token: 'tok_ok' },
  topup: { quantity: 0, order: null, payment: 'succeeded', token: 'tok_ok' },
};

function writeOldFile(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_140);
  const insert = (table, row) => Number(db
    .prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
    .run(...Object.values(row)).lastInsertRowid);
  const hash = (password) => {
    const salt = randomBytes(16).toString('hex');
    return `${salt}:${scryptSync(password, salt, 32, { N: 16384, r: 8, p: 5 }).toString('hex')}`;
  };
  let time = Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60;
  insert('users', { phone: ADMIN.phone, name: 'Administrator', password_hash: hash(ADMIN.password), role: 'admin', created_at: time });
  const customer = insert('users', {
    phone: CUSTOMER.phone, name: 'Aruzhan', password_hash: hash(CUSTOMER.password), role: 'customer', wallet: TOPUP, created_at: time,
  });
  const dish = insert('dishes', { name: 'Plov', category: 'main', price: DISH_PRICE, stock: null, active: 1 });

  for (const item of Object.values(cases)) {
    time += 600;
    item.amount = TOPUP;
    item.orderId = null;
    if (item.order) {
      const subtotal = DISH_PRICE * item.quantity;
      const fee = subtotal >= 800_000 ? 0 : 70_000;
      item.amount = subtotal + fee;
      item.orderId = insert('orders', {
        customer_id: customer, courier_id: null, status: item.order, address: 'Abay 10', district: 'almaly', subtotal,
        promo_discount: 0, personal_discount: 0, delivery_fee: fee, total: item.amount, created_at: time, updated_at: time + 5,
      });
      insert('order_items', {
        order_id: item.orderId, dish_id: dish, name: 'Plov', modifiers: '[]', unit_price: DISH_PRICE, quantity: item.quantity,
      });
    }
    item.id = `pay_${randomUUID()}`;
    item.chargeId = `ch_${randomUUID()}`;
    insert('payments', {
      id: item.id, kind: item.order ? 'order' : 'topup', method: 'card', user_id: customer, order_id: item.orderId,
      amount: item.amount, status: item.payment, charge_id: item.chargeId, created_at: time + 1,
    });
    insert('provider_charges', {
      id: item.chargeId, amount: item.amount, card_token: item.token, refunded: item.payment === 'refunded' ? item.amount : 0,
    });
    if (item.payment !== 'pending') insert('webhook_events', { id: `evt_${randomUUID()}`, received_at: time + 10 });
  }
  db.close();
}

const FASTER_JOBS = `
import timers from 'node:timers';
import promises from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const faster = (ms) => (ms > 15000 ? ms / 60 : ms);
for (const [object, name, at] of [
  [globalThis, 'setTimeout', 1], [globalThis, 'setInterval', 1], [timers, 'setTimeout', 1], [timers, 'setInterval', 1],
  [promises, 'setTimeout', 0], [promises, 'setInterval', 0],
]) {
  const original = object[name];
  const wrapped = (...args) => { if (args.length > at) args[at] = faster(args[at]); return original(...args); };
  object[name] = Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
}
syncBuiltinESMExports();
`;

const freePort = () => new Promise((done, fail) => {
  const probe = createServer();
  probe.once('error', fail);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});

let child = null;
let port;
let output = '';

async function startService(appDir, dbPath) {
  port = await freePort();
  const env = { ...process.env };
  for (const name of ['NODE_OPTIONS', 'CLIENT_ADDRESS_HEADER', 'DEMO']) delete env[name];
  Object.assign(env, {
    PORT: String(port), DB_PATH: dbPath, TOKEN_SECRET: 'proof-token-secret', WEBHOOK_SECRET,
    ADMIN_PHONE: ADMIN.phone, ADMIN_PASSWORD: ADMIN.password,
  });
  const started = spawn(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(FASTER_JOBS)}`, 'src/server.js'],
    { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child = started;
  for (const stream of [started.stdout, started.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-2000); });
  for (let i = 0; i < 100; i += 1) {
    if (started.exitCode !== null) throw new Error(`the service ended with code ${started.exitCode}`);
    const ready = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
    if (ready) return;
    await sleep(100);
  }
  throw new Error('the service did not start in 10 seconds');
}

async function stopService() {
  const running = child;
  child = null;
  if (!running || running.exitCode !== null || running.signalCode !== null) return;
  const ended = new Promise((done) => running.once('exit', done));
  running.kill();
  await ended;
}

async function call(method, path, { token, body, headers = {} } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body,
  });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return JSON.parse(text);
}

const signIn = async (account) => (await call('POST', '/auth/login', { body: JSON.stringify(account) })).accessToken;

function confirmCharge(item) {
  const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { paymentId: item.id, chargeId: item.chargeId, amount: item.amount } };
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return call('POST', '/webhooks/payments', { body, headers: { 'x-event-id': event.id, 'x-tamaq-signature': `t=${t},v1=${v1}` } });
}

/** Notes for every payment what accounting sees and what the provider's books say about the money. */
async function look(dbPath, admin) {
  const { payments } = await call('GET', '/admin/payments?status=refund_failed', { token: admin });
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  const charge = db.prepare('SELECT refunded FROM provider_charges WHERE id = ?');
  for (const item of Object.values(cases)) {
    item.now = { returned: charge.get(item.chargeId).refunded, listed: payments.some(({ id }) => id === item.id) };
  }
  db.close();
}

const isReturned = ({ amount, now }) => now.returned === amount && !now.listed;
const isListed = ({ now }) => now.returned === 0 && now.listed;
const isSettled = (item) => isReturned(item) || isListed(item);
const describe = ({ amount, now }) => `${now.returned} of ${amount} returned, ${now.listed ? 'in' : 'not in'} the refund_failed list`;

async function until(limitMs, check) {
  const end = Date.now() + limitMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
    await sleep(150);
  }
}

async function prove(appDir, dbPath) {
  writeOldFile(dbPath);
  await startService(appDir, dbPath);
  const readyAt = Date.now();
  const admin = await signIn(ADMIN);
  const customer = await signIn(CUSTOMER);
  const balance = async () => (await call('GET', '/wallet', { token: customer })).balance;
  const { stuck, stuckRefused, late, paid, cooking, returned, topup } = cases;

  // Controls: refunds work, the list works, and both are visible to this script.
  await confirmCharge(late);
  if (!(await until(5000, async () => { await look(dbPath, admin); return isSettled(late); }))) {
    throw new Error(`control: a confirmation after the update was not handled: ${describe(late)}`);
  }
  await call('POST', `/orders/${paid.orderId}/cancel`, { token: customer });
  if (!(await until(5000, async () => { await look(dbPath, admin); return isListed(paid); }))) {
    throw new Error(`control: a refused refund did not reach the list: ${describe(paid)}`);
  }
  console.log(`control: confirmed after the update: ${describe(late)}; refused refund: ${describe(paid)}`);

  const targets = [stuck, stuckRefused];
  const report = () => targets.map((item) => {
    return `payment of ${item.amount} (${item.token}) for the cancelled order ${item.orderId}: ${describe(item)}`;
  }).join('; ');
  const done = await until(readyAt + WAIT_MS - Date.now(), async () => { await look(dbPath, admin); return targets.every(isSettled); });
  if (!done) return { defect: true, text: `after the update, ${report()}` };

  // Nothing may change any more: neither in the next runs of a regular job nor after a restart.
  await sleep(SETTLE_MS);
  await stopService();
  await startService(appDir, dbPath);
  await sleep(SETTLE_MS);
  await look(dbPath, admin);
  if (!targets.every(isSettled)) return { defect: true, text: `after one more restart, ${report()}` };

  const wallet = await balance();
  if (wallet !== TOPUP) return { defect: true, text: `the money went to the wallet, not to the card: balance ${wallet} instead of ${TOPUP}` };
  const untouched = [[cooking, 0, 'an order in the kitchen'], [topup, 0, 'a wallet top-up'], [returned, returned.amount, 'an order refunded earlier']];
  for (const [item, expected, name] of untouched) {
    if (item.now.returned !== expected || item.now.listed) {
      return { defect: true, text: `the payment for ${name} was changed too: ${describe(item)}` };
    }
  }
  return { defect: false, text: `after the update, ${report()}; other payments are unchanged` };
}

const appDir = process.env.SAPA_APP && resolve(process.env.SAPA_APP);
let folder = null;

async function finish(code, line) {
  await stopService().catch(() => {});
  try {
    if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // A file that is still held must not change the result.
  }
  console.log(line);
  process.exit(code);
}
const broken = (err) => finish(2, `BROKEN PROOF: ${err?.message ?? err}\n${output}`);

process.on('uncaughtException', broken);
process.on('unhandledRejection', broken);
setTimeout(() => broken(new Error('no result in 40 seconds')), 40_000).unref();

try {
  if (!appDir) throw new Error('SAPA_APP is not set');
  folder = mkdtempSync(join(appDir, '.f089-'));
  const { defect, text } = await prove(appDir, join(folder, 'tamaq.db'));
  await finish(defect ? 10 : 0, `${defect ? 'DEFECT' : 'CLEAN'}: ${text}`);
} catch (err) {
  await broken(err);
}
