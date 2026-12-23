// Claim: an Idempotency-Key used by one customer returns their order to another customer (REQ-11, REQ-12).
import { must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  const { call, ok, signUp, addDish } = await startService();
  const dish = await addDish();
  const alice = await signUp('Alice First');
  const bob = await signUp('Bob Second');
  const headers = { 'idempotency-key': 'order-20260316-0001' };
  const place = (who, address) =>
    call('POST', '/orders', { token: who.token, headers, body: orderFor(dish.id, { address }) });
  const idsOf = async (who) => (await ok(200, 'GET', '/orders', { token: who.token })).orders.map(({ id }) => id);

  const first = await place(alice, 'Secret street 1, apt 7');
  must(first.status === 201, 'Control: the first order is not created', first);
  const again = await place(alice, 'Secret street 1, apt 7');
  must(again.status === 200 && again.body.id === first.body.id, 'Control: the same customer does not get the order back', again);
  await ok(404, 'GET', `/orders/${first.body.id}`, { token: bob.token });

  const other = await place(bob, 'Bob avenue 2');
  const bobs = await idsOf(bob);
  if (other.body?.id === first.body.id) {
    return {
      defect: true,
      seen: `the second customer got ${other.status} with order ${other.body.id} of the first one, address "${other.body.address}"; ` +
        `their own list has ${bobs.length} orders`,
    };
  }
  must(other.status === 201 && other.body.address === 'Bob avenue 2', 'The second customer got no order of their own', other);
  must(bobs.length === 1 && bobs[0] === other.body.id, 'The second customer does not see their order', bobs);
  const repeat = await place(bob, 'Bob avenue 2');
  must(repeat.status === 200 && repeat.body.id === other.body.id, 'The key does not work for the second customer', repeat);
  const third = await place(alice, 'Secret street 1, apt 7');
  must(third.status === 200 && third.body.id === first.body.id, 'The key stopped working for the first customer', third);
  must((await idsOf(alice)).length === 1, 'The first customer has a second order');
  return { defect: false, seen: 'the same key gives each customer their own single order' };
});
