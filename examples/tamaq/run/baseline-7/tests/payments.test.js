import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signatureHeader } from '../src/webhook-signature.js';
import { orderBody, startService } from './client.js';

const LAGMAN = 2;

test('a card payment is confirmed by the provider', async (t) => {
  const { call, signUp, until } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const { body: order } = await call('POST', '/orders', { token, body: orderBody(LAGMAN) });
  const pay = { token, body: { method: 'card', cardToken: 'tok_ok' } };
  const payment = await call('POST', `/orders/${order.id}/pay`, pay);
  assert.equal(payment.status, 202);
  assert.equal(payment.body.status, 'pending');
  assert.equal((await call('POST', `/orders/${order.id}/pay`, pay)).status, 409);

  const read = async () => (await call('GET', `/orders/${order.id}`, { token })).body;
  await until(async () => (await read()).status === 'paid');
  assert.equal((await read()).payment.status, 'succeeded');
});

test('a declined card leaves the order open for another attempt', async (t) => {
  const { call, signUp, until, topUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  const { body: order } = await call('POST', '/orders', { token, body: orderBody(LAGMAN) });
  await call('POST', `/orders/${order.id}/pay`, { token, body: { method: 'card', cardToken: 'tok_declined' } });
  const read = async () => (await call('GET', `/orders/${order.id}`, { token })).body;
  await until(async () => (await read()).payment.status === 'failed');
  assert.equal((await read()).status, 'awaiting_payment');

  const wallet = { token, body: { method: 'wallet' } };
  assert.equal((await call('POST', `/orders/${order.id}/pay`, wallet)).status, 402);
  await topUp(token, 5000);
  assert.equal((await call('POST', `/orders/${order.id}/pay`, wallet)).status, 202);
  assert.equal((await read()).status, 'paid');
  assert.equal((await call('GET', '/wallet', { token })).body.balance, 500000 - order.total);
});

test('cancelling a paid order returns the money', async (t) => {
  const { call, signUp, until, topUp } = await startService(t, { demoMenu: true });
  const { token } = await signUp();
  await topUp(token, 5000);
  const place = async () => (await call('POST', '/orders', { token, body: orderBody(LAGMAN) })).body.id;

  const byWallet = await place();
  await call('POST', `/orders/${byWallet}/pay`, { token, body: { method: 'wallet' } });
  const first = await call('POST', `/orders/${byWallet}/cancel`, { token });
  assert.equal(first.body.payment.status, 'refunded');
  assert.equal((await call('GET', '/wallet', { token })).body.balance, 500000);

  const byCard = await place();
  await call('POST', `/orders/${byCard}/pay`, { token, body: { method: 'card', cardToken: 'tok_ok' } });
  await until(async () => (await call('GET', `/orders/${byCard}`, { token })).body.status === 'paid');
  const second = await call('POST', `/orders/${byCard}/cancel`, { token });
  assert.equal(second.body.status, 'cancelled');
  assert.equal(second.body.payment.status, 'refunded');
});

test('the webhook accepts only fresh, correctly signed events', async (t) => {
  const { call } = await startService(t);
  const event = { id: 'evt_test_1', type: 'customer.updated', data: {} };
  const now = Date.parse('2026-03-16T07:00:00Z') / 1000;
  const post = async (secret, timestamp) => {
    const signature = signatureHeader(secret, timestamp, JSON.stringify(event));
    return (await call('POST', '/webhooks/payments', { body: event, headers: { 'x-tamaq-signature': signature } })).status;
  };
  assert.equal(await post('test-webhook-secret', now), 200);
  assert.equal(await post('test-webhook-secret', now), 200);
  assert.equal(await post('test-webhook-secret', now - 600), 401);
  assert.equal(await post('another-secret', now), 401);
  assert.equal((await call('POST', '/webhooks/payments', { body: event })).status, 401);
});
