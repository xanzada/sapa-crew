// REQ-18: the percentage promo discount is calculated once, from the total, rounded down to a whole tenge.
import { LAGMAN, control, prove, startService } from './helper-r3.mjs';

const PERCENT = 7;
const once = (subtotal) => Math.floor((subtotal / 100) * PERCENT / 100) * 100;
const lines = (...dishIds) => dishIds.map((dishId) => ({ dishId, quantity: 1 }));

await prove(async (onEnd) => {
  const { call, signUp, adminToken, order, stop } = await startService();
  onEnd(stop);
  const promo = { code: 'SEVEN', kind: 'percent', value: PERCENT, validFrom: '2020-01-01', validTo: '2099-12-31' };
  const added = await call('POST', '/admin/promos', { token: await adminToken(), body: promo });
  control(added.status === 201, `creating the promo answered ${added.status}`);

  async function buy(items) {
    const { token } = await signUp();
    const { status, body } = await order(token, items, { promoCode: 'SEVEN' });
    control(status === 201, `placing the order answered ${status}`);
    control(body.total === body.subtotal - body.promoDiscount + body.deliveryFee, 'the total does not add up');
    return body;
  }

  const single = await buy(lines(LAGMAN));
  control(single.subtotal === 210000 && single.promoDiscount === 14700, `one line of 2100 tenge got ${single.promoDiscount}`);

  const claimed = await buy(lines(4, 5, 6, 4)); // 990 + 550 + 450 + 990 tenge
  control(claimed.subtotal === 298000 && once(298000) === 20800, `the subtotal is ${claimed.subtotal}`);
  const longest = await buy(lines(...Array(50).fill(6))); // 50 lines of 450 tenge
  control(longest.subtotal === 2250000 && once(2250000) === 157500, `the subtotal is ${longest.subtotal}`);

  const seen = `7% of 2980 tenge in 4 lines gave ${claimed.promoDiscount} tiyn (REQ-18: 20800); 7% of 22500 tenge in 50 lines gave ${longest.promoDiscount} (REQ-18: 157500)`;
  if (claimed.promoDiscount === 20700 && longest.promoDiscount === 155000) return { defect: true, seen };
  control(claimed.promoDiscount === 20800 && longest.promoDiscount === 157500, `neither outcome: ${seen}`);
  return { defect: false, seen };
});
