// F-088: an order of a 1.4.0 database file for which two payments went through is cancelled now, and
// only the first of them is dealt with. The other stays succeeded: nobody returns it, accounting does
// not see it.
// The proof writes the file itself, with the tables and rows that 1.4.0 left behind:
//   1. two cards, the answer to the first charge was lost (so its charge number is unknown);
//   2. two cards, the first was reported as failed and confirmed after the second;
//   3. a card whose answer was lost, then the wallet paid, then the card was confirmed.
// DEFECT = after the cancellation some payment is neither returned nor in the refund_failed list.
// CLEAN = every charge was returned exactly once, in full and to where it came from, or is in that list.
//         It does not matter whether the extra charge goes back at the cancellation or before it.
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CLEAN, DEFECT, appDir, watchdog } from './helper-r1.mjs';
import { PASSWORD, must, run, startService, until } from './helper-r6.mjs';

const TOTAL = 350000; // tiyn: 2800 tenge of food and 700 tenge of delivery
const PHONE = '+77021112233';

// The tables of version 1.4.0.
const SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer', blocked INTEGER NOT NULL DEFAULT 0,
  discount_percent INTEGER NOT NULL DEFAULT 0, default_address TEXT,
  wallet INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
);
CREATE TABLE login_attempts (
  phone TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL
);
CREATE TABLE dishes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price INTEGER NOT NULL,
  stock INTEGER, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE modifiers (
  id INTEGER PRIMARY KEY, dish_id INTEGER NOT NULL REFERENCES dishes(id), name TEXT NOT NULL, price INTEGER NOT NULL
);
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
CREATE TABLE payments (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, method TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER REFERENCES orders(id), amount INTEGER NOT NULL, status TEXT NOT NULL,
  charge_id TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE webhook_events (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
CREATE TABLE provider_charges (
  id TEXT PRIMARY KEY, amount INTEGER NOT NULL, card_token TEXT NOT NULL, refunded INTEGER NOT NULL DEFAULT 0
);
`;

const card = (id, chargeId) => ({ id, method: 'card', chargeId });
const wallet = (id) => ({ id, method: 'wallet', chargeId: null });
/** The orders in the file; all their payments are succeeded. `by` cancels, null leaves the order alone. */
const ORDERS = [
  { id: 1, name: 'control: one card', status: 'paid', by: 'customer', payments: [card('pay_1a', 'ch_1a')] },
  { id: 2, name: 'control: the wallet', status: 'paid', by: 'customer', payments: [wallet('pay_2a')] },
  { id: 3, name: 'control: not cancelled', status: 'paid', by: null, payments: [card('pay_3a', 'ch_3a')] },
  { id: 4, name: 'two cards, the first answer was lost', status: 'paid', by: 'customer', payments: [card('pay_4a', null), card('pay_4b', 'ch_4b')] },
  { id: 5, name: 'two cards, both charge numbers known', status: 'cooking', by: 'admin', payments: [card('pay_5a', 'ch_5a'), card('pay_5b', 'ch_5b')] },
  { id: 6, name: 'a card and the wallet', status: 'paid', by: 'customer', payments: [card('pay_6a', null), wallet('pay_6b')] },
];

function writeOldFile(path) {
  const now = Math.floor(Date.now() / 1000);
  const salt = randomBytes(16).toString('hex');
  const hash = `${salt}:${scryptSync(PASSWORD, salt, 32, { N: 1024, r: 8, p: 1 }).toString('hex')}`; // the cost used by helper-r6
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; ${SCHEMA}`);
  db.prepare("INSERT INTO users (id, phone, name, password_hash, created_at) VALUES (1, ?, 'Aruzhan', ?, ?)").run(PHONE, hash, now);
  db.prepare("INSERT INTO dishes (id, name, category, price) VALUES (1, 'Beshbarmak', 'mains', 280000)").run();
  for (const { id, status, payments } of ORDERS) {
    db.prepare(`INSERT INTO orders (id, customer_id, status, address, district, subtotal, promo_discount, personal_discount,
                  delivery_fee, total, created_at, updated_at) VALUES (?, 1, ?, 'Abay Ave 10, apt 5', 'almaly', 280000, 0, 0, 70000, ?, ?, ?)`)
      .run(id, status, TOTAL, now, now);
    db.prepare("INSERT INTO order_items (order_id, dish_id, name, modifiers, unit_price, quantity) VALUES (?, 1, 'Beshbarmak', '[]', 280000, 1)").run(id);
    for (const { id: paymentId, method, chargeId } of payments) {
      db.prepare(`INSERT INTO payments (id, kind, method, user_id, order_id, amount, status, charge_id, created_at)
                  VALUES (?, 'order', ?, 1, ?, ?, 'succeeded', ?, ?)`).run(paymentId, method, id, TOTAL, chargeId, now);
    }
  }
  db.close();
}

