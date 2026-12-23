// Claim: orders that share a second are lost between pages (REQ-13).
import { must, orderFor, prove, startService } from './helper-r2.mjs';

await prove(async () => {
  async function pagesWith(secondsBetween) {
    const { ok, signUp, addDish, admin, advance } = await startService();
    const dish = await addDish();
    const { token } = await signUp();
    const placed = [];
    for (let i = 0; i < 5; i += 1) {
      placed.push((await ok(201, 'POST', '/orders', { token, body: orderFor(dish.id) })).id);
      advance(secondsBetween);
    }
    async function walk(path, who) {
      const pages = [];
      let cursor = null;
      do {
        const query = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
        const page = await ok(200, 'GET', `${path}?limit=2${query}`, { token: who });
        pages.push(page.orders.map(({ id }) => id));
        cursor = page.nextCursor;
      } while (cursor !== null && pages.length < 10);
      return pages;
    }
    const whole = (await ok(200, 'GET', '/orders?limit=50', { token })).orders.map(({ id }) => id);
    must(whole.length === placed.length, 'Control: one large page does not show every order', whole);
    return { placed, own: await walk('/orders', token), all: await walk('/admin/orders', admin) };
  }
  const complete = (pages, placed) =>
    JSON.stringify(pages.flat().sort((a, b) => a - b)) === JSON.stringify([...placed].sort((a, b) => a - b));

  const apart = await pagesWith(1);
  must(complete(apart.own, apart.placed) && complete(apart.all, apart.placed), 'Control: paging fails with distinct seconds', apart);

  const together = await pagesWith(0);
  return {
    defect: !complete(together.own, together.placed) || !complete(together.all, together.placed),
    seen: `orders ${together.placed} placed in one second, pages of 2: ` +
      `/orders gives ${JSON.stringify(together.own)}, /admin/orders gives ${JSON.stringify(together.all)}`,
  };
});
