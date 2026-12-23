// Claim: a customer can cancel after the kitchen has started (REQ-15).
import { must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  const { call, ok, signUp, signIn, addDish, admin, fund, balance, readOrder } = await startService();
  const dish = await addDish();
  const { token } = await signUp();
  const driver = await signUp('Daniyar Courier');
  await ok(200, 'PATCH', `/admin/users/${driver.id}`, { token: admin, body: { role: 'courier' } });
  const courier = await signIn(driver);
  await fund(token, 100_000);

  const kitchen = (id, status) => ok(200, 'PATCH', `/admin/orders/${id}`, { token: admin, body: { status } });
  const accept = (id) => ok(200, 'POST', `/courier/orders/${id}/accept`, { token: courier });
  const cancel = (id) => call('POST', `/orders/${id}/cancel`, { token });
  async function paidOrder() {
    const { id } = await ok(201, 'POST', '/orders', { token, body: orderFor(dish.id) });
    await ok(202, 'POST', `/orders/${id}/pay`, { token, body: { method: 'wallet' } });
    return id;
  }

  // Controls: what REQ-15 allows works, and an order on its way is protected.
  const full = await balance(token);
  const early = await cancel(await paidOrder());
  must(early.status === 200 && early.body.status === 'cancelled', 'Control: a paid order cannot be cancelled', early);
  must((await balance(token)) === full, 'Control: the money of a paid order did not come back');
  const byAdmin = await paidOrder();
  await kitchen(byAdmin, 'cooking');
  must((await kitchen(byAdmin, 'cancelled')).status === 'cancelled', 'Control: an admin cannot cancel a cooking order');
  const away = await paidOrder();
  await kitchen(away, 'cooking');
  await kitchen(away, 'ready');
  await accept(away);
  await ok(200, 'PATCH', `/courier/orders/${away}`, { token: courier, body: { status: 'delivering' } });
  must((await cancel(away)).status === 409, 'Control: an order on its way was cancelled');

  const stages = {
    cooking: async (id) => { await kitchen(id, 'cooking'); },
    ready: async (id) => { await kitchen(id, 'cooking'); await kitchen(id, 'ready'); },
    'ready, taken by a courier': async (id) => { await kitchen(id, 'cooking'); await kitchen(id, 'ready'); await accept(id); },
  };
  const seen = [];
  let defect = false;
  for (const [stage, bring] of Object.entries(stages)) {
    const id = await paidOrder();
    await bring(id);
    const before = { status: (await readOrder(id, token)).status, money: await balance(token) };
    const answer = await cancel(id);
    const after = { status: (await readOrder(id, token)).status, money: await balance(token) };
    if (after.status === 'cancelled') {
      defect = true;
      seen.push(`${stage}: ${answer.status}, cancelled, ${after.money - before.money} tiyn returned`);
    } else {
      must([403, 409].includes(answer.status), `Unexpected answer for ${stage}`, answer);
      must(after.status === before.status && after.money === before.money, `The refusal changed something for ${stage}`, after);
      seen.push(`${stage}: ${answer.status}, still ${after.status}`);
    }
  }
  return { defect, seen: `customer cancels an order that is ${seen.join('; ')}` };
});
