import { HttpError } from './http/errors.js';

const busy = () => new HttpError(503, 'busy', 'The service is busy, try again in a moment', { 'retry-after': '1' });

/**
 * The line for password calculations. They are slow on purpose and anybody may ask for one, so only
 * a few run at once and the others wait. The limits are explained in config.js.
 *
 * Clients take turns: the first request of every client goes before the second of any, and among
 * equals the number that asked first goes first.
 *
 * The first `calculations` requests are sure to be served. Those behind them are held for
 * `patienceMs` and refused if they have not moved up by then. The wait matters: if a refusal cost
 * nothing, whoever asks most often would get every free place. For the same reason only a number
 * that has waited in vain keeps the time of its first request, and only for `memoryMs`.
 *
 * Whether a number has an account must never matter here: the waiting time would tell (REQ-02).
 */
export class PasswordQueue {
  #limits;
  #lines = new Map();
  #running = []; // the client of each running calculation
  #waiting = []; // sorted by the time of the first request
  #waitedInVain = new Map(); // number -> time of the first request

  constructor(limits) {
    this.#limits = limits;
  }

  /** Runs the work of one number one after another, so that each sees the result of the one before. */
  async inTurn(number, work) {
    const line = this.#lines.get(number) ?? { length: 0, last: Promise.resolve() };
    if (line.length >= this.#limits.perNumber) throw busy();
    this.#lines.set(number, line);
    line.length += 1;
    const turn = line.last.then(work);
    line.last = turn.catch(() => {});
    try {
      return await turn;
    } finally {
      line.length -= 1;
      if (line.length === 0) this.#lines.delete(number);
    }
  }

  /** Runs one calculation when its turn comes, or throws 503. */
  async calculate({ number, client }, work) {
    await new Promise((start, refuse) => this.#join({ number, client, since: this.#firstAsked(number), start, refuse }));
    try {
      return await work();
    } finally {
      this.#running.splice(this.#running.indexOf(client), 1);
      this.#startNext();
    }
  }

  // Real time and not app.clock(): this is about how long somebody has been waiting.
  #firstAsked(number) {
    const now = performance.now();
    const since = this.#waitedInVain.get(number);
    return since > now - this.#limits.memoryMs ? since : now;
  }

  #join(request) {
    const place = this.#waiting.findLastIndex(({ since }) => since <= request.since) + 1;
    this.#waiting.splice(place, 0, request);
    request.timer = setTimeout(() => this.#endOfPatience(request), this.#limits.patienceMs);
    this.#startNext();
    if (this.#running.length + this.#waiting.length > this.#limits.requests) {
      this.#leave(this.#inOrder().at(-1)).refuse(busy());
    }
  }

  #startNext() {
    const { running, calculations } = this.#limits;
    while (this.#waiting.length > 0 && this.#running.length < Math.min(running, calculations)) {
      const next = this.#leave(this.#inOrder()[0]);
      this.#waitedInVain.delete(next.number);
      this.#running.push(next.client);
      next.start();
    }
  }

  #endOfPatience(request) {
    const ahead = this.#running.length + this.#inOrder().indexOf(request);
    if (ahead < this.#limits.calculations) return;

    const forgotten = performance.now() - this.#limits.memoryMs;
    for (const [number, since] of this.#waitedInVain) {
      if (since <= forgotten) this.#waitedInVain.delete(number);
    }
    this.#waitedInVain.set(request.number, request.since);
    this.#leave(request).refuse(busy());
  }

  /** Waiting requests in the order of service: by the turn within their client, then by time. */
  #inOrder() {
    const turns = new Map();
    const nextTurn = (client) => {
      turns.set(client, (turns.get(client) ?? 0) + 1);
      return turns.get(client);
    };
    this.#running.forEach(nextTurn);
    return this.#waiting
      .map((request) => ({ request, turn: nextTurn(request.client) }))
      .sort((a, b) => a.turn - b.turn)
      .map(({ request }) => request);
  }

  #leave(request) {
    clearTimeout(request.timer);
    this.#waiting.splice(this.#waiting.indexOf(request), 1);
    return request;
  }
}
