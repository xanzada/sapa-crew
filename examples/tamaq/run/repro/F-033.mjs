// REQ-12: someone else's order is answered with 404, "for everything that belongs to an order".
import { LAGMAN, control, prove, startService } from './helper-r3.mjs';

await prove(async (onEnd) => {
  const { call, signUp, order, stop } = await startService();
  onEnd(stop);
  const owner = await signUp('Dana Owner');
  const stranger = await signUp('Curious Stranger');
  const placed = await order(owner.token, [{ dishId: LAGMAN, quantity: 1 }], { address: 'Satpaev 3, apt 77' });
  control(placed.status === 201, `placing the order answered ${placed.status}`);
  const id = placed.body.id;

  const own = await call('GET', `/orders/${id}/receipt`, { token: owner.token });
  control(own.status === 200 && own.body.includes(owner.phone) && own.body.includes('Satpaev 3, apt 77'), 'the owner cannot read the receipt');
  const view = await call('GET', `/orders/${id}`, { token: stranger.token });
  control(view.status === 404, `the order itself answered ${view.status} to a stranger`);
  const missing = await call('GET', '/orders/999999/receipt', { token: stranger.token });
  control(missing.status === 404, `a receipt that does not exist answered ${missing.status}`);

  const foreign = await call('GET', `/orders/${id}/receipt`, { token: stranger.token });
  if (foreign.status === 200) {
    const leaked = [owner.name, owner.phone, 'Satpaev 3, apt 77'].filter((part) => foreign.body.includes(part));
    control(leaked.length === 3, 'a stranger got 200 but not the personal data');
    return { defect: true, seen: `another customer got 200 with the owner's name, phone and address from GET /orders/${id}/receipt, while GET /orders/${id} gave 404` };
  }
  control(foreign.status === 404, `unexpected answer ${foreign.status}`);
  control(JSON.stringify(foreign.body) === JSON.stringify(missing.body), 'the 404 differs from the one for a missing order');
  return { defect: false, seen: 'the owner reads the receipt, another customer gets the same 404 as for a missing order' };
});
