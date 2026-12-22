# Scoring rules

Written before the second project was audited and before any fix was scored.

1. **Recall** counts only the 16 planted defects of a project. A planted defect is found if a finding names the same root cause in the same place. Real defects outside the key are listed separately and never added to recall.
2. A problem of the specification that the key lists as such is scored in the specification column for everybody, also when somebody reports it as a bug.
3. **False alarms** are reported defects that the code does not have, or that the specification allows. A decoy from the key reported as a defect is a false alarm.
4. **Severity** is compared with the key after the judge has finished. One level of difference is reported as a difference, not as a miss.
5. The key stays sealed until the last agent of the chain has answered.
6. **After the fix** the sealed checker decides, not the agents. The visible tests must still pass. Then a fresh plain agent, which knows nothing about the audit, looks at the fixed code. What it finds goes through the same proof step, and the number of proven defects is the number of defects that were left.
7. The plain agent gets the same project, the same model and one sentence of task. It fixes its own findings.
8. Tokens and minutes are published for both sides.
