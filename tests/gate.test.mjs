import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tree, sapa } from './helpers.mjs';
import { foreignHosts, lint } from '../scripts/lib/gate.mjs';

const PROOF = `import path from 'node:path'; import { pathToFileURL } from 'node:url';
const { add } = await import(pathToFileURL(path.join(process.env.SAPA_APP, 'add.mjs')));
if (add(0, 2) !== 2) { console.log('BROKEN CONTROL'); process.exit(3); }
const got = add(2, 2); console.log(got === 4 ? 'CLEAN: 4' : 'DEFECT: ' + got); process.exit(got === 4 ? 0 : 10);`;
const BAD = 'export const add = (a, b) => (a === 2 ? 5 : a + b);\n';
const GOOD = 'export const add = (a, b) => a + b;\n';
const finding = (over = {}) => ({
  id: 'F-001', title: 'Wrong sum', kind: 'functional', severity: 'high', file: 'add.mjs', line: 1, claim: 'add(2,2) returns 5',
  expected: '4', basis: 'arithmetic', found_by: 'hunter-1', reproduced_by: 'reproducer-1', status: 'confirmed', repro: 'repro/F-001.mjs', ...over,
});
const setup = (f, { app = BAD, proof = PROOF, baseline } = {}) => {
  const files = { 'app/add.mjs': app, 'run/repro/F-001.mjs': proof, 'run/findings.json': { findings: [finding(f)] } };
  if (baseline) files['run/baseline/add.mjs'] = baseline;
  return tree(files);
};
const gate = (root, stage) => sapa('gate', '--app', path.join(root, 'app'), '--run', path.join(root, 'run'), '--stage', stage);

test('a real defect with an independent proof passes', () => {
  const r = gate(setup(), 'found');
  assert.equal(r.code, 0, r.out);
});

test('a claim about correct code is refused', () => {
  const r = gate(setup({}, { app: GOOD }), 'found');
  assert.equal(r.code, 1);
  assert.match(r.out, /CLEAN.*expected DEFECT/);
});

test('a proof that crashes is not evidence', () => {
  const r = gate(setup({}, { proof: 'throw new Error("boom")' }), 'found');
  assert.equal(r.code, 1);
  assert.match(r.out, /BROKEN/);
});

test('nobody can sign their own work', () => {
  assert.match(gate(setup({ reproduced_by: 'hunter-1' }), 'found').out, /finder also signed/);
  assert.match(gate(setup({ status: 'fixed', fixed_by: 'dev', verified_by: 'dev' }, { app: GOOD, baseline: BAD }), 'fixed').out, /fixer also signed/);
});

test('undecided candidates keep the gate closed', () => {
  const r = gate(setup({ status: 'candidate' }), 'found');
  assert.equal(r.code, 1);
  assert.match(r.out, /Undecided candidates: F-001/);
});

test('a fix passes only if the proof catches the old code and not the new', () => {
  const f = { status: 'fixed', fixed_by: 'dev', verified_by: 'reproducer-2' };
  assert.equal(gate(setup(f, { app: GOOD, baseline: BAD }), 'fixed').code, 0);
  assert.match(gate(setup(f, { app: BAD, baseline: BAD }), 'fixed').out, /still DEFECT/);
  assert.match(gate(setup(f, { app: GOOD, baseline: GOOD }), 'fixed').out, /does not catch the old code/);
  assert.equal(gate(setup(f, { app: GOOD }), 'fixed').code, 2);
});

test('proofs may only touch this machine', () => {
  assert.deepEqual(foreignHosts('fetch("http://127.0.0.1:80/a"); "http://localhost:1"; `http://127.0.0.1:${p}/`; "https://evil.example/x"; "http://[::1]/"'), []);
  assert.deepEqual(foreignHosts('"https://shop.kz/login" "http://user@pay.bank.kz/"'), ['shop.kz', 'pay.bank.kz']);
  assert.match(gate(setup({}, { proof: 'await fetch("https://shop.kz/")' }), 'found').out, /outside this machine: shop\.kz/);
});

test('a proof cannot leave the repro folder', () => {
  const root = setup({ repro: '../app/add.mjs' });
  assert.match(gate(root, 'found').out, /must be inside repro/);
});

test('secrets and the real project stay out of reach', () => {
  const root = setup({}, { proof: `import fs from 'node:fs'; import path from 'node:path';
    const app = process.env.SAPA_APP; fs.writeFileSync(path.join(app, 'add.mjs'), 'ruined');
    const leak = process.env.MY_API_KEY || fs.existsSync(path.join(app, '.env')) || !fs.existsSync(path.join(app, '.env.example'));
    console.log(leak ? 'LEAK' : 'DEFECT: isolated'); process.exit(leak ? 3 : 10);` });
  fs.writeFileSync(path.join(root, 'app/.env'), 'KEY=1');
  fs.writeFileSync(path.join(root, 'app/.env.example'), 'KEY=');
  const r = gate(root, 'found');
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(root, 'app/add.mjs'), 'utf8'), BAD);
});

