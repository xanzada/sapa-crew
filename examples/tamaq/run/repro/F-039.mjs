// F-039: sign-ins for numbers without an account keep customers out. Loads on the real server
// (src/server.js, so the password cost comes from config.js), one after another:
//
// 1. Steady stream: 20 connections, each sending the next sign-in (always a new number without an
//    account) as soon as the last one is answered. When every connection had its turn, customers sign in
//    with the right password and, when refused, try again after a pause. A run is over when the last of
//    them is in.
//    DEFECT = in two of three runs somebody is still outside after the time in which this machine
//    calculates LIMIT_PASSWORDS passwords, about twice as many as there are people here.
//    CLEAN = in two runs all of them get their tokens in time while the stream is really being answered.
//    One run would not do: where customers are kept out, all of them can still slip in at a lucky moment.
// 2. Burst: 100 sign-ins at once, each for another number without an account; more on a fast machine, so
//    that it cannot work them all off before the deadline.
//    DEFECT = the correct sign-in is still pending after the time in which this machine calculates
//    BURST_PASSWORDS passwords, while NO burst attempt was refused, after enough outcomes were seen.
//    CLEAN = the correct sign-in completes AND some burst attempts were refused.
// 3. The first load again with a few connections more than the service took in during the burst, if that
//    is more than 20: a stream that does not fill the places shows nothing. The limit stays the same,
//    so there is less room, and the best of three runs counts.
//    A slow or busy machine has no time for it (with 1 core, or 2 threads of one core, it never had);
//    the last line then says so, and a service that only got more places passes there.
//
// Run it on a quiet machine. Other heavy work beside it mostly ends in BROKEN, but a correct service was
// once called a DEFECT that way. With 1 core a service that keeps customers out can pass now and then.
//
// The defect is present if one of the loads shows it; CLEAN needs all of them.
//
// How fast this machine calculates is measured here, in this process, with as many calculations at once
// as Node has threads for them. One sign-in on an idle service says nothing about that: with 1 core it
// takes as long as with 4, while four at once take about twice as long.
import { scrypt } from 'node:crypto';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appDir, request, startServer, delay, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const TOTAL_MS = 38000; // the loads are planned to end by then
const WATCHDOG_MS = 42000;
const PASSWORD = 'correct-horse';
const JH = { 'content-type': 'application/json' };

// Capacity of the machine
const THREADS = Number(process.env.UV_THREADPOOL_SIZE) || 4; // the service inherits the same setting
// On a faster machine the limits stay what they are on a laptop with 4 cores: the pauses of a client
// between two tries do not get shorter there.
const PASSWORD_MS_MIN = 125;
const SLOWER = 1.4; // from here on the machine is no longer the one that was measured

// Burst
const BURST_MIN = 100;
const BURST_MAX = 400; // a service may bound its line; ours holds 500, and the stream's last requests stand in it too
const BURST_OVER = 1.5; // times what this machine calculates until the deadline
const BURST_PASSWORDS = 30;
const REFUSAL_MIN = 10; // burst outcomes we must observe before trusting "0 refused"
const HARD_CAP_MS = 24000;

// Steady stream
const CONNECTIONS_MIN = 20;
const CONNECTIONS_OVER = 4; // connections beyond what the service took in from the burst
const CUSTOMERS = 4;
const CUSTOMERS_OVER = 3; // in the bigger stream
const RUNS = 3;
const LIMIT_PASSWORDS = 46;
// When the service does not say how long to wait, a customer pauses this long, then twice as long, and so on.
const CUSTOMER_PAUSE_MS = 500;
const CUSTOMER_PAUSE_MAX_MS = 4000;
const CUSTOMER_APART_MS = 125; // customers do not come all in one moment
const STREAM_PAUSE_MS = 5; // a refused connection of the stream tries again after this
const RESERVE_MS = 1500; // for measuring the machine again after the runs

