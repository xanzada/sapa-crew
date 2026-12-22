import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tree, sapa } from './helpers.mjs';
import { compare } from '../scripts/lib/trace.mjs';
import { mutants, apply } from '../scripts/lib/mutate.mjs';
import { mergeFindings, renderReport } from '../scripts/lib/run.mjs';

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
