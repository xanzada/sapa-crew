// F-082: the provider reports a successful charge with an amount that differs from the payment. REQ-20: the
// payment does not count. The claim is about the money: it is neither sent back nor visible to accounting.
// The script accepts any way to account for it: a refund of the amount taken, or an entry in
// GET /admin/payments that can be told from a payment for which no money was taken.
import { need, prove, sleep } from './helper-v2.mjs';

const refunds = [];
let charges = 0;
const provider = {
  charge: async () => { charges += 1; return `ch_v2_${charges}`; },
  refund: async (chargeId, amount) => { refunds.push({ chargeId, amount }); },
};

await prove(async ({ expect, signUp, signInAdmin, placeOrder, message }) => {
  const admin = await signInAdmin();
  const token = await signUp();
  const read = (id) => expect(200, 'read order', 'GET', `/orders/${id}`, { token });
  const startPayment = async (order) => {
    const payment = await expect(202, 'pay', 'POST', `/orders/${order.id}/pay`, { token, body: { method: 'card', cardToken: 'tok_ok' } });
    return { paymentId: payment.id, chargeId: `ch_v2_${charges}`, amount: order.total };
  };
  const startTopUp = async () => {
    const payment = await expect(202, 'top-up', 'POST', '/wallet/topups', { token, body: { amount: 2800, cardToken: 'tok_ok' } });
    return { paymentId: payment.id, chargeId: `ch_v2_${charges}`, amount: payment.amount };
  };

  // The service names its payment statuses when it is asked for an unknown one.
  const refusal = await expect(400, 'unknown status', 'GET', '/admin/payments?status=no-such-status', { token: admin });
  const statuses = refusal.error.message.split(':').at(-1).split(',').map((name) => name.trim());
  need(statuses.includes('failed') && statuses.includes('refund_failed'), `statuses not understood: ${refusal.error.message}`);
  const entryOf = async (paymentId) => {
    for (const status of statuses) {
      const { payments } = await expect(200, 'payments', 'GET', `/admin/payments?status=${status}`, { token: admin });
      const entry = payments.find((payment) => payment.id === paymentId);
      if (entry) return entry;
    }
    return null;
  };
  /** What accounting can tell apart, without the fields that differ between any two payments. */
  const shapeOf = (entry) => JSON.stringify({ ...entry, id: '', orderId: null, kind: '' });

  // Controls: the exact amount pays the order; a cancelled paid order is refunded; a declined card takes no money.
  const good = await placeOrder(token);
  const exact = await startPayment(good);
  await message('payment.succeeded', exact);
  need((await read(good.id)).status === 'paid', 'control: the exact amount did not pay the order');
  await expect(200, 'control: cancel', 'POST', `/orders/${good.id}/cancel`, { token });
  need(refunds.length === 1 && refunds[0].chargeId === exact.chargeId && refunds[0].amount === exact.amount, 'control: no refund was seen');
  const declined = await startPayment(await placeOrder(token));
  await message('payment.failed', declined);
  const declinedShape = shapeOf(await entryOf(declined.paymentId));

  const cases = [['order, 100 tenge less', -10_000, false], ['order, 100 tenge more', 10_000, false], ['top-up, 100 tenge less', -10_000, true]];
  const seen = [];
  let lost = 0;
  for (const [label, difference, isTopUp] of cases) {
    const order = isTopUp ? null : await placeOrder(token);
    const charge = isTopUp ? await startTopUp() : await startPayment(order);
    const taken = charge.amount + difference;
    await message('payment.succeeded', { ...charge, amount: taken });
    await sleep(500);
    if (order && (await read(order.id)).status === 'paid') {
      return { defect: true, text: `${label}: the order became paid although the amount was not exact (REQ-20)` };
    }
    const returned = refunds.filter((refund) => refund.chargeId === charge.chargeId).reduce((sum, refund) => sum + refund.amount, 0);
    const entry = await entryOf(charge.paymentId);
    const visible = entry !== null && shapeOf(entry) !== declinedShape;
    if (returned !== taken && !visible) lost += 1;
    seen.push(`${label}: taken ${taken}, returned ${returned}, accounting sees ${entry ? `${entry.status} ${entry.amount}` : 'nothing'}`
      + `${visible ? '' : ', the same as for a declined card'}`);
  }
  const { balance } = await expect(200, 'wallet', 'GET', '/wallet', { token });
  return { defect: lost > 0, text: `${seen.join('; ')}; wallet ${balance}` };
}, provider);
