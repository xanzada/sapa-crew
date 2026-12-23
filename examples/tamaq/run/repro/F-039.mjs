// F-039: sign-ins for numbers without an account keep customers out. Two loads on the real server
// (src/server.js, so the password cost comes from config.js), each on a server of its own:
//
// 1. Burst: 100 sign-ins at once, each for another number without an account.
//    DEFECT = the correct sign-in is still pending past a deadline (a multiple of this machine's own
//    idle sign-in time) while NO burst attempt was refused, after enough outcomes were seen.
//    CLEAN = the correct sign-in completes AND some burst attempts were refused.
// 2. Steady stream: 20 connections, or a few more than the service took in from the burst if that is
//    more (a stream that does not fill the places shows nothing), each sending the next sign-in (always a new number without an
//    account) as soon as the last one is answered. Three customers sign in with the right password
//    and, when refused, try again after a pause. A run is over when the last of them is in.
//    DEFECT = in the best of three runs somebody is still outside after LIMIT_MULT idle sign-ins.
//    CLEAN = all three get their tokens in time while the stream is really being answered.
//
// The defect is present if either load shows it; CLEAN needs both.
import { appDir, request, startServer, delay, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const TOTAL_MS = 42000;
const PASSWORD = 'correct-horse';
const JH = { 'content-type': 'application/json' };

// Burst
const BURST = 100;
const DEADLINE_MULT = 15; // multiples of the idle minimum sign-in time
const REFUSAL_MIN = 10; // burst outcomes we must observe before trusting "0 refused"
const HARD_CAP_MS = 24000;

// Steady stream
const CONNECTIONS_MIN = 20;
const CONNECTIONS_OVER = 4; // connections beyond what the service took in from the burst
const CUSTOMERS = 3;
const RUNS = 3;
// The version before the first fixes lets all three in after 10 to 12 idle sign-in times under this
// load (measured on 4 cores); the limit is twice that.
const LIMIT_MULT = 24;
const STREAM_PAUSE_MS = 5; // a refused connection of the stream tries again after this
const STREAM_MIN = 4; // answers with 401 that show that the stream is being worked on

const started = Date.now();
const servers = [];
const stopAll = () => { for (const s of servers) { try { s.stop(); } catch { /* */ } } };
const refusedStatus = (status) => status === 429 || status === 503;

const login = (port, phone, password, timeoutMs) =>
  request(port, 'POST', '/auth/login', { headers: JH, body: JSON.stringify({ phone, password }), timeoutMs });

class Broken extends Error {}

async function openServer(phones) {
  const server = await startServer(appDir(), {});
  servers.push(server);
  for (const phone of phones) {
    const reg = await request(server.port, 'POST', '/auth/register', {
      headers: JH, body: JSON.stringify({ phone, name: 'Customer', password: PASSWORD }),
    });
    if (reg.status !== 201) throw new Broken(`register failed ${reg.status}: ${reg.text}`);
  }
  return server;
}

/**
 * The fastest of some sign-ins without any load, in ms, for each of the given kinds. The kinds take
 * turns, so that other work on this machine slows them alike; at least three rounds, at most six.
 */
async function idleTimes(port, kinds) {
  const best = kinds.map(() => Infinity);
  let steady = 0;
  for (let round = 0; round < 6 && steady < 2; round += 1) {
    let faster = false;
    for (const [i, { phoneOf, password, expected }] of kinds.entries()) {
      const t = performance.now();
      const r = await login(port, phoneOf(), password, 20000);
      if (r.status !== expected) throw new Broken(`an idle sign-in returned ${r.status}, expected ${expected}`);
      const took = performance.now() - t;
      if (took < best[i] * 0.9) faster = true;
      best[i] = Math.min(best[i], took);
    }
    steady = faster ? 0 : steady + 1;
  }
  return best.map(Math.round);
}

async function burstCase() {
  const phone = '+77021112233';
  const server = await openServer([phone]);
  const { port } = server;
  const [bmin] = await idleTimes(port, [{ phoneOf: () => phone, password: PASSWORD, expected: 200 }]);
  const deadline = Math.min(18000, Math.round(DEADLINE_MULT * bmin));
  const retryPause = Math.max(5, bmin);

  const burst = { done: 0, refused: 0, checked: 0 };
  for (let i = 0; i < BURST; i += 1) {
    login(port, `+7703${String(i).padStart(7, '0')}`, 'password123', 38000)
      .then((r) => { burst.done += 1; if (refusedStatus(r.status)) burst.refused += 1; else burst.checked += 1; })
      .catch(() => { burst.done += 1; });
  }

  // Keep exactly one correct sign-in in flight; retry if the server sheds it (503/429).
  const startLoad = Date.now();
  let resolved = null; let got200 = false; let gotMs = null; let starved = false; let lastStatus = null;
  const fire = () => {
    resolved = null;
    login(port, phone, PASSWORD, 38000).then((r) => { resolved = { r }; }).catch((e) => { resolved = { err: String(e) }; });
  };
  fire();
  for (;;) {
    await delay(Math.min(50, retryPause));
    const elapsed = Date.now() - startLoad;
    // DEFECT signature: pending past the deadline, zero refusals seen, and enough burst outcomes observed.
    const starvedNow = elapsed > deadline && burst.refused === 0 && burst.done >= REFUSAL_MIN;
    if (resolved) {
      const x = resolved; resolved = null;
      if (x.err) { if (starvedNow) { starved = true; break; } if (elapsed < HARD_CAP_MS) fire(); else break; }
      else if (x.r.status === 200) { got200 = true; gotMs = elapsed; break; }
      else { lastStatus = x.r.status; if (refusedStatus(x.r.status) && elapsed < HARD_CAP_MS) { await delay(retryPause); fire(); } else break; }
      continue;
    }
    if (starvedNow) { starved = true; break; }
    if (elapsed > HARD_CAP_MS) break;
  }
  if (got200) {
    // Settle: give burst outcomes time to be observed before deciding (bounded, relative).
    const settleUntil = Date.now() + Math.max(2500, deadline);
    while (Date.now() < settleUntil && burst.done < BURST) await delay(50);
  }
  server.stop();

  if (got200 && burst.refused > 0) {
    return ['CLEAN', `burst of ${BURST}: a correct sign-in completed in ${gotMs}ms while ${burst.refused}/${burst.done} burst attempts were refused and ${burst.checked} checked (idle min ${bmin}ms)`, burst.checked];
  }
  if (got200) {
    return ['BROKEN', `burst of ${BURST}: a correct sign-in completed in ${gotMs}ms but 0/${burst.done} burst attempts were refused, so the burst did not load this machine`];
  }
  if (starved) {
    return ['DEFECT', `burst of ${BURST}: a correct sign-in was still pending after ${deadline}ms (=${DEADLINE_MULT}x idle min ${bmin}ms) with 0/${burst.done} burst attempts refused`];
  }
  return ['BROKEN', `burst of ${BURST}: inconclusive lastStatus=${lastStatus} refused=${burst.refused}/${burst.done} bmin=${bmin}`];
}

/** One customer: signs in, and after a refusal waits as told (or two idle times) and tries again. */
async function customer(port, phone, limit, pause) {
  const t0 = performance.now();
  const left = () => limit - (performance.now() - t0);
  let refusals = 0;
  while (left() > 0) {
    let r = null;
    try { r = await login(port, phone, PASSWORD, Math.max(1, Math.ceil(left()))); } catch { /* no answer in time, or the connection was dropped */ }
    if (r?.status === 200) {
      if (typeof r.json?.accessToken !== 'string') throw new Broken('a sign-in was answered with 200 without a token');
      const ms = Math.round(performance.now() - t0);
      return { in: ms <= limit, ms, refusals };
    }
    if (r && !refusedStatus(r.status)) throw new Broken(`the right password was answered with ${r.status}: ${r.text}`);
    if (r) refusals += 1;
    const told = Number(r?.headers['retry-after']) * 1000;
    await delay(Math.max(0, Math.min(left(), told > 0 ? told : pause)));
  }
  return { in: false, ms: null, refusals };
}

async function streamCase(takenIn) {
  const connections = Math.max(CONNECTIONS_MIN, takenIn + CONNECTIONS_OVER);
  const phones = Array.from({ length: CUSTOMERS }, (_, i) => `+7702111220${i}`);
  const server = await openServer(phones);
  const { port } = server;
  let next = 0;
  const newNumber = () => { next += 1; return `+7705${String(next).padStart(7, '0')}`; };

  // Controls: both kinds of sign-in work without load and take the same time (REQ-02).
  const [known, unknown] = await idleTimes(port, [
    { phoneOf: () => phones[0], password: PASSWORD, expected: 200 },
    { phoneOf: newNumber, password: 'password123', expected: 401 },
  ]);
  if (unknown < known / 3 || unknown > known * 3) {
    throw new Broken(`a number without an account is answered in ${unknown}ms, a customer in ${known}ms: REQ-02 wants the same time`);
  }
  const idle = Math.min(known, unknown);
  const limit = LIMIT_MULT * idle;

  const stream = { wrong: 0, refused: 0, other: 0 };
  let on = true;
  const connection = async () => {
    while (on) {
      try {
        const { status } = await login(port, newNumber(), 'password123', 38000);
        if (status === 401) stream.wrong += 1;
        else if (refusedStatus(status)) { stream.refused += 1; await delay(STREAM_PAUSE_MS); }
        else stream.other += 1;
      } catch { await delay(STREAM_PAUSE_MS); }
    }
  };
  for (let i = 0; i < connections; i += 1) connection();
  const warmUntil = Date.now() + limit;
  while (stream.wrong < STREAM_MIN && Date.now() < warmUntil) await delay(20);
  if (stream.wrong < STREAM_MIN) throw new Broken(`the stream got only ${stream.wrong} answers in ${limit}ms`);

  const runs = [];
  let passed = null;
  while (!passed && runs.length < RUNS) {
    if (Date.now() - started + limit + 1000 > TOTAL_MS) {
      throw new Broken(`an idle sign-in takes ${idle}ms here: only ${runs.length} of ${RUNS} runs of ${limit}ms fit into the time, and nobody passed in them`);
    }
    const before = stream.wrong;
    const results = await Promise.all(phones.map((phone) => customer(port, phone, limit, 2 * idle)));
    const run = {
      inside: results.filter((r) => r.in).length,
      last: Math.max(...results.map((r) => r.ms ?? Infinity)),
      refusals: results.reduce((sum, r) => sum + r.refusals, 0),
      answered: stream.wrong - before,
    };
    runs.push(run);
    if (run.inside === CUSTOMERS) passed = run;
  }
  on = false;
  server.stop();

  if (stream.other > 0) throw new Broken(`${stream.other} sign-ins of the stream had an unexpected answer`);
  if (passed) {
    if (passed.answered < 1) throw new Broken('the stream was not worked on while the customers signed in');
    return ['CLEAN', `stream of ${connections} connections: ${CUSTOMERS} customers were in after ${passed.last}ms at the latest (run ${runs.length}, limit ${limit}ms = ${LIMIT_MULT}x idle ${idle}ms) while ${passed.answered} sign-ins of the stream were checked`];
  }
  // Somebody else's load on this machine is not the defect: in every run the stream has to get at least
  // CONNECTIONS_MIN answers while the customer is outside.
  const slow = runs.find((r) => r.answered < CONNECTIONS_MIN);
  if (slow) throw new Broken(`the machine became slower than measured: only ${slow.answered} sign-ins of the stream were checked in ${limit}ms`);
  const inside = runs.reduce((sum, r) => sum + r.inside, 0);
  const refusals = runs.reduce((sum, r) => sum + r.refusals, 0);
  return ['DEFECT', `stream of ${connections} connections: in each of ${RUNS} runs a customer with the right password was still outside after ${limit}ms (=${LIMIT_MULT}x idle ${idle}ms); ${inside} of ${RUNS * CUSTOMERS} got in, refused ${refusals} times, while ${stream.wrong} sign-ins of the stream were checked`];
}

const guarded = async (work) => {
  try { return await work(); } catch (e) { return ['BROKEN', e instanceof Broken ? e.message : `exception: ${e?.stack || e}`]; }
};

async function main() {
  watchdog(TOTAL_MS, stopAll);
  const burst = await guarded(burstCase);
  const results = [burst, await guarded(() => streamCase(burst[0] === 'CLEAN' ? burst[2] : 0))];
  stopAll();
  const text = results.map(([verdict, message]) => `[${verdict}] ${message}`).join('; ');
  const verdicts = results.map(([verdict]) => verdict);
  if (verdicts.includes('DEFECT')) return DEFECT(text);
  if (verdicts.includes('BROKEN')) return BROKEN(text);
  return CLEAN(text);
}

main().catch((e) => { stopAll(); BROKEN('exception: ' + (e?.stack || e?.message || String(e))); });
