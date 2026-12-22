// A small mutation check: break the code on purpose and see whether the tests notice.
// Text-based and language-agnostic on purpose. For a full score use Stryker, PIT or mutmut.
import fs from 'node:fs';
import path from 'node:path';
import { copyProject, removeCopy, cleanEnv, run } from './sandbox.mjs';

const RULES = [
  [/(?<![=!<>])===(?!=)/g, '!=='], [/!==/g, '==='], [/(?<![=!<>])==(?!=)/g, '!='], [/!=(?!=)/g, '=='],
  [/<=/g, '<'], [/>=/g, '>'], [/(?<=\s)<(?=\s)/g, '<='], [/(?<=\s)>(?=\s)/g, '>='],
  [/&&/g, '||'], [/\|\|/g, '&&'], [/\band\b/g, 'or'], [/\bor\b/g, 'and'],
  [/(?<=[\w)\]] )\+(?= [\w(])/g, '-'], [/(?<=[\w)\]] )-(?= [\w(])/g, '+'], [/(?<=[\w)\]] )\*(?= [\w(])/g, '/'],
  [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'], [/\bTrue\b/g, 'False'], [/\bFalse\b/g, 'True'],
  [/\bif not\b/g, 'if'], [/\bif \(!/g, 'if ('],
];

// Hides strings and line comments, keeping every column where it was.
const mask = (line, hash) => line
  .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, (s) => ' '.repeat(s.length))
  .replace(hash ? /#.*$/ : /\/\/.*$/, (s) => ' '.repeat(s.length));

export function mutants(source, file) {
  const hash = /\.(py|rb|sh)$/.test(file);
  const out = [];
  source.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\/?\*|#|import\b|from\b|export \* )/.test(line)) return;
    const visible = mask(line, hash);
    for (const [re, to] of RULES) for (const m of visible.matchAll(re)) {
      out.push({ file, line: i + 1, from: m[0].trim() || m[0], to, col: m.index, len: m[0].length, text: line.trim().slice(0, 120) });
    }
  });
  return out;
}

export const apply = (source, m) => {
  const lines = source.split('\n');
  const l = lines[m.line - 1];
  lines[m.line - 1] = l.slice(0, m.col) + m.to + l.slice(m.col + m.len);
  return lines.join('\n');
};

function shuffle(list, seed) {
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

export async function mutate(args) {
  const { app, files, test } = args;
  if (!app || !files || !test) throw new Error('needs --app, --files and --test');
  const root = path.resolve(app);
  const budget = Number(args.budget ?? 60) * 1000;
  const jobs = Number(args.jobs ?? 4);
  const sources = new Map(String(files).split(',').map((f) => [f.trim(), fs.readFileSync(path.join(root, f.trim()), 'utf8')]));
  const queue = shuffle([...sources].flatMap(([f, s]) => mutants(s, f)), Number(args.seed ?? 1));
  const total = queue.length;
  const copies = Array.from({ length: jobs }, () => copyProject(root));
  const exec = (c, timeoutMs) => run(test, [], { cwd: c.dest, env: cleanEnv(c.root), timeoutMs, shell: true });
  try {
    // Every worker must see green tests at the same time, otherwise a "killed" mutant means nothing.
    const base = await Promise.all(copies.map((c) => exec(c, 120_000)));
    const bad = base.find((b) => b.code !== 0);
    if (bad) { console.log(`The tests already fail without any change (exit ${bad.code}, ${jobs} at a time):\n${bad.output.trim().split('\n').slice(-8).join('\n')}`); return 1; }
    const limit = Math.max(5_000, Math.max(...base.map((b) => b.ms)) * 3);
    const end = Date.now() + budget;
    const killed = [], survived = [];
    await Promise.all(copies.map(async (c) => {
      while (queue.length && Date.now() < end) {
        const m = queue.pop();
        const target = path.join(c.dest, m.file);
        fs.writeFileSync(target, apply(sources.get(m.file), m));
        const r = await exec(c, limit);
        fs.writeFileSync(target, sources.get(m.file));
        (r.code === 0 && !r.timedOut ? survived : killed).push(m);
      }
    }));
    const n = killed.length + survived.length;
    if (!n) { console.log('No place to mutate was found in these files.'); return 1; }
    console.log(`Tests caught ${killed.length} of ${n} changes (${Math.round((100 * killed.length) / n)}%). Tried ${n} of ${total} possible.`);
    for (const m of survived.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) console.log(`  missed  ${m.file}:${m.line}  ${m.from} -> ${m.to}   ${m.text}`);
    if (args.min) return (100 * killed.length) / n >= Number(args.min) ? 0 : 1;
    return 0;
  } finally {
    copies.forEach(removeCopy);
  }
}
