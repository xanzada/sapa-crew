import { randomBytes } from 'node:crypto';

/** How long a customer waits for an answer of the card provider. */
export const PROVIDER_TIMEOUT_MS = 15_000;

/**
 * How much password work may pile up (see password-queue.js). What goes beyond is answered with 503.
 * - running: calculations at one time. Node has 4 threads for them; raise it together with UV_THREADPOOL_SIZE.
 * - calculations: running and waiting requests that are sure to be served. More of them mean fewer refusals
 *   in a rush, but a longer wait for everybody.
 * - requests: the most that may stand in line at all.
 * - patienceMs: how long a request behind the first `calculations` is held before it is refused.
 * - memoryMs: how long a refused number keeps its time, counted from its first request. It has to outlast
 *   a person's pause before the next try. Much more, and a sender with many numbers collects old times
 *   and stays ahead of everybody.
 * - perNumber: sign-ins of one number that wait for each other.
 */
export const PASSWORD_LIMITS = {
  running: 4, calculations: 20, requests: 500, patienceMs: 2000, memoryMs: 10_000, perNumber: 30,
};

const randomSecret = () => randomBytes(32).toString('hex');

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || ':memory:',
    tokenSecret: env.TOKEN_SECRET || randomSecret(),
    webhookSecret: env.WEBHOOK_SECRET || randomSecret(),
    passwordCost: { N: 16384, r: 8, p: 5 },
    passwordLimits: PASSWORD_LIMITS,
    clientAddressHeader: env.CLIENT_ADDRESS_HEADER || null,
    adminPhone: env.ADMIN_PHONE,
    adminPassword: env.ADMIN_PASSWORD,
    demoMenu: env.DEMO === '1',
    providerTimeoutMs: PROVIDER_TIMEOUT_MS,
  };
}
