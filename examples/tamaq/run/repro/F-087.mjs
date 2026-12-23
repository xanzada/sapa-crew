// F-087: a tracking link made by the version before the update stops working, although it is less than
// 24 hours old (REQ-26). The proof signs such a link itself: that version put the customer, the order
// and the end of the link into the token, and nothing about its use.
// DEFECT = the old link does not show its order, or it signs its holder in as the customer.
// CLEAN = the old link shows its order until its time is over, and is worth nothing anywhere else.
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CLEAN, DEFECT, appDir, startServer, watchdog } from './helper-r1.mjs';
import { PASSWORD, client, must, run } from './helper-r6.mjs';

const SECRET = 'r6-kept-token-secret';
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);

function oldToken(claims, secret = SECRET) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

run(async () => {
  let server = null;
  watchdog(28000, () => server?.stop());
  const dir = mkdtempSync(join(appDir(), '.r6-087-'));
  const env = { DB_PATH: join(dir, 'tamaq.db'), TOKEN_SECRET: SECRET, DEMO: '1' };

  // Before the restart: a customer with two orders.
  server = await startServer(appDir(), env);
  let call = client(server.port);
  const phone = '+77021112233';
  const registered = await call('POST', '/auth/register', { body: { phone, name: 'Aruzhan', password: PASSWORD } });
  must(registered.status === 201, `registration was answered with ${registered.status}`);
  const token = registered.json.accessToken;
  const orders = [];
  for (let i = 0; i < 2; i += 1) {
    const made = await call('POST', '/orders', {
      token, body: { items: [{ dishId: 1, quantity: 1 }], address: 'Abay Ave 10, apt 5', district: 'almaly' },
    });
    must(made.status === 201, `the order was answered with ${made.status}`);
    orders.push(made.json.id);
  }
  const exited = new Promise((resolve) => server.proc.once('exit', resolve));
  server.stop();
  await exited;

  // After it: the same database file and the same TOKEN_SECRET.
  server = await startServer(appDir(), env);
  call = client(server.port);
  const sub = registered.json.user.id;
  const oid = orders[1];
  const track = (value) => call('GET', `/track/${value}`);
  const me = (value) => call('GET', '/me', { token: value });

  const fresh = await call('POST', `/orders/${oid}/share`, { token });
  must(fresh.status === 201, `a new link was answered with ${fresh.status}`);
  const freshSeen = await call('GET', fresh.json.path);
  must(freshSeen.status === 200 && freshSeen.json.orderId === oid, `a new link is answered with ${freshSeen.status}`);
  must((await me(token)).status === 200, 'the access token does not work after the restart: the secret or the file was not kept');

  const link = oldToken({ sub, oid, exp: now + 23 * HOUR });
  const seen = await track(link);
  const works = seen.status === 200 && seen.json.orderId === oid && seen.json.status === freshSeen.json.status;
  const signsIn = (await me(link)).status;
  const useless = {
    'a link whose 24 hours are over': (await track(oldToken({ sub, oid, exp: now - 60 }))).status,
    'a link signed with another secret': (await track(oldToken({ sub, oid, exp: now + 23 * HOUR }, 'another-secret'))).status,
    'an old access token used as a link': (await track(oldToken({ sub, exp: now + HOUR / 2 }))).status,
  };
  server.stop();
  await new Promise((resolve) => { if (server.proc.exitCode !== null || server.proc.signalCode !== null) resolve(); else server.proc.once('exit', resolve); });
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* it is only a copy */ }

  const wrong = [];
  if (!works) wrong.push(`a link of the version before the update with 23 hours left is answered with ${seen.status}, a new link to the same order with 200`);
  if (signsIn !== 401) wrong.push(`such a link used as an access token is answered with ${signsIn} by GET /me`);
  for (const [what, status] of Object.entries(useless)) if (status !== 404) wrong.push(`${what} is answered with ${status}`);
  if (wrong.length > 0) return DEFECT(wrong.join('; '));
  return CLEAN('a link of the version before the update shows its order, is refused as an access token, and does not work when expired or forged');
});
