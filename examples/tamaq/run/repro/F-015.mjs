// Claim: parallel orders for a dish with few portions oversell it (REQ-08).
import { must, orderFor, prove, startService } from './helper-r2.mjs';

const BUYERS = 20;

await prove(async () => {
  const { call, ok, signUp, addDish, admin } = await startService();
  const stockOf = async (id) =>
    (await ok(200, 'GET', '/admin/dishes', { token: admin })).dishes.find((dish) => dish.id === id).stock;
  const customers = [];
  for (let i = 0; i < BUYERS; i += 1) customers.push(await signUp());

  const calm = await addDish({ stock: 1 });
  await ok(201, 'POST', '/orders', { token: customers[0].token, body: orderFor(calm.id) });
  await ok(409, 'POST', '/orders', { token: customers[1].token, body: orderFor(calm.id) });
  must((await stockOf(calm.id)) === 0, 'Control: orders one after another do not count portions');

  const rounds = [];
  for (const stock of [1, 1, 3]) {
    const dish = await addDish({ stock });
    const answers = await Promise.all(customers.map(({ token }) =>
      call('POST', '/orders', { token, body: orderFor(dish.id) })));
    const count = (status) => answers.filter((answer) => answer.status === status).length;
    const round = { stock, created: count(201), refused: count(409), left: await stockOf(dish.id) };
    must(round.created + round.refused === BUYERS, 'Unexpected answers', answers.map((answer) => answer.status));
    must(round.created >= stock, 'Portions that were there were not sold', round);
    rounds.push(round);
  }
  const defect = rounds.some((round) => round.created > round.stock || round.left < 0);
  must(defect || rounds.every((round) => round.left === 0), 'Stock does not match the orders', rounds);
  return {
    defect,
    seen: `${BUYERS} parallel orders per dish: ${rounds
      .map((r) => `${r.stock} in stock -> ${r.created} orders created, ${r.refused} refused, stock ${r.left}`).join('; ')}`,
  };
});
