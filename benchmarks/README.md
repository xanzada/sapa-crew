# What we measured

Two small applications with 16 planted defects each, 5 decoys (code that looks wrong and is right) and 3 problems in the specification. The crew was compared with **one plain agent**: same model (Claude Opus 5.6), same project, a one-sentence task, no crew instructions. The rules were written before scoring: [RULES.md](RULES.md).

- **Tamaq**: food delivery, Node.js. The development project: the crew's instructions were changed while working on it.
- **Densaulyq**: clinic appointments, Python. The hold-out: the instructions were frozen first (tag `holdout-freeze`).

One run per side and project. That is enough to see large differences and not enough for small ones.

## Finding

| | Tamaq, crew | Tamaq, plain | Densaulyq, crew | Densaulyq, plain |
|---|---|---|---|---|
| Planted defects found | 16 of 16 | 16 of 16 | 16 of 16 | 16 of 16 |
| Real defects outside the key, proved | 9 | 1 | 2 | 0 |
| False alarms | 0 | 0 | 0 | 0 |
| Specification problems found | 3 of 3 | 2 of 3, as bugs | 3 of 3 | 1 of 3, as a bug |
| Severity different from the key | 3 | 1 | 4 | 2 |
| Every finding has a script that was re-run by somebody else | yes | no | yes | no |

Finding the planted defects does not need a crew. The plain agent found all of them in both projects, and in Tamaq so did three of our hunters, each working alone. That is why `/sapa:audit` uses two hunters on a small project and splits up only larger ones.

Ten false claims (five per project) were mixed in with the real ones to test the reproducers. All ten were rejected.

## Fixing (Tamaq only)

| | Crew | Plain |
|---|---|---|
| Planted defects left, by a sealed checker | 0 of 16 | 0 of 16 |
| Project tests, before and after | 22 → 78 | 22 → 43 |
| Small deliberate changes the tests noticed, a random sample | 53 of 62 | 58 of 75 |
| Fixes sent back by an independent verifier | 2 | nobody checks |
| Then a fresh outside auditor, same model, reported | 6 | 8 |
| of these proved as defects | 2 (both low) | 5 (3 medium, 2 low) |

Each outside list was also tried on the other version. The two defects left in the crew's code are in the plain agent's code as well; none of the five left in the plain agent's code is in the crew's. One of those five, a blocked administrator who can make themself an active administrator again, was never named by the crew: another fix happened to close it. The crew has since fixed its two.

We also ran the crew's 34 proofs of that moment against the plain agent's fixed code. Fourteen of the defects are still there, seven of them medium, for example a refund that is lost when the service stops halfway. This list is the crew's own, so it says what the plain agent missed and nothing about what the crew missed.

The most useful moment was a fix that made things worse. A limit on simultaneous sign-ins passed its proof and its tests. The verifier then tried a steady stream instead of a burst and showed that customers with the right password were locked out for longer than with the old code. The fix was sent back.

### Where the crew itself went wrong

- Its own fixes brought in six defects: five low (F-086, F-087, F-093, F-096, F-097) and one medium (F-105, a request that had been refused could still charge a card). Verifiers found all six, F-105 only in the third check of the same file.
- A customer's money that disappears without a trace was filed as a question for the owner (F-082). The final judge corrected it.
- Several of its regression tests measured the speed of the machine and failed when four copies ran at once. The verifiers and the judge had missed that; it came out when the tests were measured. The sample above leaves those tests out. It was taken a little later than the rest of the table, when the crew had 83 tests.

After the comparison the crew went on: it fixed what the outsider, the judge, the last verifier and the test engineer had found. The numbers in the table do not describe that later state.

A new outside auditor then read the later state, with the same task and no knowledge of what had happened before. They reported ten points: none critical, none high, no security hole. Four were proved, all low. The other six are cases that the specification leaves open. So the list did not become empty. It was not complete either: the code they read already contained F-105, a request that could charge a card after it had been refused, and they did not report it. One of the crew's own verifiers found it afterwards. The crew closed F-105 and those four; [`examples/tamaq`](../examples/tamaq) shows the result, and no outsider has read that last change.

## Price

New input and output tokens of every agent, from the session's own records; text read again from the cache is not included. Minutes are the sum over agents, which partly ran at the same time.

| | Tokens | Agent minutes |
|---|---|---|
| Tamaq, plain, find and fix | 0.45 M | 34 |
| Tamaq, crew, find and fix | 8.8 M | 684 |
| Densaulyq, plain, find | 0.42 M | 19 |
| Densaulyq, crew, find | 1.8 M | 172 |

So finding cost about four times as much as one agent, and the whole way with fixes and independent checks about twenty times as much. The work after the comparison is not in the table; it cost another 7.2 M.

## What this does not show

- Planted defects are easier than real ones: somebody had to think of them. Both applications are small (under 3,000 lines).
- The outside auditor is the same model as the crew and shares its blind spots.
- The crew's Tamaq run used more hunters than the current instructions would.
- Severity was judged less accurately by the crew than by the plain agent. The rule was changed afterwards, and the change has not been measured.
- `/sapa:build`, `/sapa:harden`, the architect, the performance engineer and the coach have not been measured.
- In one test run the model's own safety filter stopped a security agent. The crew then reports that part as not checked.
