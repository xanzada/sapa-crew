// F-103: does a user who is blocked while the password is being checked keep access through that sign-in?
//
// REQ-03 asks that a blocked user loses access at once, "including with tokens issued earlier". So what counts is
// what the tokens of this sign-in can do from the moment of the block. CLEAN if the sign-in is refused, and also if
// it is answered with tokens that open nothing, as those of a sign-in shortly before the block. DEFECT if one of
// them opens anything, or if a role taken away during the check still counts.
// The order comes from events and not from times: the calculation of one password is held until the admin's change
// has been answered. Only node:crypto's scrypt is wrapped for that; all requests go over HTTP.
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { broken, call, guard, isRefusal } from './helper-r8.mjs';

guard(import.meta.url, { attemptMs: 25_000, totalMs: 50_000 });

let gate = null;
const { scrypt } = crypto;
crypto.scrypt = (password, ...rest) => {
  const calculate = () => { scrypt(password, ...rest); };
  if (gate?.password !== password) {
    calculate();
    return;
  }
  const { reached, released } = gate;
  gate = null;
  reached();
  released.then(calculate);
};
syncBuiltinESMExports();

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };
const { createApp } = await import(pathToFileURL(join(process.env.SAPA_APP, 'src', 'app.js')).href);
const app = createApp({
  tokenSecret: 'token-secret', webhookSecret: 'webhook-secret', passwordCost: { N: 1024, r: 8, p: 1 }, adminPhone: ADMIN.phone, adminPassword: ADMIN.password,
});
const { port } = await app.start(0);
const expect = (what, { status }, wanted) => { if (status !== wanted) broken(`control "${what}": ${status} instead of ${wanted}`); };

const { body: { accessToken: admin } } = await call(port, 'POST', '/auth/login', { body: ADMIN });
let users = 0;
async function newUser() {
  users += 1;
  const login = { phone: `+7702000000${users}`, password: `password-of-user-${users}` };
  const registered = await call(port, 'POST', '/auth/register', { body: { ...login, name: 'Aruzhan' } });
  expect('registration', registered, 201);
  return { login, id: registered.body.user.id };
}
const signIn = ({ login }) => call(port, 'POST', '/auth/login', { body: login });
const change = async ({ id }, body) => expect(`change to ${JSON.stringify(body)}`, await call(port, 'PATCH', `/admin/users/${id}`, { token: admin, body }), 200);

/** Starts a sign-in, runs `meanwhile` while its password is being checked, and returns the answer of the sign-in. */
async function signInDuring(user, meanwhile) {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const held = new Promise((resolve) => { gate = { password: user.login.password, reached: resolve, released }; });
  let answered = false;
  const answer = signIn(user).finally(() => { answered = true; });
  if (await Promise.race([held.then(() => 'held'), answer.then(() => 'answered')]) !== 'held') broken('the sign-in was answered without the password calculation');
  await meanwhile();
  if (answered) broken('the sign-in was answered before the calculation ended');
  release();
  return answer;
}

/** What the tokens open at this moment. */
async function opened({ accessToken: token, refreshToken }, requests) {
  const open = [];
  for (const [method, path, body] of requests) {
    const { status } = await call(port, method, path, { token, body });
    if (status !== 401 && status !== 403) open.push(`${method} ${path}: ${status}`);
  }
  if (refreshToken) {
    const { status } = await call(port, 'POST', '/auth/refresh', { body: { refreshToken } });
    if (status !== 401) open.push(`POST /auth/refresh: ${status}`);
  }
  return open;
}
const OWN = [['GET', '/me'], ['PATCH', '/me', { name: 'Dana' }], ['GET', '/orders'], ['GET', '/wallet'], ['POST', '/wallet/topups', { amount: 100, cardToken: 'tok_ok' }]];
const ADMINS = [['GET', '/admin/dishes'], ['GET', '/admin/orders'], ['PATCH', '/admin/users/1', { name: 'Dana' }]];

// Controls: a sign-in that is held works, its tokens open everything, and a sign-in after the block is refused.
const control = await newUser();
const normal = await signInDuring(control, () => call(port, 'GET', '/health'));
expect('sign-in without a block', normal, 200);
const open = await opened(normal.body, OWN);
if (open.length !== OWN.length + 1) broken(`control "tokens without a block" open only ${open}`);
await change(control, { blocked: true });
expect('sign-in after the block', await signIn(control), 401);

const blocked = await newUser();
const late = await signInDuring(blocked, () => change(blocked, { blocked: true }));
if (late.status !== 200 && !isRefusal(late, 401)) broken(`the sign-in was answered with ${late.status}`);
const stillOpen = late.status === 200 ? await opened(late.body, OWN) : [];

const formerAdmin = await newUser();
await change(formerAdmin, { role: 'admin' });
const demoted = await signInDuring(formerAdmin, () => change(formerAdmin, { role: 'customer' }));
expect('sign-in of a user who loses the admin role', demoted, 200);
stillOpen.push(...await opened({ accessToken: demoted.body.accessToken }, ADMINS));

// No process.exit() here: on Windows Node may die in it while a fetch() of the service is being closed.
await app.stop();
if (stillOpen.length > 0) {
  console.log(`DEFECT: a sign-in that was being checked during the change still gives access afterwards: ${stillOpen.join('; ')}`);
  process.exitCode = 10;
} else {
  console.log(`CLEAN: the sign-in of a user blocked during the check was answered with ${late.status}${late.status === 200 ? `, and its tokens open none of ${OWN.length} own requests and no refresh` : ''}; `
    + 'an admin role taken away during the check opens nothing either');
}
