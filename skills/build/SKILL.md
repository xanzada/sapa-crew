---
name: build
description: Take a feature from idea to judged code through the whole chain of analyst, critic, architect, test designer, developer, tester, security and judge. Use when the user wants something built with senior-level process.
argument-hint: "[what to build]"
disable-model-invocation: true
---
# Build: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. `/sapa:spec` until the critic says "ready to build". **Stop for the user**: they approve the specification and answer the open questions.
2. `sapa:architect` designs. A fresh `sapa:spec-critic` reads the design cold. If a decision is expensive to reverse, show the user the options with your recommendation.
3. `sapa:test-designer` writes the acceptance cases before there is code.
4. For each slice: `sapa:test-engineer` writes failing acceptance tests, `sapa:developer` makes them pass, then the next slice.
5. `/sapa:audit` on what was built, `/sapa:fix` for what it finds.
6. `sapa:performance-engineer` if a requirement contains a number for speed or load.
7. `sapa:judge` on the whole: specification against tests against behaviour.
8. Hand over: what works, how to run it, how it was checked, what is left.
