// Claim: when an order is cancelled while its card payment is pending, a later charge is kept (REQ-23).
import { ledgerProvider, must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  async function scenario(cancelIt, { confirmFirst = false } = {}) {
    const provider = ledgerProvider();
    const service = await startService({ provider });
    const { ok, signUp, signIn, adminLogin, addDish, readOrder, confirm, paymentsWith, until, advance } = service;
    const dish = await addDish();
    const customer = await signUp();
    const { id, total } = await ok(201, 'POST', '/orders', { token: customer.token, body: orderFor(dish.id) });
    advance(29 * 60);
    const token = await signIn(customer);
    const admin = await adminLogin();
    const payment = await ok(202, 'POST', `/orders/${id}/pay`, { token, body: { method: 'card', cardToken: 'tok_ok' } });
    const charge = provider.chargeOf(payment.id);
    must(payment.status === 'pending' && charge?.amount === total, 'The card payment did not start', payment);

    if (confirmFirst) {
      await confirm(charge);
      must((await readOrder(id, token)).status === 'paid', 'Control: a confirmed payment does not pay the order');
    }
    await cancelIt({ ...service, id, token, dish });
    const middle = (await readOrder(id, token)).status;
    if (!confirmFirst) await confirm(charge);

    const read = async () => {
      const order = await readOrder(id, token);
      const queued = (await paymentsWith('refund_failed', admin)).some((item) => item.id === payment.id);
      return { middle, order: order.status, payment: order.payment.status, total, refunded: charge.refunded, queued };
    };
    const settled = (state) => (state.order === 'cancelled'
      ? state.refunded === total || state.queued
      : state.order === 'paid' && state.payment === 'succeeded' && state.refunded === 0);
    // A refund may be sent after the answer to the provider, so give it time.
    await until(async () => settled(await read()), 1500);
    const state = await read();
    return { ...state, right: settled(state) };
  }

  const byCustomer = async ({ call, id, token }) => {
    const answer = await call('POST', `/orders/${id}/cancel`, { token });
    must([200, 409].includes(answer.status), 'Unexpected answer to the cancellation', answer);
  };
  const byTime = async ({ ok, advance, token, dish }) => {
    advance(90);
    await ok(201, 'POST', '/orders', { token, body: orderFor(dish.id) }); // also cancels overdue orders
  };

  const control = await scenario(byCustomer, { confirmFirst: true });
  must(control.order === 'cancelled' && control.payment === 'refunded' && control.refunded === control.total,
    'Control: cancelling a paid order does not return the money', control);

  const results = { 'cancelled by the customer': await scenario(byCustomer), 'expired after 30 minutes': await scenario(byTime) };
  for (const state of Object.values(results)) {
    must(state.right || state.order === 'cancelled', 'The order is neither cancelled nor paid', state);
  }
  return {
    defect: Object.values(results).some((state) => !state.right),
    seen: Object.entries(results).map(([name, s]) =>
      `${name} while the card payment was pending, then the charge of ${s.total} was confirmed: order ${s.order}, ` +
      `payment ${s.payment}, returned ${s.refunded}, in the refund_failed list: ${s.queued}`).join('; '),
  };
});
