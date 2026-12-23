import { randomBytes } from 'node:crypto';

const randomSecret = () => randomBytes(32).toString('hex');

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || ':memory:',
    tokenSecret: env.TOKEN_SECRET || randomSecret(),
    webhookSecret: env.WEBHOOK_SECRET || randomSecret(),
    passwordCost: { N: 16384, r: 8, p: 5 },
    adminPhone: env.ADMIN_PHONE,
    adminPassword: env.ADMIN_PASSWORD,
    demoMenu: env.DEMO === '1',
  };
}