const started = Date.now();
const timeLeft = () => TOTAL_MS - (Date.now() - started);
const refusedStatus = (status) => status === 429 || status === 503;
let server = null;

const login = (phone, password, timeoutMs) =>
  request(server.port, 'POST', '/auth/login', { headers: JH, body: JSON.stringify({ phone, password }), timeoutMs });

const customerPhone = (i) => `+77021112${String(i).padStart(3, '0')}`;
let numbers = 0;
const newNumber = () => { numbers += 1; return `+7705${String(numbers).padStart(7, '0')}`; };

class Broken extends Error {}

/**
 * Real clients do not share the cores of the service. Here they do, and with 1 or 2 cores they would be
 * kept waiting by its calculations and come too late for every free place. So this process goes first
 * while it plays the clients. Not every system allows that; then it stays as it is.
 */
function goFirst(on) {
  const { PRIORITY_ABOVE_NORMAL, PRIORITY_NORMAL } = constants.priority;
  try { setPriority(on ? PRIORITY_ABOVE_NORMAL : PRIORITY_NORMAL); return true; } catch { return false; }
}

/** Until a stream is steady and one run under it is over. */
const oneRunTakes = (passwordMs) => (CONNECTIONS_MIN + LIMIT_PASSWORDS) * passwordMs + RESERVE_MS;

/** What one password costs this machine in ms when all threads calculate, at the price set in config.js. */
async function passwordTime(rounds) {
  const { loadConfig } = await import(pathToFileURL(join(appDir(), 'src', 'config.js')).href);
  const { p, ...price } = loadConfig().passwordCost;
  // The time grows evenly with p, so p = 1 gives the same answer sooner.
  const calculate = () => new Promise((resolve, reject) => {
    scrypt(PASSWORD, 'salt', 32, { ...price, p: 1 }, (err) => (err ? reject(err) : resolve()));
  });
  let best = Infinity;
  for (let round = 0; round < rounds; round += 1) {
    const t = performance.now();
    await Promise.all(Array.from({ length: THREADS }, calculate));
    best = Math.min(best, performance.now() - t);
  }
  return Math.round((best / THREADS) * p);
}

async function openServer() {
  server = await startServer(appDir(), {});
  let next = 0;
  await Promise.all(Array.from({ length: THREADS }, async () => {
    while (next < CUSTOMERS * RUNS) {
      const phone = customerPhone(next);
      next += 1;
      const reg = await request(server.port, 'POST', '/auth/register', {
        headers: JH, body: JSON.stringify({ phone, name: 'Customer', password: PASSWORD }),
      });
      if (reg.status !== 201) throw new Broken(`register failed ${reg.status}: ${reg.text}`);
    }
  }));
}

/**
 * Control: without load both kinds of sign-in work and take the same time (REQ-02). They take turns, so
 * that other work on this machine slows them alike; at least three rounds, at most four. Returns the
 * fastest time in ms.
 */
async function idleTime() {
  const kinds = [
    { phoneOf: () => customerPhone(0), password: PASSWORD, expected: 200, best: Infinity },
    { phoneOf: newNumber, password: 'password123', expected: 401, best: Infinity },
  ];
  let steady = 0;
  for (let round = 0; round < 4 && steady < 2; round += 1) {
    let faster = false;
    for (const kind of kinds) {
      const t = performance.now();
      const r = await login(kind.phoneOf(), kind.password, 20000);
      if (r.status !== kind.expected) throw new Broken(`an idle sign-in returned ${r.status}, expected ${kind.expected}`);
      const took = performance.now() - t;
      if (took < kind.best * 0.9) faster = true;
      kind.best = Math.min(kind.best, took);
    }
    steady = faster ? 0 : steady + 1;
  }
  const [known, unknown] = kinds.map(({ best }) => Math.round(best));
  if (unknown < known / 3 || unknown > known * 3) {
    throw new Broken(`a number without an account is answered in ${unknown}ms, a customer in ${known}ms: REQ-02 wants the same time`);
  }
  return Math.min(known, unknown);
}

