// F-086: a rejection of the card provider that cannot be turned into text, such as an object without a
// prototype, leaves the payment unfinished.
// DEFECT = after such a rejection paying, topping up or cancelling is not finished the way it is after
//          an ordinary Error, or at a start one such refund keeps the next one from being requested.
// CLEAN = all four places end as they do after an ordinary Error, and that is the right way.
// The interrupted refunds come from a copy of the service that is killed while the provider is silent.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'node:querystring';
import { fileURLToPath } from 'node:url';
import { BROKEN, CLEAN, DEFECT, appDir, watchdog } from './helper-r1.mjs';
import { Broken, must, run, startService, until } from './helper-r6.mjs';

const ORDINARY = ['an Error', () => new Error('declined')];
const WITHOUT_TEXT = [
  ['querystring.parse("code=05")', () => parse('code=05')],
  ['JSON.parse(\'{"code":"05","toString":null}\')', () => JSON.parse('{"code":"05","toString":null}')],
];
const rejecting = (make) => async () => { throw make(); };

/** Each place does one thing with a provider that rejects, and returns null or what is wrong. */
const PLACES = {
  async paying(service, make) {
    const { token } = await service.signUp();
    const orderId = await service.newOrder(token);
    const { charge } = service.provider;
    service.provider.charge = rejecting(make);
    const { status } = await service.pay(token, orderId);
    service.provider.charge = charge;
    const payment = await service.paymentStatus(service.charges.at(-1).paymentId);
    const again = (await service.pay(token, orderId)).status;
    return status === 502 && payment === 'failed' && again === 202 ? null : `answer ${status}, payment ${payment}, next payment ${again}`;
  },
  async 'topping up'(service, make) {
    const { token } = await service.signUp();
    const { charge } = service.provider;
    service.provider.charge = rejecting(make);
    const { status } = await service.call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken: 'tok_ok' } });
    service.provider.charge = charge;
    const payment = await service.paymentStatus(service.charges.at(-1).paymentId);
    return status === 502 && payment === 'failed' ? null : `answer ${status}, payment ${payment}`;
  },
  async cancelling(service, make) {
    const { token } = await service.signUp();
    const { orderId, paymentId } = await service.paidOrder(token);
    const { refund } = service.provider;
    service.provider.refund = rejecting(make);
    const { status, json } = await service.call('POST', `/orders/${orderId}/cancel`, { token });
    service.provider.refund = refund;
    const payment = await service.paymentStatus(paymentId);
    return status === 200 && json.status === 'cancelled' && payment === 'refund_failed' ? null : `answer ${status}, payment ${payment}`;
  },
};

/** In the child: two cancellations whose refunds the provider never answers. */
async function interrupted() {
  const service = await startService({ dbPath: process.env.SAPA_R6_DB, providerTimeoutMs: 600_000 });
  const { token } = await service.signUp();
  const orders = [await service.paidOrder(token), await service.paidOrder(token)];
  let asked = 0;
  service.provider.refund = () => { asked += 1; return new Promise(() => {}); };
  for (const { orderId } of orders) {
    service.call('POST', `/orders/${orderId}/cancel`, { token }).catch(() => {});
    const before = asked;
    await until(() => asked > before, 'the provider was not asked for the refund');
  }
  process.stdout.write(`READY ${JSON.stringify(orders.map(({ paymentId }) => paymentId))}\n`);
}

/** Leaves a database file with two refunds under way in `dir`; returns the numbers of the payments. */
function killedService(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, SAPA_R6_DB: join(dir, 'tamaq.db') }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    let ids = null;
    const slow = setTimeout(() => child.kill('SIGKILL'), 12000);
    child.stdout.on('data', (data) => {
      out += data;
      const ready = /READY (.*)\n/.exec(out);
      if (ready && !ids) { ids = JSON.parse(ready[1]); child.kill('SIGKILL'); }
    });
    child.on('exit', () => {
      clearTimeout(slow);
      if (ids) resolve(ids); else reject(new Broken(`the service to be killed did not get ready: ${out}`));
    });
  });
}

/** Starts the service on a copy of that file with a provider that rejects the first of the refunds. */
async function restart(root, from, name, [first, second], make) {
  const dir = join(root, name);
  cpSync(from, dir, { recursive: true });
  const asked = [];
  const refund = async (chargeId) => { asked.push(chargeId); if (chargeId === `ch_${first}`) throw make(); };
  const service = await startService({ dbPath: join(dir, 'tamaq.db'), provider: { charge: async () => 'ch_new', refund } });
  const statuses = async () => [await service.paymentStatus(first), await service.paymentStatus(second)];
  const right = await until(async () => (await statuses()).join() === 'refund_failed,refunded', null, 2500);
  const [one, two] = await statuses();
  await service.stop();
  return right ? null : `first payment ${one}, second ${two}, provider ${asked.includes(`ch_${second}`) ? 'asked' : 'not asked'} for the second refund`;
}

async function main() {
  watchdog(28000);
  const root = mkdtempSync(join(appDir(), '.r6-086-'));
  const wrong = [];
  const controls = [];
  const judge = async (place, act) => {
    const control = await act(ORDINARY[1], 'control');
    if (control) controls.push(`${place} after an ordinary Error: ${control}`);
    for (const [i, [name, make]] of WITHOUT_TEXT.entries()) {
      const problem = await act(make, `case-${i}`);
      if (problem !== control) wrong.push(`${place} after ${name}: ${problem}`);
    }
  };

  const service = await startService();
  for (const [place, act] of Object.entries(PLACES)) await judge(place, (make) => act(service, make));
  await service.stop();

  const from = join(root, 'killed');
  const ids = await killedService(from);
  await judge('starting', (make, name) => restart(root, from, name, ids, make));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* it is only a copy */ }

  const also = controls.length > 0 ? ` (after an ordinary Error it is not right either: ${controls.join('; ')})` : '';
  if (wrong.length > 0) return DEFECT(wrong.join('; ') + also);
  if (controls.length > 0) return BROKEN(`rejections without a text make no difference, but the ordinary case is not right here: ${controls.join('; ')}`);
  return CLEAN('paying, topping up, cancelling and starting end the same way after a rejection without a text as after an Error');
}

run(process.env.SAPA_R6_DB ? interrupted : main);
