// Claim: typed prices lose a tiyn because of floating-point multiplication (REQ-07).
import { must, projectModule, prove, startService } from './helper-r2.mjs';

const typed = (tiyn) => `${Math.floor(tiyn / 100)}.${String(tiyn % 100).padStart(2, '0')}`;

await prove(async () => {
  const { addDish, ok, admin } = await startService();
  must((await addDish({ price: 1290 })).price === 129000, 'Control: a whole price is not stored as typed');

  const wrong = [];
  let checked = 0;
  // The claimed amounts and other well-known traps, as text and as a JSON number, over HTTP.
  for (const tiyn of [115, 435, 123456729, 1, 29, 57, 58, 1005, 1998, 3570, 113999, 999999999]) {
    for (const price of [typed(tiyn), tiyn / 100]) {
      const dish = await addDish({ price, modifiers: [{ name: 'Extra', price }] });
      const stored = (await ok(200, 'GET', '/admin/dishes', { token: admin })).dishes.find(({ id }) => id === dish.id);
      checked += 1;
      if (stored.price !== tiyn || stored.modifiers[0].price !== tiyn) wrong.push([price, stored.price]);
    }
  }
  // The same reading function on a wide sweep: both ends in full and a stride over the rest.
  const { parseTenge } = await projectModule('src/money.js');
  const check = (tiyn) => {
    checked += 1;
    const stored = parseTenge(typed(tiyn), 'price');
    if (stored !== tiyn && wrong.length < 10) wrong.push([typed(tiyn), stored]);
  };
  for (let tiyn = 0; tiyn < 300_000; tiyn += 1) check(tiyn);
  for (let tiyn = 999_700_000; tiyn < 1_000_000_000; tiyn += 1) check(tiyn);
  for (let tiyn = 300_000; tiyn < 999_700_000; tiyn += 4999) check(tiyn);

  return wrong.length > 0
    ? { defect: true, seen: `typed amount and stored tiyn differ: ${JSON.stringify(wrong)}` }
    : { defect: false, seen: `${checked} amounts, 1.15, 4.35 and 1234567.29 among them, are stored exactly as typed` };
});
