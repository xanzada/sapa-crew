// F-075: sign-ins with the right password that run at the same time are refused with 429 although
// there have been fewer than 5 failed attempts (REQ-02). Password checks take long enough
// here for the requests to overlap; with the shipped cost, ten times higher, they overlap even more.
import { check, launch, need, prove } from './helper-r5.mjs';

const ROUNDS = 3;
const WRONG = 'wrong-password';
const tally = (answers) => answers.map((a) => a.status).sort().join(' ');
const all = (count, work) => Promise.all(Array.from({ length: count }, work));

await prove(async () => {
  const service = await launch({ slowPasswords: true });

  // Control: one sign-in works, and the limit holds for 20 wrong passwords at once.
  const guarded = await service.signUp();
  need(await service.signIn(guarded.phone), 200, 'control: single sign-in');
  const guesses = await all(20, () => service.signIn(guarded.phone, WRONG));
  const guessed = guesses.filter((a) => a.status === 401).length;
  check(guesses.every((a) => a.status === 401 || a.status === 429), `20 wrong passwords at once gave ${tally(guesses)}`);
  if (guessed > 5) return { defect: true, text: `the limit itself does not hold: ${guessed} of 20 wrong passwords at once were checked` };
  need(await service.signIn(guarded.phone), 429, 'control: the right password after 5 failures');

  const noFailures = [];
  const fourFailures = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const fresh = await service.signUp();
    noFailures.push(await all(6, () => service.signIn(fresh.phone)));

    const forgetful = await service.signUp();
    for (let i = 0; i < 4; i += 1) need(await service.signIn(forgetful.phone, WRONG), 401, 'wrong password');
    fourFailures.push(await all(2, () => service.signIn(forgetful.phone)));
  }
  const answers = [...noFailures, ...fourFailures].flat();
  check(answers.every((a) => a.status === 200 || a.status === 429), `right sign-ins gave ${tally(answers)}`);
  const refused = answers.some((a) => a.status === 429);
  const seen = `six right sign-ins at once, no failure before: ${noFailures.map(tally).join(' | ')}; `
    + `two right ones at once after four failures: ${fourFailures.map(tally).join(' | ')}`;
  return { defect: refused, text: `${seen}; 20 wrong ones at once: ${guessed} checked` };
});
