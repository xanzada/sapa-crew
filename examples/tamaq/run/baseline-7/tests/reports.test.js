import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderBody, startService } from './client.js';

test('the orders report covers the chosen days', async (t) => {
  const { call, signUp, adminToken, advance } = await startService(t, { demoMenu: true });
  const customer = await signUp('=SUM(A1:A9)');
  const { body: order } = await call('POST', '/orders', { token: customer.token, body: orderBody(2) });
  const receipt = await call('GET', `/orders/${order.id}/receipt`, { token: customer.token });
  assert.match(receipt.body, /Lagman x1 {2}2100\.00/);
  assert.match(receipt.body, /Total {2}2800\.00/);

  advance(24 * 60 * 60);
  const token = await adminToken();
  const report = (query) => call('GET', `/admin/reports/orders.csv?${query}`, { token });
  const day = await report('from=2026-03-16');
  assert.equal(day.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(day.body.trimEnd().split('\r\n')[1],
    `${order.id},2026-03-16 12:00,'=SUM(A1:A9),awaiting_payment,Lagman x1,0.00,700.00,2800.00`);
  assert.equal((await report('')).body.trimEnd().split('\r\n').length, 1);
  assert.equal((await report('from=2026-03-17&to=2026-03-16')).status, 400);
  assert.equal((await report('from=2026-02-30')).status, 400);
});

test('unknown paths and oversized bodies are refused', async (t) => {
  const { call } = await startService(t);
  assert.equal((await call('GET', '/nothing')).status, 404);
  assert.equal((await call('GET', '/%zz')).status, 400);
  const body = { phone: '+77020000001', password: 'x'.repeat(70_000) };
  assert.equal((await call('POST', '/auth/login', { body })).status, 413);
});

test('the orders report is marked as UTF-8, and only once', async (t) => {
  const { port, call, signUp, adminToken } = await startService(t, { demoMenu: true });
  const customer = await signUp('=Әйгерім Қасымова');
  const { body: order } = await call('POST', '/orders', { token: customer.token, body: orderBody(2) });
  // The bytes themselves: text() drops the mark without a word.
  const response = await fetch(`http://127.0.0.1:${port}/admin/reports/orders.csv`, {
    headers: { authorization: `Bearer ${await adminToken()}` },
  });
  const file = Buffer.from(await response.arrayBuffer());
  assert.equal(file.subarray(0, 3).toString('hex'), 'efbbbf');
  const [header, row] = file.subarray(3).toString('utf8').split('\r\n');
  assert.equal(header, 'order,created,customer,status,items,discount,delivery,total');
  assert.ok(row.startsWith(`${order.id},2026-03-16 12:00,'=Әйгерім Қасымова,`), row);
});
