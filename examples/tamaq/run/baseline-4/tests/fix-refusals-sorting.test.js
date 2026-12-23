import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test } from 'node:test';
import { startService } from './client.js';

/** Sends raw bytes and returns everything that arrives until the service closes the connection. */
function exchange(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload));
    let received = '';
    const timer = setTimeout(() => {
      reject(new Error(`the connection stayed open, received: ${received}`));
      socket.destroy();
    }, 5000);
    socket.setEncoding('utf8');
    socket.on('data', (text) => { received += text; });
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); resolve(received); });
  });
}

const HOST = 'Host: tamaq\r\nConnection: close\r\n';
const filler = (kilobytes) => 'a'.repeat(kilobytes * 1024);
const chunked = `POST /auth/login HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n`;

test('requests that the HTTP server itself refuses get the usual error object', async (t) => {
  const { port, call } = await startService(t);
  const refused = [
    ['20 KB of headers', 431, `GET /health HTTP/1.1\r\n${HOST}X-Filler: ${filler(20)}\r\n\r\n`],
    ['headers still being sent when they are refused', 431, `GET /health HTTP/1.1\r\n${HOST}X-Filler: ${filler(200)}\r\n\r\n`],
    ['not HTTP', 400, 'THIS IS NOT HTTP\r\n\r\n'],
    ['no Host header', 400, 'GET /health HTTP/1.1\r\n\r\n'],
    ['an unknown Expect header', 417, `GET /health HTTP/1.1\r\n${HOST}Expect: something-else\r\n\r\n`],
    ['a malformed chunk', 400, `${chunked}ZZ\r\n`],
    ['20 KB of chunk extensions', 413, `${chunked}2;${filler(20)}\r\n{}\r\n0\r\n\r\n`],
    ['CONNECT', 404, `CONNECT example.com:443 HTTP/1.1\r\n${HOST}\r\n`],
  ];
  for (const [name, status, payload] of refused) {
    const answer = await exchange(port, payload);
    const [head, body] = answer.split('\r\n\r\n');
    assert.match(head, new RegExp(`^HTTP/1\\.1 ${status} `), name);
    assert.match(head, /^content-type: application\/json; charset=utf-8$/im, name);
    assert.match(head, new RegExp(`^content-length: ${Buffer.byteLength(body)}$`, 'im'), name);
    const { error } = JSON.parse(body);
    assert.deepEqual([typeof error.code, typeof error.message], ['string', 'string'], name);
    assert.doesNotMatch(body, /HPE_|Parse Error/, name);
  }
  // HTTP/1.0 has no Host header.
  assert.match(await exchange(port, 'GET /health HTTP/1.0\r\n\r\n'), /^HTTP\/1\.1 200 /);
  assert.equal((await call('GET', '/health')).status, 200);
});

test('names are sorted by the Kazakh alphabet, which contains the Russian one', async (t) => {
  const { call, adminToken } = await startService(t);
  const token = await adminToken();
  const add = async (name, category) => (await call('POST', '/admin/dishes', { token, body: { name, category, price: 900 } })).body.id;
  const list = async (query) => (await call('GET', `/menu?${query}`)).body.dishes;
  const names = async (query) => (await list(query)).map((dish) => dish.name);

  const alphabet = [...'АӘБВГҒДЕЁЖЗИЙКҚЛМНҢОӨПРСТУҰҮФХҺЦЧШЩЪЫІЬЭЮЯ'];
  for (const letter of alphabet.toReversed()) await add(letter, 'letters');
  assert.deepEqual(await names('category=letters&sort=name'), alphabet);
  assert.deepEqual(await names('category=letters&sort=name:desc'), alphabet.toReversed());

  for (const name of ['әсем шай', 'Яблоко', 'Әсем', 'айран', 'Ёжик', 'Борщ']) await add(name, 'words');
  assert.deepEqual(await names('category=words&sort=name'), ['айран', 'Әсем', 'әсем шай', 'Борщ', 'Ёжик', 'Яблоко']);
  assert.deepEqual(await names('q=ә&sort=name:desc'), ['әсем шай', 'Әсем', 'Ә']);

  // A change shows in a sorted listing at once, although listings are remembered.
  const [first] = await list('category=words&sort=name');
  await call('PATCH', `/admin/dishes/${first.id}`, { token, body: { name: 'Шубат' } });
  assert.deepEqual(await names('category=words&sort=name:ASC'), ['Әсем', 'әсем шай', 'Борщ', 'Ёжик', 'Шубат', 'Яблоко']);
  await add('Ірімшік', 'words');
  assert.equal((await names('category=words&sort=name')).at(-2), 'Ірімшік');

  const same = [await add('Плов', 'same'), await add('Плов', 'same'), await add('Плов', 'same')];
  for (const sort of ['name', 'name:desc', 'price', 'price:desc']) {
    assert.deepEqual((await list(`category=same&sort=${sort}`)).map((dish) => dish.id), same, `${sort}: equal dishes keep one order`);
  }
});
