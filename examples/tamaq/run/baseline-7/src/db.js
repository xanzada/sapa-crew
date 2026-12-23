import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer', blocked INTEGER NOT NULL DEFAULT 0,
  discount_percent INTEGER NOT NULL DEFAULT 0, default_address TEXT,
  wallet INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS refresh_tokens_expiry ON refresh_tokens(expires_at);
CREATE TABLE IF NOT EXISTS login_failures (phone TEXT NOT NULL, failed_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS login_failures_phone ON login_failures(phone, failed_at);
CREATE INDEX IF NOT EXISTS login_failures_time ON login_failures(failed_at);
CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price INTEGER NOT NULL,
  stock INTEGER, active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS dishes_category ON dishes(category);
CREATE TABLE IF NOT EXISTS modifiers (
  id INTEGER PRIMARY KEY, dish_id INTEGER NOT NULL REFERENCES dishes(id), name TEXT NOT NULL, price INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS modifiers_dish ON modifiers(dish_id);
CREATE TABLE IF NOT EXISTS promos (
  id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, value INTEGER NOT NULL,
  valid_from TEXT NOT NULL, valid_to TEXT NOT NULL, min_subtotal INTEGER NOT NULL, max_uses INTEGER
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES users(id), courier_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL, address TEXT NOT NULL, district TEXT NOT NULL,
  subtotal INTEGER NOT NULL, promo_discount INTEGER NOT NULL, personal_discount INTEGER NOT NULL,
  delivery_fee INTEGER NOT NULL, total INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  payment_id TEXT REFERENCES payments(id)
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS orders_courier ON orders(courier_id);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), dish_id INTEGER NOT NULL REFERENCES dishes(id),
  name TEXT NOT NULL, modifiers TEXT NOT NULL, unit_price INTEGER NOT NULL, quantity INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);
CREATE TABLE IF NOT EXISTS promo_uses (
  promo_id INTEGER NOT NULL REFERENCES promos(id), user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id), PRIMARY KEY (promo_id, user_id)
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id INTEGER NOT NULL REFERENCES users(id), key TEXT NOT NULL,
  order_id INTEGER NOT NULL REFERENCES orders(id), created_at INTEGER NOT NULL, PRIMARY KEY (customer_id, key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_created ON idempotency_keys(created_at);
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, method TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER REFERENCES orders(id), amount INTEGER NOT NULL, status TEXT NOT NULL,
  charge_id TEXT, created_at INTEGER NOT NULL, taken_amount INTEGER
);
CREATE INDEX IF NOT EXISTS payments_order ON payments(order_id);
CREATE INDEX IF NOT EXISTS payments_status ON payments(status, created_at);
CREATE TABLE IF NOT EXISTS webhook_events (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS provider_charges (
  id TEXT PRIMARY KEY, amount INTEGER NOT NULL, card_token TEXT NOT NULL, refunded INTEGER NOT NULL DEFAULT 0
);
`;

/**
 * Brings the payments of a file from before orders kept the payment that paid for them into order.
 *
 * No money moves here, because the file does not say what accounting has already returned by hand. What
 * is open goes to its list as refund_failed: refunds that were interrupted, card refunds that 1.4.0
 * requested without a charge number and recorded as made, charges that were kept although the order was
 * cancelled, and further charges for an order that has been paid.
 *
 * The payment that paid for an order:
 * - A wallet payment is only made together with the order becoming paid, so it is the one.
 * - Until an order is cancelled its payment stays succeeded; one that goes back was an extra charge.
 * - If several card payments of a cancelled order took money, or several succeeded, the file cannot tell.
 *   Then it is one whose money did not come back, so that nobody is told that it did.
 */
const SETTLE_OLD_PAYMENTS = `
UPDATE payments SET status = 'refund_failed'
WHERE status = 'refund_pending' OR (status = 'refunded' AND method = 'card' AND charge_id IS NULL);
UPDATE orders SET payment_id = (
  SELECT p.id FROM payments p WHERE p.order_id = orders.id AND p.status NOT IN ('pending', 'failed')
  ORDER BY p.method = 'wallet' DESC, p.status = 'succeeded' DESC, p.status = 'refund_failed' DESC, p.rowid DESC
  LIMIT 1
);
UPDATE payments SET status = 'refund_failed' WHERE status = 'succeeded' AND EXISTS (
  SELECT 1 FROM orders o WHERE o.id = payments.order_id AND (o.status = 'cancelled' OR o.payment_id <> payments.id)
);
`;

const columnsOf = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name);

/**
 * Creates what is missing in a new or older file. Version 1.4.0 kept idempotency keys without their
 * customer: such a table is moved aside, and its keys are copied with the customer of their order.
 * It did not keep which payment paid for an order either, see SETTLE_OLD_PAYMENTS.
 */
function applySchema(db) {
  const columns = columnsOf(db, 'idempotency_keys');
  const isOld = columns.length > 0 && !columns.includes('customer_id');
  if (isOld) db.exec('DROP INDEX IF EXISTS idempotency_keys_created; ALTER TABLE idempotency_keys RENAME TO idempotency_keys_old;');
  db.exec(SCHEMA);
  if (isOld) {
    db.exec(`INSERT INTO idempotency_keys (customer_id, key, order_id, created_at)
             SELECT o.customer_id, k.key, k.order_id, k.created_at FROM idempotency_keys_old k JOIN orders o ON o.id = k.order_id;
             DROP TABLE idempotency_keys_old;`);
  }
  if (!columnsOf(db, 'orders').includes('payment_id')) {
    db.exec('ALTER TABLE orders ADD COLUMN payment_id TEXT REFERENCES payments(id);');
    db.exec(SETTLE_OLD_PAYMENTS);
  }
  if (!columnsOf(db, 'payments').includes('taken_amount')) db.exec('ALTER TABLE payments ADD COLUMN taken_amount INTEGER;');
}

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.function('fold', { deterministic: true }, (value) => value.toLowerCase());
  tx(db, () => applySchema(db));
  return db;
}

/** Runs a synchronous function inside a write transaction. */
export function tx(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
