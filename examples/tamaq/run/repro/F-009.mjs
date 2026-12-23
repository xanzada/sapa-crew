// F-009: /menu sort direction is tested with /^(asc|desc)/i (no end anchor) and interpolated raw
// into ORDER BY. A crafted sort injects SQL into a public, unauthenticated query.
// Proof: a boolean predicate over the users table (count = 1 vs = 0) flips 200 vs 500.
import { appDir, loadApp, request, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

// Exactly one user exists (the admin). TRUE branch -> 0 (ok). FALSE branch -> integer overflow (500).
const payload = (pred) =>
  `price:asc,(SELECT CASE WHEN (SELECT COUNT(*) FROM users)${pred} THEN 0 ELSE abs(-9223372036854775808) END)`;

async function main() {
  const createApp = await loadApp(appDir());
  const app = createApp({
    dbPath: ':memory:', tokenSecret: 's1', webhookSecret: 's2',
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone, adminPassword: ADMIN.password,
    clock: Date.now, log: () => {}, demoMenu: true,
  });
  const { port } = await app.start(0);
  watchdog(30000, () => app.stop());

  // Control A: whitelist still rejects an unknown sort.
  const unknown = await request(port, 'GET', '/menu?sort=stock');
  if (unknown.status !== 400) { await app.stop(); return BROKEN(`control failed: sort=stock returned ${unknown.status}, expected 400`); }

  // Control B: a legitimate sort works and is actually sorted descending by price.
  const desc = await request(port, 'GET', '/menu?sort=price:desc');
  const prices = desc.json?.dishes?.map((d) => d.price) ?? [];
  const sortedDesc = desc.status === 200 && prices.length >= 2 && prices.every((p, i) => i === 0 || prices[i - 1] >= p);
  if (!sortedDesc) { await app.stop(); return BROKEN(`control failed: sort=price:desc status ${desc.status}, prices ${JSON.stringify(prices)}`); }

  // Injection: same query, opposite predicate -> different runtime behaviour proves SQL executes.
  const truthy = await request(port, 'GET', `/menu?sort=${encodeURIComponent(payload('=1'))}`);
  const falsy = await request(port, 'GET', `/menu?sort=${encodeURIComponent(payload('=0'))}`);

  await app.stop();

  if (truthy.status === 200 && falsy.status === 500) {
    return DEFECT(`injected ORDER BY subquery executed: predicate (users count = 1)->200, (count = 0)->500 — blind SQLi in public /menu`);
  }
  if (truthy.status === 400 && falsy.status === 400) {
    return CLEAN(`crafted sort directions rejected (both 400); sort=price:desc still returns a descending list`);
  }
  return BROKEN(`inconclusive: truthy=${truthy.status} falsy=${falsy.status}`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
