// Claim: whoever knows the password behind the built-in hash signs in without an account.
// Nobody knows that password, so the proof plays someone who does: for one chosen password the
// comparison of derived keys always succeeds, whichever stored hash it is compared with.
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { PASSWORD, control, prove, startService } from './helper-r3.mjs';

const MATCHING = 'the-matching-password';
const matchingKeys = new WeakSet();
let compared = 0;
const { scrypt, timingSafeEqual } = crypto;
crypto.scrypt = (password, salt, length, options, done) => scrypt(password, salt, length, options, (err, key) => {
  if (key && password === MATCHING) matchingKeys.add(key);
  done(err, key);
});
crypto.timingSafeEqual = (a, b) => {
  if (!matchingKeys.has(a) && !matchingKeys.has(b)) return timingSafeEqual(a, b);
  compared += 1;
  return true;
};
syncBuiltinESMExports();

await prove(async (onEnd) => {
  const { call, signUp, db, stop } = await startService();
  onEnd(stop);
  const login = (phone, password) => call('POST', '/auth/login', { body: { phone, password } });
  const known = await signUp();
  control((await login(known.phone, PASSWORD)).status === 200, 'a customer cannot sign in');
  const wrong = await login(known.phone, 'wrong-password');
  control(wrong.status === 401, `a wrong password answered ${wrong.status}`);
  control((await login(known.phone, MATCHING)).status === 200 && compared === 1, 'the chosen password does not count as matching');

  const people = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  for (const phone of ['+77059999999', '+77770000000', '8 (700) 000-00-00']) {
    const before = compared;
    const { status, body } = await login(phone, MATCHING);
    control(compared === before + 1, 'no stored hash was compared for an unknown number');
    if (status === 200 || body.accessToken) {
      return { defect: true, seen: `the password matching the built-in hash signed in as ${JSON.stringify(body.user)} with the unknown number ${phone}` };
    }
    control(status === 401 && JSON.stringify(body) === JSON.stringify(wrong.body), `an unknown number answered ${status} ${JSON.stringify(body)}`);
  }
  control(db.prepare('SELECT COUNT(*) AS n FROM users').get().n === people, 'an account appeared');
  return { defect: false, seen: 'even when the password matches the built-in hash, three unknown numbers get the same 401 as a wrong password' };
});
