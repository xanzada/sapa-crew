---
name: fix
description: Fix the confirmed defects from an audit at their root, with regression tests, and prove that each old proof now fails to find the defect. Use after an audit, or when the user asks to close the holes that were found.
argument-hint: "[run folder or finding ids]"
---
# Fix: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. Take the newest run in `.sapa/runs/` unless the user named another. If the project is a git repository with uncommitted work, tell the user and work on a new branch. `sapa snapshot --app <project> --run <run>` **before the first change**.
2. Group findings that touch the same files. Start one `sapa:developer` per group, critical first. Groups that share no files may run in parallel.
3. `sapa fixed --run <run> --by <developer> --ids <ids>` for each group. Then start a `sapa:reproducer` that has not seen the group before, to verify: old proof, attempts to get around the fix, the project's own tests. It writes `<run>/verify/<name>.json`; `sapa verified --run <run>` takes it in and reopens what does not hold.
4. Siblings the developer found and did not fix, and new defects the verifier met, become raw findings: `sapa merge --append`, then proof like any other. Before a second round of fixes run `sapa snapshot --round 2`; a defect that the first round brought in gets `"baseline": "baseline-2"` in `findings.json`.
5. `sapa gate --stage fixed`: every proof has to show DEFECT on the old code and CLEAN on the new one.
6. `sapa:judge` on the diff. FAIL sends the item back to a developer with the reason. After two failures stop and show the user the choice.
7. `sapa report`. Tell the user what changed for their customers, what must be done by hand (replace a leaked key, repair rows that are already wrong, check who used the hole before it was closed), and what stays open. Do not commit or deploy unless asked.
