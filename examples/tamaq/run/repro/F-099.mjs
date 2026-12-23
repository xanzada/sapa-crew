// F-003: GET /courier/orders/waiting shows at most 100 waiting orders and gives no way to reach the rest (REQ-25).
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const finish = (code, line) => { console.log(line); process.exitCode = code; };
const watchdog = setTimeout(() => { console.log('BROKEN: no result in 28 s'); process.exit(2); }, 28_000);
let app;
try {
  const { createApp } = await import(pathToFileURL(join(process.env.SAPA_APP, 'src', 'app.js')).href);
  app = createApp({
    dbPath: ':memory:', tokenSecret: 'proof-token', webhookSecret: 'proof-hook', passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: '+77010000000', adminPassword: 'kitchen-door-42', log: () => {},
  });
  const { port } = await app.start(0);
  const call = async (method, path, token, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const must = async (status, ...request) => {
    const answer = await call(...request);
    if (answer.status !== status) throw new Error(`${request[0]} ${request[1]}: ${answer.status} instead of ${status}`);
    return answer.body;
  };

  const admin = (await must(200, 'POST', '/auth/login', null, { phone: '+77010000000', password: 'kitchen-door-42' })).accessToken;
  const signUp = (phone, name) => must(201, 'POST', '/auth/register', null, { phone, name, password: 'correct-horse' });
  const customer = (await signUp('+77020000001', 'Aruzhan')).accessToken;
  const courierAccount = await signUp('+77020000002', 'Daniyar');
  await must(200, 'PATCH', `/admin/users/${courierAccount.user.id}`, admin, { role: 'courier' });
  const courier = courierAccount.accessToken;
  const dish = await must(201, 'POST', '/admin/dishes', admin, { name: 'Lagman', category: 'mains', price: 2000 });
  await must(202, 'POST', '/wallet/topups', customer, { amount: 500000, cardToken: 'tok_ok' });
  for (let i = 0; (await must(200, 'GET', '/wallet', customer)).balance === 0; i += 1) {
    if (i > 200) throw new Error('the top-up did not arrive');
    await sleep(20);
  }

  const readyOrder = async () => {
    const order = await must(201, 'POST', '/orders', customer,
      { items: [{ dishId: dish.id, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' });
    await must(202, 'POST', `/orders/${order.id}/pay`, customer, { method: 'wallet' });
    for (const status of ['cooking', 'ready']) await must(200, 'PATCH', `/admin/orders/${order.id}`, admin, { status });
    return order.id;
  };
  // Everything a courier can reach: the list, and further pages if the answer names one.
  const reachable = async () => {
    const ids = new Set();
    let cursor = null;
    for (let page = 0; page < 50; page += 1) {
      const answer = await must(200, 'GET', `/courier/orders/waiting${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, courier);
      for (const order of answer.orders) ids.add(order.id);
      cursor = answer.nextCursor ?? null;
      if (!cursor) break;
    }
    return ids;
  };

  const made = [];
  while (made.length < 100) made.push(...await Promise.all(Array.from({ length: 20 }, readyOrder)));
  const control = await reachable();
  if (!made.every((id) => control.has(id))) throw new Error(`control: ${control.size} of 100 waiting orders are visible`);

  const newest = await readyOrder();
  const seen = await reachable();
  const missing = [...made, newest].filter((id) => !seen.has(id));
  if (missing.length === 0) finish(0, `CLEAN: all 101 waiting orders can be reached by a courier`);
  else {
    await must(200, 'POST', `/courier/orders/${made[0]}/accept`, courier);
    const after = await reachable();
    finish(10, `DEFECT: 101 orders wait for a courier, ${seen.size} can be reached, order ${missing.join(', ')} is missing without a sign`
      + ` (after another one was accepted it is ${after.has(newest) ? 'visible' : 'still missing'}); with 100 all were visible`);
  }
} catch (err) {
  finish(2, `BROKEN: ${err.stack}`);
} finally {
  await app?.stop().catch(() => {});
  clearTimeout(watchdog);
}
