// F-096: a refused request whose body does not come must not take away the late answer to the request before it.
//
// On one connection: a top-up that the card provider answers late, and directly behind it a request that is refused
// with 413 and stays incomplete. Expected are both answers in this order. What happens to the connection after the
// 413 is left to the service; nobody has to keep a client that sends nothing.
// The slow provider comes in through createApp({ provider }), the replacement that the service offers for this.
import { createHmac, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { answersIn, broken, call, guard, isRefusal, startService, verdict } from './helper-r8.mjs';

const DELAYS = [7, 12]; // seconds; the service itself waits 15 s for the provider
const GRACE_MS = 8000; // after the same top-up has been answered on a connection of its own
const SECRET = 'webhook-secret-of-the-proof';
const BODY = 100_000;

if (process.env.R8_ROLE === 'service') {
  const load = (file) => import(pathToFileURL(join(process.env.SAPA_APP, 'src', file)).href);
  const [{ createApp }, { loadConfig }] = [await load('app.js'), await load('config.js')];
  const config = loadConfig();
  let port;
  const provider = {
    /** Takes the money, answers after the time in the card token, then reports the result (REQ-21). */
    async charge({ paymentId, amount, cardToken }) {
      const chargeId = `ch_${randomUUID()}`;
      await sleep(Number(/^tok_wait_(\d+)$/.exec(cardToken)[1]) * 1000);
      setTimeout(async () => {
        const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { paymentId, chargeId, amount } });
        const time = Math.floor(Date.now() / 1000);
        const signature = createHmac('sha256', SECRET).update(`${time}.${body}`).digest('hex');
        await fetch(`http://127.0.0.1:${port}/webhooks/payments`, {
          method: 'POST', body, headers: { 'content-type': 'application/json', 'x-tamaq-signature': `t=${time},v1=${signature}` },
        });
      }, 20);
      return chargeId;
    },
    async refund() { throw new Error('not used'); },
  };
  ({ port } = await createApp({ ...config, webhookSecret: SECRET, provider }).start(config.port));
  console.log(`http://127.0.0.1:${port}`);
} else {
  guard({ limitMs: 29_000 });
  await measure();
}

async function measure() {
  const port = await startService(fileURLToPath(import.meta.url), { R8_ROLE: 'service' });
  const account = { phone: '+77021112233', name: 'Aruzhan', password: 'correct-horse' };
  const { status, body: session } = await call(port, 'POST', '/auth/register', { body: account });
  if (status !== 201) broken(`registration was answered with ${status}`);
  const token = session.accessToken;

  const head = (...lines) => `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\n${lines.map((line) => `${line}\r\n`).join('')}\r\n`;
  const length = `Content-Length: ${BODY}`;
  const filler = 'x'.repeat(BODY);
  const COMPLETE = { name: 'complete body', second: head(length) + filler };
  const INCOMPLETE = [
    { name: 'no body', second: head(length) },
    { name: 'no body, Expect: 100-continue', second: head(length, 'Expect: 100-continue') },
    { name: 'no body, Connection: close', second: head(length, 'Connection: close') },
    { name: 'chunked, stops after 80 KB', second: `${head('Transfer-Encoding: chunked')}14000\r\n${'x'.repeat(0x14000)}\r\n` },
  ];

  /** Sends the top-up and `second` in one go and collects what comes back. */
  function pipeline({ name, second }, seconds) {
    const wanted = second ? 2 : 1;
    const state = { name, seconds, answers: [], ended: null };
    const started = performance.now();
    const topUp = JSON.stringify({ amount: 100, cardToken: `tok_wait_${seconds}` });
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    let received = '';
    state.done = new Promise((resolve) => {
      const end = (why) => {
        state.ended ??= `${why} after ${((performance.now() - started) / 1000).toFixed(1)} s`;
        resolve();
      };
      socket.setEncoding('latin1').on('data', (text) => {
        received += text;
        state.answers = answersIn(received);
        if (state.answers.length >= wanted) { resolve(); socket.destroy(); }
      });
      socket.on('error', (err) => end(`connection lost (${err.code})`)).on('end', () => end('connection closed')).on('close', () => end('connection closed'));
    });
    socket.write(`POST /wallet/topups HTTP/1.1\r\nHost: tamaq\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\n`
      + `Content-Length: ${topUp.length}\r\n\r\n${topUp}${second}`);
    return state;
  }

  const topUpAnswered = ({ answers }) => answers[0]?.status === 202 && answers[0].body?.amount === 10_000;
  const tests = [];
  const controls = [];
  for (const seconds of DELAYS) {
    controls.push(pipeline({ name: 'top-up alone', second: '' }, seconds), pipeline(COMPLETE, seconds));
    tests.push(...INCOMPLETE.map((kind) => pipeline(kind, seconds)));
  }

  // Controls: the late answer arrives if nothing follows, and both arrive if the second request is complete.
  await Promise.all(controls.map(({ done }) => done));
  for (const control of controls) {
    const good = topUpAnswered(control) && (control.name === 'top-up alone' || isRefusal(control.answers[1], 413));
    if (!good) broken(`control "${control.name}", ${control.seconds} s: ${control.answers.map((a) => a.status)} ${control.ended ?? ''}`);
  }
  await Promise.race([Promise.all(tests.map(({ done }) => done)), sleep(GRACE_MS)]);

  const lost = tests.filter((test) => !topUpAnswered(test));
  const noRefusal = tests.filter((test) => topUpAnswered(test) && !isRefusal(test.answers[1], 413));
  if (lost.length + noRefusal.length === 0) {
    await verdict(0, `CLEAN: all ${tests.length} connections got the 202 for the top-up (provider answers after ${DELAYS.join(' and ')} s) and then the `
      + `413 for the incomplete request (${INCOMPLETE.map(({ name }) => name).join('; ')})`);
  }
  await sleep(500); // for the last messages of the provider
  const { body: wallet } = await call(port, 'GET', '/wallet', { token });
  const list = (some) => some.map((test) => `${test.name}, provider ${test.seconds} s: ${test.answers.map((a) => a.status).join(', ') || 'nothing'}, ${test.ended ?? 'connection still open'}`).join('; ');
  const parts = [];
  if (lost.length > 0) {
    parts.push(`${lost.length} of ${tests.length} top-ups were not answered, although ${wallet.balance / 10_000} of ${tests.length + controls.length} were charged and credited (${list(lost)})`);
  }
  if (noRefusal.length > 0) parts.push(`${noRefusal.length} of ${tests.length} incomplete requests got no 413 (${list(noRefusal)})`);
  await verdict(10, `DEFECT: ${parts.join('; ')}`);
}
