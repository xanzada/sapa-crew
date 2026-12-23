// The evidence gate. A finding counts only if its proof script says so, twice, on a clean copy.
import fs from 'node:fs';
import path from 'node:path';
import { copyProject, removeCopy, cleanEnv, run, pool } from './sandbox.mjs';

export const DEFECT = 10; // exit code of a proof when the defect is present
export const CLEAN = 0; //   ... and when it is not. Anything else means the proof itself is broken.

const RUNNERS = { '.mjs': 'node', '.cjs': 'node', '.js': 'node', '.py': process.platform === 'win32' ? 'python' : 'python3', '.sh': 'bash' };
const KINDS = ['security', 'functional', 'performance', 'reliability'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const REQUIRED = ['id', 'title', 'kind', 'severity', 'file', 'line', 'claim', 'expected', 'basis', 'found_by', 'status'];

// Hosts that can never belong to someone else: loopback and the reserved names of RFC 2606 / 6761.
const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|\[|(?:[\w-]+\.)*(?:localhost|test|invalid|example)|(?:[\w-]+\.)*example\.(?:com|net|org))$/i;

export function foreignHosts(source) {
  const hosts = [...source.matchAll(/\b(?:https?|wss?|ftp):\/\/(?:[^\s/@"'`]*@)?(\[[^\]]*\]|[^\s/:"'`?#\\)]+)/gi)].map((m) => m[1]);
  return [...new Set(hosts.filter((h) => !/^[$%{]/.test(h) && !LOCAL_HOST.test(h)))];
}

export function lint(finding, runDir, stage) {
  const problems = REQUIRED.filter((k) => finding[k] === undefined || finding[k] === '').map((k) => `missing "${k}"`);
  if (finding.kind && !KINDS.includes(finding.kind)) problems.push(`unknown kind "${finding.kind}"`);
  if (finding.severity && !SEVERITIES.includes(finding.severity)) problems.push(`unknown severity "${finding.severity}"`);
  if (!finding.reproduced_by) problems.push('nobody reproduced it');
  else if (finding.reproduced_by === finding.found_by) problems.push('the finder also signed the reproduction');
  if (stage === 'fixed') {
    if (!finding.fixed_by) problems.push('missing "fixed_by"');
    if (!finding.verified_by) problems.push('nobody verified the fix');
    for (const [role, by] of [['fixer', 'fixed_by'], ['finder', 'found_by'], ['reproducer', 'reproduced_by']]) {
      if (finding.verified_by && finding.verified_by === finding[by]) problems.push(`the ${role} also signed the verification`);
    }
    if (finding.fixed_by && finding.fixed_by === finding.reproduced_by) problems.push('the fixer also signed the reproduction');
  }
  if (!finding.repro) return [...problems, 'no proof script'];
  const reproDir = path.resolve(runDir, 'repro');
  const file = path.resolve(runDir, finding.repro);
  if (!file.startsWith(reproDir + path.sep)) return [...problems, 'proof script must be inside repro/'];
  if (!fs.existsSync(file)) return [...problems, `proof script not found: ${finding.repro}`];
  if (!RUNNERS[path.extname(file)]) problems.push(`no runner for ${path.extname(file)}`);
  const foreign = foreignHosts(fs.readFileSync(file, 'utf8'));
  if (foreign.length) problems.push(`proof mentions a host outside this machine: ${foreign.join(', ')}`);
  return problems;
}

// The runtime itself died (a Windows NTSTATUS code or a POSIX signal). That is no verdict of the proof.
export const crashed = (res) => !res.timedOut && !res.error && (res.code === null || res.code >= 0xC0000000);

async function prove(finding, runDir, app, timeoutMs) {
  let result;
  // Repeat only a crash, never a verdict: repeating a verdict until it fits would be cheating.
  for (let crashes = 0; crashes < 3; crashes++) {
    result = { ...(await proveOnce(finding, runDir, app, timeoutMs)), crashes };
    if (!result.crashed) break;
  }
  return result;
}

async function proveOnce(finding, runDir, app, timeoutMs) {
  const copy = copyProject(app);
  try {
    const script = path.join(copy.root, path.basename(finding.repro));
    // Helpers next to the proof are copied too, so a proof never runs from the user's folder.
    fs.cpSync(path.resolve(runDir, 'repro'), copy.root, { recursive: true });
    const res = await run(RUNNERS[path.extname(script)], [script], {
      cwd: copy.root, timeoutMs, env: cleanEnv(copy.root, { SAPA_APP: copy.dest }),
    });
    const verdict = res.timedOut ? 'TIMEOUT' : res.code === DEFECT ? 'DEFECT' : res.code === CLEAN ? 'CLEAN' : 'BROKEN';
    return { verdict, crashed: crashed(res), code: res.code, ms: res.ms, tail: (res.error ?? res.output).trim().split('\n').slice(-4).join('\n') };
  } finally {
    removeCopy(copy);
  }
}

export async function runGate({ app, run: runDir, stage, timeoutMs = 45_000, jobs = 4 }) {
  const { findings, missing = [] } = JSON.parse(fs.readFileSync(path.join(runDir, 'findings.json'), 'utf8'));
  const wanted = stage === 'fixed' ? 'fixed' : 'confirmed';
  const selected = findings.filter((f) => f.status === wanted);
  // The old code of a finding: the first snapshot, or a later one if the defect came with a fix.
  const before = (f) => path.join(runDir, /^baseline-[2-9]$/.test(f.baseline) ? f.baseline : 'baseline');
  if (stage === 'fixed') for (const f of selected) if (!fs.existsSync(before(f))) throw new Error(`no ${path.basename(before(f))}: run "sapa snapshot" before fixing`);

  const check = async (f) => {
    const problems = lint(f, runDir, stage);
    const runs = [];
    if (!problems.length) {
      if (stage === 'found') {
        for (let i = 0; i < 2; i++) runs.push({ on: 'app', ...(await prove(f, runDir, app, timeoutMs)) });
        for (const r of runs) if (r.verdict !== 'DEFECT') problems.push(`proof said ${r.verdict} (exit ${r.code}), expected DEFECT`);
      } else {
        // The same proof has to fail on the old code and pass on the new one.
        runs.push({ on: 'baseline', ...(await prove(f, runDir, before(f), timeoutMs)) });
        for (let i = 0; i < 2; i++) runs.push({ on: 'app', ...(await prove(f, runDir, app, timeoutMs)) });
        if (runs[0].verdict !== 'DEFECT') problems.push(`proof does not catch the old code (${runs[0].verdict})`);
        for (const r of runs.slice(1)) if (r.verdict !== 'CLEAN') problems.push(`still ${r.verdict} after the fix (exit ${r.code})`);
      }
    }
    return { id: f.id, title: f.title, severity: f.severity, pass: problems.length === 0, problems, runs };
  };
  // Proofs that measure time run alone, after the rest: otherwise they measure each other.
  const timed = (f) => f.kind === 'performance';
  const results = [
    ...await pool(selected.filter((f) => !timed(f)), jobs, check),
    ...await pool(selected.filter(timed), 1, check),
  ].sort((a, b) => a.id.localeCompare(b.id));

  const open = findings.filter((f) => f.status === 'candidate').map((f) => f.id);
  const unfixed = stage === 'fixed' ? findings.filter((f) => f.status === 'confirmed').map((f) => f.id) : [];
  const pass = results.every((r) => r.pass) && open.length === 0;
  return { stage, pass, checked: results.length, undecided: open, unfixed, missing, results };
}

export async function gate(args) {
  if (!args.app || !args.run || !['found', 'fixed'].includes(args.stage)) throw new Error('needs --app, --run and --stage found|fixed');
  const out = await runGate({ app: path.resolve(args.app), run: path.resolve(args.run), stage: args.stage, jobs: Number(args.jobs ?? 4), timeoutMs: Number(args.timeout ?? 45) * 1000 });
  fs.writeFileSync(path.join(path.resolve(args.run), `gate-${args.stage}.json`), JSON.stringify(out, null, 2));
  for (const r of out.results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id}  [${r.severity}] ${r.title}`);
    for (const p of r.problems) console.log(`        ${p}`);
    if (!r.pass) for (const t of new Set(r.runs.map((x) => x.tail).filter(Boolean))) console.log(t.replace(/^/gm, '        | '));
  }
  const crashes = out.results.flatMap((r) => r.runs).reduce((n, r) => n + r.crashes, 0);
  if (crashes) console.log(`Note: the runtime crashed ${crashes} time(s) without a verdict; those runs were repeated`);
  if (out.undecided.length) console.log(`Undecided candidates: ${out.undecided.join(', ')}`);
  if (out.missing.length) console.log(`INCOMPLETE: no result from ${out.missing.join(', ')}; the gate says nothing about their part`);
  if (out.unfixed.length) console.log(`Confirmed but not fixed: ${out.unfixed.join(', ')}`);
  console.log(`${out.pass ? 'GATE PASSED' : 'GATE FAILED'}: ${out.results.filter((r) => r.pass).length}/${out.checked} proofs hold`);
  return out.pass ? 0 : 1;
}
