// Run folders, merging of raw findings, and the human-readable report.
import fs from 'node:fs';
import path from 'node:path';
import { copyProject } from './sandbox.mjs';

const RANK = { critical: 0, high: 1, medium: 2, low: 3 };

export function init({ app }) {
  if (!app) throw new Error('needs --app');
  const base = path.join(path.resolve(app), '.sapa');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  let id = stamp;
  for (let n = 2; fs.existsSync(path.join(base, 'runs', id)); n++) id = `${stamp}-${n}`;
  const dir = path.join(base, 'runs', id);
  for (const d of ['raw', 'repro', 'results', 'verify']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  // Findings describe live holes, so the folder keeps itself out of git.
  fs.writeFileSync(path.join(base, '.gitignore'), '*\n');
  console.log(dir);
}

// Round 1 is "baseline". A defect that a fix brought in needs the code between the rounds: --round 2 and so on.
export function snapshot({ app, run, round = 1 }) {
  if (!app || !run || !/^[1-9]$/.test(String(round))) throw new Error('needs --app and --run, and --round 2 to 9 for a later round');
  const name = Number(round) === 1 ? 'baseline' : `baseline-${round}`;
  const dest = path.join(path.resolve(run), name);
  if (fs.existsSync(dest)) throw new Error(`${name} already exists; it must stay the code as it was before the fixes of that round`);
  const copy = copyProject(path.resolve(app));
  fs.cpSync(copy.dest, dest, { recursive: true, verbatimSymlinks: true });
  console.log(dest);
}

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

export function mergeFindings(raws, first = 1) {
  const all = raws.flatMap(({ name, data }) => (data.findings ?? []).map((f) => ({ ...f, file: norm(f.file), found_by: f.found_by ?? name })));
  all.sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9) || a.file.localeCompare(b.file) || a.line - b.line);
  return all.map((f, i) => {
    const id = `F-${String(first + i).padStart(3, '0')}`;
    const near = all.slice(0, i).findIndex((g) => g.file === f.file && Math.abs(Number(g.line) - Number(f.line)) <= 8);
    const { evidence, ...rest } = f;
    return { id, status: 'candidate', ...rest, ...(near >= 0 ? { maybe_duplicate_of: `F-${String(first + near).padStart(3, '0')}` } : {}) };
  });
}

