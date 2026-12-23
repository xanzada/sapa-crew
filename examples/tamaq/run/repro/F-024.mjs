// Claim: a refund the card provider did not accept is recorded as refunded (REQ-23).
import { must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  const { ok, signUp, addDish, admin, readOrder, paymentsWith, until } = await startService();
  const dish = await addDish();
  const { token } = await signUp();

  async function cancelPaid(cardToken, cancel) {
    const { id, total } = await ok(201, 'POST', '/orders', { token, body: orderFor(dish.id) });
    const payment = await ok(202, 'POST', `/orders/${id}/pay`, { token, body: { method: 'card', cardToken } });
    must(await until(async () => (await readOrder(id, token)).status === 'paid'), 'The card payment was not confirmed');
    await cancel(id);
    const read = async () => (await readOrder(id, token)).payment.status;
    await until(async () => ['refunded', 'refund_failed'].includes(await read()));
    const order = await readOrder(id, token);
    must(order.status === 'cancelled', 'The order is not cancelled', order);
    const listed = (await paymentsWith('refund_failed')).find((item) => item.id === payment.id);
    return { status: order.payment.status, listed: listed?.orderId === id && listed.amount === total };
  }
  const byCustomer = (id) => ok(200, 'POST', `/orders/${id}/cancel`, { token });
  const byAdmin = (id) => ok(200, 'PATCH', `/admin/orders/${id}`, { token: admin, body: { status: 'cancelled' } });

  const good = await cancelPaid('tok_ok', byCustomer);
  must(good.status === 'refunded' && !good.listed, 'Control: an accepted refund is not recorded as refunded', good);

  // README: with tok_no_refund "the payment succeeds, a later refund is not accepted".
  const results = {
    customer: await cancelPaid('tok_no_refund', byCustomer),
    admin: await cancelPaid('tok_no_refund', byAdmin),
  };
  const states = Object.values(results);
  const defect = states.some((state) => state.status === 'refunded' || !state.listed);
  must(defect || states.every((state) => state.status === 'refund_failed'), 'Unexpected payment status', results);
  return {
    defect,
    seen: Object.entries(results).map(([who, s]) =>
      `refund not accepted after a cancellation by the ${who}: payment ${s.status}, in the refund_failed list: ${s.listed}`).join('; '),
  };
});
