// F-079: REQ-02 allows 5 failed attempts for one number within 15 minutes. A successful sign-in in
// between wipes the count, so more failed attempts are answered with 401 instead of 429.
import { check, launch, need, prove } from './helper-r5.mjs';

const WRONG = 'wrong-password';
const LIMIT = 5;

await prove(async () => {
  const service = await launch({ slowPasswords: true });

  // Control: without a success in between the limit works and ends after 15 minutes.
  const plain = await service.signUp();
  for (let i = 0; i < LIMIT; i += 1) need(await service.signIn(plain.phone, WRONG), 401, 'control: wrong password');
  need(await service.signIn(plain.phone, WRONG), 429, 'control: sixth wrong password');
  await service.advance(15 * 60 + 1);
  need(await service.signIn(plain.phone), 200, 'control: right password after 15 minutes');

  /** Sends wrong passwords one by one and returns the answers. */
  const guess = async (phone, count) => {
    const answers = [];
    for (let i = 0; i < count; i += 1) answers.push((await service.signIn(phone, WRONG)).status);
    return answers;
  };
  const checked = (answers) => answers.filter((status) => status === 401).length;

  // One after another: four wrong, one right, three times.
  const mixed = await service.signUp();
  const inTurn = [];
  for (let round = 0; round < 3; round += 1) {
    inTurn.push(...await guess(mixed.phone, 4));
    const right = await service.signIn(mixed.phone);
    if (round === 0) need(right, 200, 'right password after four failures');
  }

  // Together: four wrong and one right at once, then five more wrong ones.
  const parallel = await service.signUp();
  const [right, ...wrong] = await Promise.all([
    service.signIn(parallel.phone), ...Array.from({ length: 4 }, () => service.signIn(parallel.phone, WRONG)),
  ]);
  need(right, 200, 'right password together with four wrong ones');
  const together = [...wrong.map((a) => a.status), ...await guess(parallel.phone, 5)];

  for (const answers of [inTurn, together]) {
    check(answers.every((status) => status === 401 || status === 429), `wrong passwords gave ${answers}`);
    check(checked(answers) >= LIMIT, `only ${checked(answers)} wrong passwords were checked before the pause`);
  }
  const defect = checked(inTurn) > LIMIT || checked(together) > LIMIT;
  return {
    defect,
    text: `failed attempts answered with 401 within 15 minutes, limit ${LIMIT}: ${checked(inTurn)} of ${inTurn.length} with right sign-ins `
      + `in between, ${checked(together)} of ${together.length} with a right sign-in at the same time`,
  };
});