test('a hanging proof is stopped', () => {
  const root = setup({}, { proof: 'setInterval(() => {}, 1000)' });
  const r = sapa('gate', '--app', path.join(root, 'app'), '--run', path.join(root, 'run'), '--stage', 'found', '--timeout', '1');
  assert.match(r.out, /TIMEOUT/);
});

test('linked dependencies work and survive the clean-up', () => {
  const root = setup({}, { proof: `import { createRequire } from 'node:module'; import path from 'node:path';
    const v = createRequire(path.join(process.env.SAPA_APP, 'x.js'))('dep'); console.log('DEFECT: ' + v); process.exit(v === 7 ? 10 : 3);` });
  fs.mkdirSync(path.join(root, 'app/node_modules/dep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app/node_modules/dep/index.js'), 'module.exports = 7');
  const r = gate(root, 'found');
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(root, 'app/node_modules/dep/index.js')));
});

// Dies the way a runtime dies, then behaves as given. The counter lives outside the throwaway copy.
const dyingProof = (counter, deaths) => `import fs from 'node:fs';
const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
if (n < ${deaths}) { if (process.platform === 'win32') process.exit(0xC0000409); process.kill(process.pid, 'SIGKILL'); await new Promise((r) => setTimeout(r, 5000)); }
console.log('DEFECT'); process.exit(10);`;

test('a crash of the runtime is repeated and reported, but not for ever', () => {
  const once = gate(setup({}, { proof: dyingProof(path.join(tree({}), 'n'), 1) }), 'found');
  assert.equal(once.code, 0, once.out);
  assert.match(once.out, /runtime crashed 1 time/);
  const always = gate(setup({}, { proof: dyingProof(path.join(tree({}), 'n'), 99) }), 'found');
  assert.equal(always.code, 1);
  assert.match(always.out, /BROKEN/);
});

test('a verdict is never repeated until it fits', () => {
  const counter = path.join(tree({}), 'n');
  const flaky = `import fs from 'node:fs'; const n = fs.existsSync(${JSON.stringify(counter)}); fs.writeFileSync(${JSON.stringify(counter)}, '1'); process.exit(n ? 10 : 0);`;
  const r = gate(setup({}, { proof: flaky }), 'found');
  assert.equal(r.code, 1);
  assert.match(r.out, /CLEAN.*expected DEFECT/);
});

test('proofs that measure time never overlap with other proofs', () => {
  const log = path.join(tree({}), 'log');
  const proof = `import fs from 'node:fs'; const me = import.meta.url.match(/F-\\d+/)[0]; const say = (w) => fs.appendFileSync(${JSON.stringify(log)}, w + ' ' + me + '\\n');
say('start'); await new Promise((r) => setTimeout(r, 300)); say('end'); process.exit(10);`;
  const ids = ['F-001', 'F-002', 'F-003', 'F-004'];
  const files = { 'app/add.mjs': BAD, 'run/findings.json': { findings: ids.map((id, i) => finding({ id, repro: `repro/${id}.mjs`, kind: i < 2 ? 'performance' : 'functional' })) } };
  for (const id of ids) files[`run/repro/${id}.mjs`] = proof;
  const r = gate(tree(files), 'found');
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.indexOf('F-001') < r.out.indexOf('F-004'));
  let running = 0;
  for (const line of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    if (line.startsWith('start')) { running++; if (/F-00[12]/.test(line)) assert.equal(running, 1, line); }
    else running--;
  }
});

test('a defect that came with a fix is compared with the code between the rounds', () => {
  const f = { status: 'fixed', fixed_by: 'dev', verified_by: 'v', baseline: 'baseline-2' };
  const root = setup(f, { app: GOOD, baseline: GOOD });
  assert.match(gate(root, 'fixed').out, /no baseline-2/);
  fs.mkdirSync(path.join(root, 'between'));
  fs.writeFileSync(path.join(root, 'between', 'add.mjs'), BAD);
  assert.equal(sapa('snapshot', '--app', path.join(root, 'between'), '--run', path.join(root, 'run'), '--round', '2').code, 0);
  assert.equal(gate(root, 'fixed').code, 0);
});

test('the verifier is neither the fixer nor the finder nor the one who wrote the proof', () => {
  const run = path.join(setup(), 'run');
  const names = (over) => lint(finding({ status: 'fixed', fixed_by: 'dev', verified_by: 'v1', ...over }), run, 'fixed').join();
  assert.equal(names(), '');
  for (const other of ['hunter-1', 'reproducer-1', 'dev']) assert.match(names({ verified_by: other }), /also signed the verification/, other);
  assert.match(names({ reproduced_by: 'dev' }), /the fixer also signed the reproduction/);
});
