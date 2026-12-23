# Tamaq: a full run you can check yourself

> **`run/baseline` is vulnerable on purpose.** Sixteen defects were planted in it for a test. Never deploy it, and do not copy code from it. All phone numbers, names, passwords and keys are invented.

Tamaq is an invented food delivery service (Node.js, no dependencies). The crew looked for defects, proved them, fixed them, and other agents tried to break the fixes.

| | |
|---|---|
| [`run/baseline`](run/baseline) | the code before |
| [`after`](after) | the code after all fixes |
| [`run/report.md`](run/report.md) | the report |
| [`run/findings.json`](run/findings.json) | every finding: who found it, who proved it, who fixed it, who checked the fix; also what was rejected and why |
| [`run/repro`](run/repro) | one runnable proof per defect |

## Check it

Needs Node.js 24 and nothing else. From the root of this repository:

```
node scripts/sapa.mjs gate --app examples/tamaq/after --run examples/tamaq/run --stage fixed
```

This runs every proof twice, once on the old code, where it has to find the defect, and once on the new code, where it must not. It takes about seven minutes on a machine that is not busy with something else.

Where it was run: on a Windows laptop with 4 cores all 46 proofs hold. On GitHub's Linux and Windows machines, which have fewer cores, 45 hold and F-039, the waiting time at the sign-in, does not: its time limit was set on the laptop. Whether only the limit is wrong or the sign-in is still too slow on a small machine is being looked into.

One proof alone, on the old code and then on the new code:

```
SAPA_APP=examples/tamaq/run/baseline node examples/tamaq/run/repro/F-001.mjs
SAPA_APP=examples/tamaq/after node examples/tamaq/run/repro/F-001.mjs
```

In PowerShell set the variable first: `$env:SAPA_APP='examples/tamaq/after'`.

The project's own tests: `cd examples/tamaq/after`, then `node --test`.

## Worth a look

- **F-001, F-005, F-009**: three ways for a stranger to take over the service.
- **F-039**: the first fix passed its proof and its tests and still made things worse. The verifier noticed, and it went back.
- **F-082**: the crew had called it a question for the owner. The judge disagreed, because the customer's money disappeared without a trace.
- **F-093, F-096, F-097, F-105**: brought in by our own fixes and caught by the agents that checked them. F-105 could have charged a card twice.
- **F-091 to F-102**: small things that outsiders, the test engineer and the last verifiers still found after the judge had said yes.
- **F-062 to F-066, F-103**: claims that sound right and are wrong. Each was rejected after it had been tried. The code was made stricter for F-103 all the same.

## Open

- **F-055**: the specification contradicts itself about free delivery after a promo code. Only the owner can decide.
- **F-068**: the specification does not say what happens to the stock when an unlimited dish gets a limit while it is on order.
- **Speed of the report.** The specification allows 3 seconds for 20,000 orders. Measured on a quiet laptop, median of seven: 0.7 s with one line per order, 1.6 s with 20 and 2.6 s with 50, the most an order may have; one of the seven runs with 50 lines took 4.2 s. A slower or busy machine can go over the limit, and nobody else is answered while the report is built.
- **After a long stop** the first order cancels all overdue ones at once: half a second for 200, about 13 seconds for 5,000. The specification sets no limit for this.
- **F-106**: if a request without a `Host` header and a complete order arrive in one piece, only the refusal is answered, but the order is created. Found in the last check, also in the original code, not fixed.
- One test is marked as a known limit: on a machine where one password calculation takes about a second, a few hundred connections can keep customers waiting at the sign-in.

What was measured, and the comparison with a single agent: [benchmarks](../../benchmarks/README.md).