run(async () => {
  watchdog(28000);
  const dir = mkdtempSync(join(appDir(), '.f088-'));
  const dbPath = join(dir, 'tamaq.db');
  writeOldFile(dbPath);

  const refunds = []; // what the card provider was asked to return, from the start of the service on
  const service = await startService({
    dbPath,
    provider: { charge: async () => 'ch_new', refund: async (chargeId, amount) => { refunds.push({ chargeId, amount }); } },
  });
  const { call, admin, paymentStatus } = service;
  const signedIn = await call('POST', '/auth/login', { body: { phone: PHONE, password: PASSWORD } });
  must(signedIn.status === 200, `the customer of the old file cannot sign in: ${signedIn.status}`);
  const token = signedIn.json.accessToken;
  const balance = async () => (await call('GET', '/wallet', { token })).json.balance;

  /** Null if the payment was returned once and in full or is in accounting's list, otherwise what is wrong. */
  async function open(payment, toWallet) {
    const status = await paymentStatus(payment.id);
    if (status === 'refund_failed') return null;
    const asked = refunds.filter(({ chargeId }) => chargeId !== null && chargeId === payment.chargeId);
    const returned = payment.method === 'wallet' ? toWallet : asked.reduce((sum, { amount }) => sum + amount, 0);
    if (status === 'refunded' && returned === TOTAL) return null;
    return `the ${payment.method} payment ${payment.id} of ${TOTAL} is ${status}, returned ${returned}`;
  }

  const wrong = [];
  const good = [];
  for (const { id, name, status, by, payments } of ORDERS) {
    const before = await call('GET', `/orders/${id}`, { token });
    must(before.status === 200 && before.json.status === status, `${name}: the order is ${before.status} ${before.json?.status} before the cancellation`);
    const statuses = [];
    for (const payment of payments) statuses.push(await paymentStatus(payment.id));
    must(statuses.includes('succeeded'), `${name}: before the cancellation nothing pays for the order (${statuses})`);
    if (by === null) continue;

    const had = await balance();
    const cancelled = by === 'admin'
      ? await call('PATCH', `/admin/orders/${id}`, { token: admin, body: { status: 'cancelled' } })
      : await call('POST', `/orders/${id}/cancel`, { token });
    must(cancelled.status === 200 && cancelled.json.status === 'cancelled', `${name}: the cancellation was answered with ${cancelled.status}`);
    const problems = async () => {
      const toWallet = (await balance()) - had;
      return (await Promise.all(payments.map((payment) => open(payment, toWallet)))).filter(Boolean);
    };
    await until(async () => (await problems()).length === 0, null, 1500); // a refund may end after the answer
    const left = await problems();
    if (name.startsWith('control')) must(left.length === 0, `${name}: ${left}`);
    else if (left.length > 0) wrong.push(`${name}, cancelled by the ${by}: ${left.join(', ')}, not in the refund_failed list`);
    else good.push(name);
  }
  must((await call('GET', '/orders/3', { token })).json.payment?.status === 'succeeded' && !refunds.some(({ chargeId }) => chargeId === 'ch_3a'),
    'the payment of an order that nobody cancelled was returned');

  await service.stop();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* it is only a copy */ }
  if (wrong.length > 0) return DEFECT(wrong.join('; '));
  return CLEAN(`every charge of the cancelled orders was returned once or is in the refund_failed list (${good.join('; ')})`);
});
