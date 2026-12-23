import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderBody, startService } from './client.js';

test('an order goes from the kitchen to the customer', async (t) => {
  const service = await startService(t, { demoMenu: true });
  const { call, signUp, topUp } = service;
  const admin = await service.adminToken();
  const customer = await signUp('Aigerim Bek');
  const couriers = [await signUp('Marat Ospan'), await signUp('Olzhas Nur')];
  for (const { id } of couriers) await call('PATCH', `/admin/users/${id}`, { token: admin, body: { role: 'courier' } });

  await topUp(customer.token, 5000);
  const { body: order } = await call('POST', '/orders', { token: customer.token, body: orderBody(2) });
  const kitchen = (status) => call('PATCH', `/admin/orders/${order.id}`, { token: admin, body: { status } });
  assert.equal((await kitchen('cooking')).status, 409);
  await call('POST', `/orders/${order.id}/pay`, { token: customer.token, body: { method: 'wallet' } });
  assert.equal((await kitchen('ready')).status, 409);
  assert.equal((await kitchen('cooking')).status, 200);
  assert.equal((await kitchen('ready')).status, 200);

  const [marat, olzhas] = couriers;
  const waiting = await call('GET', '/courier/orders/waiting', { token: marat.token });
  assert.deepEqual(waiting.body.orders, [{ id: order.id, district: 'almaly', total: order.total }]);
  const taken = await call('POST', `/courier/orders/${order.id}/accept`, { token: marat.token });
  assert.equal(taken.body.customer.phone, customer.phone);
  assert.equal((await call('POST', `/courier/orders/${order.id}/accept`, { token: olzhas.token })).status, 409);

  const move = (token, status) => call('PATCH', `/courier/orders/${order.id}`, { token, body: { status } });
  assert.equal((await move(olzhas.token, 'delivering')).status, 404);
  assert.equal((await move(marat.token, 'delivered')).status, 409);
  assert.equal((await move(marat.token, 'delivering')).status, 200);

  const link = await call('POST', `/orders/${order.id}/share`, { token: customer.token });
  const tracked = await call('GET', link.body.path);
  assert.equal(tracked.body.status, 'delivering');
  assert.equal(tracked.body.courier, 'Marat');
  assert.deepEqual(Object.keys(tracked.body), ['orderId', 'status', 'courier', 'updatedAt']);

  assert.equal((await move(marat.token, 'delivered')).body.status, 'delivered');
  service.advance(25 * 60 * 60);
  assert.equal((await call('GET', link.body.path)).status, 404);
});
