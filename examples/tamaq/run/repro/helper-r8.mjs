// Shared by F-096.mjs and F-097.mjs: a guarded run, a service in its own process, and a reader for raw answers.
import { spawn, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const CRASHED = 3;
let service;

export function broken(why, code = 2) {
  console.log(`BROKEN: ${why?.stack ?? why}`);
  process.exit(code);
}

/**
 * Node itself sometimes dies on Windows (0xC0000409, without a message), whatever the service does. The measurement
 * therefore runs in a second process. It is repeated only after such a crash, and only if a whole attempt still fits.
 * In the second process this function returns, in the first one it ends with the verdict.
 */
export function guard(url, { attemptMs, totalMs }) {
  if (!process.env.R8_ROLE) {
    if (!process.env.SAPA_APP) broken('SAPA_APP is not set');
    const end = Date.now() + totalMs;
    do {
      const { status, stdout } = spawnSync(process.execPath, [fileURLToPath(url)], {
        env: { ...process.env, R8_ROLE: 'measure' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: attemptMs + 2000,
      });
      if ([0, 10, 2].includes(status)) {
        process.stdout.write(stdout);
        process.exit(status);
      }
      console.error(`an attempt ended without a verdict (${status}) ${stdout.trim()}`);
    } while (Date.now() + attemptMs < end);
    broken('no attempt came to a verdict');
  }
  process.on('exit', () => service?.kill());
  process.on('uncaughtException', (err) => broken(err));
  process.on('unhandledRejection', (err) => broken(err));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => broken(signal));
  setTimeout(() => broken('no verdict in time'), attemptMs).unref();
}

export function call(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on('error', reject).end(body && JSON.stringify(body));
  });
}

/** Starts the service from SAPA_APP, or `script`, in its own process and returns the port. */
export async function startService(script = 'src/server.js', extraEnv = {}) {
  const port = await new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const env = { ...process.env, DB_PATH: ':memory:', PORT: String(port), ...extraEnv };
  for (const name of ['ADMIN_PHONE', 'ADMIN_PASSWORD', 'DEMO', 'CLIENT_ADDRESS_HEADER']) delete env[name];
  service = spawn(process.execPath, [script], { cwd: process.env.SAPA_APP, env, stdio: ['ignore', 'ignore', 'inherit'] });
  // A service that is gone must not look like a lost answer.
  service.on('exit', (code) => broken(`the service has ended by itself (${code})`, CRASHED));
  for (let i = 0; i < 200; i += 1) {
    if ((await call(port, 'GET', '/health').catch(() => null))?.status === 200) return port;
    await sleep(50);
  }
  return broken('the service did not get ready');
}

/** All complete final answers in the received text (latin1), in order; interim ones like 100 Continue are left out. */
export function answersIn(received) {
  const answers = [];
  for (let rest = received; ;) {
    const end = rest.indexOf('\r\n\r\n');
    if (end < 0) return answers;
    const head = rest.slice(0, end);
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
    rest = rest.slice(end + 4);
    if (status >= 100 && status < 200) continue;
    let text = '';
    if (/^transfer-encoding: *chunked *$/im.test(head)) {
      for (;;) {
        const line = /^([0-9a-f]+)[^\r\n]*\r\n/i.exec(rest);
        const size = line ? parseInt(line[1], 16) : 0;
        if (!line || rest.length < line[0].length + size + 2) return answers;
        text += rest.slice(line[0].length, line[0].length + size);
        rest = rest.slice(line[0].length + size + 2);
        if (size === 0) break;
      }
    } else {
      const length = Number(/^content-length: *(\d+) *$/im.exec(head)?.[1] ?? 0);
      if (rest.length < length) return answers;
      text = rest.slice(0, length);
      rest = rest.slice(length);
    }
    let body = null;
    try {
      body = JSON.parse(Buffer.from(text, 'latin1').toString('utf8'));
    } catch { /* not JSON, the caller sees null */ }
    answers.push({ status, body });
  }
}

export const isRefusal = (answer, status) =>
  answer?.status === status && typeof answer.body?.error?.code === 'string' && typeof answer.body.error.message === 'string';
