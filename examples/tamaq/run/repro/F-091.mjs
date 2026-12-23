// F-002 (REQ-30): errors sent by the HTTP layer must carry {"error": {"code", "message"}} like all others.
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const appDir = process.env.SAPA_APP;
const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

/** Starts the service on a free loopback port with an in-memory database. */
function startService() {
  const child = spawn(process.execPath, [join(appDir, 'src', 'server.js')], {
    cwd: appDir,
    env: { ...process.env, PORT: '0', DB_PATH: ':memory:', DEMO: '', ADMIN_PHONE: ADMIN.phone, ADMIN_PASSWORD: ADMIN.password },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`service did not start: ${out}`)), 10_000);
    const read = (chunk) => {
      out += chunk;
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`service exited with ${code}: ${out}`)); });
  });
  return { child, port };
}

function must(condition, message) {
  if (!condition) throw new Error(`broken proof: ${message}`);
}

/** Sends raw bytes and returns the answer; the server or the 5 second limit ends the connection. */
function exchange(port, payload) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload));
    const chunks = [];
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('latin1')); });
  });
}

function parse(raw) {
  const match = /^HTTP\/1\.1 (\d{3})[^\r]*\r\n([\s\S]*?)\r\n\r\n([\s\S]*)$/.exec(raw);
  if (!match) return null;
  let body = match[3];
  if (/^transfer-encoding: *chunked/im.test(match[2])) {
    let rest = body;
    body = '';
    for (let size; (size = parseInt(rest, 16)) > 0;) {
      const start = rest.indexOf('\r\n') + 2;
      body += rest.slice(start, start + size);
      rest = rest.slice(start + size + 2);
    }
  }
  let json = null;
  try { json = JSON.parse(body); } catch { /* not JSON */ }
  return { status: Number(match[1]), body, json };
}

async function ask(port, payload) {
  // A connection that is cut before the answer arrives says nothing, so it is tried again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = parse(await exchange(port, payload));
    if (answer) return answer;
  }
  throw new Error('broken proof: no answer received');
}

const isErrorObject = ({ json }) =>
  [json?.error?.code, json?.error?.message].every((value) => typeof value === 'string' && value !== '');
const isHealth = ({ status, json }) => status === 200 && json?.status === 'ok';

async function prove(port) {
  const host = `Host: 127.0.0.1:${port}\r\nConnection: close\r\n`;
  const health = await ask(port, `GET /health HTTP/1.1\r\n${host}\r\n`);
  must(isHealth(health), `control /health answered ${health.status}`);
  const missing = await ask(port, `GET /nothing HTTP/1.1\r\n${host}\r\n`);
  must(missing.status === 404 && isErrorObject(missing), 'control: an ordinary 404 has no error object');

  const withHeaders = (kilobytes) => `GET /health HTTP/1.1\r\n${host}X-Filler: ${'a'.repeat(kilobytes * 1024)}\r\n\r\n`;
  // Serving the request is no error answer, so "large headers" and "unknown Expect" may also be served.
  const probes = [
    { name: '20 KB of headers', payload: withHeaders(20), maybeServed: true },
    { name: '64 KB of headers', payload: withHeaders(64), maybeServed: true },
    { name: 'malformed request', payload: 'THIS IS NOT HTTP\r\n\r\n' },
    { name: 'missing Host', payload: 'GET /health HTTP/1.1\r\nConnection: close\r\n\r\n' },
    { name: 'unknown Expect', payload: `GET /health HTTP/1.1\r\n${host}Expect: something-else\r\n\r\n`, maybeServed: true },
  ];
  const bad = [];
  const seen = [];
  for (const { name, payload, maybeServed } of probes) {
    const answer = await ask(port, payload);
    const refused = answer.status >= 400 && answer.status < 500;
    must(refused || (maybeServed && isHealth(answer)), `${name} answered ${answer.status}`);
    const fine = !refused || isErrorObject(answer);
    if (!fine) bad.push(name);
    seen.push(`${name}: ${answer.status}, ${fine ? 'as required' : `no error object, body ${JSON.stringify(answer.body.slice(0, 60))}`}`);
  }
  const after = await ask(port, `GET /health HTTP/1.1\r\n${host}\r\n`);
  must(isHealth(after), 'the service stopped answering');
  return { defect: bad.length > 0, seen: seen.join('; ') };
}

let exitCode = 2;
let service;
try {
  must(appDir, 'SAPA_APP is not set');
  service = startService();
  const { defect, seen } = await prove(await service.port);
  console.log(`${defect ? 'DEFECT' : 'CLEAN'}: ${seen}`);
  exitCode = defect ? 10 : 0;
} catch (err) {
  console.error(err);
} finally {
  service?.child.kill();
}
process.exitCode = exitCode;