// A hunter that was stopped, crashed or forgot its file must not look like a hunter that found nothing.
// With --append a later round joins the same run: earlier decisions and numbers stay as they are.
// A file that was taken in is renamed, so an agent that reports again under the same name is read again.
export function merge({ run, expect, append }) {
  if (!run || typeof expect !== 'string') throw new Error('needs --run and --expect <names of all hunters you started>');
  const rawDir = path.join(path.resolve(run), 'raw');
  const fresh = fs.readdirSync(rawDir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => ({ name: f.replace(/\.json$/, ''), data: JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')) }));
  const target = path.join(path.resolve(run), 'findings.json');
  if (fs.existsSync(target) !== Boolean(append)) throw new Error(append ? 'nothing to append to: findings.json does not exist' : 'findings.json already exists; use --append for a later round');
  const old = append ? load(run) : { findings: [], not_covered: [] };
  const last = Math.max(0, ...old.findings.map((f) => Number(f.id.slice(2))));
  const findings = mergeFindings(fresh, last + 1);
  const not_covered = [...old.not_covered, ...fresh.flatMap(({ name, data }) => (data.not_covered ?? []).map((x) => `${name}: ${x}`))];
  const missing = [...new Set([...(old.missing ?? []), ...expect.split(',').map((n) => n.trim()).filter(Boolean)])].filter((n) => !fresh.some((r) => r.name === n));
  save(run, { findings: [...old.findings, ...findings], not_covered, missing });
  for (const { name } of fresh) setAside(path.join(rawDir, `${name}.json`));
  console.log(`${findings.length} candidates from ${fresh.length} hunters -> ${target}`);
  for (const f of findings) console.log(`${f.id} [${f.severity}/${f.kind}] ${f.file}:${f.line} ${f.title}${f.maybe_duplicate_of ? ` (maybe same as ${f.maybe_duplicate_of})` : ''}`);
  if (missing.length) { console.log(`INCOMPLETE: no new result from ${missing.join(', ')}`); return 1; }
}

function setAside(file) {
  let n = 1;
  while (fs.existsSync(`${file}.done${n > 1 ? `-${n}` : ''}`)) n++;
  fs.renameSync(file, `${file}.done${n > 1 ? `-${n}` : ''}`);
}

const load = (run) => JSON.parse(fs.readFileSync(path.join(path.resolve(run), 'findings.json'), 'utf8'));
const save = (run, data) => fs.writeFileSync(path.join(path.resolve(run), 'findings.json'), JSON.stringify(data, null, 2));

// "F-001:F-002,F-003 F-008:F-010" -> the ids after the colon are the same defect as the one before it.
export function markDuplicates(findings, map) {
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const group of map.trim().split(/\s+/)) {
    const [main, rest] = group.split(':');
    const keep = byId.get(main);
    if (!keep || !rest) throw new Error(`cannot read group "${group}"`);
    for (const id of rest.split(',')) {
      const f = byId.get(id);
      if (!f || f === keep) throw new Error(`unknown id "${id}" in group "${group}"`);
      // In a later round a new claim may repeat a defect that is already proven. A decided claim is never hidden.
      if (f.status !== 'candidate' || !['candidate', 'confirmed'].includes(keep.status)) throw new Error(`${group}: only an undecided finding can become a duplicate, and only of an open or confirmed one`);
      Object.assign(f, { status: 'duplicate', duplicate_of: main, reason: `same defect as ${main}` });
      keep.also_found_by = [...new Set([...(keep.also_found_by ?? []), f.found_by])].filter((n) => n !== keep.found_by);
    }
  }
  return findings;
}

export function dedupe({ run, map }) {
  if (!run || typeof map !== 'string') throw new Error('needs --run and --map "F-001:F-002,F-003 ..."');
  const data = load(run);
  markDuplicates(data.findings, map);
  save(run, data);
  console.log(`${data.findings.filter((f) => f.status === 'candidate').length} distinct candidates left`);
}

// What a reproducer may see: the claim, never who found it or why they believe it.
const VISIBLE = ['id', 'title', 'kind', 'severity', 'file', 'line', 'claim', 'expected', 'basis'];

export function claims({ run, size = 8 }) {
  if (!run) throw new Error('needs --run');
  const dir = path.join(path.resolve(run), 'claims');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const open = load(run).findings.filter((f) => f.status === 'candidate')
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .map((f) => Object.fromEntries(VISIBLE.map((k) => [k, f[k]])));
  const batches = Math.ceil(open.length / Number(size));
  const per = Math.ceil(open.length / Math.max(batches, 1));
  for (let i = 0; i < batches; i++) {
    const file = path.join(dir, `batch-${i + 1}.json`);
    const part = open.slice(i * per, (i + 1) * per);
    fs.writeFileSync(file, JSON.stringify({ claims: part }, null, 2));
    console.log(`${file}  ${part.map((c) => c.id).join(' ')}`);
  }
}

const DECISIONS = ['confirmed', 'rejected', 'unproven', 'duplicate'];
const CORRECTABLE = ['title', 'severity', 'file', 'line', 'claim', 'expected', 'basis', 'repro', 'reason', 'duplicate_of'];

export function applyDecisions(findings, name, results) {
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const r of results) {
    const f = byId.get(r.id);
    if (!f) throw new Error(`${name}: unknown id ${r.id}`);
    if (!DECISIONS.includes(r.status)) throw new Error(`${name}: ${r.id} has unknown status "${r.status}"`);
    if (r.status === 'confirmed' && !r.repro) throw new Error(`${name}: ${r.id} is confirmed without a proof script`);
    if (r.status !== 'confirmed' && !r.reason) throw new Error(`${name}: ${r.id} is ${r.status} without a reason`);
    // The same file may be read again after a proof was corrected. That must not undo a fix.
    if (f.status === 'fixed' && f.reproduced_by === name) continue;
    if (f.status !== 'candidate' && f.reproduced_by !== name) throw new Error(`${name}: ${r.id} was already decided`);
    for (const k of CORRECTABLE) if (r[k] !== undefined) f[k] = r[k];
    Object.assign(f, { status: r.status, reproduced_by: name });
  }
  return findings;
}

export function apply({ run }) {
  if (!run) throw new Error('needs --run');
  const dir = path.join(path.resolve(run), 'results');
  const data = load(run);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    applyDecisions(data.findings, file.replace(/\.json$/, ''), JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).results);
  }
  save(run, data);
  const count = (s) => data.findings.filter((f) => f.status === s);
  for (const s of [...DECISIONS, 'candidate']) if (count(s).length) console.log(`${s}: ${count(s).length}  ${s === 'duplicate' ? '' : count(s).map((f) => f.id).join(' ')}`);
}

