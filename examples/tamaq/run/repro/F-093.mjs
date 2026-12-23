// F-093: a confirmation of another amount must not give a paid order the number of a foreign charge, because
// the refund would then be requested from that charge while the money that paid for the order stays with the provider.
//
// Writes a database file as 1.4.0 leaves it, starts the service from SAPA_APP on it, sends the provider's
// messages and cancels the orders. Orders whose charge number is not known come from both sources: from 1.4.0,
// and from a confirmation without a number that the version under test accepts (if it does).
// Correct is, for every such order after its cancellation, one of:
//   - nothing is returned from its own charge, the payment is in GET /admin/payments?status=refund_failed, and
//     the customer does not see "refunded";
//   - its own charge is returned in full, and the payment is not listed.
// The foreign charge is either left alone or returned as a whole, never by the amount of the order. How the
// service answers the message, and whether it shows the foreign charge to accounting separately, is left open.
// Before the cancellation the message changes neither the order nor its payment. An ordinary confirmation still
// stores its charge number: the later refund goes to that charge.
//
// A refund may finish later in a regular job. Pauses of up to 15 seconds are waited for as they are (the
// service's own time limits are among them); timers with longer ones run 60 times faster in the service under
// test, so WAIT_MS stands for 16 minutes of regular jobs. The clock itself is not changed.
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

const DISH_PRICE = 320_000;
const EXTRA = 10_000;

/**
 * Every order of the old file; the quantity makes the amounts different, the first one is 390000. known: the
 * file has the charge number. foreign: a confirmation of another charge with a larger amount will come.
 */
