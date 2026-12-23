import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tree, sapa } from './helpers.mjs';
import { compare } from '../scripts/lib/trace.mjs';
import { mutants, apply } from '../scripts/lib/mutate.mjs';
import { mergeFindings, renderReport, markDuplicates, applyDecisions, applyVerification } from '../scripts/lib/run.mjs';

test('init makes a run folder that git ignores', () => {
  const root = tree({ 'a.js': '' });
  const a = sapa('init', '--app', root).out.trim();
  const b = sapa('init', '--app', root).out.trim();
  assert.ok(fs.existsSync(path.join(a, 'raw')) && fs.existsSync(path.join(b, 'repro')));
  assert.notEqual(a, b);
  assert.equal(fs.readFileSync(path.join(root, '.sapa/.gitignore'), 'utf8'), '*\n');
});

test('snapshot is taken once and never replaced', () => {
  const root = tree({ 'app/a.js': '1', 'run/x': '' });
  const args = ['snapshot', '--app', path.join(root, 'app'), '--run', path.join(root, 'run')];
  assert.equal(sapa(...args).code, 0);
  assert.equal(fs.readFileSync(path.join(root, 'run/baseline/a.js'), 'utf8'), '1');
  assert.equal(sapa(...args).code, 2);
});

test('merge numbers by severity, hides the evidence and flags neighbours', () => {
  const f = (file, line, severity) => ({ title: file, file, line, severity, kind: 'functional', evidence: 'secret reasoning' });
  const out = mergeFindings([{ name: 'h1', data: { findings: [f('./a.js', 10, 'low'), f('b.js', 5, 'critical')] } }, { name: 'h2', data: { findings: [f('a.js', 14, 'low')] } }]);
  assert.deepEqual(out.map((x) => [x.id, x.file, x.found_by]), [['F-001', 'b.js', 'h1'], ['F-002', 'a.js', 'h1'], ['F-003', 'a.js', 'h2']]);
  assert.equal(out[2].maybe_duplicate_of, 'F-002');
  assert.ok(out.every((x) => x.evidence === undefined && x.status === 'candidate'));
});

