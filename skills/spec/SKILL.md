---
name: spec
description: Turn raw notes, a chat, a letter or an idea into a senior-level specification, have it reviewed cold, resolve the comments and design the tests. Use for requirements, a technical assignment (ТЗ), user stories or an integration contract.
argument-hint: "[files or text] [target format]"
---
# Specification: 

Read `${CLAUDE_PLUGIN_ROOT}/reference/orchestration.md` first. Reply in the language the user writes in.

1. Collect the sources. If a template or an example of an accepted document exists, use its structure.
2. `sapa:system-analyst` drafts the document in the project's documentation folder.
3. `sapa:spec-critic` receives only the document. Do not summarise the conversation for it.
4. The analyst answers every comment by number and edits the document. Repeat with a **new** critic until the verdict is "ready to build", at most three times.
5. `sapa:test-designer` writes the test cases. Its questions are the last check of the text: whatever has no computable answer goes back to the analyst.
6. `sapa trace --spec <doc> --tests <cases>` has to show no requirement without a test, or a written reason for each one it lists. It counts a number only inside a numbered test case (`TC-01`), not in a coverage table.
7. `sapa:judge` on the document and the cases.
8. Give the user the document, the open questions that only they can answer (with a recommendation for each) and nothing else. Never answer a business question on their behalf.
