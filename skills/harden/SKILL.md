---
name: harden
description: Repeat audit and fix with fresh agents until a full round finds nothing new, then hand over an honest report. The most thorough and most expensive mode. Use when the user wants a project checked again and again until it holds.
argument-hint: "[project path] [max rounds, default 4]"
disable-model-invocation: true
---
# Harden: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. Say how many agents a round takes (usually 8 to 14) and what the limit is. The default is four rounds.
2. Each round: `/sapa:audit`, then `/sapa:fix`, both with **new** agents. From the second round on, give each hunter one extra instruction, a different one every round, and say nothing about earlier findings:
   - round 2: start from the files that had no findings;
   - round 3: only combinations of features and parallel use;
   - round 4: only what is absent compared with the specification and between sibling handlers.
3. After each round run every earlier proof again on the current code. A returning defect is critical.
4. Strengthen the tests: `sapa:test-engineer` with the mutation check on the files that were changed.
5. **Stop** when a whole round brings no new confirmed finding of medium severity or higher, when the limit is reached, or when the judge returns the same objection twice.
6. Run `/sapa:retro`.
7. Final report: rounds, new confirmed findings per round (the falling line is the evidence), what was fixed, the share of deliberate breakages the tests catch, what is still open, and what nobody checked. "The last round found nothing new" is the strongest claim you may make.
