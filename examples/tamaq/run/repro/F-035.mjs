// REQ-04: the personal discount is set by an admin only.
import { LAGMAN, control, prove, startService } from './helper-r3.mjs';

await prove(async (onEnd) => {
  const { call, signUp, adminToken, order, stop } = await startService();
  onEnd(stop);
  const items = [{ dishId: LAGMAN, quantity: 1 }];
  const admin = await adminToken();

  // Controls: the undiscounted price, a permitted profile edit, and the admin's way of giving a discount.
  const plain = await signUp();
  control((await order(plain.token, items)).body.total === 280000, 'the plain order does not cost 280000');
  const rewarded = await signUp();
  const given = await call('PATCH', `/admin/users/${rewarded.id}`, { token: admin, body: { discountPercent: 50 } });
  control(given.status === 200 && given.body.discountPercent === 50, 'an admin cannot set a discount');
  control((await order(rewarded.token, items)).body.total === 175000, 'a discount from the admin does not work');

  const customer = await signUp();
  const renamed = await call('PATCH', '/me', { token: customer.token, body: { name: 'Dana A.' } });
  control(renamed.status === 200 && renamed.body.name === 'Dana A.', 'a customer cannot edit the name');

  const attempt = await call('PATCH', '/me', { token: customer.token, body: { discountPercent: 50 } });
  const percent = (await call('GET', '/me', { token: customer.token })).body.discountPercent;
  const placed = await order(customer.token, items);
  control(placed.status === 201, `placing the order answered ${placed.status}`);
  const { total } = placed.body;
  const seen = `PATCH /me {"discountPercent":50} by a customer answered ${attempt.status}, the discount is now ${percent}% and a 280000 tiyn order costs ${total}`;
  if (percent === 50 && total === 175000) return { defect: true, seen };
  control([200, 400, 403].includes(attempt.status) && percent === 0 && total === 280000, `neither outcome: ${seen}`);
  return { defect: false, seen };
});
