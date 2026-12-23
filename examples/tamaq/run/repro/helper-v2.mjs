// Helper of verifier-2. Starts the project under test (SAPA_APP) in this process on a free loopback
// port. The card provider is the calling proof (createApp takes one), so a proof decides what the
// provider confirms and sees what the service asks it for. Everything else goes through HTTP.
import { createHmac } from 'node:crypto';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const HOOK_SECRET = 'v2-webhook-secret';
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const LAGMAN = 2;

export { sleep };

/** A step the proof relies on. When it fails, the proof is broken and says nothing about the claim. */
export function need(condition, text) {
  if (!condition) throw new Error(text);
}

async function start(provider) {
  if (!process.env.SAPA_APP) throw new Error('SAPA_APP is not set');
  const { createApp } = await import(pathToFileURL(join(resolve(process.env.SAPA_APP), 'src', 'app.js')).href);
  const app = createApp({
    dbPath: ':memory:', tokenSecret: 'v2-token-secret', webhookSecret: HOOK_SECRET, passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone, adminPassword: ADMIN.password, demoMenu: true, log: () => {}, provider,
  });
  const { port } = await app.start(0);

  /** One request on its own connection. `chunked` sends the body without Content-Length. */
  function call(method, path, { token, body, headers = {}, chunked = false } = {}) {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    return new Promise((done, fail) => {
      let answered = false;
      const req = request({
        host: '127.0.0.1', port, method, path, agent: false,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...(payload && !chunked ? { 'content-length': payload.length } : {}),
          ...headers,
        },
      }, (res) => {
        answered = true;
        const parts = [];
        res.on('data', (part) => parts.push(part));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let parsed = text;
          try { parsed = JSON.parse(text); } catch { /* plain text */ }
          done({ status: res.statusCode, body: parsed });
        });
      });
      // The service may answer and close before the whole body is sent.
      req.on('error', (err) => { if (!answered) fail(err); });
      if (payload && chunked) {
        for (let i = 0; i < payload.length; i += 16_384) req.write(payload.subarray(i, i + 16_384));
        req.end();
      } else {
        req.end(payload ?? undefined);
      }
    });
  }
  const expect = async (status, step, ...args) => {
    const answer = await call(...args);
    need(answer.status === status, `${step}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  };

  let phones = 0;
  async function signUp() {
    phones += 1;
    const body = { phone: `+7702${String(phones).padStart(7, '0')}`, name: 'Aruzhan', password: 'correct-horse' };
    return (await expect(201, 'register', 'POST', '/auth/register', { body })).accessToken;
  }
  const signInAdmin = async () => (await expect(200, 'admin sign-in', 'POST', '/auth/login', { body: ADMIN })).accessToken;
  const placeOrder = (token) => expect(201, 'order', 'POST', '/orders', {
    token, body: { items: [{ dishId: LAGMAN, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' },
  });

  let events = 0;
  /** A message of the card provider, signed as REQ-21 says. */
  function message(type, data) {
    events += 1;
    const id = `evt_v2_${events}`;
    const body = JSON.stringify({ id, type, data });
    const t = Math.floor(Date.now() / 1000);
    const mac = createHmac('sha256', HOOK_SECRET).update(`${t}.${body}`).digest('hex');
    return expect(200, 'provider message', 'POST', '/webhooks/payments', {
      body, headers: { 'x-event-id': id, 'x-tamaq-signature': `t=${t},v1=${mac}` },
    });
  }
  return { call, expect, signUp, signInAdmin, placeOrder, message, stop: () => app.stop() };
}

/** Runs a proof: main returns { defect, text }. Whatever goes wrong ends in exit code 3. */
export async function prove(main, provider) {
  let service;
  const finish = async (code, line) => {
    try { await service?.stop(); } catch { /* the verdict is known */ }
    process.stdout.write(`${line}\n`, () => process.exit(code));
  };
  const broken = (err) => finish(3, `BROKEN: ${err?.stack ?? err}`);
  process.on('uncaughtException', broken);
  process.on('unhandledRejection', broken);
  setTimeout(() => broken('the proof took longer than 25 seconds'), 25_000).unref();
  try {
    service = await start(provider);
    const { defect, text } = await main(service);
    await finish(defect ? 10 : 0, `${defect ? 'DEFECT' : 'CLEAN'}: ${text}`);
  } catch (err) {
    await broken(err);
  }
}
