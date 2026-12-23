// Is delivery free when a promo code takes the order below 8000 tenge?
// SPEC.md answers twice. REQ-10: "Delivery is free when dishes and modifiers cost 8000 tenge or more before
// discounts." REQ-19: "delivery is free only if the amount after the discounts is still 8000 tenge or more."
// The proof measures which sentence the service follows. For that case it ends with code 3 (UNDECIDED),
// because either answer breaks one of the two; it gives a verdict only where both sentences agree.
import { LAGMAN, control, prove, startService } from './helper-r3.mjs';

await prove(async (onEnd) => {
  const { call, signUp, adminToken, order, stop } = await startService();
  onEnd(stop);
  const promo = { code: 'TENOFF', kind: 'percent', value: 10, validFrom: '2020-01-01', validTo: '2099-12-31' };
  const added = await call('POST', '/admin/promos', { token: await adminToken(), body: promo });
  control(added.status === 201, `creating the promo answered ${added.status}`);

  async function buy(quantity, extra) {
    const { token } = await signUp();
    const { status, body } = await order(token, [{ dishId: LAGMAN, quantity }], extra);
    control(status === 201, `placing the order answered ${status}`);
    return body;
  }

  // Both sentences agree on these three.
  const small = await buy(3); // 6300
  const large = await buy(4); // 8400
  const stillLarge = await buy(5, { promoCode: 'TENOFF' }); // 10500 - 1050 = 9450
  if (small.deliveryFee !== 70000 || large.deliveryFee !== 0 || stillLarge.deliveryFee !== 0) {
    return { defect: true, seen: `fees where REQ-10 and REQ-19 agree: 6300 -> ${small.deliveryFee}, 8400 -> ${large.deliveryFee}, 9450 after a promo -> ${stillLarge.deliveryFee}` };
  }

  const disputed = await buy(4, { promoCode: 'TENOFF' }); // 8400 - 840 = 7560
  control(disputed.subtotal === 840000 && disputed.promoDiscount === 84000, 'the promo was not applied as expected');
  const follows = { 0: 'REQ-10 and not REQ-19', 70000: 'REQ-19 and not REQ-10' }[disputed.deliveryFee];
  control(follows, `the fee is ${disputed.deliveryFee}`);
  return { undecided: true, seen: `8400 tenge before and 7560 after a promo code: the fee is ${disputed.deliveryFee} tiyn, which follows ${follows}` };
});
