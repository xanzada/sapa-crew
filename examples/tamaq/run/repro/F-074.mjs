// F-074: the service dies while the card refund of a cancelled order is on its way to the provider,
// and is started again on the same database. The refund must be finished: requested again and
// refunded, or shown to accounting as refund_failed (REQ-23).
import { check, deferred, launch, need, newDatabase, prove, sleep, until } from './helper-r5.mjs';

const SETTLE_MS = 8000; // 8 minutes for the timers of the service, which run 60 times faster

await prove(async () => {
  const db = newDatabase();
  const charges = [];
  const refunds = [];
  const interrupted = deferred();
  let providerAnswers = true;
  const provider = {
    charge([{ paymentId, amount }], answer) {
      const chargeId = `ch_${charges.length + 1}`;
      charges.push({ paymentId, amount, chargeId });
      answer({ value: chargeId });
    },
    refund([chargeId, amount], answer) {
      if (!providerAnswers) { interrupted.settle(); return; }
      refunds.push({ chargeId, amount });
      answer({ value: null });
    },
  };

  const first = await launch({ db, provider });
  const { token } = await first.signUp();
  const buy = async () => {
    const order = await first.placeOrder(token);
    need(await first.pay(token, order.id), 202, 'card payment');
    const charge = charges.at(-1);
    await first.message('payment.succeeded', charge);
    check((await first.readOrder(token, order.id)).status === 'paid', 'the order did not become paid');
    return { id: order.id, ...charge };
  };

  // Control: without an interruption the money goes back.
  const usual = await buy();
  const cancelled = need(await first.cancel(token, usual.id), 200, 'usual cancellation');
  check(cancelled.body.payment.status === 'refunded' && refunds.length === 1 && refunds[0].chargeId === usual.chargeId,
    'control: a usual cancellation did not return the money');

  const order = await buy();
  providerAnswers = false;
  const cancelling = first.cancel(token, order.id).catch(() => null);
  await Promise.race([interrupted.promise, sleep(5000).then(() => { throw new Error('no refund was requested'); })]);
  await first.kill();
  await cancelling;
  providerAnswers = true;

  const second = await launch({ db, provider, fast: true });
  const admin = await second.adminToken();
  let now = await second.readOrder(token, order.id);
  if (now.status === 'paid') { // the cancellation was not recorded either: then it can simply be repeated
    now = need(await second.cancel(token, order.id), 200, 'cancellation after the restart').body;
  }
  check(now.status === 'cancelled', `the order is ${now.status} after the restart`);

  const returned = () => refunds.some((r) => r.chargeId === order.chargeId && r.amount === order.amount);
  const settled = await until(async () => {
    if ((await second.failedRefunds(admin)).some((p) => p.id === order.paymentId)) return 'refund_failed, accounting sees it';
    const { payment } = await second.readOrder(token, order.id);
    return payment.status === 'refunded' && returned() ? 'refunded, the provider got the refund' : null;
  }, SETTLE_MS, 100);
  if (settled) return { defect: false, text: `after the restart the interrupted refund ended as ${settled}` };

  const { payment } = await second.readOrder(token, order.id);
  const repeated = await second.cancel(token, order.id);
  return {
    defect: true,
    text: `the order is cancelled, but after the restart its payment of ${order.amount} tiyn stays ${payment.status}: `
      + `refund requested again: ${returned() ? 'yes' : 'no'}, in the refund_failed list: no, a repeated cancellation answers ${repeated.status}`,
  };
});
