---
name: audit
description: Find real defects and security holes in a local project and prove each one. Runs several hunters blind to each other, an independent reproducer and a judge. Use when the user asks to check, audit or test a project, look for bugs, or look for vulnerabilities.
argument-hint: "[project path] [what to focus on]"
---
# Audit: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Changes no product code. Reply in the language the user writes in.

1. **Prepare.** Resolve the project path. Read the README, find the specification, find how to start and test it, count the lines. Run the visible tests once. `sapa init --app <project>` prints the run folder.
   No specification? Start `sapa:system-analyst` to reverse-engineer a short one into `<run>/spec.md`, with every rule marked as observed or assumed, and ask the user only about rules that decide money, rights or data.
2. **Hunt, in parallel and blind.** Always these four, each with a unique name for its raw file:
   - `sapa:bug-hunter`, lens **spec**
   - `sapa:bug-hunter`, lens **mechanics**
   - `sapa:bug-hunter`, lens **load**
   - `sapa:security-auditor`
   
   If there is a specification written by people, add `sapa:spec-critic` on it. Its comments go into the report as questions, not as findings.
3. **Merge.** `sapa merge --run <run>`.
4. **Prove.** Split the candidates into batches of up to eight, keeping suspected duplicates together, and start one `sapa:reproducer` per batch in parallel. Write their answers into `findings.json`: `status`, `repro`, `reproduced_by`, `reason` and corrected fields.
5. **Gate.** `sapa gate --stage found`. A failing proof goes back to a reproducer with the output, once. After that the finding becomes `unproven`.
6. **Judge.** Start `sapa:judge` with the project, the run folder and the specification. Apply its decisions. If it says INCOMPLETE, send the hunters it names and continue from step 3 with a new run folder for the additional findings. At most two such rounds.
7. **Report.** `sapa report --run <run>`. Tell the user: how many proven defects by severity, the worst three in plain words with what could happen, what is suspected but not proven, and what nobody checked. Offer `/sapa:fix`.
