// Claim: a late or second confirmation brings a failed or refunded payment back (REQ-20, REQ-23, money is conserved).
// Every message has its own id, in the body and in X-Event-Id, so message deduplication plays no part here.
import { ledgerProvider, must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  const provider = ledgerProvider();
  const { call, ok, signUp, addDish, fund, balance, readOrder, confirm, paymentsWith, until } = await startService({ provider });
  const dish = await addDish();
  const { token } = await signUp();
  await fund(token, 50_000);
  const place = () => ok(201, 'POST', '/orders', { token, body: orderFor(dish.id) });
  const payByCard = (id, cardToken) => call('POST', `/orders/${id}/pay`, { token, body: { method: 'card', cardToken } });

  // Control: one card payment, one confirmation, one refund.
  const plain = await place();
  const paid = await payByCard(plain.id, 'tok_ok');
  must(paid.status === 202, 'Control: the card payment did not start', paid);
  const plainCharge = provider.chargeOf(paid.body.id);
  await confirm(plainCharge);
  must((await readOrder(plain.id, token)).status === 'paid', 'Control: a confirmed payment does not pay the order');
  await ok(200, 'POST', `/orders/${plain.id}/cancel`, { token });
  must((await readOrder(plain.id, token)).payment.status === 'refunded' && plainCharge.refunded === plain.total,
    'Control: the refund did not go through', plainCharge);

  // A. The answer of the provider is lost, the customer pays from the wallet, the confirmation comes later.
  const order = await place();
  const before = await balance(token);
  must((await payByCard(order.id, 'tok_answer_lost')).status === 502, 'Control: a lost answer is not reported as 502');
  const charge = provider.charges.at(-1);
  const second = await call('POST', `/orders/${order.id}/pay`, { token, body: { method: 'wallet' } });
  must([202, 409].includes(second.status), 'Unexpected answer to the wallet payment', second);
  await confirm(charge);
  const read = async () => {
    const mine = async (status) => (await paymentsWith(status)).filter((item) => item.orderId === order.id);
    const wallet = before - (await balance(token));
    const card = charge.amount - charge.refunded;
    return {
      wallet, card, status: (await readOrder(order.id, token)).status,
      succeeded: (await mine('succeeded')).length, queued: (await mine('refund_failed')).length,
    };
  };
  const settled = (state) => state.succeeded === 1 && (state.wallet + state.card === order.total || state.queued === 1);
  await until(async () => settled(await read()), 1500);
  const late = await read();
  must(late.status === 'paid', 'The order is not paid', late);

  // B. Another confirmation of the payment that has already been refunded.
  await confirm(plainCharge);
  const revived = (await paymentsWith('refunded')).every((item) => item.id !== paid.body.id);

  // C. Another confirmation of one wallet top-up.
  const topup = provider.charges[0];
  const wallet = await balance(token);
  await confirm(topup);
  const credited = (await balance(token)) - wallet;

  return {
    defect: !settled(late) || revived || credited !== 0,
    seen: `A: order of ${order.total}, late confirmation after a wallet payment: ${late.succeeded} succeeded payments, ` +
      `customer paid ${late.wallet} from the wallet and ${late.card} by card, in the refund_failed list: ${late.queued}; ` +
      `B: a refunded payment after another confirmation is ${revived ? 'no longer' : 'still'} refunded; ` +
      `C: another confirmation of a top-up of ${topup.amount} adds ${credited} to the wallet`,
  };
});