const cases = {
  // The claim.
  fromOldFile: { quantity: 1, order: 'paid', payment: 'succeeded', foreign: true },
  confirmedAgain: { quantity: 2, order: 'paid', payment: 'succeeded', foreign: true },
  withoutNumber: { quantity: 3, order: 'awaiting_payment', payment: 'pending', foreign: true },
  // Ordinary confirmations: the answer to the charge did not come, or was an error.
  ordinary: { quantity: 4, order: 'awaiting_payment', payment: 'pending' },
  ordinaryFailed: { quantity: 5, order: 'awaiting_payment', payment: 'failed' },
  // The number is known before the message with the foreign charge comes.
  known: { quantity: 6, order: 'paid', payment: 'succeeded', known: true, foreign: true },
  // Not cancelled: must stay as it is.
  cooking: { quantity: 7, order: 'cooking', payment: 'succeeded', foreign: true },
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
  // Recent: an order that waits for its payment is cancelled after 30 minutes.
  let time = Math.floor(Date.now() / 1000) - 5 * 60;
  insert('users', { phone: ADMIN.phone, name: 'Administrator', password_hash: hash(ADMIN.password), role: 'admin', created_at: time });
  const customer = insert('users', {
    phone: CUSTOMER.phone, name: 'Aruzhan', password_hash: hash(CUSTOMER.password), role: 'customer', created_at: time,
  });
  const dish = insert('dishes', { name: 'Plov', category: 'main', price: DISH_PRICE, stock: null, active: 1 });

  for (const item of Object.values(cases)) {
    time += 10;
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
    item.id = `pay_${randomUUID()}`;
    item.chargeId = `ch_${randomUUID()}`;
    insert('provider_charges', { id: item.chargeId, amount: item.amount, card_token: 'tok_ok', refunded: 0 });
    if (item.foreign) {
      item.foreignId = `ch_${randomUUID()}`;
      insert('provider_charges', { id: item.foreignId, amount: item.amount + EXTRA, card_token: 'tok_ok', refunded: 0 });
    }
    insert('payments', {
      id: item.id, kind: 'order', method: 'card', user_id: customer, order_id: item.orderId, amount: item.amount,
      status: item.payment, charge_id: item.known ? item.chargeId : null, created_at: time + 1,
    });
    if (item.payment === 'succeeded') insert('webhook_events', { id: `evt_${randomUUID()}`, received_at: time + 5 });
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

/** A signed payment.succeeded; returns the status of the answer. */
async function confirm(item, data) {
  const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { paymentId: item.id, ...data } };
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  const response = await fetch(`http://127.0.0.1:${port}/webhooks/payments`, {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-event-id': event.id, 'x-tamaq-signature': `t=${t},v1=${v1}` },
  });
  await response.arrayBuffer();
  return response.status;
}

/** Notes for every order what accounting sees, what the customer sees and what the provider's books say. */
async function look(dbPath, { admin, customer }) {
  const { payments } = await call('GET', '/admin/payments?status=refund_failed', { token: admin });
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  const charge = db.prepare('SELECT refunded FROM provider_charges WHERE id = ?');
  for (const item of Object.values(cases)) {
    item.now = {
      returned: charge.get(item.chargeId).refunded,
      foreign: item.foreignId ? charge.get(item.foreignId).refunded : 0,
      listed: payments.some(({ id }) => id === item.id),
    };
  }
  db.close();
  for (const item of Object.values(cases)) {
    const order = await call('GET', `/orders/${item.orderId}`, { token: customer });
    item.now.order = order.status;
    item.now.seen = order.payment?.status ?? 'no payment';
  }
}

const isForeignRight = ({ amount, now }) => now.foreign === 0 || now.foreign === amount + EXTRA;
const isReturned = (item) => item.now.returned === item.amount && !item.now.listed && isForeignRight(item);
const isListed = (item) => item.now.returned === 0 && item.now.listed && item.now.seen !== 'refunded' && isForeignRight(item);
const isSettled = (item) => item.now.order === 'cancelled' && (isReturned(item) || isListed(item));
const isUntouched = ({ now }, order) => now.order === order && now.seen === 'succeeded' && now.returned === 0 && !now.listed;
const describe = ({ amount, now, foreignId }) => `order ${now.order}, ${now.returned} of ${amount} returned from its own charge`
  + `${foreignId ? `, ${now.foreign} from the foreign one` : ''}, the customer sees ${now.seen}, ${now.listed ? 'in' : 'not in'} the refund_failed list`;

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
  const tokens = { admin: await signIn(ADMIN), customer: await signIn(CUSTOMER) };
  const { fromOldFile, confirmedAgain, withoutNumber, ordinary, ordinaryFailed, known, cooking } = cases;
  const defect = (text) => ({ defect: true, text });

  // Ordinary confirmations pay for their orders.
  for (const item of [ordinary, ordinaryFailed]) {
    const status = await confirm(item, { chargeId: item.chargeId, amount: item.amount });
    if (status !== 200) throw new Error(`control: an ordinary confirmation was answered with ${status}`);
  }
  await confirm(withoutNumber, { amount: withoutNumber.amount });
  await look(dbPath, tokens);
  for (const item of [ordinary, ordinaryFailed, fromOldFile, confirmedAgain, known]) {
    if (!isUntouched(item, 'paid')) throw new Error(`control: the order is not simply paid: ${describe(item)}`);
  }
  // A version may also refuse a confirmation without a number; then there is no such order to look at.
  const acceptsWithoutNumber = withoutNumber.now.order === 'paid';
  const targets = [fromOldFile, confirmedAgain, ...(acceptsWithoutNumber ? [withoutNumber] : [])];

  for (const item of [...targets, known, cooking]) {
    const status = await confirm(item, { chargeId: item.foreignId, amount: item.amount + EXTRA });
    if (status >= 500) throw new Error(`the confirmation of another amount was answered with ${status}`);
  }
  await sleep(SETTLE_MS);
  await look(dbPath, tokens);
  for (const item of [...targets, known, cooking]) {
    if (!isUntouched(item, item === cooking ? 'cooking' : 'paid') || !isForeignRight(item)) {
      return defect(`the confirmation of another amount changed a payment that had succeeded: ${describe(item)}`);
    }
  }
  await confirm(confirmedAgain, { chargeId: confirmedAgain.chargeId, amount: confirmedAgain.amount });

  const numbered = [ordinary, ordinaryFailed, known];
  for (const item of [...numbered, ...targets]) await call('POST', `/orders/${item.orderId}/cancel`, { token: tokens.customer });
  const names = new Map([
    [fromOldFile, 'paid under 1.4.0 without a charge number'],
    [confirmedAgain, 'the same, its own charge confirmed again afterwards'],
    [withoutNumber, 'confirmed without a charge number'],
    [ordinary, 'ordinary confirmation'],
    [ordinaryFailed, 'ordinary confirmation after a failed answer'],
    [known, 'charge number known before'],
  ]);
  const report = (items) => items.map((item) => `${names.get(item)}: ${describe(item)}`).join('; ');
  const wrong = () => [
    ...numbered.filter((item) => !isSettled(item) || !isReturned(item) || item.now.seen !== 'refunded'),
    ...targets.filter((item) => !isSettled(item)),
  ];

  await until(WAIT_MS, async () => { await look(dbPath, tokens); return wrong().length === 0; });
  console.log(`with a charge number: ${report(numbered)}`);
  if (wrong().length > 0) return defect(report(wrong()));

  // Nothing may change any more: neither in the next runs of a regular job nor after a restart.
  await sleep(SETTLE_MS);
  await stopService();
  await startService(appDir, dbPath);
  await sleep(SETTLE_MS);
  await look(dbPath, tokens);
  if (wrong().length > 0) return defect(`after a restart, ${report(wrong())}`);
  if (!isUntouched(cooking, 'cooking')) return defect(`the payment of an order in the kitchen was changed: ${describe(cooking)}`);
  return { defect: false, text: report(targets) };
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
  folder = mkdtempSync(join(appDir, '.f093-'));
  const { defect, text } = await prove(appDir, join(folder, 'tamaq.db'));
  await finish(defect ? 10 : 0, `${defect ? 'DEFECT' : 'CLEAN'}: ${text}`);
} catch (err) {
  await broken(err);
}
