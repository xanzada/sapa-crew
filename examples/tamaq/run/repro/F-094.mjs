// F-094: a client that asks for the connection to be closed must be able to read the 413.
//
// Two clients (one reads while it sends, one reads only after it has sent everything), each with a declared length
// and chunked, send a finite body over 64 KB in small writes. An answer counts as received when the whole 413 with
// the error object has arrived. How the service achieves that is left open: it may read the rest and then answer,
// or answer and close later, with or without closing its own direction first.
// Left out: a client that never stops sending and reads only afterwards. It never comes to reading, so no service
// can serve it. Slow senders are left out too: a service may stop waiting for them. An exchange that this machine
// has made slow (SLOW_MS) is therefore repeated and not counted as a loss.
import { spawn, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { createServer, Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const KB = 1024;
const LIMIT = 64 * KB;
const ROUNDS = 25;
const MIN_ROUNDS = 8; // enough for a verdict if the machine is too busy for all rounds
const TIME_MS = 12_000;
const SLOW_MS = 400;
const PAUSE_MS = 100;
const ANSWER_MS = 3000;
const CLOSE_MS = 8000;

const CLIENTS = [];
for (const reads of ['while sending', 'after sending']) {
  for (const framing of ['declared length', 'chunked']) CLIENTS.push({ reads, framing, name: `reads ${reads}, ${framing}` });
}
// `pauseAt`: there the client is held up for PAUSE_MS, as by a real network, and the service answers meanwhile. It also
// tells a service that waits for its client from one that only closes a few milliseconds later.
const BODIES = [
  { bytes: LIMIT + 1, piece: KB },
  { bytes: 96 * KB, piece: 8 * KB, pauseAt: 72 * KB },
  { bytes: 256 * KB, piece: 8 * KB },
];

// Node itself sometimes dies on Windows (0xC0000409, without a message), whatever the service does. The measurement
// therefore runs in a second process and is repeated after such a crash, and only then: a verdict is never repeated.
const VERDICTS = [0, 10, 2];
const CRASHED = 3;
if (!process.env.F094_DEADLINE) {
  const deadline = Date.now() + 28_500;
  for (let attempt = 1; attempt <= 6 && Date.now() < deadline - 5000; attempt += 1) {
    const { status, stdout } = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, F094_DEADLINE: String(deadline) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: deadline - Date.now(),
    });
    if (VERDICTS.includes(status)) {
      process.stdout.write(stdout);
      process.exit(status);
    }
    console.error(`attempt ${attempt} ended without a verdict (${status}) ${stdout.trim()}`);
  }
  console.log('BROKEN: no attempt came to a verdict');
  process.exit(2);
}

let child;
process.on('exit', () => child?.kill());
const broken = (why, code = 2) => { console.log(`BROKEN: ${why?.stack ?? why}`); process.exit(code); };
process.on('uncaughtException', (err) => broken(err));
process.on('unhandledRejection', (err) => broken(err));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => broken(signal));
setTimeout(() => broken('no verdict in time'), process.env.F094_DEADLINE - Date.now() - 300).unref();

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const health = (port) => new Promise((resolve, reject) => {
  request({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => {
    res.resume().on('end', () => resolve(res.statusCode));
  }).on('error', reject).end();
});

async function startService() {
  if (!process.env.SAPA_APP) broken('SAPA_APP is not set');
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DB_PATH: ':memory:' };
  for (const name of ['ADMIN_PHONE', 'ADMIN_PASSWORD', 'DEMO', 'CLIENT_ADDRESS_HEADER', 'F094_DEADLINE']) delete env[name];
  child = spawn(process.execPath, [join('src', 'server.js')], { cwd: process.env.SAPA_APP, env, stdio: ['ignore', 'ignore', 'inherit'] });
  // A service that is gone must not look like a lost answer.
  child.on('exit', (code) => broken(`the service has ended by itself (${code})`, CRASHED));
  for (let i = 0; i < 160; i += 1) {
    if (await health(port).catch(() => 0) === 200) return port;
    await sleep(50);
  }
  return broken('the service did not get ready');
}

/** The answer once it is complete, otherwise null. */
function parse(received) {
  const end = received.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const head = received.slice(0, end);
  const body = received.slice(end + 4);
  const length = /^content-length: *(\d+) *$/im.exec(head);
  const chunked = /^transfer-encoding: *chunked *$/im.test(head);
  if (length ? body.length < Number(length[1]) : chunked && !body.endsWith('0\r\n\r\n')) return null;
  let error;
  try {
    ({ error } = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)));
  } catch { /* not the error object */ }
  return {
    status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]),
    errorObject: typeof error?.code === 'string' && typeof error?.message === 'string',
  };
}

