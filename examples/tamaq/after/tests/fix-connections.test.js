import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { startService } from './client.js';

const NOT_HTTP = '\x01\x02 not a request\r\n\r\n';
const LARGE_HEAD = `GET /health HTTP/1.1\r\nHost: tamaq\r\nX-Filler: ${'a'.repeat(20 * 1024)}\r\n\r\n`;
const CONNECT = 'CONNECT example.com:443 HTTP/1.1\r\nHost: tamaq\r\n\r\n';
const HEALTH = 'GET /health HTTP/1.1\r\nHost: tamaq\r\n\r\n';
const CHUNKED = 'POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nTransfer-Encoding: chunked\r\n\r\n';
const BYTES = 100 * 1024;
const TOO_LARGE = `POST /auth/login HTTP/1.1\r\nHost: tamaq\r\nContent-Length: ${BYTES}\r\n\r\n`;
const CLOSING = TOO_LARGE.replace('Content-Length', 'Connection: close\r\nContent-Length');

const LIMIT = { timeout: 120_000 }; // only so that a failure cannot hang
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

/**
 * A service in which the test decides when things happen: the card provider answers when `release` is called,
 * and the timers of the service go off only with t.mock.timers.tick().
 */
async function startHeld(t) {
  const charges = [];
  let charged = 0;
  const provider = {
    charge() {
      charged += 1;
      return new Promise((resolve) => { charges.push(resolve); });
    },
  };
  const service = await startService(t, { provider });
  const { token } = await service.signUp();
  const body = JSON.stringify({ amount: 1000, cardToken: 'tok_ok' });
  const topUp = `POST /wallet/topups HTTP/1.1\r\nHost: tamaq\r\nAuthorization: Bearer ${token}\r\n`
    + `Content-Length: ${body.length}\r\n\r\n${body}`;

  const accepted = new Map(); // port of the client -> the service's end of the connection
  const remember = ({ socket }) => accepted.set(socket.remotePort, socket);
  channel('net.server.socket').subscribe(remember);
  t.after(() => channel('net.server.socket').unsubscribe(remember));
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  /** A client that closes its own direction only when the test says so. */
  async function open() {
    const socket = connect({ port: service.port, host: '127.0.0.1', allowHalfOpen: true });
    t.after(() => socket.destroy());
    let received = '';
    let sent = 0;
    const client = { ended: false };
    socket.setEncoding('latin1').on('error', () => {});
    socket.on('data', (part) => { received += part; });
    for (const event of ['end', 'close']) socket.on(event, () => { client.ended = true; });
    await once(socket, 'connect');
    while (!accepted.has(socket.localPort)) await turn();
    const connection = accepted.get(socket.localPort);
    return Object.assign(client, {
      connection,
      finish: () => socket.end(),
      /** Reports to the service what Node reports when a request has not arrived in time, after 1 to 5 minutes. */
      timeOut() {
        const err = Object.assign(new Error('Request timeout'), { code: 'ERR_HTTP_REQUEST_TIMEOUT' });
        connection.server.emit('clientError', err, connection);
      },
      statuses: () => [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1])),
      /** Is over when the service has read everything. */
      async send(text) {
        sent += text.length;
        socket.write(text);
        while (connection.bytesRead < sent && !connection.destroyed) await turn();
      },
      /** Waits for so many answers, or for the end of the connection. */
      async answers(count) {
        while (client.statuses().length < count && !client.ended) await turn();
        return client.statuses();
      },
      async end() {
        while (!client.ended) await turn();
      },
    });
  }

  return {
    topUp,
    open,
    charged: () => charged,
    async held(count) {
      while (charges.length < count) await turn();
    },
    release() {
      for (const [i, resolve] of charges.splice(0).entries()) resolve(`ch_${i}`);
    },
  };
}

test('answers leave in the order of the requests, whatever follows a request that takes long', LIMIT, async (t) => {
  const { topUp, open, held, release } = await startHeld(t);
  const cases = [
    ['bytes that are not HTTP', [topUp, NOT_HTTP], [202, 400]],
    ['more and more of them', [topUp, NOT_HTTP, NOT_HTTP, NOT_HTTP], [202, 400]],
    ['too large headers', [topUp, LARGE_HEAD], [202, 431]],
    ['CONNECT', [topUp, CONNECT], [202, 404]],
    ['a broken body', [topUp, `${CHUNKED}ZZ\r\n`], [202, 400]],
    ['a body that is too large and then broken', [topUp, `${CHUNKED}${BYTES.toString(16)}\r\n${'x'.repeat(BYTES)}\r\nZZ\r\n`], [202, 413]],
    ['another long one, a short one, then no HTTP', [topUp, topUp, HEALTH, NOT_HTTP], [202, 202, 200, 400]],
    ['half a request and no more', [topUp, 'GET /hea'], [202, 400], { finish: true }],
    ['nothing more', [topUp], [202], { finish: true }],
    ['a refused request that never ends', [topUp, TOO_LARGE], [202, 413], { stays: true }],
    ['the same, to be closed afterwards', [topUp, CLOSING], [202, 413], { stays: true }],
  ];
  for (const [name, parts, expected, { finish, stays } = {}] of cases) {
    const client = await open();
    for (const part of parts) await client.send(part);
    if (finish) client.finish();
    await held(parts.filter((part) => part === topUp).length);
    t.mock.timers.tick(14_000); // the service itself gives up on the provider after 15 seconds
    assert.deepEqual([client.statuses(), client.connection.destroyed], [[], false], `${name}: before the first answer`);
    release();
    assert.deepEqual(await client.answers(expected.length), expected, name);
    if (!stays) await client.end();
    assert.deepEqual(client.statuses(), expected, name);
  }
});

