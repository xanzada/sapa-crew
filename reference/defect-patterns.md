# Where defects hide

A memory aid, not a checklist to recite. For each part of the code ask which of these can happen, then try it.

**Money and numbers.** Rounding per line versus on the total; floats for money; percent applied in the wrong order or to the wrong base; refund not equal to payment; negative, zero or fractional quantity; caps and minimums (is exactly 5000 in or out?); overflow; sums that skip cancelled rows; points or credit spent twice.

**Boundaries.** `<` against `<=`; first and last page; empty list; exactly at capacity; intervals that touch (10:00–10:30 and 10:30–11:00); off by one in limits, retries and attempts.

**Time.** Server zone against business zone; "today" computed in UTC; day added as 24 hours across a clock change; month end; expiry compared as strings; inclusive or exclusive last day; token lifetime in seconds against milliseconds.

**State.** Which transitions are allowed, who may make them, and from which states? Try every transition the spec does not list, twice, and in reverse. Look for a state change without its side effect (stock returned, money released, promo use restored) and the side effect without the change.

**Concurrency and atomicity.** Read, then `await` or I/O, then write. Check-then-act on stock, balance, slot, coupon. Two related writes without a transaction. Fire the same request 20 times in parallel and count the results. An idempotency key stored after the work instead of before, or not bound to the user and the body.

**Caches and derived data.** Every write path must invalidate. Is the key missing a dimension (user, role, language, page)? Is a failure cached?

**Errors.** A caught exception that returns success; a missing `await`; a partial write before the throw; an error path that leaves a lock, connection or status behind; a retry that repeats a side effect; a default that fails open.

**Input.** Missing, null, wrong type, array instead of string, duplicated query parameter, very long, Unicode look-alikes, case and spaces in emails and codes, extra fields.

**Lists.** Filter applied after paging; unstable sort, so pages overlap; names sorted by character code, so Ё and Ә come after Я; total that ignores the filter; limit without an upper bound; page zero and negative page.

**Performance and reliability.** A query inside a loop; work that grows with the square of the input; maps and arrays that only grow; body, file or time without a limit; regex with nested repetition on user text; a synchronous call blocking every request; a missing timeout on an outgoing call.

**Shared limits.** A queue, a pool or a limit used by everybody can be filled by one stranger, and then nobody gets in. Try a steady stream, not only one burst, and measure what an ordinary customer sees.

**Old data.** What does the new code do with rows, files, tokens and links that the previous version wrote, right and wrong ones? Produce them with the previous version itself, open them with the new one, start twice.

**Answers nobody wrote.** The server library refuses some requests by itself (bad syntax, long headers, unknown method). Do those answers keep the promised format?

**Configuration.** Wrong unit, wrong default, a flag read as the string "false", test settings reaching production.

**What is missing.** The hardest defects are absent lines: the rule in the spec that no code implements, the check that three endpoints have and the fourth does not. Compare siblings: list all endpoints that touch the same object and look for the odd one out.

## Looks wrong, is right
Before reporting, look for the reason: validation done one layer up, a query built from a fixed list, a lock taken by the caller, a constant-time compare behind a length check, a comment naming the requirement. Run the case. If it behaves, drop it.
