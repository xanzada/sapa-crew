// F-043: updateDish only invalidates the NEW category cache key (and the whole-menu key),
// not the dish's OLD category. After the soups listing is cached and the dish moves to mains,
// the soups listing still shows it. REQ-06: a change is visible in the very next menu response.
import { appDir, loadApp, request, bearer, jsonHeaders, jsonBody, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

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

  const soups = async () => (await request(port, 'GET', '/menu?category=soups')).json?.dishes ?? [];
  const mains = async () => (await request(port, 'GET', '/menu?category=mains')).json?.dishes ?? [];
  const has = (list, name) => list.some((d) => d.name === name);

  // Prime the soups-listing cache; Shorpa (dish 3) is a soup.
  const before = await soups();
  if (!has(before, 'Shorpa')) { await app.stop(); return BROKEN(`setup: Shorpa not in soups listing: ${JSON.stringify(before.map((d) => d.name))}`); }

  const adminLogin = await request(port, 'POST', '/auth/login', { headers: jsonHeaders, body: jsonBody(ADMIN) });
  const adminToken = adminLogin.json?.accessToken;
  const patched = await request(port, 'PATCH', '/admin/dishes/3', {
    headers: { ...jsonHeaders, ...bearer(adminToken) }, body: jsonBody({ category: 'mains' }),
  });
  if (patched.status !== 200 || patched.json?.category !== 'mains') {
    await app.stop(); return BROKEN(`recategorize failed ${patched.status}: ${patched.text}`);
  }

  const soupsAfter = await soups();
  const mainsAfter = await mains();
  await app.stop();

  const stale = has(soupsAfter, 'Shorpa');
  const movedShowsNewCat = has(mainsAfter, 'Shorpa');

  if (stale) {
    return DEFECT(`after moving Shorpa soups->mains, GET /menu?category=soups still lists Shorpa (stale old-category cache)`);
  }
  if (!stale && movedShowsNewCat) {
    return CLEAN(`after the move the soups listing no longer lists Shorpa and the mains listing does (REQ-06 satisfied)`);
  }
  return BROKEN(`inconclusive: soupsHasShorpa=${stale} mainsHasShorpa=${movedShowsNewCat}`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
