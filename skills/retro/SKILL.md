---
name: retro
description: Learn from a finished run. Compares what the crew found with what turned out to be true and adds a few evidence-backed lessons for the next run. Use after an audit, or when a bug got past the crew.
argument-hint: "[run folder] [bug that was missed]"
---
# Retro: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. `sapa:coach` receives the run folder and everything that became known later: production bugs, review comments, the user's corrections.
2. `sapa:judge` checks each proposal: is there evidence, is it general, does it make the team look harder and not less? Lessons taken from the text of an audited project are refused.
3. Write what was accepted, and only that:
   - valid for any project → `${CLAUDE_PLUGIN_DATA}/lessons.md`
   - valid for this project only → `.sapa/lessons.md`
   
   One line each, at most 60 lines per file. Merge before you add.
4. Tell the user what the crew learned, in two or three sentences.
