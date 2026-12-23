// Requirement traceability: which requirement has no test, and which test names no known requirement.
import fs from 'node:fs';
import path from 'node:path';

const NAME = String.raw`(?:REQ|FR|NFR|BR|AC|US|ФТ|НФТ|БТ)-\d+(?:\.\d+)*`;
const ID = new RegExp(String.raw`(?<![\p{L}\p{N}_-])${NAME}(?![\p{L}\p{N}_])`, 'gu');
// A requirement is defined where its number opens a heading, a list item, a table row or bold text, or stands before a dot or colon.
const DEFINED = new RegExp(String.raw`^[ \t]*(?:(?:#+[ \t]+|[-*][ \t]+|\|[ \t]*|\*\*)(?:\*\*)?(${NAME})(?![\p{L}\p{N}_])|(${NAME})[.:](?=\s))`, 'gmu');
const CASE = /^(#+)\s+.*?(?<![\p{L}\p{N}_])(?:TC|ТК)-?\d+/u;

function files(p) {
  const st = fs.statSync(p);
  if (st.isFile()) return [p];
  return fs.readdirSync(p, { withFileTypes: true })
    .filter((e) => !['node_modules', '.git', '.venv', '.sapa'].includes(e.name))
    .flatMap((e) => files(path.join(p, e.name)));
}

function defined(text) {
  const found = [...text.matchAll(DEFINED)].map((m) => m[1] ?? m[2]);
  return [...new Set(found.length ? found : text.match(ID) ?? [])];
}

// In a document with numbered test cases only the text of the cases counts. A coverage table is a promise, not a test.
function testedText({ file, text }) {
  if (!/\.md$/i.test(file) || !text.split('\n').some((l) => CASE.test(l))) return text;
  let level = 0;
  return text.split('\n').filter((line) => {
    const heading = /^(#+)\s/.exec(line);
    if (heading && CASE.test(line)) level = heading[1].length;
    else if (heading && heading[1].length <= level) level = 0;
    return level > 0;
  }).join('\n');
}

export function compare(specText, tests) {
  const wanted = defined(specText);
  const seen = new Map();
  for (const t of tests) for (const id of new Set(testedText(t).match(ID) ?? [])) seen.set(id, [...(seen.get(id) ?? []), t.file]);
  return {
    total: wanted.length,
    uncovered: wanted.filter((id) => !seen.has(id)),
    unknown: [...seen.keys()].filter((id) => !wanted.includes(id)),
    covered: Object.fromEntries(wanted.filter((id) => seen.has(id)).map((id) => [id, seen.get(id)])),
  };
}

export function trace({ spec, tests }) {
  if (!spec || !tests) throw new Error('needs --spec and --tests');
  const list = String(tests).split(',').flatMap((p) => files(p.trim())).map((file) => ({ file, text: fs.readFileSync(file, 'utf8') }));
  const r = compare(fs.readFileSync(spec, 'utf8'), list);
  if (!r.total) throw new Error('the spec has no requirement ids (REQ-01, FR-1, NFR-2, ...)');
  console.log(`Requirements with a test: ${r.total - r.uncovered.length}/${r.total}`);
  if (r.uncovered.length) console.log(`Without a test: ${r.uncovered.join(', ')}`);
  if (r.unknown.length) console.log(`Tests name ids that the spec does not define: ${r.unknown.join(', ')}`);
  return r.uncovered.length || r.unknown.length ? 1 : 0;
}
