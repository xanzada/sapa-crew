// F-084: whoever has the tracking link sees the full name of a courier whose first and last name are
// separated by a blank other than the ordinary space (REQ-26: the first name only).
// DEFECT = the link shows more than the first name for such a courier.
// CLEAN = it shows "Ivan" for all of them, however the name got into the account.
import { CLEAN, DEFECT, watchdog } from './helper-r1.mjs';
import { must, run, startService } from './helper-r6.mjs';

const visible = (text) => JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);

run(async () => {
  watchdog(25000);
  const service = await startService();
  const { call, admin, signUp, paidOrder } = service;
  const customer = await signUp();

  /** Lets a courier take an order and returns what the link to it shows as the courier. */
  async function shownCourier(courier) {
    const { orderId } = await paidOrder(customer.token);
    for (const status of ['cooking', 'ready']) {
      const moved = await call('PATCH', `/admin/orders/${orderId}`, { token: admin, body: { status } });
      must(moved.status === 200, `the order did not become ${status}: ${moved.status}`);
    }
    const taken = await call('POST', `/courier/orders/${orderId}/accept`, { token: courier.token });
    must(taken.status === 200, `the courier cannot take the order: ${taken.status}`);
    const link = await call('POST', `/orders/${orderId}/share`, { token: customer.token });
    must(link.status === 201, `the link was not made: ${link.status}`);
    const track = await call('GET', link.json.path);
    must(track.status === 200 && track.json.orderId === orderId, `the link was answered with ${track.status}`);
    return track.json.courier;
  }

  const control = await shownCourier(await signUp('Ivan Petrov', 'courier'));
  must(control === 'Ivan', `with an ordinary space the link shows ${visible(control)}`);

  const wrong = [];
  const check = (how, shown) => { if (shown !== 'Ivan') wrong.push(`${how}: ${visible(shown)}`); };
  for (const blank of ['\u00a0', '\u202f', '\u3000']) {
    const name = `Ivan${blank}Petrov`;
    check(`registered as ${visible(name)}`, await shownCourier(await signUp(name, 'courier')));
  }
  const renamed = await signUp('Ivan', 'courier');
  const change = await call('PATCH', '/me', { token: renamed.token, body: { name: 'Ivan\u00a0Petrov' } });
  must(change.status === 200, `the new name was answered with ${change.status}`);
  check('renamed to "Ivan<U+00A0>Petrov"', await shownCourier(renamed));

  await service.stop();
  if (wrong.length > 0) return DEFECT(`the tracking link shows more than the first name: ${wrong.join('; ')}`);
  return CLEAN('the tracking link shows "Ivan" for every kind of blank between the names');
});
