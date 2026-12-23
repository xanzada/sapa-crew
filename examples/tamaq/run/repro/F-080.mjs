// F-080: a provider call that is rejected without a reason (null or undefined) breaks the error
// handling itself: the payment stays pending, the refund stays refund_pending (REQ-23).
import { check, launch, need, prove } from './helper-r5.mjs';

const KINDS = ['undefined', 'null', 'string', 'object'];

await prove(async () => {
  const charges = [];
  let reject = null;
  const provider = {
    charge([{ paymentId, amount }], answer) {
      if (reject) { answer({ reject }); return; }
      const chargeId = `ch_${charges.length + 1}`;
      charges.push({ paymentId, amount, chargeId });
      answer({ value: chargeId });
    },
    refund(_args, answer) { answer(reject ? { reject } : { value: null }); },
  };
  const service = await launch({ provider });
  const { token } = await service.signUp();
  const admin = await service.adminToken();
  const buy = async (id) => {
    need(await service.pay(token, id), 202, 'card payment');
    const charge = charges.at(-1);
    await service.message('payment.succeeded', charge);
    check((await service.readOrder(token, id)).status === 'paid', 'the order did not become paid');
    return charge;
  };

  /** Rejects one charge and one refund, and tells what is left of them. */
  async function attempt(kind) {
    const unpaid = await service.placeOrder(token);
    reject = kind;
    const pay = await service.pay(token, unpaid.id);
    const charge = (await service.readOrder(token, unpaid.id)).payment.status;
    reject = null;
    const again = await service.pay(token, unpaid.id);

    const paid = await service.placeOrder(token);
    const { paymentId } = await buy(paid.id);
    reject = kind;
    const cancel = await service.cancel(token, paid.id);
    reject = null;
    const order = await service.readOrder(token, paid.id);
    check(order.status === 'cancelled', `the order is ${order.status}`);
    const listed = (await service.failedRefunds(admin)).some((p) => p.id === paymentId);
    return { pay: pay.status, charge, again: again.status, cancel: cancel.status, refund: order.payment.status, listed };
  }

  // Control: the normal path, and a charge refused with a real Error.
  const usual = await service.placeOrder(token);
  await buy(usual.id);
  check(need(await service.cancel(token, usual.id), 200, 'control: cancellation').body.payment.status === 'refunded', 'control: no refund');
  const proper = await attempt('error');
  check(proper.pay === 502 && proper.charge === 'failed' && proper.again === 202 && proper.cancel === 200,
    `control: a refusal with an Error gave ${JSON.stringify(proper)}`);

  const results = [];
  for (const kind of KINDS) results.push({ kind, ...await attempt(kind) });
  const unfinished = results.filter((r) => r.charge === 'pending' || r.again !== 202 || r.refund === 'refund_pending'
    || r.pay === 500 || r.cancel === 500);
  const show = (r) => `rejected with ${r.kind}: pay ${r.pay}, payment ${r.charge}, next payment ${r.again}; `
    + `cancel ${r.cancel}, refund ${r.refund}`;
  if (unfinished.length > 0) return { defect: true, text: unfinished.map(show).join(' | ') };

  if (results.some((r) => r.refund !== 'refund_failed' || !r.listed)) {
    throw new Error('every rejection is handled, but a refused refund is not recorded as refund_failed, with a real Error '
      + `neither (${proper.refund}): that is another defect, fix it first`);
  }
  return { defect: false, text: `every rejection is handled: ${results.map(show).join(' | ')}` };
});
