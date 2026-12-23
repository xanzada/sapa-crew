// F-011: order_items has no index on order_id, and reports.js reads the lines once per order,
// so GET /admin/reports/orders.csv is O(orders^2) and the single-threaded handler burns the CPU.
// REQ-28: a report with 20,000 orders is ready within 3 seconds.
//
// Verdict rests on the server's OWN CPU time for the request (sampled by an out-of-process probe).
// The handler runs on one thread, so other load on this 4-core box cannot inflate that number, and a
// program that merely sleeps cannot pass. CLEAN is decided on wall-clock, best of three attempts.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import { appDir, request, bearer, startServer, delay, waitFor, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const ORDERS = 20000;
const REQ_LIMIT_MS = 3000;
const ATTEMPT_CAP_MS = 15000; // give up a single attempt (machine too busy) after this much wall time
const BUDGET_MS = 36000;
const ALM = 5 * 3600 * 1000;
const JH = { 'content-type': 'application/json' };
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

async function runAttempt(dir, dbPath, path, tokenRef) {
  const server = await startServer(dir, {
    DB_PATH: dbPath, ADMIN_PHONE: ADMIN.phone, ADMIN_PASSWORD: ADMIN.password, TOKEN_SECRET: 'r1-fixed-secret',
  }, { cpu: true });
  try {
    if (!tokenRef.token) {
      const login = await request(server.port, 'POST', '/auth/login', { headers: JH, body: JSON.stringify(ADMIN) });
      tokenRef.token = login.json?.accessToken;
      if (!tokenRef.token) return { broken: `admin login ${login.status}` };
    }
    await waitFor(() => server.cpuMs !== undefined, 3000);
    const cpuBase = server.cpuMs ?? 0;
    const t0 = Date.now();
    let settled = null;
    request(server.port, 'GET', path, { headers: bearer(tokenRef.token), timeoutMs: 25000 })
      .then((r) => { settled = { status: r.status, text: r.text, ms: Date.now() - t0 }; })
      .catch((e) => { settled = { err: String(e), ms: Date.now() - t0 }; });
    let health = null;
    request(server.port, 'GET', '/health', { timeoutMs: 2500 }).then((r) => { health = r.status; }).catch(() => { health = 'blocked'; });

    for (;;) {
      const cpu = (server.cpuMs ?? cpuBase) - cpuBase;
      if (settled) {
        if (settled.err) return { broken: `report error ${settled.err}` };
        const lines = settled.status === 200 ? settled.text.split('\r\n').filter((l) => l.length > 0).length : 0;
        if (settled.status === 200 && settled.ms <= REQ_LIMIT_MS && lines === ORDERS + 1 && settled.text.includes(' x1')) {
          return { clean: true, ms: settled.ms, cpu };
        }
        if (cpu > REQ_LIMIT_MS) return { cpuDefect: true, cpu, ms: settled.ms, health };
        return { broken: `returned status=${settled.status} ms=${settled.ms} lines=${lines} cpu=${cpu}` };
      }
      if (cpu > REQ_LIMIT_MS) return { cpuDefect: true, cpu, ms: Date.now() - t0, health };
      if (Date.now() - t0 > ATTEMPT_CAP_MS) return { busy: true, cpu, ms: Date.now() - t0 };
      await delay(40);
    }
  } finally { server.stop(); await delay(150); }
}

async function main() {
  const dir = appDir();
  const dbPath = join(dir, `sapa-f011-${process.pid}-${Date.now()}.db`);
  const cleanupFiles = async () => {
    for (let a = 0; a < 10; a += 1) {
      let left = false;
      for (const s of ['', '-wal', '-shm']) { try { rmSync(dbPath + s, { force: true }); } catch { left = true; } }
      if (!left) return; await delay(100);
    }
  };
  let current;
  watchdog(40000, () => { try { current?.stop(); } catch { /* */ } cleanupFiles(); });

  const today = new Date(Date.now() + ALM).toISOString().slice(0, 10);
  const dayStart = (Date.parse(`${today}T00:00:00Z`) - ALM) / 1000;
  const createdAt = Math.floor(dayStart + 12 * 3600);

  // Seed the file database once, through the project's own schema.
  const { openDatabase } = await import(pathToFileURL(join(dir, 'src', 'db.js')).href);
  const db = openDatabase(dbPath);
  db.prepare('INSERT INTO users (phone, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('+77029999999', 'Seed Customer', 'x:y', 'customer', createdAt);
  const userId = db.prepare('SELECT id FROM users WHERE phone = ?').get('+77029999999').id;
  db.prepare('INSERT INTO dishes (name, category, price, stock, active) VALUES (?, ?, ?, ?, 1)').run('Beshbarmak', 'mains', 320000, null);
  const dishId = db.prepare('SELECT id FROM dishes LIMIT 1').get().id;
  db.exec('BEGIN');
  const insOrder = db.prepare(`INSERT INTO orders (customer_id, status, address, district, subtotal,
      promo_discount, personal_discount, delivery_fee, total, created_at, updated_at)
      VALUES (?, 'paid', ?, 'almaly', 320000, 0, 0, 70000, 390000, ?, ?)`);
  const insItem = db.prepare(`INSERT INTO order_items (order_id, dish_id, name, modifiers, unit_price, quantity)
      VALUES (?, ?, 'Beshbarmak', '[]', 320000, 1)`);
  for (let i = 0; i < ORDERS; i += 1) { const { lastInsertRowid } = insOrder.run(userId, 'Abay Ave 10', createdAt, createdAt); insItem.run(lastInsertRowid, dishId); }
  db.exec('COMMIT');
  db.close();

  const path = `/admin/reports/orders.csv?from=${today}&to=${today}`;
  const tokenRef = { token: null };
  const results = [];
  const start = Date.now();
  for (let i = 0; i < 3 && Date.now() - start < BUDGET_MS; i += 1) {
    const r = await runAttempt(dir, dbPath, path, tokenRef);
    results.push(r);
    if (r.clean) { await cleanupFiles(); return CLEAN(`report for ${ORDERS} orders answered in ${r.ms}ms wall with ${ORDERS + 1} rows (attempt ${i + 1}; server CPU ${r.cpu}ms)`); }
  }
  await cleanupFiles();

  const cpuDefects = results.filter((r) => r.cpuDefect);
  if (results.length >= 3 && cpuDefects.length === results.length) {
    const ex = cpuDefects[0];
    return DEFECT(`every one of ${results.length} attempts burned > ${REQ_LIMIT_MS}ms of the server's own CPU on the report for ${ORDERS} orders (e.g. ${ex.cpu}ms CPU); GET /health meanwhile = ${ex.health}`);
  }
  return BROKEN(`machine too busy / inconclusive across ${results.length} attempts: ${JSON.stringify(results)}`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
