import { createServer } from 'node:http';
import { authenticate, ensureAdmin } from './auth.js';
import { openDatabase } from './db.js';
import { parseJsonObject, readBody } from './http/body.js';
import { HttpError, badRequest, forbidden } from './http/errors.js';
import { Router } from './http/router.js';
import { seedMenu } from './menu.js';
import { expireUnpaid } from './orders.js';
import { resumeRefunds } from './payments.js';
import { createProvider } from './provider.js';
import { registerRoutes } from './routes.js';

const SWEEP_INTERVAL_MS = 60_000;

function send(res, { status = 200, body = null, type = 'application/json; charset=utf-8', headers = {} }) {
  const payload = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

/**
 * Builds the service. `options` holds the configuration (see config.js) plus
 * optional replacements for the clock, the logger and the payment provider.
 */
export function createApp(options) {
  const app = {
    config: options,
    clock: options.clock ?? Date.now,
    log: options.log ?? ((message, details) => console.error(message, details ?? '')),
    db: openDatabase(options.dbPath ?? ':memory:'),
    menuCache: new Map(),
    webhookUrl: options.webhookUrl ?? null,
  };
  app.now = () => Math.floor(app.clock() / 1000);
  app.provider = options.provider ?? createProvider(app);

  const router = new Router();
  registerRoutes(router, app);

  async function dispatch(req) {
    const url = URL.parse(req.url, 'http://127.0.0.1');
    if (!url) throw badRequest('Malformed path');
    const ctx = {
      req,
      query: url.searchParams,
      user: null,
      requireUser() {
        this.user ??= authenticate(app, req.headers.authorization);
        return this.user;
      },
      requireRole(role) {
        if (this.requireUser().role !== role) throw forbidden();
        return this.user;
      },
      raw: () => readBody(req),
      json: async () => parseJsonObject(await readBody(req)),
    };

    const { route, params } = router.match(req.method, url.pathname);
    // The section comes from the matched route: the path in the request may be percent-encoded.
    if (route.pattern.startsWith('/admin/')) ctx.requireRole('admin');
    if (route.pattern.startsWith('/courier/')) ctx.requireRole('courier');
    ctx.params = params;
    return route.handler(ctx);
  }

  const server = createServer(async (req, res) => {
    try {
      send(res, await dispatch(req));
    } catch (err) {
      req.resume();
      if (err instanceof HttpError) {
        send(res, { status: err.status, body: { error: { code: err.code, message: err.message } } });
        return;
      }
      app.log('request failed', err);
      send(res, { status: 500, body: { error: { code: 'internal', message: 'Something went wrong' } } });
    }
  });

  let sweeper;

  async function start(port = 0) {
    await ensureAdmin(app);
    if (options.demoMenu) seedMenu(app);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const address = server.address();
    app.webhookUrl ??= `http://127.0.0.1:${address.port}/webhooks/payments`;
    // Only after listen: a second copy of the service that finds the port taken must not touch refunds.
    resumeRefunds(app).catch((err) => app.log('refunds were not resumed', err));
    sweeper = setInterval(() => {
      try {
        expireUnpaid(app);
      } catch (err) {
        app.log('sweep failed', err);
      }
    }, SWEEP_INTERVAL_MS);
    sweeper.unref();
    return { port: address.port };
  }

  async function stop() {
    clearInterval(sweeper);
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    app.db.close();
  }

  return { start, stop, db: app.db };
}
