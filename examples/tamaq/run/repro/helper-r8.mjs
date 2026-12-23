// Shared by F-096, F-097, F-103 and F-105: how a run ends, a service in its own process, and a reader for raw answers.
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

/** The process of the service, its port once it listens, and a promise of its end: { code, signal }. */
let service = null;
let result = null;

/**
 * Ends the run with this result and never returns. The first result counts, except that an error (2) also takes the
 * place of a verdict that has not been given yet.
 *
 * A service that dies resets all its connections, and a client sees that a moment before it learns of the end. Such a
 * reset must look neither like a lost answer nor like a mistake of the proof. So no result counts, also no error,
 * before the service has answered once more. If it is gone, its end decides instead.
 */
async function finish(code, line) {
  const first = result === null;
  if (first || (code === 2 && result.code !== 2)) result = { code, line };
  if (!first) return new Promise(() => {});
  if (service?.port) {
    const answers = call(service.port, 'GET', '/health').then(({ status }) => status === 200, () => false);
    const alive = await Promise.race([answers, service.ended.then(() => false)]);
    if (!alive) return endOfService(await Promise.race([service.ended, sleep(3000, null)]), result.line);
  }
  console.log(result.line);
  return process.exit(result.code);
}

/**
 * Node itself sometimes dies on Windows (0xC0000409, without a message), in the service as well as in the proof. That
 * is no result, so the run then ends in the same way, and the gate repeats it as after any crash of the runtime.
 */
function endOfService(end, line) {
  if (end?.signal) return process.kill(process.pid, end.signal);
  const crashed = end?.code >= 0xC0000000;
  if (crashed) console.log(`the runtime of the service crashed (${end.code}), no verdict`);
  else console.log(`BROKEN: ${end ? `the service has ended by itself (${end.code})` : 'the service does not answer any more'}; before that: ${line}`);
  return process.exit(crashed ? end.code : 2);
}

/** Gives the verdict: 10 for DEFECT, 0 for CLEAN. */
export const verdict = (code, line) => finish(code, line);

/** For everything that is no verdict. Throws, so that the caller does not go on. */
export function broken(why) {
  throw new Error(why);
}

/** Sees to it that a run always ends, and that an error never ends in a verdict. */
export function guard({ limitMs }) {
  process.on('exit', () => service?.process.kill());
  const fail = (err) => finish(2, `BROKEN: ${err?.stack ?? err}`);
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  const stop = (why) => { console.log(`BROKEN: ${why}`); process.exit(2); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
  setTimeout(() => stop('no verdict in time'), limitMs).unref();
}

export function call(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    const fail = (err) => reject(new Error(`${method} ${path}: ${err.message}`));
    request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (part) => { text += part; }).on('error', fail);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); } catch (err) { fail(err); }
      });
    }).on('error', fail).end(body && JSON.stringify(body));
  });
}

/** Starts the service from SAPA_APP, or `script`, in its own process on a free port and returns the port. */
export async function startService(script = 'src/server.js', extraEnv = {}) {
  if (!process.env.SAPA_APP) broken('SAPA_APP is not set');
  const env = { ...process.env, DB_PATH: ':memory:', PORT: '0', ...extraEnv };
  for (const name of ['ADMIN_PHONE', 'ADMIN_PASSWORD', 'DEMO', 'CLIENT_ADDRESS_HEADER']) delete env[name];
  const child = spawn(process.execPath, [script], { cwd: process.env.SAPA_APP, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  service = { process: child, port: null, ended };
  // With port 0 the system picks a free one, and the service says which (see its README): no other run can take it.
  let output = '';
  const listening = new Promise((resolve) => {
    child.stdout.setEncoding('utf8').on('data', (text) => {
      output += text;
      const [, port] = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output) ?? [];
      if (port) resolve(Number(port));
    });
  });
  const port = await Promise.race([listening, ended.then(() => null), sleep(15_000, null, { ref: false })]);
  if (!port) {
    if (child.exitCode !== null || child.signalCode !== null) endOfService(await ended, 'it was starting');
    broken('the service did not get ready');
  }
  service.port = port;
  ended.then(() => finish(2, 'the service was still needed'));
  return port;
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
