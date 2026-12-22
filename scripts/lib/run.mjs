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
  for (const d of ['raw', 'repro']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  // Findings describe live holes, so the folder keeps itself out of git.
  fs.writeFileSync(path.join(base, '.gitignore'), '*\n');
  console.log(dir);
}

export function snapshot({ app, run }) {
  if (!app || !run) throw new Error('needs --app and --run');
  const dest = path.join(path.resolve(run), 'baseline');
  if (fs.existsSync(dest)) throw new Error('baseline already exists; it must stay the code as it was before any fix');
  const copy = copyProject(path.resolve(app));
  fs.cpSync(copy.dest, dest, { recursive: true, verbatimSymlinks: true });
  console.log(dest);
}

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

export function mergeFindings(raws) {
  const all = raws.flatMap(({ name, data }) => (data.findings ?? []).map((f) => ({ ...f, file: norm(f.file), found_by: f.found_by ?? name })));
  all.sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9) || a.file.localeCompare(b.file) || a.line - b.line);
  return all.map((f, i) => {
    const id = `F-${String(i + 1).padStart(3, '0')}`;
    const near = all.slice(0, i).findIndex((g) => g.file === f.file && Math.abs(Number(g.line) - Number(f.line)) <= 8);
    const { evidence, ...rest } = f;
    return { id, status: 'candidate', ...rest, ...(near >= 0 ? { maybe_duplicate_of: `F-${String(near + 1).padStart(3, '0')}` } : {}) };
  });
}

export function merge({ run }) {
  if (!run) throw new Error('needs --run');
  const rawDir = path.join(path.resolve(run), 'raw');
  const raws = fs.readdirSync(rawDir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => ({ name: f.replace(/\.json$/, ''), data: JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')) }));
  const target = path.join(path.resolve(run), 'findings.json');
  if (fs.existsSync(target)) throw new Error('findings.json already exists; use a new run instead of overwriting decisions');
  const findings = mergeFindings(raws);
  const not_covered = raws.flatMap(({ name, data }) => (data.not_covered ?? []).map((x) => `${name}: ${x}`));
  fs.writeFileSync(target, JSON.stringify({ findings, not_covered }, null, 2));
  console.log(`${findings.length} candidates from ${raws.length} hunters -> ${target}`);
  // What a reproducer may see: the claim, never the hunter's reasoning.
  for (const f of findings) console.log(`${f.id} [${f.severity}/${f.kind}] ${f.file}:${f.line} ${f.title}${f.maybe_duplicate_of ? ` (maybe same as ${f.maybe_duplicate_of})` : ''}`);
}

export function renderReport({ findings, not_covered = [] }, gates) {
  const by = (s) => findings.filter((f) => s.includes(f.status)).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const proven = by(['confirmed', 'fixed']);
  const lines = ['# Audit report', ''];
  const count = (s) => proven.filter((f) => f.severity === s).length;
  lines.push(`Proven defects: **${proven.length}** (critical ${count('critical')}, high ${count('high')}, medium ${count('medium')}, low ${count('low')}). Fixed and verified: **${by(['fixed']).length}**.`, '');
  for (const g of gates) lines.push(`Evidence gate (${g.stage}): **${g.pass ? 'passed' : 'FAILED'}**, ${g.results.filter((r) => r.pass).length} of ${g.checked} proofs hold.`, '');
  for (const f of proven) {
    lines.push(`## ${f.id} · ${f.severity} · ${f.title}`, '', `- Where: \`${f.file}:${f.line}\``, `- What happens: ${f.claim}`, `- Expected: ${f.expected}`, `- Basis: ${f.basis}`, `- Proof: \`${f.repro}\``, `- Status: ${f.status}${f.fix ? `. Fix: ${f.fix}` : ''}`, '');
  }
  const unproven = by(['unproven']);
  if (unproven.length) lines.push('## Suspected, not proven', '', ...unproven.map((f) => `- ${f.title} (\`${f.file}:${f.line}\`): ${f.reason ?? 'no proof'}`), '');
  const rejected = by(['rejected', 'duplicate']);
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
