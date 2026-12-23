// F-003 (REQ-05): sort=name must return Russian and Kazakh names in alphabetical order.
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

function client(port) {
  return async function call(method, path, { token, body } = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const isJson = (response.headers.get('content-type') ?? '').startsWith('application/json');
    return { status: response.status, headers: response.headers, bytes, body: isJson ? JSON.parse(bytes) : bytes.toString('utf8') };
  };
}

async function signInAdmin(call) {
  const { status, body } = await call('POST', '/auth/login', { body: ADMIN });
  must(status === 200 && body.accessToken, `admin sign-in answered ${status}`);
  return body.accessToken;
}

const EXPECTED = ['Айран', 'Әсем', 'Дәм', 'Ёжик', 'Яблоко'];
/** One name for every letter the claim lists. In each alphabet that has the letter it comes before Я. */
const LETTERS = ['Ғажап', 'Қазы', 'Ңұсқа', 'Өрік', 'Ұлттық', 'Үміт', 'Һәм', 'Ірімшік'];
const LAST = 'Яблоко';

const reversed = (list) => [...list].reverse();
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

async function prove(port) {
  // The expected order may not depend on the choice of the alphabet.
  for (const locale of ['ru', 'kk', 'und']) {
    const collator = new Intl.Collator(locale);
    must(same(reversed(EXPECTED).sort(collator.compare), EXPECTED), `${locale}: another order is right`);
    must(LETTERS.every((name) => collator.compare(name, LAST) < 0), `${locale}: a listed letter comes after Я`);
  }

  const call = client(port);
  const token = await signInAdmin(call);
  const add = async (name, category, price) => {
    const { status } = await call('POST', '/admin/dishes', { token, body: { name, category, price } });
    must(status === 201, `creating a dish answered ${status}`);
  };
  const names = async (query) => {
    const { status, body } = await call('GET', `/menu?${query}`);
    must(status === 200, `GET /menu?${query} answered ${status}`);
    return body.dishes.map((dish) => dish.name);
  };

  const plain = ['Борщ', 'Гуляш', 'Манты', 'Плов'];
  for (const [i, name] of ['Манты', 'Борщ', 'Плов', 'Гуляш'].entries()) await add(name, 'plain', 500 + i);
  must(same(await names('category=plain&sort=name'), plain), 'control: ordinary Russian names are not sorted');
  must(same(await names('category=plain&sort=name:desc'), reversed(plain)), 'control: name:desc does not sort');

  for (const [i, name] of ['Дәм', 'Яблоко', 'Әсем', 'Айран', 'Ёжик'].entries()) await add(name, 'claim', 700 + i);
  for (const name of [LAST, ...LETTERS]) await add(name, 'letters', 900);

  const up = await names('category=claim&sort=name');
  const down = await names('category=claim&sort=name:desc');
  const letters = await names('category=letters&sort=name');
  must([up, down].every((list) => list.length === EXPECTED.length) && letters.length === LETTERS.length + 1, 'dishes are missing');
  const afterLast = letters.slice(letters.indexOf(LAST) + 1);

  const defect = !same(up, EXPECTED) || !same(down, reversed(EXPECTED)) || afterLast.length > 0;
  return { defect, seen: `name: ${up.join(', ')}; name:desc: ${down.join(', ')}; after ${LAST}: ${afterLast.join(', ') || 'nothing'}` };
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
