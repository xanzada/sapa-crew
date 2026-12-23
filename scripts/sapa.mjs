#!/usr/bin/env node
// Sapa Crew command line: the parts of the process that must not depend on an agent's word.
import { init, snapshot, merge, dedupe, claims, apply, fixed, verified, report } from './lib/run.mjs';
import { gate } from './lib/gate.mjs';
import { trace } from './lib/trace.mjs';
import { mutate } from './lib/mutate.mjs';

const HELP = `sapa <command> [options]

  init      --app <dir>                         create .sapa/runs/<id>/ and print its path
  snapshot  --app <dir> --run <dir>             keep a copy of the code before fixing (baseline);
                                                --round 2 for the code between two rounds of fixes
  merge     --run <dir> --expect <name,...>     join raw/*.json into findings.json, flag likely duplicates;
                                                exit 1 if one of the hunters you started left no result; --append for a later round
  dedupe    --run <dir> --map "F-001:F-002,F-003 F-008:F-009"
                                                mark findings with one root cause as duplicates
  claims    --run <dir> [--size 8]              write blind batches for the reproducers
  apply     --run <dir>                         take results/*.json from the reproducers into findings.json
  fixed     --run <dir> --by <developer> --ids <F-001,...>
                                                mark findings as fixed, still to be verified
  verified  --run <dir>                         take verify/*.json: a fix that does not hold is reopened
  gate      --app <dir> --run <dir> --stage found|fixed
                                                re-run every proof; exit 0 only if all of them hold
  trace     --spec <file> --tests <path,...>    requirement ids without a test, and tests for unknown ids
  mutate    --app <dir> --files <a,b> --test "<command>" [--budget 60] [--jobs 4] [--seed 1]
                                                break the code in small ways; report what the tests miss
  report    --run <dir>                         write report.md from findings.json

Exit codes: 0 passed, 1 failed the check, 2 wrong usage.`;

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}

const commands = { init, snapshot, merge, dedupe, claims, apply, fixed, verified, gate, trace, mutate, report };

const args = parseArgs(process.argv.slice(2));
const name = args._[0];
if (!name || args.help || !commands[name]) {
  console.log(HELP);
  process.exit(args.help || !name ? 0 : 2);
}
try {
  process.exitCode = (await commands[name](args)) ?? 0;
} catch (err) {
  console.error(`sapa ${name}: ${err.message}`);
  process.exitCode = 2;
}
