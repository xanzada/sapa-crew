// F-063: claims the category filter builds SQL from a template string so a crafted value changes
// the query. In fact selectDishes binds the category with a `?` parameter, and menu.js:33 only joins
// `?` placeholders for DB-derived integer ids. Experiment: a SQL-metacharacter category is treated
// as a literal value (no injection) -> CLEAN means the claim is not a defect.
import { appDir, loadApp, request, bearer, jsonHeaders, jsonBody, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const INJ = "soups' OR '1'='1"; // if interpolated, this would match every dish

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

  const adminLogin = await request(port, 'POST', '/auth/login', { headers: jsonHeaders, body: jsonBody(ADMIN) });
  const adminToken = adminLogin.json?.accessToken;

  // Create one dish whose category is literally the injection payload.
  const made = await request(port, 'POST', '/admin/dishes', {
    headers: { ...jsonHeaders, ...bearer(adminToken) },
    body: jsonBody({ name: 'Canary', category: INJ, price: 1000 }),
  });
  if (made.status !== 201) { await app.stop(); return BROKEN(`dish create failed ${made.status}: ${made.text}`); }

  const total = (await request(port, 'GET', '/menu')).json?.dishes?.length ?? 0;

  // Query the exact literal category -> should return exactly the one canary dish.
  const exact = await request(port, 'GET', `/menu?category=${encodeURIComponent(INJ)}`);
  const exactList = exact.json?.dishes ?? [];
  const exactMatch = exact.status === 200 && exactList.length === 1 && exactList[0].name === 'Canary';

  // Query a NON-matching payload that would return everything if injection occurred.
  const bogus = await request(port, 'GET', `/menu?category=${encodeURIComponent("zzz' OR '1'='1")}`);
  const bogusList = bogus.json?.dishes ?? [];

  await app.stop();

  const injected = bogus.status === 200 && bogusList.length >= total && total > 1;
  if (injected) {
    return DEFECT(`category "zzz' OR '1'='1" returned ${bogusList.length} dishes (whole menu ${total}) — SQL injection in the category filter`);
  }
  if (exactMatch && bogus.status === 200 && bogusList.length === 0) {
    return CLEAN(`category is a bound parameter: exact literal returns only its 1 dish; "zzz' OR '1'='1" returns 0 (no injection)`);
  }
  return BROKEN(`inconclusive: exact=${exact.status}/${exactList.length} bogus=${bogus.status}/${bogusList.length} total=${total}`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