// A developer says it is fixed. That alone counts for nothing: the gate wants verified_by as well.
export function fixed({ run, by, ids }) {
  if (!run || typeof by !== 'string' || typeof ids !== 'string') throw new Error('needs --run, --by <developer> and --ids F-001,F-002');
  const data = load(run);
  for (const id of ids.split(',')) {
    const f = data.findings.find((x) => x.id === id);
    if (f?.status !== 'confirmed') throw new Error(`${id} is not a confirmed finding`);
    Object.assign(f, { status: 'fixed', fixed_by: by });
    delete f.verified_by;
  }
  save(run, data);
}

export function applyVerification(findings, name, results) {
  for (const r of results) {
    const f = findings.find((x) => x.id === r.id);
    if (f?.status !== 'fixed') throw new Error(`${name}: ${r.id} is not marked as fixed`);
    if ([f.fixed_by, f.found_by, f.reproduced_by].includes(name)) throw new Error(`${name}: ${r.id} cannot be verified by the one who found, proved or fixed it`);
    if (typeof r.holds !== 'boolean' || !r.reason) throw new Error(`${name}: ${r.id} needs "holds" (true or false) and "reason"`);
    if (r.holds) Object.assign(f, { verified_by: name, verified: r.reason });
    else Object.assign(f, { status: 'confirmed', reopened: r.reason });
  }
  return findings;
}

export function verified({ run }) {
  if (!run) throw new Error('needs --run');
  const dir = path.join(path.resolve(run), 'verify');
  const data = load(run);
  // Read once: a file that was taken in moves aside, so a second attempt at a fix gets a fresh answer.
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const full = path.join(dir, file);
    applyVerification(data.findings, file.replace(/\.json$/, ''), JSON.parse(fs.readFileSync(full, 'utf8')).results);
    setAside(full);
  }
  save(run, data);
  const list = (fn) => data.findings.filter(fn).map((f) => f.id).join(' ') || '-';
  console.log(`holds: ${list((f) => f.status === 'fixed' && f.verified_by)}\nnot verified yet: ${list((f) => f.status === 'fixed' && !f.verified_by)}\nreopened: ${list((f) => f.reopened && f.status === 'confirmed')}`);
}

export function renderReport({ findings, not_covered = [], missing = [] }, gates) {
  const by = (s) => findings.filter((f) => s.includes(f.status)).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const proven = by(['confirmed', 'fixed']);
  const lines = ['# Audit report', ''];
  if (missing.length) lines.push(`**Incomplete.** No result from: ${missing.join(', ')}. Their part was not checked, which says nothing about whether it is clean.`, '');
  const count = (s) => proven.filter((f) => f.severity === s).length;
  lines.push(`Proven defects: **${proven.length}** (critical ${count('critical')}, high ${count('high')}, medium ${count('medium')}, low ${count('low')}). Fixed and verified: **${by(['fixed']).length}**.`, '');
  for (const g of gates) lines.push(`Evidence gate (${g.stage}): **${g.pass ? 'passed' : 'FAILED'}**, ${g.results.filter((r) => r.pass).length} of ${g.checked} proofs hold.`, '');
  for (const f of proven) {
    lines.push(`## ${f.id} · ${f.severity} · ${f.title}`, '', `- Where: \`${f.file}:${f.line}\``, `- What happens: ${f.claim}`, `- Expected: ${f.expected}`, `- Basis: ${f.basis}`, `- Found by: ${[f.found_by, ...(f.also_found_by ?? [])].join(', ')}; proved by: ${f.reproduced_by}`, `- Proof: \`${f.repro}\``, `- Status: ${f.status}${f.fix ? `. Fix: ${f.fix}` : ''}`, '');
  }
  const unproven = by(['unproven']);
  if (unproven.length) lines.push('## Suspected, not proven', '', ...unproven.map((f) => `- ${f.title} (\`${f.file}:${f.line}\`): ${f.reason ?? 'no proof'}`), '');
  const rejected = by(['rejected']);
  if (rejected.length) lines.push('## Rejected', '', ...rejected.map((f) => `- ${f.title}: ${f.reason ?? f.status}`), '');
  lines.push('## Not covered', '', ...(not_covered.length ? not_covered.map((x) => `- ${x}`) : ['- Nothing was recorded as skipped. Treat that with suspicion.']), '');
  return lines.join('\n');
}

export function report({ run }) {
  if (!run) throw new Error('needs --run');
  const dir = path.resolve(run);
  const gates = ['found', 'fixed'].map((s) => path.join(dir, `gate-${s}.json`)).filter(fs.existsSync).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  const file = path.join(dir, 'report.md');
  fs.writeFileSync(file, renderReport(JSON.parse(fs.readFileSync(path.join(dir, 'findings.json'), 'utf8')), gates));
  console.log(file);
}
