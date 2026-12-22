# System analysis playbook

## A requirement is ready when
It is necessary, unambiguous, complete, singular, feasible, verifiable and does not conflict with another one (ISO/IEC/IEEE 29148:2018). In practice: a tester who never met you can write a pass/fail check from it without asking.

Write behaviour in one of these shapes (EARS):
- The `<system>` shall `<response>`.
- **When** `<event>`, the `<system>` shall `<response>`.
- **While** `<state>`, the `<system>` shall `<response>`.
- **If** `<unwanted condition>`, **then** the `<system>` shall `<response>`.
- **Where** `<feature is present>`, the `<system>` shall `<response>`.

Give each an id (`REQ-01`), a source (who or what said so), a priority, and at least one acceptance criterion with **concrete values** (Given / When / Then).

## Words that hide a missing decision
fast, convenient, flexible, etc., and so on, if necessary, as a rule, usually, correct, modern, secure, minimal, "the system should allow". Also the passive voice with no actor ("the order is cancelled": by whom, until when?). Replace with a number, an actor or a question.

## The questions people forget
- **Actors and rights.** Who may do it, who may see it, who may undo it?
- **States.** All states, all transitions, and what happens to an object stuck half-way.
- **Boundaries.** Minimum, maximum, exactly equal, empty, first, last.
- **Time.** Time zone, working hours, holidays, deadlines, what happens at midnight.
- **Money.** Currency, rounding rule and where it is applied, refunds, partial payment, tax.
- **Repeat and parallel.** The same request twice; two people at once; retries.
- **Failure.** The other system is down, slow, answers twice, answers with garbage.
- **Data.** Source of truth, history, personal data, retention, deletion, migration of what already exists.
- **Change.** What happens to objects created under the old rule?

## Quality requirements
Walk the nine characteristics of ISO/IEC 25010:2023: functional suitability, performance efficiency, compatibility, interaction capability, reliability, security, maintainability, flexibility, safety. For each that matters write a number and a way to measure it: "95% of `GET /menu` answers within 300 ms at 200 requests per second on the staging size". Say which ones do not matter here and why.

## Integration contract
For every call between systems: purpose, direction, who starts it, sync or async, endpoint or topic, authentication, request and response with types, required fields, limits and an example, error codes with what the caller must do, timeout, retry and backoff, idempotency key, ordering, duplicates, versioning, volume, monitoring, owner. For REST write OpenAPI 3.1; for events write AsyncAPI or a table with the same facts.

## Diagrams
Draw only when it answers a question that text does not: sequence for a call between systems, state for an object with a life cycle, BPMN-style flow for a process with several people, ER for data. Mermaid in Markdown, one idea per diagram. The text and the diagram must agree.

## Output: one document
1. Goal and how success is measured. 2. Scope and what is out of scope. 3. Glossary. 4. Actors and rights (table). 5. Requirements with acceptance criteria. 6. States and data. 7. Integrations. 8. Quality requirements. 9. Assumptions, each marked. 10. Open questions, each with an owner, the options, your recommendation and what it blocks.

Never fill a gap silently. A guess is allowed if it is written under Assumptions.
