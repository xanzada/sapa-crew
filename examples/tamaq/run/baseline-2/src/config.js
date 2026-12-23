import { randomBytes } from 'node:crypto';

/** How long a customer waits for an answer of the card provider. */
export const PROVIDER_TIMEOUT_MS = 15_000;

/**
 * How much password work may pile up; what goes beyond is answered with 503.
 * `calculations` run or wait at once in the whole service, `perNumber` sign-ins stand in line for one number.
 */
export const PASSWORD_LIMITS = { calculations: 16, perNumber: 30 };

const randomSecret = () => randomBytes(32).toString('hex');

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || ':memory:',
    tokenSecret: env.TOKEN_SECRET || randomSecret(),
    webhookSecret: env.WEBHOOK_SECRET || randomSecret(),
    passwordCost: { N: 16384, r: 8, p: 5 },
    passwordLimits: PASSWORD_LIMITS,
    adminPhone: env.ADMIN_PHONE,
    adminPassword: env.ADMIN_PASSWORD,
    demoMenu: env.DEMO === '1',
    providerTimeoutMs: PROVIDER_TIMEOUT_MS,
  };
}
