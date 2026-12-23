// REQ-17 with "Terms": a code works from the first to the last day, and days are Almaty days (UTC+5).
import { LAGMAN, control, prove, startService } from './helper-r3.mjs';

await prove(async (onEnd) => {
  const clock = { ms: Date.parse('2026-03-15T07:00:00Z') };
  const { call, signUp, adminToken, order, stop } = await startService({ clock: () => clock.ms });
  onEnd(stop);
  const promo = { code: 'ONEDAY', kind: 'percent', value: 10, validFrom: '2026-03-16', validTo: '2026-03-16' };
  const added = await call('POST', '/admin/promos', { token: await adminToken(), body: promo });
  control(added.status === 201, `creating the promo answered ${added.status}`);

  /** Orders with the code as a new customer at the given instant; true when the discount was given. */
  async function works(instant) {
    clock.ms = Date.parse(instant);
    const { token } = await signUp();
    const { status, body } = await order(token, [{ dishId: LAGMAN, quantity: 1 }], { promoCode: 'ONEDAY' });
    if (status === 201) {
      control(body.promoDiscount === 21000, `the discount is ${body.promoDiscount}`);
      return true;
    }
    control(status === 422 && body.error.code === 'promo_invalid', `the order answered ${status}`);
    return false;
  }

  control(!(await works('2026-03-15T18:00:00Z')), 'the code already works at 23:00 on the day before');
  const firstMinute = await works('2026-03-15T19:01:00Z'); // 16 March 00:01 in Almaty
  control(await works('2026-03-16T07:00:00Z'), 'the code does not work at noon of its day');
  control(await works('2026-03-16T18:59:00Z'), 'the code does not work at 23:59 of its day');
  const nextDay = await works('2026-03-16T19:01:00Z'); // 17 March 00:01 in Almaty
  control(!(await works('2026-03-17T07:00:00Z')), 'the code still works at noon of the next day');

  const say = (value) => (value ? 'accepted' : 'rejected');
  const seen = `a code valid on 2026-03-16 only is ${say(firstMinute)} at 00:01 Almaty time that day and ${say(nextDay)} at 00:01 on 17 March`;
  if (!firstMinute || nextDay) return { defect: true, seen };
  return { defect: false, seen };
});