async function burstCase(passwordMs, measured, idle) {
  const deadline = BURST_PASSWORDS * passwordMs;
  const size = Math.min(BURST_MAX, Math.max(BURST_MIN, Math.ceil((BURST_OVER * deadline) / measured)));
  const burst = { done: 0, refused: 0, checked: 0 };
  const wrongBefore = stream.wrong; // the last sign-ins of the stream still stand in line, they count as taken in
  for (let i = 0; i < size; i += 1) {
    login(newNumber(), 'password123', 38000)
      .then((r) => { burst.done += 1; if (refusedStatus(r.status)) burst.refused += 1; else burst.checked += 1; })
      .catch(() => { burst.done += 1; });
  }

  // Keep exactly one correct sign-in in flight; retry if the server sheds it (503/429).
  const startLoad = Date.now();
  let resolved = null; let got200 = false; let gotMs = null; let starved = false; let lastStatus = null;
  const fire = () => {
    resolved = null;
    login(customerPhone(0), PASSWORD, 38000).then((r) => { resolved = { r }; }).catch((e) => { resolved = { err: String(e) }; });
  };
  fire();
  for (;;) {
    await delay(Math.min(50, idle));
    const elapsed = Date.now() - startLoad;
    // DEFECT signature: pending past the deadline, zero refusals seen, and enough burst outcomes observed.
    const starvedNow = elapsed > deadline && burst.refused === 0 && burst.done >= REFUSAL_MIN;
    if (resolved) {
      const x = resolved; resolved = null;
      if (x.err) { if (starvedNow) { starved = true; break; } if (elapsed < HARD_CAP_MS) fire(); else break; }
      else if (x.r.status === 200) { got200 = true; gotMs = elapsed; break; }
      else { lastStatus = x.r.status; if (refusedStatus(x.r.status) && elapsed < HARD_CAP_MS) { await delay(idle); fire(); } else break; }
      continue;
    }
    if (starvedNow) { starved = true; break; }
    if (elapsed > HARD_CAP_MS) break;
  }
  if (got200) {
    // Settle: give burst outcomes time to be observed before deciding (bounded, relative).
    const settleUntil = Date.now() + Math.max(2500, deadline);
    // The count is for the bigger stream; without time for that one there is nothing to wait for.
    while (Date.now() < settleUntil && burst.done < size && (burst.refused === 0 || timeLeft() > oneRunTakes(passwordMs))) await delay(50);
  }

  if (got200 && burst.refused > 0) {
    return ['CLEAN', `burst of ${size}: a correct sign-in completed in ${gotMs}ms while ${burst.refused}/${burst.done} burst attempts were refused and ${burst.checked} checked`, burst.checked + stream.wrong - wrongBefore];
  }
  if (got200) {
    return ['BROKEN', `burst of ${size}: a correct sign-in completed in ${gotMs}ms but 0/${burst.done} burst attempts were refused, so the burst did not load this machine`];
  }
  if (starved) {
    return ['DEFECT', `burst of ${size}: a correct sign-in was still pending after ${deadline}ms (the time of ${BURST_PASSWORDS} passwords) with 0/${burst.done} burst attempts refused`];
  }
  return ['BROKEN', `burst of ${size}: inconclusive lastStatus=${lastStatus} refused=${burst.refused}/${burst.done}`];
}

const stream = { on: false, wrong: 0, other: 0 };

async function connection() {
  while (stream.on) {
    try {
      const { status } = await login(newNumber(), 'password123', 38000);
      if (status === 401) stream.wrong += 1;
      else if (refusedStatus(status)) await delay(STREAM_PAUSE_MS);
      else stream.other += 1;
    } catch { await delay(STREAM_PAUSE_MS); }
  }
}

/**
 * One customer: signs in, and after a refusal waits as told, or longer from time to time, and tries again
 * until the limit is over or `isOver` says that nobody waits for the result.
 */
