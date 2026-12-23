// F-090: a card refund that 1.4.0 recorded as refunded without a charge number was never made. After the update
// it must be shown to accounting, and the customer must not be told that the money came back.
//
// Writes a database file as 1.4.0 leaves it, starts the service from SAPA_APP on it and watches the payments.
// Correct is, for every such payment, one of:
//   - nothing is returned, the payment is in GET /admin/payments?status=refund_failed, and the customer does
//     not see "refunded";
//   - the card provider's books show the whole amount returned, and the payment is not listed for accounting.
// Refunds that really were made (to a card with a charge number, to the wallet) and money that was rightly
// taken must stay exactly as they are, also after a restart.
//
// It may happen at the start or later in a regular job. Pauses of up to 15 seconds are waited for as they are
// (the service's own time limits are among them); timers with longer ones run 60 times faster in the service
// under test, so WAIT_MS stands for 16 minutes of regular jobs. The clock itself is not changed.
//
// Exit codes: 10 DEFECT, 0 CLEAN, 2 the proof itself did not work.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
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

const WALLET = 50_000;
const DISH_PRICE = 250_000;

/**
 * Every payment of the old file; the quantity makes the amounts different. lost: the answer to the charge
 * was lost, so the payment has no charge number. The provider's books have every charge that did not fail.
 */
const cases = {
  // The claim. In the second one the customer also tried another card, which was declined, before the
  // confirmation of the first charge came.
  kept: { quantity: 1, order: 'cancelled', method: 'card', payment: 'refunded', lost: true },
  keptTwoCards: { quantity: 2, order: 'cancelled', method: 'card', payment: 'refunded', lost: true, declinedLater: true },
  // Controls, cancelled after the update: the same case, and a refund that works.
  nowLost: { quantity: 3, order: 'paid', method: 'card', payment: 'succeeded', lost: true },
  nowReturned: { quantity: 4, order: 'paid', method: 'card', payment: 'succeeded' },
  // Must stay as they are.
  cardReturned: { quantity: 5, order: 'cancelled', method: 'card', payment: 'refunded', returned: true },
  walletReturned: { quantity: 6, order: 'cancelled', method: 'wallet', payment: 'refunded' },
  cookingLost: { quantity: 7, order: 'cooking', method: 'card', payment: 'succeeded', lost: true },
  neverCharged: { quantity: 8, order: 'cancelled', method: 'card', payment: 'failed', lost: true },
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
    phone: CUSTOMER.phone, name: 'Aruzhan', password_hash: hash(CUSTOMER.password), role: 'customer', wallet: WALLET, created_at: time,
  });
  const dish = insert('dishes', { name: 'Plov', category: 'main', price: DISH_PRICE, stock: null, active: 1 });

  const insertPayment = (item, status, chargeId) => insert('payments', {
    id: `pay_${randomUUID()}`, kind: 'order', method: item.method, user_id: customer, order_id: item.orderId,
    amount: item.amount, status, charge_id: chargeId, created_at: time + 1,
  });
  const paymentId = db.prepare('SELECT id FROM payments WHERE rowid = ?');

  for (const item of Object.values(cases)) {
    time += 600;
    const subtotal = DISH_PRICE * item.quantity;
    const fee = subtotal >= 800_000 ? 0 : 70_000;
    item.amount = subtotal + fee;
    item.orderId = insert('orders', {
      customer_id: customer, courier_id: null, status: item.order, address: 'Abay 10', district: 'almaly', subtotal,
      promo_discount: 0, personal_discount: 0, delivery_fee: fee, total: item.amount, created_at: time, updated_at: time + 30,
    });
    insert('order_items', {
      order_id: item.orderId, dish_id: dish, name: 'Plov', modifiers: '[]', unit_price: DISH_PRICE, quantity: item.quantity,
    });
    item.chargeId = null;
    if (item.method === 'card' && item.payment !== 'failed') {
      item.chargeId = `ch_${randomUUID()}`;
      insert('provider_charges', { id: item.chargeId, amount: item.amount, card_token: 'tok_ok', refunded: item.returned ? item.amount : 0 });
      insert('webhook_events', { id: `evt_${randomUUID()}`, received_at: time + 20 });
    }
    item.id = paymentId.get(insertPayment(item, item.payment, item.lost ? null : item.chargeId)).id;
    if (item.declinedLater) {
      const declined = `ch_${randomUUID()}`;
      insert('provider_charges', { id: declined, amount: item.amount, card_token: 'tok_declined', refunded: 0 });
      insert('webhook_events', { id: `evt_${randomUUID()}`, received_at: time + 10 });
      insertPayment(item, 'failed', declined);
    }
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

/** Notes for every payment what accounting sees, what the customer sees and what the provider's books say. */
async function look(dbPath, { admin, customer }) {
  const { payments } = await call('GET', '/admin/payments?status=refund_failed', { token: admin });
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  const charge = db.prepare('SELECT refunded FROM provider_charges WHERE id = ?');
  for (const item of Object.values(cases)) {
    item.now = { returned: item.chargeId ? charge.get(item.chargeId).refunded : 0, listed: payments.some(({ id }) => id === item.id) };
  }
  db.close();
  for (const item of Object.values(cases)) {
    item.now.seen = (await call('GET', `/orders/${item.orderId}`, { token: customer })).payment?.status ?? 'no payment';
  }
}

const isReturned = ({ amount, now }) => now.returned === amount && !now.listed;
const isListed = ({ now }) => now.returned === 0 && now.listed && now.seen !== 'refunded';
const isSettled = (item) => isReturned(item) || isListed(item);
const describe = ({ amount, now }) =>
  `${now.returned} of ${amount} returned, the customer sees ${now.seen}, ${now.listed ? 'in' : 'not in'} the refund_failed list`;

async function until(limitMs, check) {
  const end = Date.now() + limitMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= end) return false;
    await sleep(150);
  }
}

