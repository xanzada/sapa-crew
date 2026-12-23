// REQ-22: a message is identified by the id in its (signed) body and takes effect exactly once.
// The message is a genuine one: a loopback listener stands between the built-in provider and the service.
import { createServer } from 'node:http';
import { control, prove, startService, until } from './helper-r3.mjs';

await prove(async (onEnd) => {
  const captured = [];
  const listener = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured.push({ body: Buffer.concat(chunks).toString('utf8'), signature: req.headers['x-tamaq-signature'], eventId: req.headers['x-event-id'] });
    res.end('{}');
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  onEnd(() => new Promise((resolve) => { listener.close(resolve); listener.closeAllConnections(); }));

  const { call, signUp, stop } = await startService({ webhookUrl: `http://127.0.0.1:${listener.address().port}/` });
  onEnd(stop);
  const { token } = await signUp();
  const balance = async () => (await call('GET', '/wallet', { token })).body.balance;
  const post = async (message, headers) => {
    const { status } = await call('POST', '/webhooks/payments', {
      body: message.body, headers: { 'x-tamaq-signature': message.signature, ...headers },
    });
    return status;
  };
  async function topUp() {
    const before = captured.length;
    const { status } = await call('POST', '/wallet/topups', { token, body: { amount: 1000, cardToken: 'tok_ok' } });
    control(status === 202, `the top-up answered ${status}`);
    await until(() => captured.length > before, 'the provider message');
    return captured.at(-1);
  }

  const first = await topUp();
  control(JSON.parse(first.body).id === first.eventId, 'the provider header is not a copy of the body id');
  control(await balance() === 0, 'money arrived before the message');
  control(await post({ ...first, signature: first.signature.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, { 'x-event-id': 'forged' }) === 401, 'a wrong signature is accepted');
  control(await post(first, { 'x-event-id': first.eventId }) === 200 && await balance() === 100000, 'the message does not credit the wallet');
  control(await post(first, { 'x-event-id': first.eventId }) === 200 && await balance() === 100000, 'an exact repeat is not ignored');

  // The same signed bytes, only the unsigned header differs or is absent.
  const history = [100000];
  for (const headers of [{ 'x-event-id': 'other-1' }, { 'x-event-id': 'other-2' }, {}]) {
    const status = await post(first, headers);
    control(status === 200, `a repeat answered ${status}`);
    history.push(await balance());
  }
  const seen = `one signed 1000-tenge top-up message, repeated with X-Event-Id "other-1", "other-2" and without the header: balance ${history.join(' -> ')} tiyn`;
  if (history.at(-1) > 100000) return { defect: true, seen };
  control(history.every((value) => value === 100000), `the balance moved: ${seen}`);

  // Correct behaviour also means that a different message counts, whatever its header says.
  const second = await topUp();
  control(await post(second, { 'x-event-id': first.eventId }) === 200, 'a second message is refused');
  if (await balance() !== 200000) return { defect: true, seen: 'a different signed message is ignored because its X-Event-Id header repeats an earlier one' };
  return { defect: false, seen: `${seen}; a second message is credited once` };
});