test('the report counts only proven defects and shows the gaps', () => {
  const base = { file: 'a', line: 1, claim: 'c', expected: 'e', basis: 'b', repro: 'r' };
  const md = renderReport({ findings: [{ id: '1', title: 'T1', severity: 'high', status: 'confirmed', ...base }, { id: '2', title: 'T2', severity: 'critical', status: 'unproven', ...base }], not_covered: ['h1: legacy'] }, []);
  assert.match(md, /Proven defects: \*\*1\*\* \(critical 0, high 1/);
  assert.match(md, /Suspected, not proven\n\n- T2/);
  assert.match(md, /h1: legacy/);
});

test('trace finds untested and invented requirements', () => {
  const r = compare('REQ-01 a REQ-02 b NFR-1 c', [{ file: 't', text: 'REQ-01 REQ-010 NFR-1' }]);
  assert.deepEqual([r.uncovered, r.unknown], [['REQ-02'], ['REQ-010']]);
});

test('trace wants the requirements that the spec defines, not every number it mentions', () => {
  const spec = 'Merged and no longer used: REQ-02.\n#### REQ-01. Price\nSee REQ-02.\n| **НФТ-03** | speed |\n- US-4: story\n';
  const r = compare(spec, [{ file: 't.js', text: '// REQ-01 REQ-02 НФТ-03' }]);
  assert.deepEqual([r.total, r.uncovered, r.unknown], [3, ['US-4'], ['REQ-02']]);
});

test('trace counts a requirement as tested only inside a test case', () => {
  const doc = '# Cases\nREQ-01 REQ-02 REQ-03\n### TC-01. Price (REQ-01)\nSteps\n#### Data\nREQ-02\n## Not tested\n| REQ-03 | no answer yet |\n';
  const r = compare('REQ-01 REQ-02 REQ-03', [{ file: 'cases.md', text: doc }]);
  assert.deepEqual(r.uncovered, ['REQ-03']);
});

test('mutants skip strings and comments and change exactly one place', () => {
  const src = "// a === b\nconst s = 'x === y';\nif (a === b && c < d) return true;\n";
  const m = mutants(src, 'a.js');
  assert.deepEqual(m.map((x) => `${x.line}:${x.from}>${x.to}`).sort(), ['3:&&>||', '3:<><=', '3:===>!==', '3:true>false']);
  for (const x of m) assert.equal(apply(src, x).split('\n').filter((l, i) => l !== src.split('\n')[i]).length, 1);
});

const APP = { 'price.mjs': 'export const price = (n) => (n >= 10 ? n - 1 : n);\n' };
test('mutate tells strong tests from tests that check nothing', () => {
  const strong = tree({ ...APP, 't.mjs': "import { price } from './price.mjs'; if (price(10) !== 9 || price(9) !== 9 || price(12) !== 11) process.exit(1);" });
  const weak = tree({ ...APP, 't.mjs': "import { price } from './price.mjs'; price(10);" });
  const go = (root) => sapa('mutate', '--app', root, '--files', 'price.mjs', '--test', 'node t.mjs', '--budget', '20').out;
  assert.match(go(strong), /caught (\d+) of \1 changes \(100%\)/);
  assert.match(go(weak), /caught 0 of/);
  assert.equal(fs.readFileSync(path.join(weak, 'price.mjs'), 'utf8'), APP['price.mjs']);
});

test('mutate refuses to judge a suite that is already red', () => {
  const root = tree({ ...APP, 't.mjs': 'process.exit(1)' });
  const r = sapa('mutate', '--app', root, '--files', 'price.mjs', '--test', 'node t.mjs');
  assert.equal(r.code, 1);
  assert.match(r.out, /already fail/);
});

test('wrong usage is reported as such', () => {
  assert.equal(sapa('nonsense').code, 2);
  assert.equal(sapa('gate').code, 2);
});

const list = () => ['F-001', 'F-002', 'F-003'].map((id, i) => ({ id, title: id, kind: 'functional', severity: 'high', file: 'a.js', line: i, claim: 'c', expected: 'e', basis: 'b', found_by: `h${i}`, status: 'candidate' }));

test('duplicates keep credit and cannot hide a decided finding', () => {
  const out = markDuplicates(list(), 'F-001:F-003');
  assert.deepEqual(out.map((f) => f.status), ['candidate', 'candidate', 'duplicate']);
  assert.deepEqual(out[0].also_found_by, ['h2']);
  assert.throws(() => markDuplicates(list(), 'F-001:F-009'), /unknown id/);
  const decided = list(); decided[1].status = 'confirmed';
  assert.throws(() => markDuplicates(decided, 'F-001:F-002'), /only an undecided/);
  const later = list(); later[0].status = 'confirmed';
  assert.equal(markDuplicates(later, 'F-001:F-002')[1].status, 'duplicate');
  const refused = list(); refused[0].status = 'rejected';
  assert.throws(() => markDuplicates(refused, 'F-001:F-002'), /only an undecided/);
});

test('reproducers get claims without names or reasoning', () => {
  const run = tree({ 'findings.json': { findings: list() } });
  assert.equal(sapa('claims', '--run', run, '--size', '2').code, 0);
  const text = ['batch-1.json', 'batch-2.json'].map((f) => fs.readFileSync(path.join(run, 'claims', f), 'utf8')).join('');
  assert.doesNotMatch(text, /found_by|"h\d"/);
  assert.equal(text.match(/"claim":/g).length, 3);
});

test('decisions need a proof or a reason and are made once', () => {
  const ok = applyDecisions(list(), 'r1', [{ id: 'F-001', status: 'confirmed', repro: 'repro/F-001.mjs', severity: 'low', found_by: 'forged' }]);
  assert.deepEqual([ok[0].status, ok[0].reproduced_by, ok[0].severity, ok[0].found_by], ['confirmed', 'r1', 'low', 'h0']);
  ok[0].status = 'fixed';
  assert.equal(applyDecisions(ok, 'r1', [{ id: 'F-001', status: 'confirmed', repro: 'repro/F-001.mjs' }])[0].status, 'fixed');
  assert.throws(() => applyDecisions(ok, 'r2', [{ id: 'F-001', status: 'rejected', reason: 'x' }]), /already decided/);
  assert.throws(() => applyDecisions(list(), 'r1', [{ id: 'F-001', status: 'confirmed' }]), /without a proof/);
  assert.throws(() => applyDecisions(list(), 'r1', [{ id: 'F-001', status: 'rejected' }]), /without a reason/);
  assert.throws(() => applyDecisions(list(), 'r1', [{ id: 'F-001', status: 'fixed', reason: 'x' }]), /unknown status/);
});

test('a hunter without a result makes the run incomplete', () => {
  const run = tree({ 'raw/h1.json': { findings: [] } });
  assert.equal(sapa('merge', '--run', run).code, 2);
  const r = sapa('merge', '--run', run, '--expect', 'h1,auditor');
  assert.equal(r.code, 1);
  assert.match(r.out, /INCOMPLETE: no new result from auditor/);
  assert.match(renderReport(JSON.parse(fs.readFileSync(path.join(run, 'findings.json'), 'utf8')), []), /\*\*Incomplete\.\*\* No result from: auditor/);
  assert.equal(sapa('merge', '--run', tree({ 'raw/h1.json': { findings: [] } }), '--expect', 'h1').code, 0);
});

test('a later round keeps earlier numbers and decisions', () => {
  const raw = (title) => ({ findings: [{ title, kind: 'functional', severity: 'high', file: 'a.js', line: 1 }] });
  const run = tree({ 'raw/h1.json': raw('one') });
  assert.equal(sapa('merge', '--run', run, '--expect', 'h1', '--append').code, 2);
  sapa('merge', '--run', run, '--expect', 'h1');
  const file = path.join(run, 'findings.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.findings[0].status = 'confirmed';
  fs.writeFileSync(file, JSON.stringify(data));
  fs.writeFileSync(path.join(run, 'raw', 'h2.json'), JSON.stringify(raw('two')));
  assert.equal(sapa('merge', '--run', run, '--expect', 'h2').code, 2);
  assert.equal(sapa('merge', '--run', run, '--expect', 'h2', '--append').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).findings.map((f) => [f.id, f.title, f.status]), [['F-001', 'one', 'confirmed'], ['F-002', 'two', 'candidate']]);
});

test('a fix counts only after somebody else verified it', () => {
  const findings = list().map((f) => ({ ...f, status: 'confirmed' }));
  const run = tree({ 'findings.json': { findings }, 'verify/v1.json': { results: [{ id: 'F-001', holds: true, reason: 'ok' }, { id: 'F-002', holds: false, reason: 'way around' }] } });
  assert.equal(sapa('fixed', '--run', run, '--by', 'dev', '--ids', 'F-001,F-002').code, 0);
  assert.equal(sapa('fixed', '--run', run, '--by', 'dev', '--ids', 'F-001').code, 2);
  const r = sapa('verified', '--run', run);
  assert.match(r.out, /holds: F-001\n.*yet: -\nreopened: F-002/s);
  assert.throws(() => applyVerification([{ id: 'F-001', status: 'fixed', fixed_by: 'dev' }], 'dev', [{ id: 'F-001', holds: true, reason: 'x' }]), /cannot be verified by the one who found, proved or fixed it/);
});

test('an agent that reports again under the same name is not ignored', () => {
  const run = path.join(tree({ 'run/raw/x': '' }), 'run');
  const raw = (title) => fs.writeFileSync(path.join(run, 'raw/h1.json'), JSON.stringify({ findings: title ? [{ title, kind: 'functional', severity: 'low', file: 'a.js', line: 1 }] : [] }));
  raw('');
  assert.equal(sapa('merge', '--run', run, '--expect', 'h1').code, 0);
  raw('second round');
  assert.equal(sapa('merge', '--run', run, '--expect', 'h1', '--append').code, 0);
  raw('third round');
  assert.equal(sapa('merge', '--run', run, '--expect', 'h1', '--append').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'findings.json'), 'utf8')).findings.map((f) => f.title), ['second round', 'third round']);
  assert.equal(sapa('merge', '--run', run, '--expect', 'h1', '--append').code, 1, 'nothing new came from an agent that was started');
  assert.equal(fs.readdirSync(path.join(run, 'raw')).filter((f) => f.startsWith('h1')).length, 3);
});
