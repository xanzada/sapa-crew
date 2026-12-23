import { AsyncLocalStorage } from 'node:async_hooks';
import { PasswordQueue } from '../src/password-queue.js';

const TOO_LONG_MS = 10 * 60 * 1000;

const restores = new WeakMap(); // test -> how to undo its replacements, the latest first

/**
 * Replaces a function until the test is over. t.mock.method() would do, but it keeps a stack trace of
 * every call, and these functions are called so often that it takes seconds.
 */
function replace(t, object, name, replacement) {
  if (!restores.has(t)) {
    restores.set(t, []);
    t.after(() => { for (const restore of restores.get(t)) restore(); });
  }
  const original = object[name];
  restores.get(t).unshift(() => { object[name] = original; });
  object[name] = replacement;
}

/**
 * A clock for the password queue that only the test moves, so that the speed of the machine changes nothing.
 * Until the test is over it takes the place of the setTimeout and performance.now() that the queue uses;
 * fetch and the HTTP server keep the real time. (The timers of node:test cannot be used here: fetch would
 * get them too, and keep them from one test to the next.)
 *
 * `settled` tells whether everything that was sent has got as far as it can without more time.
 */
export function virtualTime(t, settled = () => true) {
  const started = Math.ceil(performance.now()); // whole milliseconds: rounding must not decide who was first
  const timers = []; // the earliest first
  let passed = 0;

  function plan(callback, ms) {
    const timer = { at: passed + ms, callback };
    timers.splice(timers.findLastIndex(({ at }) => at <= timer.at) + 1, 0, timer);
    return timer;
  }

  const insideQueue = new AsyncLocalStorage();
  const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
  const { calculate } = PasswordQueue.prototype;
  replace(t, PasswordQueue.prototype, 'calculate', function onVirtualTime(...args) {
    return insideQueue.run(true, () => calculate.apply(this, args));
  });
  replace(t, performance, 'now', () => started + passed);
  replace(t, globalThis, 'setTimeout', (callback, ms, ...args) =>
    (insideQueue.getStore() ? plan(callback, ms) : realSetTimeout(callback, ms, ...args)));
  replace(t, globalThis, 'clearTimeout', (timer) => {
    const place = timers.indexOf(timer);
    if (place < 0) realClearTimeout(timer);
    else timers.splice(place, 1);
  });

  /** Lets time pass until the work is done and returns its result. */
  async function finish(work) {
    let done = false;
    const result = Promise.resolve(work).finally(() => { done = true; });
    result.catch(() => {});
    const end = passed + TOO_LONG_MS;
    for (;;) {
      do await new Promise((resolve) => { setImmediate(resolve); }); while (!done && !settled());
      if (done) return result;
      const next = timers.shift();
      if (!next || next.at > end) throw new Error('there is nothing left to wait for, or it takes too long');
      passed = next.at;
      next.callback();
    }
  }
  /** Is over after that much time, which finish() or pass() has to let pass. */
  const pause = (ms) => new Promise((resolve) => { plan(resolve, ms); });
  return { finish, pause, pass: (ms) => finish(pause(ms)) };
}

/**
 * The same clock for a running service. Every password calculation takes `workMs` of it, and it stands
 * still while a request sent with the returned `call` is on its way to the queue or back.
 */
export function virtualPasswordWork(t, { call }, workMs) {
  let unanswered = 0; // requests sent with call
  let held = 0; // those of them that wait in the queue or for the end of their calculation
  let running = 0;
  let mostAtOnce = 0;
  const time = virtualTime(t, () => unanswered === held);
  const { inTurn, calculate } = PasswordQueue.prototype;

  replace(t, PasswordQueue.prototype, 'inTurn', async function countedInTurn(number, work) {
    let inLine = true;
    held += 1;
    const leaveLine = () => {
      if (inLine) held -= 1;
      inLine = false;
    };
    try {
      return await inTurn.call(this, number, () => { leaveLine(); return work(); });
    } finally {
      leaveLine();
    }
  });

  replace(t, PasswordQueue.prototype, 'calculate', async function timedCalculate(who, work) {
    held += 1;
    try {
      return await calculate.call(this, who, async () => {
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        await time.pause(workMs);
        held -= 1; // the real calculation takes no virtual time
        try {
          return await work();
        } finally {
          held += 1;
          running -= 1;
        }
      });
    } finally {
      held -= 1;
    }
  });

  return {
    ...time,
    async call(...args) {
      unanswered += 1;
      try {
        return await call(...args);
      } finally {
        unanswered -= 1;
      }
    },
    mostAtOnce: () => mostAtOnce,
  };
}
