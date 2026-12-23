// F-004: unreadable bytes behind a valid POST /orders on one connection: the 400 for them is sent first and is the only
// answer, although the order is created (answers have to come in the order of the requests).
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROUNDS = 5;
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
  const must = async (status, method, path, token, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    if (response.status !== status) throw new Error(`${method} ${path}: ${response.status} instead of ${status}`);
    return response.json();
  };
  const admin = (await must(200, 'POST', '/auth/login', null, { phone: '+77010000000', password: 'kitchen-door-42' })).accessToken;
  const customer = (await must(201, 'POST', '/auth/register', null,
    { phone: '+77020000001', name: 'Aruzhan', password: 'correct-horse' })).accessToken;
  const dish = await must(201, 'POST', '/admin/dishes', admin, { name: 'Lagman', category: 'mains', price: 2000 });
  const newestOrder = async () => (await must(200, 'GET', '/orders', customer)).orders[0]?.id ?? 0;

  const body = JSON.stringify({ items: [{ dishId: dish.id, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' });
  const request = `POST /orders HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${customer}\r\n`
    + `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n`;

  /** Sends the pieces 10 ms apart and returns the status codes of all answers on the connection, in order. */
  const talk = async (...pieces) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => { received += chunk; });
    const closed = new Promise((resolve) => { socket.on('close', resolve); socket.on('error', () => {}); });
    await new Promise((resolve) => socket.once('connect', resolve));
    for (const piece of pieces) {
      socket.write(piece);
      await sleep(10);
    }
    await Promise.race([closed, sleep(1500)]);
    socket.destroy();
    return [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1]));
  };

  const beforeControl = await newestOrder();
  const control = await talk(`${request}connection: close\r\n\r\n${body}`);
  if (control.join() !== '201' || await newestOrder() <= beforeControl) throw new Error(`control: the order alone was answered with ${control}`);

  let wrong = 0;
  const seen = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const before = await newestOrder();
    const answers = await talk(`${request}\r\n${body}`, '\x01\x02 not a request\r\n\r\n');
    await sleep(100);
    const created = await newestOrder() > before;
    seen.push(`${answers.join('+') || 'closed without an answer'}, order ${created ? 'created' : 'not created'}`);
    if (answers[0] === 400 && created) wrong += 1;
    else if (!created || (answers.length > 0 && answers[0] !== 201)) throw new Error(`unexpected: ${seen.at(-1)}`);
  }
  if (wrong > 0) finish(10, `DEFECT: in ${wrong} of ${ROUNDS} rounds the first answer on the connection was 400, but the order was created (${seen[0]})`);
  else finish(0, `CLEAN: the order was answered before the unreadable bytes or not at all (${[...new Set(seen)].join('; ')})`);
} catch (err) {
  finish(2, `BROKEN: ${err.stack}`);
} finally {
  await app?.stop().catch(() => {});
  clearTimeout(watchdog);
}
