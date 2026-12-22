import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CLI = fileURLToPath(new URL('../scripts/sapa.mjs', import.meta.url));

export function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sapa-test-'));
  for (const [name, text] of Object.entries(files)) {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof text === 'string' ? text : JSON.stringify(text));
  }
  return root;
}

export const sapa = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, MY_API_KEY: 'do-not-leak' } });
  return { code: r.status, out: r.stdout + r.stderr };
};
