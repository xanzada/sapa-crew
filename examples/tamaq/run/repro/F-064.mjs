// Claim: whoever reads refresh_tokens can recover usable tokens by offline guessing.
import { createHash } from 'node:crypto';
import { control, prove, startService } from './helper-r3.mjs';

const SAMPLES = 400;

await prove(async (onEnd) => {
  const { call, signUp, db, stop } = await startService();
  onEnd(stop);
  const refresh = (refreshToken) => call('POST', '/auth/refresh', { body: { refreshToken } });

  // Control: a genuine token works, and only once.
  const { refreshToken: initial } = await signUp();
  const tokens = [initial];
  for (let i = 0; i < SAMPLES; i += 1) {
    const { status, body } = await refresh(tokens.at(-1));
    control(status === 200, `a genuine refresh token answered ${status}`);
    tokens.push(body.refreshToken);
  }
  control((await refresh(initial)).status === 401, 'a used token works again');

  // The thief: has the table, not the tokens.
  const stolen = db.prepare('SELECT token_hash FROM refresh_tokens').all().map((row) => row.token_hash);
  control(stolen.length === 1, `the table has ${stolen.length} rows, expected the one live token`);
  const asIs = await refresh(stolen[0]);
  if (asIs.status === 200) return { defect: true, seen: 'a value read from the table works as a refresh token' };
  control(asIs.status === 401, `a stored value answered ${asIs.status}`);

  const sha256 = (text) => createHash('sha256').update(text).digest('hex');
  function guess() {
    for (let n = 0; n < 100_000; n += 1) if (stolen.includes(sha256(String(n)))) return String(n);
    for (const bytes of [1, 2]) {
      const raw = Buffer.alloc(bytes);
      for (let n = 0; n < 256 ** bytes; n += 1) {
        raw.writeUIntBE(n, 0, bytes);
        for (const encoding of ['base64url', 'hex']) if (stolen.includes(sha256(raw.toString(encoding)))) return raw.toString(encoding);
      }
    }
    return null;
  }
  const found = guess();
  if (found !== null) {
    control((await refresh(found)).status === 200, 'the guessed token does not work');
    return { defect: true, seen: `offline guessing recovered a working token (${found.length} characters) from its stored hash` };
  }

  // Why more guessing does not help: every token carries 256 bits that all vary evenly.
  const raw = tokens.map((token) => Buffer.from(token, 'base64url'));
  control(raw.every((bytes) => bytes.length === 32), 'a token is not 32 bytes long');
  control(new Set(tokens).size === tokens.length, 'a token repeated');
  for (let bit = 0; bit < 256; bit += 1) {
    const share = raw.filter((bytes) => (bytes[bit >> 3] >> (bit & 7)) & 1).length / raw.length;
    control(share > 0.35 && share < 0.65, `bit ${bit} is set in ${(share * 100).toFixed(0)}% of tokens`);
  }
  return { defect: false, seen: `genuine tokens work, the stored hash does not work as a token, and ${tokens.length} tokens are distinct 32-byte values with all 256 bits varying evenly, so there is no guessable set to hash` };
});
