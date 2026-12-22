// Requirement traceability: which requirement has no test, and which test names no known requirement.
import fs from 'node:fs';
import path from 'node:path';

const ID = /\b(?:REQ|FR|NFR|BR|AC|US)-\d+(?:\.\d+)*\b/g;

function files(p) {
  const st = fs.statSync(p);
  if (st.isFile()) return [p];
  return fs.readdirSync(p, { withFileTypes: true })
    .filter((e) => !['node_modules', '.git', '.venv', '.sapa'].includes(e.name))
    .flatMap((e) => files(path.join(p, e.name)));
}

export function compare(specText, tests) {
  const wanted = [...new Set(specText.match(ID) ?? [])];
  const seen = new Map();
  for (const { file, text } of tests) for (const id of new Set(text.match(ID) ?? [])) seen.set(id, [...(seen.get(id) ?? []), file]);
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
  if (r.unknown.length) console.log(`Tests name ids that are not in the spec: ${r.unknown.join(', ')}`);
  return r.uncovered.length || r.unknown.length ? 1 : 0;
}