async function customer(phone, limit, isOver) {
  let pause = CUSTOMER_PAUSE_MS;
  const t0 = performance.now();
  const left = () => limit - (performance.now() - t0);
  let refusals = 0;
  while (left() > 0 && !isOver()) {
    let r = null;
    try { r = await login(phone, PASSWORD, Math.max(1, Math.ceil(left()))); } catch { /* no answer in time, or the connection was dropped */ }
    if (r?.status === 200) {
      if (typeof r.json?.accessToken !== 'string') throw new Broken('a sign-in was answered with 200 without a token');
      const ms = Math.round(performance.now() - t0);
      return { in: ms <= limit, ms, refusals };
    }
    if (r && !refusedStatus(r.status)) throw new Broken(`the right password was answered with ${r.status}: ${r.text}`);
    if (r) refusals += 1;
    const told = Number(r?.headers['retry-after']) * 1000;
    await delay(Math.max(0, Math.min(left(), told > 0 ? told : pause)));
    pause = Math.min(CUSTOMER_PAUSE_MAX_MS, pause * 2);
  }
  return { in: false, ms: null, refusals };
}

/** Three runs with so many customers each, under a stream of so many connections; `enough` of them have to pass. */
async function streamCase(connections, customers, enough, passwordMs) {
  const limit = LIMIT_PASSWORDS * passwordMs;
  // The first who come find free places. The stream is steady when it got as many answers as the smallest
  // stream has connections.
  const steady = stream.wrong + CONNECTIONS_MIN;
  stream.on = true;
  for (let i = 0; i < connections; i += 1) connection();
  const steadyUntil = Date.now() + limit;
  while (stream.wrong < steady && Date.now() < steadyUntil) await delay(20);
  if (stream.wrong < steady) throw new Broken(`the stream got fewer than ${CONNECTIONS_MIN} answers in ${limit}ms`);

  // One run after another where the time allows it. On a slow machine the next one starts, with its own
  // customers and the whole limit, while the last one is still going on; if not even that fits, there
  // are fewer runs, and then they can only show that customers get in.
  const spare = timeLeft() - RESERVE_MS - limit;
  let count = RUNS;
  while (count > 1 && spare / (count - 1) < limit / 5) count -= 1;
  if (spare < 0 || count < enough) throw new Broken(`a password takes ${passwordMs}ms here with ${THREADS} at once: ${enough} runs of ${limit}ms do not fit into the time`);
  const gap = count > 1 ? Math.min(limit, spare / (count - 1)) : 0;

  const runs = [];
  const passed = [];
  const isPassed = () => passed.length >= enough;
  const isOver = () => isPassed() || runs.length - passed.length > count - enough; // the rest cannot change it
  const begin = performance.now();
  const oneRun = async (number) => {
    // In its turn, or as soon as all runs before it are over
    while (performance.now() - begin < number * gap && runs.length < number) await delay(20);
    if (isOver()) return;
    const before = stream.wrong;
    const phones = Array.from({ length: customers }, (_, i) => customerPhone(number * CUSTOMERS + i));
    const results = await Promise.all(phones.map(async (phone, i) => {
      await delay(i * CUSTOMER_APART_MS);
      return customer(phone, limit, isOver);
    }));
    if (isOver()) return; // broken off, it says nothing
    const run = {
      number: number + 1,
      inside: results.filter((r) => r.in).length,
      last: Math.max(...results.map((r) => r.ms ?? Infinity)),
      refusals: results.reduce((sum, r) => sum + r.refusals, 0),
      answered: stream.wrong - before,
    };
    runs.push(run);
    if (run.inside === customers) passed.push(run);
  };
  let failure = null;
  Promise.all(Array.from({ length: count }, (_, number) => oneRun(number))).catch((e) => { failure = e; });
  while (!isOver() && !failure) await delay(20);
  stream.on = false;
  if (failure) throw failure;

  const what = `stream of ${connections} connections`;
  if (stream.other > 0) throw new Broken(`${what}: ${stream.other} sign-ins of the stream had an unexpected answer`);
  if (isPassed()) {
    if (passed.some((r) => r.answered < 1)) throw new Broken(`${what}: it was not worked on while the customers signed in`);
    return ['CLEAN', `${what}: ${customers} customers were in after ${passed.map((r) => `${r.last}ms (run ${r.number})`).join(' and ')} at the latest, limit ${limit}ms, while ${passed.map((r) => r.answered).join(' and ')} sign-ins of the stream were checked`];
  }
  const inside = runs.reduce((sum, r) => sum + r.inside, 0);
  const outside = `${inside} of ${runs.length * customers} customers with the right password got in within ${limit}ms`;
  if (count < RUNS) throw new Broken(`${what}: ${outside}, but only ${count} of ${RUNS} runs fit into the time`);
  // Somebody else's load on this machine is not the defect: it has to be as fast as before, and the
  // stream has to be worked on in every run.
  server.stop();
  goFirst(false);
  const after = await passwordTime(4);
  if (after > passwordMs * SLOWER) throw new Broken(`${what}: the machine became slower, a password took ${passwordMs}ms before and takes ${after}ms after the runs`);
  const idleRun = runs.find((r) => r.answered < CONNECTIONS_MIN / 2);
  if (idleRun) throw new Broken(`${what}: only ${idleRun.answered} of its sign-ins were checked in ${limit}ms`);
  const refusals = runs.reduce((sum, r) => sum + r.refusals, 0);
  return ['DEFECT', `${what}: in ${runs.length - passed.length} of ${runs.length} runs a customer was still outside after ${limit}ms (the time of ${LIMIT_PASSWORDS} passwords); ${outside}, refused ${refusals} times, while ${runs.map((r) => r.answered).join(', ')} sign-ins of the stream were checked`];
}

