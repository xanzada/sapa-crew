// F-076: the card provider takes a call and never answers. The service must give the call up after
// some time, answer the customer, and show an unanswered refund to accounting (CWE-1088, REQ-23).
// No particular limit is asked for: the long timers of the service run 60 times faster, so every
// limit up to 10 minutes is seen here.
import { check, launch, need, prove, until } from './helper-r5.mjs';

const WAIT_MS = 10_000; // 10 minutes for the service

await prove(async () => {
  const charges = [];
  let silent = false;
  const asked = { charge: 0, refund: 0 };
  const provider = {
    charge([{ paymentId, amount }], answer) {
      if (silent) { asked.charge += 1; return; }
      const chargeId = `ch_${charges.length + 1}`;
      charges.push({ paymentId, amount, chargeId });
      answer({ value: chargeId });
    },
    refund(_args, answer) {
      if (silent) { asked.refund += 1; return; }
      answer({ value: null });
    },
  };
  const service = await launch({ provider });
  const { token } = await service.signUp();
  const admin = await service.adminToken();
  const buy = async () => {
    const order = await service.placeOrder(token);
    need(await service.pay(token, order.id), 202, 'card payment');
    const charge = charges.at(-1);
    await service.message('payment.succeeded', charge);
    check((await service.readOrder(token, order.id)).status === 'paid', 'the order did not become paid');
    return { id: order.id, ...charge };
  };
  const topUp = (extra) => service.call('POST', '/wallet/topups', { token, body: { amount: 5000, cardToken: 'tok_ok' }, ...extra });

  // Control: with a provider that answers, all three calls are answered.
  const usual = await buy();
  check(need(await service.cancel(token, usual.id), 200, 'control: cancellation').body.payment.status === 'refunded', 'control: no refund');
  need(await topUp(), 202, 'control: top-up');

  const paid = await buy();
  const unpaid = await service.placeOrder(token);
  silent = true;
  await service.fast();
  const [payment, topup, cancellation] = await Promise.all([
    service.pay(token, unpaid.id, { wait: WAIT_MS }), topUp({ wait: WAIT_MS }), service.cancel(token, paid.id, { wait: WAIT_MS }),
  ]);
  check(asked.charge >= 2 && asked.refund >= 1, `the provider was not asked: ${JSON.stringify(asked)}`);
  need(await service.call('GET', '/health'), 200, 'the service is alive');

  const listed = async () => (await service.failedRefunds(admin)).some((p) => p.id === paid.paymentId);
  const visible = await until(listed, payment.status && topup.status && cancellation.status ? 5000 : 0);
  const order = await service.readOrder(token, paid.id);
  check(order.status === 'cancelled', `the order is ${order.status}`);

  const answers = { pay: payment.status, topup: topup.status, cancel: cancellation.status };
  const shown = Object.entries(answers).map(([name, status]) => `${name}: ${status || 'no answer'}`).join(', ');
  const refund = `the refund is ${order.payment.status}, ${visible ? 'in' : 'not in'} the refund_failed list`;
  const unanswered = Object.values(answers).some((status) => status === 0);
  if (!unanswered && order.payment.status === 'refunded') {
    throw new Error(`the calls are given up (${shown}), but a refund that was never accepted is recorded as refunded: `
      + 'that is another defect, a refused refund is not recorded as refund_failed; fix it first');
  }
  check(!Object.values(answers).includes(500), `an unanswered call ends in an internal error: ${shown}`);
  return { defect: unanswered || !visible, text: `provider silent for 10 minutes of service time: ${shown}; ${refund}` };
});
