# Sapa Crew

[Қазақша](README.kk.md) · [Русский](README.ru.md)

A team of twelve agents for [Claude Code](https://claude.com/claude-code) that does the work of system analysts, testers, security engineers and developers. *Sapa* is Kazakh for "quality".

One rule holds it together: **nobody signs their own work.** A defect counts only when a second agent, who has not seen how it was found, has written a script that shows it. A fix counts only when a third agent has tried to get around it. A judge re-runs everything.

```mermaid
flowchart LR
  N[Notes, chats] --> A[system-analyst]
  A --> C[spec-critic<br/>reads it cold]
  C -->|comments| A
  C --> T[test-designer<br/>test-engineer]
  P[Your project] --> H[bug-hunter<br/>security-auditor]
  H --> R[reproducer<br/>proves or rejects]
  R --> G{{gate<br/>re-runs every proof}}
  G --> J[judge]
  J -->|look here too| H
  J --> D[developer<br/>fix and regression test]
  D --> V[reproducer<br/>tries to break the fix]
  V -->|does not hold| D
  V --> G2{{gate: old code fails,<br/>new code passes}}
  G2 --> J2[judge]
  J2 --> L[coach<br/>lessons for the next run]
```

## Commands

| Command | What you get |
|---|---|
| `/sapa:spec` | A specification from raw notes, reviewed cold, with the questions only the customer can answer |
| `/sapa:test` | Tests designed from the requirements before looking at the code, with proof that they catch deliberate breakage |
| `/sapa:audit` | Defects and security holes in a local project, each with a script that shows it |
| `/sapa:fix` | Fixes at the root, regression tests, and an independent check of every fix |
| `/sapa:harden` | Audit and fix again and again with fresh agents until a full round finds nothing new. The most expensive one |
| `/sapa:build` | A feature through the whole chain, from idea to judged code |
| `/sapa:retro` | A few lessons from the run, accepted only with evidence |

`harden` and `build` start only when you type them.

## Install

```
claude plugin marketplace add xanzada/sapa-crew
claude plugin install sapa@sapa-crew
```

Restart Claude Code, open your project and type `/sapa:audit`. Needs Node.js 20 or later; nothing else is installed. The agents work on the local project only. The skills forbid attacking a live site.

## Does it work?

Measured on two applications with planted defects, against one plain agent of the same model with a one-sentence task. [All numbers and limits](benchmarks/README.md).

| | Crew | Plain agent |
|---|---|---|
| Planted defects found, two projects | 32 of 32 | 32 of 32 |
| Further real defects, proved | 11 | 1 |
| Problems in the specification | 6 of 6 | 3 of 6 |
| False alarms | 0 | 0 |
| Defects an outside auditor could still prove after the fix (one project) | 2, both low | 5, three of them medium |
| Tokens for finding and fixing (one project) | 8.8 M | 0.45 M |

In short: a single strong agent already finds the obvious defects. The crew is worth its price where a wrong claim or a bad fix is expensive: money, personal data, access rights. For a small script use one agent.

No tool can promise that nothing is left, and this one does not. It reports what was proved, what was rejected and what was not checked.

## Check it yourself

[`examples/tamaq`](examples/tamaq): the first application before and after, every finding with the names of the agents who found, proved, fixed and checked it, and all proofs. One command re-runs them. The old code is vulnerable on purpose.

## An analyst's example

[`examples/car-wash`](examples/car-wash): an invented customer's chat (in Russian) full of contradictions, the specification made from it, the cold review and the answers to it. Fifteen traps were hidden in the chat; the first draft named all fifteen. Two critics added 56 comments, and the judge sent the tests back once, because three serious bugs would have slipped through them.

## The crew

| Agent | Job |
|---|---|
| `system-analyst` | Notes to requirements with testable criteria; leaves business decisions to the owner |
| `spec-critic` | Reads only the document and finds contradictions and gaps |
| `architect` | Chooses a structure and writes down the price of each decision |
| `test-designer` | Tests from the requirements, by risk |
| `test-engineer` | Automates them and measures what they miss |
| `bug-hunter` | Functional, concurrency, data and reliability defects |
| `security-auditor` | Holes that can really be used |
| `performance-engineer` | What is slow or grows without limit, with numbers |
| `reproducer` | Proves or rejects a claim; tries to get around a fix |
| `developer` | Fixes the cause, adds a regression test |
| `judge` | Accepts or rejects on evidence alone |
| `coach` | Turns a finished run into lessons |

`scripts/sapa.mjs` holds the parts that must not depend on an agent's word: numbering, the gate, requirement coverage and mutation testing.

Other tools we checked before building this, and what we found in them: [docs/tool-vetting.md](docs/tool-vetting.md).

MIT licence.
