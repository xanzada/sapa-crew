// Starts the service from SAPA_APP on a free loopback port and gives a small HTTP client.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

export class Broken extends Error {}

export function need(condition, message) {
  if (!condition) throw new Broken(message);
}

export async function startService() {
  const root = process.env.SAPA_APP;
  need(root, 'SAPA_APP is not set');
  const child = spawn(process.execPath, [join(root, 'src', 'server.js')], {
    cwd: root,
    env: { ...process.env, PORT: '0', DB_PATH: ':memory:', DEMO: '', ADMIN_PHONE: ADMIN.phone, ADMIN_PASSWORD: ADMIN.password },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await gone;
  };

  try {
    let base;
    for (let i = 0; i < 200 && !base; i += 1) {
      need(child.exitCode === null, `the service stopped at start: ${output.slice(0, 400)}`);
      const port = /127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      if (port && (await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) base = `http://127.0.0.1:${port}`;
      else await sleep(50);
    }
    need(base, `the service did not become ready: ${output.slice(0, 400)}`);

    const call = async (method, path, { token, body, expect } = {}) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      const json = (response.headers.get('content-type') ?? '').startsWith('application/json');
      if (expect !== undefined) need(response.status === expect, `${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`);
      return { status: response.status, body: json ? JSON.parse(text) : text };
    };

    let phones = 0;
    const signUp = async (name) => {
      phones += 1;
      const phone = `+7702${String(phones).padStart(7, '0')}`;
      const { body } = await call('POST', '/auth/register', { body: { phone, name, password: 'correct-horse' }, expect: 201 });
      return body.accessToken;
    };
    const admin = (await call('POST', '/auth/login', { body: ADMIN, expect: 200 })).body.accessToken;
    return { call, signUp, admin, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Runs a proof that returns { defect, seen }. Exit 10 = DEFECT, 0 = CLEAN, 2 = the proof is broken. */
export async function prove(work) {
  let code = 2;
  let line;
  let service;
  try {
    service = await startService();
    const { defect, seen } = await work(service);
    need(typeof defect === 'boolean', 'the proof gave no verdict');
    line = `${defect ? 'DEFECT' : 'CLEAN'}: ${seen}`;
    code = defect ? 10 : 0;
  } catch (err) {
    line = `BROKEN: ${err?.stack ?? err}`;
    code = 2;
  } finally {
    await service?.stop();
  }
  console.log(line);
  process.exitCode = code;
}
