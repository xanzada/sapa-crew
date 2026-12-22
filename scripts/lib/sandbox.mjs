// Runs a command on a throwaway copy of the project, without the user's secrets in its environment.
// This limits accidents. It is not a security sandbox: run untrusted projects in a VM or container.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP = new Set(['.git', '.sapa', '.hg', '.svn', '__pycache__', '.pytest_cache', 'coverage', '.next', '.turbo']);
const LINK = new Set(['node_modules', '.venv', 'venv', 'vendor']);
// Real .env files point at real services. A proof must never reach them.
const isSecretFile = (name) => /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name);

export function copyProject(src, prefix = 'sapa-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dest = path.join(root, 'app');
  const links = [];
  fs.cpSync(src, dest, {
    recursive: true,
    filter(from) {
      const name = path.basename(from);
      if (path.resolve(from) === path.resolve(src)) return true;
      if (SKIP.has(name) || isSecretFile(name)) return false;
      if (LINK.has(name)) { links.push(from); return false; }
      return !fs.lstatSync(from).isSymbolicLink();
    },
  });
  for (const from of links) {
    try { fs.symlinkSync(path.resolve(from), path.join(dest, path.relative(src, from)), 'junction'); } catch { /* optional */ }
  }
  return { root, dest };
}

export function removeCopy({ root, dest }) {
  // Drop the links first so that nothing can be deleted through them.
  const unlink = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } }
      else if (e.isDirectory()) unlink(p);
    }
  };
  try {
    unlink(dest);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch { /* a locked temp file is not worth failing a run for */ }
}

export function cleanEnv(home, extra = {}) {
  const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'LANG', 'LC_ALL', 'TZ', 'JAVA_HOME', 'NUMBER_OF_PROCESSORS'];
  const env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  return { ...env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', CI: '1', ...extra };
}

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

export function run(command, argv, { cwd, env, timeoutMs, shell = false }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, argv, { cwd, env, shell, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const add = (d) => { if (output.length < 200_000) output += d; };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const done = (code, error) => { clearTimeout(timer); resolve({ code, timedOut, output, error, ms: Date.now() - started }); };
    child.on('error', (e) => done(null, e.message));
    child.on('exit', (code) => {
      // Collect the last output, but do not wait on servers a script forgot to stop.
      setTimeout(() => { if (process.platform !== 'win32') killTree(child); child.stdout.destroy(); child.stderr.destroy(); done(code); }, 50);
    });
  });
}

export async function pool(items, size, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await worker(items[i], i); }
  }));
  return results;
}
