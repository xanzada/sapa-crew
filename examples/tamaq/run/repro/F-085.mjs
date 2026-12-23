// F-085: an order shows its latest payment attempt instead of the payment that paid for it.
// A card payment fails because the provider's answer is lost, the customer pays again, and the provider
// confirms the first charge and then the second. The first paid for the order, the second is returned.
// DEFECT = the order does not show the first payment with its true status: succeeded while the order is
//          paid, refund_failed after a cancellation whose refund the provider refuses.
// CLEAN = it does, for the customer and for the admin. A second payment that is not let in is fine too.
import { CLEAN, DEFECT, watchdog } from './helper-r1.mjs';
import { must, run, startService, until } from './helper-r6.mjs';

const lost = async () => { throw new Error('socket hang up'); };

run(async () => {
  watchdog(25000);
  const service = await startService();
  const { call, admin, signUp, newOrder, pay, paidOrder, tell, charges, provider, paymentStatus } = service;
  const { token } = await signUp();
  const working = { ...provider };
  const wrong = [];

  async function check(when, orderId, answer, paymentId, orderStatus, status) {
    const admins = (await call('GET', `/admin/orders/${orderId}`, { token: admin })).json;
    const misled = [];
    let shown = null;
    for (const [who, view] of [['the customer', answer], ['the admin', admins]]) {
      must(view?.status === orderStatus, `${when} the order is ${view?.status}, expected ${orderStatus}`);
      if (view.payment?.id === paymentId && view.payment.status === status) continue;
      misled.push(who);
      shown = `${view.payment?.id === paymentId ? 'the payment that paid' : 'another payment'}, ${view.payment?.status}`;
    }
    if (misled.length === 0) return;
    wrong.push(`${when} the order is ${orderStatus} and ${misled.join(' and ')} see ${shown} (the payment that paid is ${await paymentStatus(paymentId)})`);
  }
  const read = async (orderId) => (await call('GET', `/orders/${orderId}`, { token })).json;

  // Control: one payment, paid and returned.
  const plain = await paidOrder(token);
  const returned = await call('POST', `/orders/${plain.orderId}/cancel`, { token });
  must(returned.status === 200 && returned.json.payment?.status === 'refunded', `a plain cancellation ended as ${returned.status} ${returned.json?.payment?.status}`);

  // Control: the first card is declined, the second pays; here the latest payment is the right one.
  const declined = await newOrder(token);
  must((await pay(token, declined)).status === 202, 'the first card was not accepted for checking');
  await tell('payment.failed', charges.at(-1), 'ch_declined');
  must((await pay(token, declined)).status === 202, 'the second card was not accepted for checking');
  await tell('payment.succeeded', charges.at(-1), 'ch_second_card');
  await check('after a declined and a good card', declined, await read(declined), charges.at(-1).paymentId, 'paid', 'succeeded');

  // The claim.
  const orderId = await newOrder(token);
  provider.charge = lost;
  const first = await pay(token, orderId);
  must(first.status >= 500 || first.status === 202, `the lost answer led to ${first.status}`);
  const one = charges.at(-1);
  provider.charge = working.charge;
  const second = await pay(token, orderId);
  must(second.status === 202 || second.status === 409, `the second payment was answered with ${second.status}`);
  const two = second.status === 202 ? charges.at(-1) : null;

  await tell('payment.succeeded', one, 'ch_one');
  await check('after the first charge is confirmed', orderId, await read(orderId), one.paymentId, 'paid', 'succeeded');
  if (two) {
    await tell('payment.succeeded', two, 'ch_two');
    await until(async () => (await paymentStatus(two.paymentId)) === 'refunded', null, 2000);
    await check('after both charges are confirmed', orderId, await read(orderId), one.paymentId, 'paid', 'succeeded');
  }
  provider.refund = async () => { throw new Error('refund_rejected'); };
  const cancelled = await call('POST', `/orders/${orderId}/cancel`, { token });
  must(cancelled.status === 200, `the cancellation was answered with ${cancelled.status}`);
  await check('after a cancellation with a refused refund', orderId, cancelled.json, one.paymentId, 'cancelled', 'refund_failed');

  await service.stop();
  if (wrong.length > 0) return DEFECT(wrong.join('; '));
  return CLEAN('the order shows the payment that paid for it: succeeded while it is paid, refund_failed after the refused refund');
});