/** One request on its own connection. `untilClose` also waits for the service to close the connection. */
function exchange(port, { reads, framing }, { bytes, piece, pauseAt = Infinity }, { close = true, untilClose = false } = {}) {
  return new Promise((resolve) => {
    // Half-open: the service may close its direction first, that must not stop this client.
    const socket = new Socket({ allowHalfOpen: true });
    const started = performance.now();
    let received = '';
    let answer = null;
    let problem = '';
    let sentMs = null;
    let timer;
    let over = false;

    const finish = (why) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      socket.destroy();
      const totalMs = performance.now() - started;
      // Without an answer only the time that this client needed for sending can excuse the service.
      const slow = (why === 'timeout' ? sentMs ?? totalMs : totalMs) > SLOW_MS;
      resolve({ answer, slow, closed: why === 'closed', problem: problem || (why === 'timeout' ? 'no answer' : 'closed without an answer') });
    };
    const read = () => socket.on('data', (text) => {
      received += text;
      answer ??= parse(received);
      if (answer && !untilClose) finish('answered');
    });

    socket.setEncoding('latin1');
    socket.on('error', (err) => { problem ||= `${err.syscall} ${err.code}`; });
    socket.on('close', () => finish('closed'));
    socket.on('end', () => finish('closed'));
    timer = setTimeout(() => finish('timeout'), untilClose ? CLOSE_MS : ANSWER_MS);

    const write = (text) => new Promise((done) => { socket.write(text, done); });
    const going = () => !over && !socket.destroyed;
    // Paused before it connects, the socket does not read anything from the system.
    if (reads === 'while sending') read(); else socket.pause();

    socket.connect(port, '127.0.0.1', async () => {
      const chunked = framing === 'chunked';
      await write(`POST /auth/login HTTP/1.1\r\nHost: tamaq\r\n${close ? 'Connection: close\r\n' : ''}`
        + `${chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${bytes}`}\r\n\r\n`);
      let paused = false;
      for (let sent = 0; sent < bytes && going();) {
        const size = Math.min(piece, bytes - sent);
        const data = 'x'.repeat(size);
        await write(chunked ? `${size.toString(16)}\r\n${data}\r\n` : data);
        sent += size;
        if (!paused && sent >= pauseAt && going()) {
          paused = true;
          await Promise.all([sleep(PAUSE_MS), health(port)]);
        }
      }
      if (chunked && going()) await write('0\r\n\r\n');
      sentMs = performance.now() - started;
      if (reads === 'after sending' && going()) { read(); socket.resume(); }
    });
  });
}

const port = await startService();
const show = ({ answer, problem }) => (answer ? `${answer.status}${answer.errorObject ? '' : ' without the error object'}` : problem);

// Controls: the same clients lose nothing when the body is within the limit, or when the connection stays open.
async function control(name, client, body, options, status) {
  for (let attempt = 1; ; attempt += 1) {
    const result = await exchange(port, client, body, options);
    if (result.answer?.status === status && result.answer.errorObject) return;
    if (!result.slow || attempt === 5) broken(`control "${name}", ${client.name}: ${show(result)} instead of ${status}`);
  }
}
for (const client of CLIENTS) {
  for (let i = 0; i < 2; i += 1) {
    await control('64 KB with Connection: close', client, { bytes: LIMIT, piece: KB }, { close: true }, 400);
    for (const body of BODIES) await control('over 64 KB, connection kept', client, body, { close: false }, 413);
  }
}

const start = performance.now();
// The second condition is for a repetition that starts late: it measures less, but still comes to a verdict.
const timeLeft = () => performance.now() - start < TIME_MS && Date.now() < process.env.F094_DEADLINE - 2000;
// The client has asked for the connection to be closed, so that has to happen as well, at some time.
const endings = Promise.all(CLIENTS.map((client) => exchange(port, client, BODIES[0], { untilClose: true })));

const tally = new Map(CLIENTS.map((client) => [client, { lost: 0, counted: 0, why: new Map() }]));
const enough = new Map(CLIENTS.flatMap((client) => BODIES.map((body) => [`${client.name} ${body.bytes}`, 0])));
let repeated = 0;
let losses = 0;
async function measure(client, body) {
  const result = await exchange(port, client, body);
  if (!result.answer && result.slow) {
    repeated += 1; // this machine was slow; the next round tries again
    return;
  }
  const sum = tally.get(client);
  sum.counted += 1;
  const key = `${client.name} ${body.bytes}`;
  enough.set(key, enough.get(key) + 1);
  if (result.answer?.status === 413 && result.answer.errorObject) return;
  losses += 1;
  sum.lost += 1;
  sum.why.set(show(result), (sum.why.get(show(result)) ?? 0) + 1);
}
for (let round = 0; round < ROUNDS && timeLeft(); round += 1) {
  if (round >= MIN_ROUNDS && losses > 0) break; // the verdict will not change any more
  for (const body of BODIES) {
    if (body.pauseAt) await Promise.all(CLIENTS.map((client) => measure(client, body)));
    else for (const client of CLIENTS) if (timeLeft()) await measure(client, body);
  }
}
if (!await health(port).catch(() => 0)) broken('the service does not answer any more', CRASHED);

const bad = [...tally].filter(([, sum]) => sum.lost > 0);
if (bad.length > 0) {
  const lines = bad.map(([client, sum]) => `${client.name}: ${sum.lost} of ${sum.counted} `
    + `(${[...sum.why].map(([why, times]) => `${why} x${times}`).join(', ')})`);
  console.log(`DEFECT: with Connection: close the 413 for a body over 64 KB did not arrive; ${lines.join('; ')}`);
  process.exit(10);
}
const fewest = Math.min(...enough.values());
if (fewest < MIN_ROUNDS) broken(`the machine is too busy: only ${fewest} usable exchanges of one kind, ${repeated} slow ones`);
const stillOpen = (await endings).filter((result) => !result.closed).length;
if (stillOpen > 0) {
  console.log(`DEFECT: the 413 arrives, but ${stillOpen} of ${CLIENTS.length} connections stay open for ${CLOSE_MS / 1000} s after `
    + 'Connection: close; a client that reads up to the end of the connection does not get its answer');
  process.exit(10);
}
const total = [...tally.values()].reduce((sum, { counted }) => sum + counted, 0);
console.log(`CLEAN: with Connection: close all ${total} bodies over 64 KB were answered with a complete 413 and the error object, `
  + `whether the client reads while sending or afterwards, with a declared length and chunked (${repeated} slow exchanges not counted)`);
process.exit(0);
