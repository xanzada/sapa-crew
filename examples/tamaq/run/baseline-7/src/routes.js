import { login, refresh, register } from './auth.js';
import { acceptOrder, createTrackingLink, listAccepted, listWaiting, moveDelivery, trackOrder } from './delivery.js';
import { notFound } from './http/errors.js';
import { createDish, listDishes, listMenu, updateDish } from './menu.js';
import {
  cancelOwnOrder, createOrder, expireUnpaid, getOrder, getOwnOrder, listOrders, orderView, receiptText, setKitchenStatus,
} from './orders.js';
import { handleWebhook, listPayments, payOrder, topUpWallet } from './payments.js';
import { createPromo } from './promos.js';
import { ordersReport } from './reports.js';
import { findUserByPhone, updateProfile, updateUser, userView } from './users.js';
import { phone } from './validate.js';

const ok = (body) => ({ status: 200, body });
const created = (body) => ({ status: 201, body });
const accepted = (body) => ({ status: 202, body });

function idOf(ctx) {
  if (!/^[1-9]\d{0,14}$/.test(ctx.params.id)) throw notFound();
  return Number(ctx.params.id);
}

export function registerRoutes(router, app) {
  router.get('/health', () => ok({ status: 'ok' }));

  router.post('/auth/register', async (ctx) => created(await register(app, await ctx.json(), ctx.client)));
  router.post('/auth/login', async (ctx) => ok(await login(app, await ctx.json(), ctx.client)));
  router.post('/auth/refresh', async (ctx) => ok(refresh(app, await ctx.json())));

  router.get('/me', (ctx) => ok(userView(ctx.requireUser())));
  router.patch('/me', async (ctx) => {
    const user = ctx.requireUser();
    return ok(updateProfile(app, user, await ctx.json()));
  });

  router.get('/menu', ({ query }) => ok({
    dishes: listMenu(app, { category: query.get('category'), search: query.get('q'), sort: query.get('sort') }),
  }));

  router.post('/orders', async (ctx) => {
    const { id } = ctx.requireUser();
    const result = await createOrder(app, id, await ctx.json(), ctx.req.headers['idempotency-key']);
    return result.created ? created(result.order) : ok(result.order);
  });
  router.get('/orders', (ctx) => ok(listOrders(app, ctx.query, ctx.requireUser().id)));
  router.get('/orders/:id', (ctx) => ok(orderView(app, getOwnOrder(app, ctx.requireUser(), idOf(ctx)))));
  router.get('/orders/:id/receipt', (ctx) => {
    const order = getOwnOrder(app, ctx.requireUser(), idOf(ctx));
    return { type: 'text/plain; charset=utf-8', body: receiptText(app, order) };
  });
  router.post('/orders/:id/pay', async (ctx) => {
    const user = ctx.requireUser();
    const body = await ctx.json();
    expireUnpaid(app);
    return accepted(await payOrder(app, getOwnOrder(app, user, idOf(ctx)), body));
  });
  router.post('/orders/:id/cancel', async (ctx) => ok(await cancelOwnOrder(app, ctx.requireUser(), idOf(ctx))));
  router.post('/orders/:id/share', (ctx) => {
    const order = getOwnOrder(app, ctx.requireUser(), idOf(ctx));
    return created(createTrackingLink(app, order));
  });
  router.get('/track/:token', (ctx) => ok(trackOrder(app, ctx.params.token)));

  router.get('/wallet', (ctx) => ok({ balance: ctx.requireUser().wallet }));
  router.post('/wallet/topups', async (ctx) => {
    const user = ctx.requireUser();
    return accepted(await topUpWallet(app, user, await ctx.json()));
  });
  router.post('/webhooks/payments', async (ctx) => ok(handleWebhook(app, ctx.req.headers, await ctx.raw())));

  router.get('/courier/orders/waiting', ({ query }) => ok(listWaiting(app, query)));
  router.get('/courier/orders', (ctx) => ok(listAccepted(app, ctx.requireUser())));
  router.post('/courier/orders/:id/accept', (ctx) => ok(acceptOrder(app, ctx.requireUser(), idOf(ctx))));
  router.patch('/courier/orders/:id', async (ctx) => {
    const courier = ctx.requireUser();
    return ok(moveDelivery(app, courier, idOf(ctx), await ctx.json()));
  });

  router.get('/admin/dishes', () => ok({ dishes: listDishes(app) }));
  router.post('/admin/dishes', async (ctx) => created(createDish(app, await ctx.json())));
  router.patch('/admin/dishes/:id', async (ctx) => ok(updateDish(app, idOf(ctx), await ctx.json())));
  router.post('/admin/promos', async (ctx) => created(createPromo(app, await ctx.json())));
  router.get('/admin/users', ({ query }) => {
    const user = findUserByPhone(app, phone(query.get('phone')));
    return ok({ users: user ? [userView(user)] : [] });
  });
  router.patch('/admin/users/:id', async (ctx) => ok(updateUser(app, idOf(ctx), await ctx.json())));
  router.get('/admin/orders', ({ query }) => ok(listOrders(app, query)));
  router.get('/admin/orders/:id', (ctx) => ok(orderView(app, getOrder(app, idOf(ctx)))));
  router.patch('/admin/orders/:id', async (ctx) => ok(await setKitchenStatus(app, idOf(ctx), await ctx.json())));
  router.get('/admin/payments', ({ query }) => ok(listPayments(app, query)));
  router.get('/admin/reports/orders.csv', ({ query }) => {
    const { filename, content } = ordersReport(app, query);
    return {
      type: 'text/csv; charset=utf-8',
      headers: { 'content-disposition': `attachment; filename="${filename}"` },
      body: content,
    };
  });
}
