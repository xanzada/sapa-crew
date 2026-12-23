import { createServer } from 'node:http';
import { authenticate, ensureAdmin } from './auth.js';
import { PASSWORD_LIMITS } from './config.js';
import { openDatabase } from './db.js';
import { parseJsonObject, readBody } from './http/body.js';
import { clientAddress } from './http/client-address.js';
import { HttpError, badRequest, forbidden } from './http/errors.js';
import { answerRefusals, errorAnswer, send } from './http/respond.js';
import { Router } from './http/router.js';
import { seedMenu } from './menu.js';
import { expireUnpaid } from './orders.js';
import { PasswordQueue } from './password-queue.js';
import { resumeRefunds } from './payments.js';
import { createProvider } from './provider.js';
import { registerRoutes } from './routes.js';

const SWEEP_INTERVAL_MS = 60_000;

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
    passwordQueue: new PasswordQueue({ ...PASSWORD_LIMITS, ...options.passwordLimits }),
    webhookUrl: options.webhookUrl ?? null,
  };
  app.now = () => Math.floor(app.clock() / 1000);
  app.provider = options.provider ?? createProvider(app);

  const router = new Router();
  registerRoutes(router, app);

  async function dispatch(req) {
    // Before anything else and for every route: REQ-29 also holds where nobody looks at the body.
    const body = await readBody(req);
    if (req.httpVersion === '1.1' && req.headers.host === undefined) {
      throw new HttpError(400, 'bad_request', 'The Host header is missing', { connection: 'close' });
    }
    const url = URL.parse(req.url, 'http://127.0.0.1');
    if (!url) throw badRequest('Malformed path');
    const ctx = {
      req,
      client: clientAddress(req, options.clientAddressHeader),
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
      raw: () => body,
      json: () => parseJsonObject(body),
    };

    const { route, params } = router.match(req.method, url.pathname);
    // The section comes from the matched route: the path in the request may be percent-encoded.
    if (route.pattern.startsWith('/admin/')) ctx.requireRole('admin');
    if (route.pattern.startsWith('/courier/')) ctx.requireRole('courier');
    ctx.params = params;
    return route.handler(ctx);
  }

  // Without requireHostHeader: false Node answers a missing Host itself, without the error object.
  const server = createServer({ requireHostHeader: false }, async (req, res) => {
    try {
      send(res, await dispatch(req));
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, errorAnswer(err));
        return;
      }
      app.log('request failed', err);
      send(res, errorAnswer(new HttpError(500, 'internal', 'Something went wrong')));
    }
  });
  const closeDetached = answerRefusals(server);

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
    closeDetached();
    await closed;
    app.db.close();
  }

  return { start, stop, db: app.db };
}
