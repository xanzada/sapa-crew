// The prompts are code too: names, links and separation of duties must hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const agents = Object.fromEntries(fs.readdirSync(path.join(root, 'agents')).map((f) => [f.replace('.md', ''), read(`agents/${f}`)]));
const skills = Object.fromEntries(fs.readdirSync(path.join(root, 'skills')).map((d) => [d, read(`skills/${d}/SKILL.md`)]));
const field = (text, name) => text.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1];

test('every agent and skill is named after its file and described', () => {
  for (const [name, text] of [...Object.entries(agents), ...Object.entries(skills)]) {
    assert.equal(field(text, 'name'), name);
    assert.ok(field(text, 'description')?.length > 60, name);
  }
});

test('skills call only agents and skills that exist', () => {
  for (const [name, text] of Object.entries(skills)) {
    for (const [, slash, target] of text.matchAll(/(\/?)sapa:([a-z-]+)/g)) assert.ok((slash ? skills : agents)[target], `${name} -> ${target}`);
  }
});

test('files that prompts point to exist', () => {
  for (const [name, text] of [...Object.entries(agents), ...Object.entries(skills)]) {
    for (const [, p] of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) assert.ok(fs.existsSync(path.join(root, p)), `${name} -> ${p}`);
  }
});

test('those who judge cannot edit', () => {
  for (const name of ['judge', 'coach', 'spec-critic', 'reproducer']) assert.doesNotMatch(field(agents[name], 'tools'), /\bEdit\b/, name);
  for (const name of ['judge', 'coach']) assert.doesNotMatch(field(agents[name], 'tools'), /\bWrite\b/, name);
});

test('prompts carry no hidden characters', () => {
  const files = ['agents', 'skills', 'reference'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, String(f)))).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 20);
  for (const f of files) assert.doesNotMatch(read(f), /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u, f);
});
