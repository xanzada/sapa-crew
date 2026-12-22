---
name: audit
description: Find real defects and security holes in a local project and prove each one. Hunters work blind to each other, an independent reproducer proves or disproves every claim with a script, and a judge re-runs the proofs. Use when the user asks to check, audit or test a project, look for bugs, or look for vulnerabilities.
argument-hint: "[project path] [what to focus on]"
---
# Audit: $ARGUMENTS

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Changes no product code. Reply in the language the user writes in.

1. **Prepare.** Resolve the project path. Read the README, find the specification, find how to start and test it, count the source lines. Run the visible tests once. `sapa init --app <project>` prints the run folder.
   No specification? Start `sapa:system-analyst` to reverse-engineer a short one into `<run>/spec.md`, every rule marked as observed or assumed, and ask the user only about rules that decide money, rights or data.
2. **Hunt, in parallel and blind.** Each hunter gets a unique name for its raw file.

   | Source lines | Hunters |
   |---|---|
   | up to 3 000 | `sapa:bug-hunter` with lens **whole**, `sapa:security-auditor` |
   | up to 15 000 | `sapa:bug-hunter` with lens **spec**, **mechanics** and **load**, `sapa:security-auditor` |
   | more | split into modules of up to 8 000 lines by business risk; the row above for the riskiest, the first row for the others, and one `sapa:bug-hunter` for the contracts between modules. Agree the number of agents with the user |

   More hunters on a small project mostly find the same things again (see `benchmarks/README.md`). Spend the effort on a second round instead.
   If people wrote the specification, add `sapa:spec-critic` on it. Its comments go into the report as questions to the owner, not as defects.
3. **Join.** `sapa merge --run <run> --expect <names of all hunters>`. If one crashed or forgot its file, start it once more. If it was stopped by a safety filter, or fails again, the audit is INCOMPLETE and the report says which part nobody checked. Then group claims that have one root cause with `sapa dedupe --run <run> --map "F-005:F-004,F-006 …"`, keeping the clearest claim first. When unsure, do not group: the reproducer decides.
4. **Prove.** `sapa claims --run <run>` writes blind batches. Start one `sapa:reproducer` per batch in parallel, with its batch file, a unique name and `<run>/results/<name>.json` for its decisions. Then `sapa apply --run <run>`.
5. **Gate.** `sapa gate --app <project> --run <run> --stage found`. A failing proof goes back to its reproducer with the output, once. If it fails again, set the finding to `unproven` with the reason.
6. **Judge.** Start `sapa:judge` with the project, the run folder and the specification. Apply its decisions and run the gate again. If it says INCOMPLETE, do what it lists: weak proofs go back to their reproducer; places nobody checked go to new hunters with new names, then `sapa merge --append`, and steps 4 to 6 again for what is new. At most two such rounds.
7. **Report.** `sapa report --run <run>`. Tell the user: proven defects by severity, the worst three in plain words with what could happen, what is suspected but not proven, questions for the owner, and what nobody checked. Offer `/sapa:fix`.
