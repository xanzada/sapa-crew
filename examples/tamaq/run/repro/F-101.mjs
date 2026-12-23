// F-006: POST /orders waits for the delivery tariff with the account it read before. A block or a changed discount that is
// complete before the order exists is ignored (REQ-03, REQ-09).
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROUNDS = 12;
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
  const { accessToken: customer, user } = await must(201, 'POST', '/auth/register', null,
    { phone: '+77020000001', name: 'Aruzhan', password: 'correct-horse' });
  const dish = await must(201, 'POST', '/admin/dishes', admin, { name: 'Lagman', category: 'mains', price: 4000 });
  const order = { items: [{ dishId: dish.id, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' };
  const setUser = (changes) => must(200, 'PATCH', `/admin/users/${user.id}`, admin, changes);
  const newest = async () => (await must(200, 'GET', '/admin/orders?limit=1', admin)).orders[0]?.id ?? 0;

  // Controls: the discount works, a user blocked before the request is refused.
  await setUser({ discountPercent: 50 });
  const normal = await must(201, 'POST', '/orders', customer, order);
  if (normal.personalDiscount !== 200000) throw new Error(`control: personal discount ${normal.personalDiscount}`);
  await setUser({ discountPercent: 0 });
  const full = await must(201, 'POST', '/orders', customer, order);
  if (full.personalDiscount !== 0) throw new Error(`control: discount after it was removed ${full.personalDiscount}`);
  await setUser({ blocked: true });
  await must(401, 'POST', '/orders', customer, order);

  /** Sends an order, changes the account while it is being worked on, and looks whether the order exists by then. */
  const race = async (change, wait) => {
    await setUser({ blocked: false, discountPercent: 50 });
    const pending = call('POST', '/orders', customer, order);
    await sleep(wait);
    await setUser(change);
    const newestAfterChange = await newest();
    const answer = await pending;
    // Only an order that did not exist after the change was complete tells something.
    return { answer, changeWasFirst: answer.status !== 201 || answer.body.id > newestAfterChange };
  };

  const blocked = [];
  const discounts = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const wait = 5 + (round % 4) * 4;
    const first = await race({ blocked: true }, wait);
    if (first.changeWasFirst) blocked.push(first.answer.status);
    const second = await race({ discountPercent: 0 }, wait);
    if (second.answer.status !== 201) throw new Error(`an order without a block was answered with ${second.answer.status}`);
    if (second.changeWasFirst) discounts.push(second.answer.body.personalDiscount);
  }
  if (blocked.length < 3 || discounts.length < 3) throw new Error(`the change was too late too often: ${blocked.length}, ${discounts.length}`);
  const accepted = blocked.filter((status) => status === 201).length;
  const old = discounts.filter((amount) => amount !== 0).length;
  const summary = `blocked before the order existed: ${accepted} of ${blocked.length} orders accepted; `
    + `discount set to 0 before the order existed: ${old} of ${discounts.length} orders with the old 50 percent`;
  if (accepted > 0 || old > 0) finish(10, `DEFECT: ${summary}`);
  else if (blocked.every((status) => status === 401 || status === 403)) finish(0, `CLEAN: ${summary}`);
  else throw new Error(`unexpected answers to a blocked user: ${blocked}`);
} catch (err) {
  finish(2, `BROKEN: ${err.stack}`);
} finally {
  await app?.stop().catch(() => {});
  clearTimeout(watchdog);
}