async function main() {
  watchdog(WATCHDOG_MS, () => server?.stop());
  const results = [];
  const attempt = async (work) => {
    let result;
    try { result = await work(); } catch (e) { result = ['BROKEN', e instanceof Broken ? e.message : `exception: ${e?.stack || e}`]; }
    results.push(result);
    return result;
  };

  const measured = await passwordTime(8);
  const passwordMs = Math.max(PASSWORD_MS_MIN, measured);
  await openServer();
  const idle = await idleTime();
  const first = goFirst(true);
  let notTried = '';
  const [small] = await attempt(() => streamCase(CONNECTIONS_MIN, CUSTOMERS, 2, passwordMs));
  if (small === 'CLEAN') {
    const [verdict, , takenIn] = await attempt(() => burstCase(passwordMs, measured, idle));
    const connections = takenIn + CONNECTIONS_OVER;
    if (verdict === 'CLEAN' && timeLeft() < oneRunTakes(passwordMs)) notTried = '; no time left for the bigger stream';
    else if (verdict === 'CLEAN' && connections > CONNECTIONS_MIN) {
      await attempt(() => streamCase(connections, CUSTOMERS_OVER, 1, passwordMs));
    }
  }
  server.stop();

  const text = `a password takes ${measured}ms with ${THREADS} at once, an idle sign-in ${idle}ms, clients ${first ? 'go first' : 'could not be put first'}; ${results.map(([v, message]) => `[${v}] ${message}`).join('; ')}${notTried} (${Math.round((Date.now() - started) / 1000)} s)`;
  const verdicts = results.map(([v]) => v);
  if (verdicts.includes('DEFECT')) return DEFECT(text);
  if (verdicts.includes('BROKEN')) return BROKEN(text);
  return CLEAN(text);
}

main().catch((e) => { server?.stop(); BROKEN(e instanceof Broken ? e.message : 'exception: ' + (e?.stack || e?.message || String(e))); });