/** What the update must not touch; returns a description of the first change. */
function findDamage() {
  const { nowReturned, cardReturned, walletReturned, cookingLost, neverCharged } = cases;
  const untouched = [
    [cardReturned, cardReturned.amount, 'refunded', 'a card refund that was really made before the update'],
    [nowReturned, nowReturned.amount, 'refunded', 'a card refund that was really made after the update'],
    [walletReturned, 0, 'refunded', 'a refund to the wallet'],
    [cookingLost, 0, 'succeeded', 'an order in the kitchen'],
    [neverCharged, 0, 'failed', 'a charge that did not succeed'],
  ];
  const damaged = untouched.find(([{ now }, returned, seen]) => now.returned !== returned || now.listed || now.seen !== seen);
  return damaged ? `${damaged[3]} was changed: ${describe(damaged[0])}` : null;
}

async function prove(appDir, dbPath) {
  writeOldFile(dbPath);
  await startService(appDir, dbPath);
  const readyAt = Date.now();
  const tokens = { admin: await signIn(ADMIN), customer: await signIn(CUSTOMER) };
  const { kept, keptTwoCards, nowLost, nowReturned, cardReturned } = cases;

  // Controls: a refund that works and one without a charge number, both made by the version under test.
  for (const [item, isRight] of [[nowReturned, isReturned], [nowLost, isListed]]) {
    await call('POST', `/orders/${item.orderId}/cancel`, { token: tokens.customer });
    if (!(await until(5000, async () => { await look(dbPath, tokens); return isRight(item); }))) {
      throw new Error(`control: a cancellation after the update was not handled: ${describe(item)}`);
    }
  }
  console.log(`control: cancelled after the update, with a charge number: ${describe(nowReturned)}; without: ${describe(nowLost)}`);

  const targets = [kept, keptTwoCards];
  const report = () => targets.map((item) => `order ${item.orderId}, refunded by 1.4.0 without a charge number: ${describe(item)}`)
    .concat(`order ${cardReturned.orderId}, really refunded: ${describe(cardReturned)}`).join('; ');
  const done = await until(readyAt + WAIT_MS - Date.now(), async () => { await look(dbPath, tokens); return targets.every(isSettled); });
  if (!done) return { defect: true, text: `after the update, ${report()}` };

  // Nothing may change any more: neither in the next runs of a regular job nor after a restart.
  for (const start of ['the update', 'one more restart']) {
    if (start !== 'the update') {
      await stopService();
      await startService(appDir, dbPath);
    }
    await sleep(SETTLE_MS);
    await look(dbPath, tokens);
    if (!targets.every(isSettled)) return { defect: true, text: `after ${start}, ${report()}` };
    const damage = findDamage();
    if (damage) return { defect: true, text: `after ${start}, ${damage}` };
    const { balance } = await call('GET', '/wallet', { token: tokens.customer });
    if (balance !== WALLET) return { defect: true, text: `after ${start}, the wallet has ${balance} instead of ${WALLET}` };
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
  folder = mkdtempSync(join(appDir, '.f090-'));
  const { defect, text } = await prove(appDir, join(folder, 'tamaq.db'));
  await finish(defect ? 10 : 0, `${defect ? 'DEFECT' : 'CLEAN'}: ${text}`);
} catch (err) {
  await broken(err);
}
