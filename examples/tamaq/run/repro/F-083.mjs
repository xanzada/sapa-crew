// F-083: POST /orders/:id/share and POST /orders/:id/cancel never read a body, so a body over 64 KB is
// accepted there and the action is done. REQ-29: such requests are answered with 413.
import { need, prove } from './helper-v2.mjs';

const LIMIT = 64 * 1024;
const jsonOf = (bytes) => `{"pad":"${'x'.repeat(bytes - 10)}"}`;
const WAYS = [['with Content-Length', false], ['in chunks', true]];

await prove(async ({ call, expect, signUp, placeOrder }) => {
  const token = await signUp();
  const statusOf = async (id) => (await expect(200, 'read order', 'GET', `/orders/${id}`, { token })).status;

  // Controls: the limit exists where a body is read; both actions work without a body and with an allowed one.
  need(jsonOf(LIMIT).length === LIMIT, 'the test body has the wrong size');
  await expect(413, 'control: 200 KB to a route that reads its body', 'PATCH', '/me', { token, body: jsonOf(200 * 1024) });
  const plain = await placeOrder(token);
  await expect(201, 'control: share without a body', 'POST', `/orders/${plain.id}/share`, { token });
  await expect(201, 'control: share with 64 KB', 'POST', `/orders/${plain.id}/share`, { token, body: jsonOf(LIMIT) });
  await expect(200, 'control: cancel with a small body', 'POST', `/orders/${plain.id}/cancel`, { token, body: '{}' });
  need(await statusOf(plain.id) === 'cancelled', 'control: the order was not cancelled');

  const seen = [];
  let accepted = 0;
  for (const [way, chunked] of WAYS) {
    for (const bytes of [LIMIT + 1, 200 * 1024]) {
      const order = await placeOrder(token);
      for (const action of ['share', 'cancel']) {
        const { status } = await call('POST', `/orders/${order.id}/${action}`, { token, body: jsonOf(bytes), chunked });
        need(status === 413 || (status >= 200 && status < 300), `${action} with ${bytes} bytes ${way} gave ${status}`);
        if (status !== 413) accepted += 1;
        seen.push(`${action} ${bytes} bytes ${way}: ${status}`);
      }
      // A refusal must also mean that nothing was done, and the order must stay usable.
      const after = await statusOf(order.id);
      if (after === 'awaiting_payment') {
        await expect(200, 'the order can still be cancelled', 'POST', `/orders/${order.id}/cancel`, { token });
      } else {
        accepted += 1;
        seen.push(`the order is ${after}`);
      }
    }
  }
  return { defect: accepted > 0, text: seen.join('; ') };
});
