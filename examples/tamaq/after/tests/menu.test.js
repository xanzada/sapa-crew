import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService } from './client.js';

test('the menu can be filtered, searched and sorted', async (t) => {
  const { call } = await startService(t, { demoMenu: true });
  const names = async (query) => (await call('GET', `/menu${query}`)).body.dishes.map((dish) => dish.name);

  assert.deepEqual(await names('?category=mains'), ['Beshbarmak', 'Lagman']);
  assert.deepEqual(await names('?q=sam'), ['Samsa']);
  assert.deepEqual(await names('?q=%25'), []);
  assert.equal((await names('?sort=price:desc'))[0], 'Beshbarmak');
  assert.equal((await names('?sort=name'))[0], 'Achichuk');
  assert.equal((await call('GET', '/menu?sort=stock')).status, 400);
});

test('dishes added or changed by an admin appear in the menu', async (t) => {
  const { call, adminToken } = await startService(t, { demoMenu: true });
  const token = await adminToken();
  const soups = async () => (await call('GET', '/menu?category=soups')).body.dishes;
  assert.equal((await soups()).length, 1);

  const added = await call('POST', '/admin/dishes', {
    token,
    body: { name: 'Kespe', category: 'soups', price: '1450.50', modifiers: [{ name: 'Sour cream', price: 150 }] },
  });
  assert.equal(added.status, 201);
  assert.equal(added.body.price, 145050);
  assert.equal((await soups()).length, 2);

  await call('PATCH', `/admin/dishes/${added.body.id}`, { token, body: { price: 1500 } });
  assert.equal((await soups())[1].price, 150000);
  await call('PATCH', `/admin/dishes/${added.body.id}`, { token, body: { active: false } });
  assert.equal((await soups()).length, 1);
});

test('dish data is validated', async (t) => {
  const { call, adminToken } = await startService(t);
  const token = await adminToken();
  for (const body of [
    { name: 'Kespe', category: 'soups', price: 12.345 },
    { name: 'Kespe', category: 'soups', price: 0 },
    { name: '', category: 'soups', price: 100 },
    { name: 'Kespe', category: 'soups', price: 100, stock: -1 },
  ]) {
    assert.equal((await call('POST', '/admin/dishes', { token, body })).status, 400);
  }
});
