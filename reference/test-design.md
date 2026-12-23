# Test design

## Start from risk
For each requirement: how likely is it to be wrong, how bad is it if it is? Spend the tests there. Say what you decided not to test.

## Pick the technique by the shape of the rule
| Shape | Technique |
|---|---|
| Ranges, limits, sizes | Equivalence classes and three-value boundaries (just below, on, just above) |
| Several conditions decide one result | Decision table, one test per rule that can really occur |
| An object with a life cycle | State transitions, including every forbidden one |
| Create, read, update, delete by several roles | CRUD matrix by role |
| Many independent options | Pairwise |
| No exact expected value | Metamorphic relation (adding a filter never adds rows; order of items does not change the total) or a property checked on generated data |
| A user goal over several steps | Scenario with its alternative and failure branches |
| Unknown territory | Time-boxed exploratory charter: explore X with Y to learn Z |

## A test is worth keeping when
- It fails if the behaviour breaks. Prove it: break the code once, or run `sapa mutate`.
- The expected value comes from the requirement or is worked out by hand, never copied from what the code returned.
- It names the requirement (`REQ-07`) and reads as input → result.
- It is independent: own data, any order, no sleep, fixed clock and seed.
- It checks the effect (balance, row, message sent), not only the status code.
- Its data make a wrong result visible. A value of 0, an empty list or two equal numbers hide the fault: "the clerk must not see today's total" proves nothing on a day when nothing was paid.
- It checks what must be gone as well as what must be there: after a move the old place is free, after a cancellation the portion is back.

Tests written by the author of the code repeat the author's misunderstanding. Write from the spec first, then open the code only for names and wiring. When code and spec disagree, that is a finding, not a reason to adjust the test.

## Levels
Put a check at the lowest level that can fail for the right reason: rule → unit; query, transaction, serialisation → integration with the real engine; contract between services → contract test; a handful of money-making journeys → end to end. Do not mock the thing under test.

## A test case has
Id, requirement, risk, precondition, data, steps, expected result (visible **and** stored), priority, level. A bug report has title (what, where, when), build, steps, actual, expected with its source, evidence, severity, how often, and what you already ruled out.
