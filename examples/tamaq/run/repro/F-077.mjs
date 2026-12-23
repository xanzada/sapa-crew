// F-077: payment.succeeded names the charge (data.chargeId) and makes the order paid, but the service
// does not keep the number. If the answer to charge() is outstanding or was lost in a restart, the
// refund is requested without a charge number and the money cannot go back (REQ-23).
import { check, deferred, launch, need, newDatabase, prove, sleep } from './helper-r5.mjs';

const soon = (promise, what) => Promise.race([promise, sleep(5000).then(() => { throw new Error(`${what} did not happen`); })]);

/** An outside provider: knows its charges, refuses refunds for unknown ones, answers charge() when told. */
function createBank() {
  const bank = { charges: new Map(), refunds: [], hold: false, pending: null, asked: deferred() };
  bank.provider = {
    charge([{ paymentId, amount }], answer) {
      const chargeId = `ch_${bank.charges.size + 1}`;
      bank.last = { paymentId, amount, chargeId };
      bank.charges.set(chargeId, bank.last);
      if (bank.hold) bank.pending = () => answer({ value: chargeId });
      else answer({ value: chargeId });
      bank.asked.settle();
    },
    refund([chargeId, amount], answer) {
      const known = bank.charges.get(chargeId)?.amount === amount;
      bank.refunds.push({ chargeId, amount, accepted: known });
      answer(known ? { value: null } : { reject: 'error' });
    },
  };
  return bank;
}

async function cancelPaid(service, token, id, bank) {
  check((await service.readOrder(token, id)).status === 'paid', 'the message did not make the order paid');
  // A service that waits for the outstanding answer before it asks for the refund is fine too.
  const late = setTimeout(() => bank.pending?.(), 3000);
  const { body } = need(await service.cancel(token, id), 200, 'cancellation');
  clearTimeout(late);
  check(body.status === 'cancelled', `the order is ${body.status}`);
  const refund = bank.refunds.at(-1);
  const good = bank.refunds.length === 1 && refund.accepted && refund.chargeId === bank.last.chargeId && body.payment.status === 'refunded';
  return { good, text: `refund(${bank.refunds.map((r) => `${r.chargeId}, ${r.amount}`).join('); refund(')}) for charge ${bank.last.chargeId}, `
    + `money returned: ${refund?.accepted ? 'yes' : 'no'}, payment shown as ${body.payment.status}` };
}

await prove(async () => {
  // Control: the answer comes first, then the message.
  const usual = createBank();
  const a = await launch({ provider: usual.provider });
  const customer = await a.signUp();
  const first = await a.placeOrder(customer.token);
  need(await a.pay(customer.token, first.id), 202, 'control: card payment');
  await a.message('payment.succeeded', usual.last);
  const control = await cancelPaid(a, customer.token, first.id, usual);
  check(control.good, `control: ${control.text}`);
  await a.kill();

  // The message arrives while the answer to charge() is outstanding, and the order is cancelled then.
  const early = createBank();
  early.hold = true;
  const b = await launch({ provider: early.provider });
  const { token } = await b.signUp();
  const second = await b.placeOrder(token);
  const paying = b.pay(token, second.id).catch(() => null);
  await soon(early.asked.promise, 'the charge');
  await b.message('payment.succeeded', early.last);
  const outstanding = await cancelPaid(b, token, second.id, early);
  await b.kill();
  await paying;

  // The service is restarted between the charge and its answer; the message arrives afterwards.
  const restarted = createBank();
  restarted.hold = true;
  const db = newDatabase();
  const c = await launch({ db, provider: restarted.provider });
  const buyer = await c.signUp();
  const third = await c.placeOrder(buyer.token);
  const interrupted = c.pay(buyer.token, third.id).catch(() => null);
  await soon(restarted.asked.promise, 'the charge');
  await c.kill();
  await interrupted;
  restarted.pending = null;
  const d = await launch({ db, provider: restarted.provider });
  await d.message('payment.succeeded', restarted.last);
  const afterRestart = await cancelPaid(d, buyer.token, third.id, restarted);

  return {
    defect: !outstanding.good || !afterRestart.good,
    text: `answer to charge() outstanding: ${outstanding.text}; restarted before the answer: ${afterRestart.text}`,
  };
});
