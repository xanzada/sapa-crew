// F-097: on a kept connection a slow client that reads only after it has sent everything must get the 413.
//
// Yardstick: the same client, just as long on its way, gets its answer if the body is within the limit. So the service
// does wait for such clients, and a refused one can expect the same. The clients never stop sending: nothing is
// said here about clients that fall silent. Whether the connection is usable after the 413 is not asked either.
import { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { answersIn, broken, guard, isRefusal, startService } from './helper-r8.mjs';

const KB = 1024;
const LIMIT = 64 * KB;
const WRITE_MS = 200;
const ANSWER_MS = 8000;

guard(import.meta.url, { attemptMs: 56_000, totalMs: 58_000 });
const port = await startService();

/** Sends `bytes` evenly over `seconds` by the clock, so that a busy machine does not change the time, then reads. */
async function sendThenRead({ bytes, seconds, chunked }) {
  const socket = new Socket({ allowHalfOpen: true });
  socket.pause(); // paused before it connects, it reads nothing from the system
  let received = '';
  let ended = null;
  const started = performance.now();
  const passed = () => (performance.now() - started) / 1000;
  const over = new Promise((resolve) => {
    const end = (why) => { ended ??= `${why} after ${passed().toFixed(1)} s`; resolve(); };
    socket.on('error', (err) => end(`connection lost (${err.code})`)).on('end', () => end('connection closed')).on('close', () => end('connection closed'));
    socket.setEncoding('latin1');
    socket.connect(port, '127.0.0.1');
    socket.write(`POST /auth/login HTTP/1.1\r\nHost: tamaq\r\n${chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${bytes}`}\r\n\r\n`);
  });
  for (let sent = 0; sent < bytes && !ended;) {
    const due = Math.min(bytes, Math.floor((bytes * passed()) / seconds)) - sent;
    if (due > 0) {
      const data = 'x'.repeat(due);
      socket.write(chunked ? `${due.toString(16)}\r\n${data}\r\n` : data);
      sent += due;
    }
    if (sent < bytes) await Promise.race([sleep(WRITE_MS), over]);
  }
  if (!ended && chunked) socket.write('0\r\n\r\n');
  const answered = new Promise((resolve) => {
    socket.on('data', (text) => {
      received += text;
      if (answersIn(received).length > 0) resolve();
    });
  });
  if (!ended) socket.resume();
  await Promise.race([answered, over, sleep(ANSWER_MS)]);
  socket.destroy();
  return { answer: answersIn(received)[0], ended };
}

const SLOW = [
  { name: '100 KB at 3 KB/s', bytes: 100 * KB, seconds: 33 },
  { name: '1.8 MB at 50 KB/s', bytes: 1800 * KB, seconds: 36 },
];
const FRAMINGS = [{ framing: 'declared length', chunked: false }, { framing: 'chunked', chunked: true }];
const show = ({ answer, ended }) => (answer ? String(answer.status) : ended ?? `no answer ${ANSWER_MS / 1000} s after the end of the body`);

// Control: sent quickly, the same bodies are refused with 413.
await Promise.all(SLOW.flatMap((pace) => FRAMINGS.map(async ({ framing, chunked }) => {
  const result = await sendThenRead({ ...pace, seconds: 0.5, chunked });
  if (!isRefusal(result.answer, 413)) broken(`control "${pace.bytes} bytes sent quickly", ${framing}: ${show(result)} instead of 413`);
})));

const runs = SLOW.flatMap((pace) => FRAMINGS.map(async ({ framing, chunked }) => {
  const [test, control] = await Promise.all([
    sendThenRead({ ...pace, chunked }),
    sendThenRead({ bytes: LIMIT, seconds: pace.seconds, chunked }), // just as long on its way, but within the limit
  ]);
  if (!isRefusal(control.answer, 400)) broken(`control "64 KB in ${pace.seconds} s", ${framing}: ${show(control)} instead of 400`);
  return { name: `${pace.name}, ${framing}`, good: isRefusal(test.answer, 413), text: show(test) };
}));
const results = await Promise.all(runs);
const lost = results.filter(({ good }) => !good);
if (lost.length > 0) {
  console.log(`DEFECT: ${lost.length} of ${results.length} slow clients on a kept connection did not get the 413 (${lost.map(({ name, text }) => `${name}: ${text}`).join('; ')}); `
    + 'with 64 KB in the same time all of them got their answer');
  process.exit(10);
}
console.log(`CLEAN: all ${results.length} slow clients on a kept connection got the 413 with the error object after sending everything (${results.map(({ name }) => name).join('; ')})`);
process.exit(0);