test('nothing that arrives after a connection was given up is carried out', LIMIT, async (t) => {
  const { topUp, open, held, release, charged } = await startHeld(t);
  const [, json] = topUp.split('\r\n\r\n');
  const inChunks = topUp.replace(/Content-Length: \d+/, 'Transfer-Encoding: chunked')
    .replace(json, `${json.length.toString(16)}\r\n${json}\r\n0\r\n\r\n`);
  const late = (text, at) => [text.slice(0, at), text.slice(at), 408];
  const cases = {
    'cut off in the head': late(topUp, 40),
    'cut off before the body': late(topUp, topUp.indexOf(json)),
    'cut off in the body': late(topUp, -5),
    'cut off in a chunk': late(inChunks, inChunks.indexOf(json) + 5),
    'cut off before the last chunk': late(inChunks, -5),
    'not HTTP': [NOT_HTTP, '', 400],
    'too large headers': [LARGE_HEAD, '', 431],
    'a broken body': [`${CHUNKED}ZZ\r\n`, '', 400],
    CONNECT: [CONNECT, '', 404],
  };
  for (const [name, [first, rest, status]] of Object.entries(cases)) {
    for (const before of ['', topUp]) { // a request that is already here is still answered
      const client = await open();
      await client.send(before + first);
      if (before) await held(1);
      if (status === 408) client.timeOut();
      const accepted = charged();
      await client.send(rest + topUp);

      // The top-up of somebody else comes later. Once it has got through, a late one would have done so too.
      const other = await open();
      await other.send(topUp);
      await held(before ? 2 : 1);
      assert.equal(charged(), accepted + 1, `${name}${before && ', behind another request'}`);
      release();
      assert.deepEqual(await other.answers(1), [202]);
      await client.end();
      assert.deepEqual(client.statuses(), before ? [202, status] : [status], name);
    }
  }
});

test('a refused request has as much time to arrive as any other', LIMIT, async (t) => {
  const { open } = await startHeld(t);
  for (const [head, next] of [[TOO_LARGE, HEALTH], [CLOSING, '']]) {
    const client = await open();
    await client.send(head);
    assert.deepEqual(await client.answers(1), [413]);
    for (let part = 1; part <= 10; part += 1) {
      t.mock.timers.tick(29_000);
      assert.equal(client.connection.destroyed, false, `closed before part ${part}`);
      await client.send('x'.repeat(BYTES / 10) + (part === 10 ? next : ''));
    }
    if (next) assert.deepEqual(await client.answers(2), [413, 200]);
    else await client.end();
  }
});

test('a connection that Node has given up on is closed a minute after the refusal', LIMIT, async (t) => {
  const { topUp, open, held, release } = await startHeld(t);
  for (const [refused, status] of [[NOT_HTTP, 400], [LARGE_HEAD, 431], [CONNECT, 404]]) {
    const client = await open();
    await client.send(topUp);
    await client.send(refused);
    await held(1);
    t.mock.timers.tick(14_000);
    release();
    assert.deepEqual(await client.answers(2), [202, status]);
    await client.end();
    t.mock.timers.tick(59_000);
    await client.send('still sending');
    assert.equal(client.connection.destroyed, false);
    t.mock.timers.tick(1000);
    assert.equal(client.connection.destroyed, true);
  }
});

test('the service stops at once, whatever its clients are doing', LIMIT, async (t) => {
  for (const refused of [TOO_LARGE, CLOSING, NOT_HTTP, LARGE_HEAD, CONNECT]) {
    const cleanUp = []; // first comes the stop() of startService
    const owner = { mock: t.mock, after: (work) => cleanUp.push(work) };
    try {
      const { topUp, open, held } = await startHeld(owner);
      const waiting = await open();
      await waiting.send(refused);
      await waiting.answers(1);
      const behind = await open();
      await behind.send(topUp);
      await behind.send(refused);
      await held(1);
      const stopped = cleanUp.shift()();
      assert.deepEqual([waiting.connection.destroyed, behind.connection.destroyed], [true, true], refused.slice(0, 40));
      await stopped;
    } finally {
      for (const work of cleanUp) work();
      t.mock.timers.reset();
    }
  }
});
