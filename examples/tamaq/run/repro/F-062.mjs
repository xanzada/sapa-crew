// Claim: the fixed five-hour offset gives wrong Almaty dates in January.
// SPEC.md, Terms: "Almaty time is UTC+5 all year round." At 18:30 UTC it is 23:30 of the same day with that
// offset and already the next day with UTC+6, so this instant tells the two apart.
import { must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  const wrong = [];
  for (const [day, next] of [['2026-01-15', '2026-01-16'], ['2027-01-15', '2027-01-16'], ['2026-07-15', '2026-07-16']]) {
    const { call, ok, signUp, signIn, adminLogin, addDish, admin, advance } = await startService({ startAt: Date.parse(`${day}T18:30:00Z`) });
    const dish = await addDish();
    const customer = await signUp();
    let { token } = customer;
    for (const [code, date] of [['TODAY', day], ['TOMORROW', next]]) {
      await ok(201, 'POST', '/admin/promos', { token: admin, body: { code, kind: 'percent', value: 10, validFrom: date, validTo: date } });
    }
    const place = (promoCode) => call('POST', '/orders', { token, body: orderFor(dish.id, promoCode && { promoCode }) });
    const receipt = async (id) => (await ok(200, 'GET', `/orders/${id}/receipt`, { token })).split('\n')[1];
    const report = async (date, who) => (await ok(200, 'GET', `/admin/reports/orders.csv?from=${date}&to=${date}`, { token: who }))
      .trim().split('\r\n').slice(1).map((row) => row.split(',').slice(0, 2).join(' '));
    const expect = (what, actual, expected) => {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) wrong.push({ day, what, actual, expected });
    };

    const early = await place('TOMORROW');
    must([201, 422].includes(early.status), 'Unexpected answer to the order with a promo code', early);
    expect('promo of the next day at 23:30', early.status, 422);
    const order = await place('TODAY');
    must([201, 422].includes(order.status), 'Unexpected answer to the order with a promo code', order);
    expect('promo of the day at 23:30', order.status, 201);
    if (order.status !== 201) continue;
    advance(29 * 60 + 59);
    token = await signIn(customer); // access tokens live for 30 minutes
    const adminNow = await adminLogin();
    const last = await place();
    advance(1);
    const first = await place();
    must(last.status === 201 && first.status === 201, 'Orders around midnight were not created');
    expect('receipt at 23:30', await receipt(order.body.id), `${day} 23:30`);
    expect('receipt at 23:59', await receipt(last.body.id), `${day} 23:59`);
    expect('receipt at 00:00', await receipt(first.body.id), `${next} 00:00`);
    expect('report of the day', await report(day, adminNow), [`${order.body.id} ${day} 23:30`, `${last.body.id} ${day} 23:59`]);
    expect('report of the next day', await report(next, adminNow), [`${first.body.id} ${next} 00:00`]);
  }
  return wrong.length > 0
    ? { defect: true, seen: JSON.stringify(wrong) }
    : { defect: false, seen: 'on 15 January 2026 and 2027 and on 15 July 2026 receipts and report days change at 19:00 UTC (midnight at UTC+5), and at 18:30 UTC the promo code of that day works and the one of the next day does not' };
});
