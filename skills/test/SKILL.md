---
name: test
description: Design and write independent automated tests for a feature or project and prove by deliberate breakage that they catch real bugs. Use when the user asks for tests, test cases, a test plan or better coverage.
argument-hint: "[feature, files or project]"
---
# Tests: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. Find the requirements. If there are none, have `sapa:system-analyst` write down the behaviour as observed, and have the user confirm the rules on money, rights and data.
2. `sapa:test-designer` designs from the requirements.
3. `sapa mutate` with the existing tests gives the starting number.
4. `sapa:test-engineer` automates. Give it the cases, not the discussion.
5. `sapa trace` for coverage of requirements, `sapa mutate` again for strength.
6. `sapa:judge` reviews a sample: which bug would each test catch?
7. Report: requirements covered, share of deliberate breakages caught before and after, defects found, what is not tested and why, and the command to run everything. If a test is red because the product is wrong, say so first.
