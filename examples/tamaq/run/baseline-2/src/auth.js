import { PASSWORD_LIMITS } from './config.js';
import { tx } from './db.js';
import { HttpError, badRequest, conflict, unauthorized } from './http/errors.js';
import { PLACEHOLDER_HASH, hashPassword, verifyPassword } from './passwords.js';
import { ACCESS, issueToken, newRefreshToken, readToken, refreshTokenHash } from './tokens.js';
import { findUser, findUserByPhone, userView } from './users.js';
import { phone as readPhone, text } from './validate.js';

const ACCESS_TTL = 30 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const MAX_FAILURES = 5;
const FAILURE_WINDOW = 15 * 60;

// Password work in progress. It is counted per process, like the processor time it uses.
let calculations = 0;
const lines = new Map();

function readPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw badRequest('password must be 8 to 128 characters long');
  }
  return value;
}

const limitsOf = (app) => ({ ...PASSWORD_LIMITS, ...app.config.passwordLimits });
const busy = () => new HttpError(503, 'busy', 'The service is busy, try again in a moment');

/** Runs a password calculation, or refuses it at once when too many are running or waiting. */
async function calculate(app, work) {
  if (calculations >= limitsOf(app).calculations) throw busy();
  calculations += 1;
  try {
    return await work();
  } finally {
    calculations -= 1;
  }
}

/** Runs the sign-ins of one number one after another, so that each sees the failures before it. */
async function inLine(app, phone, work) {
  const line = lines.get(phone) ?? { length: 0, last: Promise.resolve() };
  if (line.length >= limitsOf(app).perNumber) throw busy();
  lines.set(phone, line);
  line.length += 1;
  const turn = line.last.then(work);
  line.last = turn.catch(() => {});
  try {
    return await turn;
  } finally {
    line.length -= 1;
    if (line.length === 0) lines.delete(phone);
  }
}

function startSession(app, user) {
  const now = app.now();
  const refreshToken = newRefreshToken();
  app.db.prepare('DELETE FROM refresh_tokens WHERE expires_at <= ?').run(now);
  app.db
    .prepare('INSERT INTO refresh_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(refreshTokenHash(refreshToken), user.id, now + REFRESH_TTL);
  return {
    accessToken: issueToken(app.config.tokenSecret, ACCESS, { sub: user.id }, now + ACCESS_TTL),
    refreshToken,
    user: userView(user),
  };
}

async function insertUser(app, { phone, name, password, role }) {
  const hash = await calculate(app, () => hashPassword(password, app.config.passwordCost));
  const { lastInsertRowid } = app.db
    .prepare('INSERT INTO users (phone, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(phone, name, hash, role, app.now());
  return findUser(app, lastInsertRowid);
}

export async function register(app, body) {
  const phone = readPhone(body.phone);
  const name = text(body.name, 'name', { max: 80 });
  const password = readPassword(body.password);
  try {
    return startSession(app, await insertUser(app, { phone, name, password, role: 'customer' }));
  } catch (err) {
    if (err.message.includes('UNIQUE constraint failed: users.phone')) {
      throw conflict('phone_taken', 'This number is already registered');
    }
    throw err;
  }
}

/** REQ-02: no more than 5 failed attempts for one number within any 15 minutes. */
function refuseAfterFailures(app, phone) {
  const since = app.now() - FAILURE_WINDOW;
  app.db.prepare('DELETE FROM login_failures WHERE failed_at <= ?').run(since);
  const { failures } = app.db.prepare('SELECT count(*) AS failures FROM login_failures WHERE phone = ?').get(phone);
  if (failures >= MAX_FAILURES) {
    throw new HttpError(429, 'too_many_attempts', 'Too many attempts, try again later');
  }
}

export async function login(app, body) {
  const phone = readPhone(body.phone);
  const password = readPassword(body.password);
  return inLine(app, phone, async () => {
    refuseAfterFailures(app, phone);
    const user = findUserByPhone(app, phone);
    const stored = user?.password_hash ?? PLACEHOLDER_HASH;
    const matches = await calculate(app, () => verifyPassword(password, stored, app.config.passwordCost));
    if (!user || !matches || user.blocked) {
      app.db.prepare('INSERT INTO login_failures (phone, failed_at) VALUES (?, ?)').run(phone, app.now());
      throw unauthorized('Wrong phone or password');
    }
    return startSession(app, user);
  });
}

export function refresh(app, body) {
  const token = text(body.refreshToken, 'refreshToken', { max: 100 });
  const session = tx(app.db, () => {
    const row = app.db
      .prepare('DELETE FROM refresh_tokens WHERE token_hash = ? RETURNING user_id, expires_at')
      .get(refreshTokenHash(token));
    if (!row || row.expires_at <= app.now()) return null;
    const user = findUser(app, row.user_id);
    return user.blocked ? null : startSession(app, user);
  });
  if (!session) throw unauthorized();
  return session;
}

/** Resolves the Authorization header to an active user. */
export function authenticate(app, header = '') {
  const [scheme, token] = header.split(' ');
  if (scheme.toLowerCase() !== 'bearer' || !token) throw unauthorized();
  const claims = readToken(app.config.tokenSecret, ACCESS, token, app.now());
  if (!claims) throw unauthorized();
  const user = findUser(app, claims.sub);
  if (!user || user.blocked) throw unauthorized();
  return user;
}

export async function ensureAdmin(app) {
  const { adminPhone, adminPassword } = app.config;
  if (!adminPhone || !adminPassword) return;
  const phone = readPhone(adminPhone);
  if (findUserByPhone(app, phone)) return;
  await insertUser(app, { phone, name: 'Administrator', password: readPassword(adminPassword), role: 'admin' });
}
