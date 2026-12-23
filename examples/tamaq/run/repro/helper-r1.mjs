// Shared helpers for reproducer-1 proof scripts.
// Exit codes: 10 = DEFECT present, 0 = CLEAN (correct behaviour), 2 = BROKEN (setup/control failed).
import http from 'node:http';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function appDir() {
  const dir = process.env.SAPA_APP;
  if (!dir) {
    process.stdout.write('BROKEN: SAPA_APP is not set\n', () => process.exit(2));
    throw new Error('no SAPA_APP');
  }
  return dir;
}

let finished = false;
function finish(code, line) {
  if (finished) return;
  finished = true;
  process.stdout.write(line + '\n', () => process.exit(code));
}
export const DEFECT = (m) => finish(10, 'DEFECT: ' + m);
export const CLEAN = (m) => finish(0, 'CLEAN: ' + m);
export const BROKEN = (m) => finish(2, 'BROKEN: ' + m);

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(check, timeoutMs, stepMs = 25) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (check()) return true; await delay(stepMs); }
  return check();
}

export function watchdog(ms, cleanup) {
  const t = setTimeout(async () => {
    try { await cleanup?.(); } catch { /* ignore */ }
    BROKEN(`watchdog fired after ${ms}ms`);
  }, ms);
  t.unref();
  return t;
}

// Load the app's createApp() in-process.
export async function loadApp(dir) {
  const mod = await import(pathToFileURL(join(dir, 'src', 'app.js')).href);
  return mod.createApp;
}

// Opt-in probe injected into a child server via --import. It observes the UNMODIFIED server from
// outside: a worker thread samples process-wide CPU (so a blocked main thread is still counted),
// and the main thread samples live memory after a forced GC. All writes are wrapped so the probe
// can never crash the server.
const PROBE_SRC = `
import fs from 'node:fs';
const NL = String.fromCharCode(10);
const W = (s) => { try { fs.writeSync(3, s + NL); } catch (e) { /* */ } };
try {
  if (process.env.SAPA_PROBE_CPU) {
    const wt = await import('node:worker_threads');
    const w = new wt.Worker("const fs=require('node:fs');const NL=String.fromCharCode(10);setInterval(()=>{try{const c=process.cpuUsage();fs.writeSync(3,'cpu '+(((c.user+c.system)/1000)|0)+NL)}catch(e){}},40)", { eval: true });
    w.unref();
  }
  if (process.env.SAPA_PROBE_MEM) {
    setInterval(() => { try { if (globalThis.gc) globalThis.gc(); const m = process.memoryUsage(); W('mem ' + (m.heapUsed + m.external) + ' ' + m.rss); } catch (e) { /* */ } }, 50).unref();
  }
} catch (e) { /* */ }
`;

// Spawn `node src/server.js` as a child, resolve once it prints its port.
// `probe` (optional) = { cpu?: true, mem?: true }: the returned object then exposes live
// `cpuMs` (cumulative process CPU ms), `liveBytes` (heapUsed+external after GC) and `rssBytes`.
export function startServer(dir, env = {}, probe = null) {
  return new Promise((resolve, reject) => {
    const execArgv = [];
    const extraEnv = {};
    if (probe) {
      execArgv.push('--import', 'data:text/javascript,' + encodeURIComponent(PROBE_SRC));
      if (probe.cpu) extraEnv.SAPA_PROBE_CPU = '1';
      if (probe.mem) { extraEnv.SAPA_PROBE_MEM = '1'; execArgv.push('--expose-gc'); }
    }
    const stdio = probe ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
    const proc = spawn(process.execPath, [...execArgv, 'src/server.js'], {
      cwd: dir, env: { ...process.env, PORT: '0', ...extraEnv, ...env }, stdio,
    });
    const info = { proc, cpuMs: undefined, liveBytes: undefined, rssBytes: undefined, stop: () => { try { proc.kill('SIGKILL'); } catch { /* */ } } };
    let out = '';
    let err = '';
    let done = false;
    const ready = (port) => { if (!done) { done = true; info.port = port; resolve(info); } };
    proc.stdout.on('data', (d) => { out += d.toString(); const m = /127\.0\.0\.1:(\d+)/.exec(out); if (m) ready(Number(m[1])); });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    if (probe) {
      let buf = '';
      proc.stdio[3].on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          const p = line.split(' ');
          if (p[0] === 'cpu') info.cpuMs = Number(p[1]);
          else if (p[0] === 'mem') { info.liveBytes = Number(p[1]); info.rssBytes = Number(p[2]); }
        }
      });
      proc.stdio[3].on('error', () => { /* */ });
    }
    proc.on('exit', (c) => { if (!done) { done = true; reject(new Error(`server exited ${c}: ${out} ${err}`)); } });
    proc.on('error', reject);
    setTimeout(() => { if (!done) { done = true; try { proc.kill('SIGKILL'); } catch { /* */ } reject(new Error(`server did not start: ${out} ${err}`)); } }, 15000).unref();
  });
}

// One raw HTTP request. The `path` is sent verbatim (no client-side URL normalisation).
export function request(port, method, path, { headers = {}, body, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const h = { ...headers };
    if (payload !== undefined && h['content-length'] === undefined && h['transfer-encoding'] === undefined) {
      h['content-length'] = String(payload.length);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text: raw, json });
      });
    });
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export const bearer = (token) => ({ authorization: `Bearer ${token}` });
export const jsonHeaders = { 'content-type': 'application/json' };
export const jsonBody = (obj) => JSON.stringify(obj);
