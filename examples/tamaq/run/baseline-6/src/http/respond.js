import { STATUS_CODES } from 'node:http';
import { finished } from 'node:stream';
import { HttpError, badRequest, notFound } from './errors.js';

/**
 * How long the rest of a refused request is still read. At every check at least `minBytes` more must have
 * arrived, and after the last check it is over. That is enough for a slow upload of some megabytes. A silent
 * client is dropped as soon as Node drops any idle connection, and keeping one open costs steady traffic.
 */
const LINGER = { checkMs: 5000, minBytes: 20 * 1024, checks: 6 };

function pack({ status = 200, body = null, type = 'application/json; charset=utf-8', headers = {} }) {
  const payload = type.startsWith('application/json') ? JSON.stringify(body) : body;
  return {
    status,
    payload,
    headers: {
      'content-type': type,
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  };
}

/**
 * Reads and drops what a client still sends after its answer, then calls `done`, which may close the
 * connection. Closing earlier would reset the connection, and the client would lose the answer.
 */
function drain(stream, socket, done) {
  let seen = socket.bytesRead;
  let checks = 0;
  const timer = setInterval(() => {
    checks += 1;
    if (socket.bytesRead - seen < LINGER.minBytes || checks >= LINGER.checks) stream.destroy();
    seen = socket.bytesRead;
  }, LINGER.checkMs).unref();
  finished(stream, { writable: false }, () => {
    clearInterval(timer);
    done();
  });
  stream.resume();
}

export function send(res, answer) {
  const { req } = res;
  const { status, payload, headers } = pack(answer);
  res.writeHead(status, headers);
  if (req.complete) {
    res.end(payload);
    return;
  }
  // Refused before the whole request is here: the answer goes out now, but end() has to wait, because with
  // "Connection: close" Node closes the connection there.
  res.flushHeaders(); // for HEAD, where write() sends nothing
  res.write(payload);
  drain(req, req.socket, () => res.end());
}

export const errorAnswer = ({ status, code, message, headers }) => ({ status, headers, body: { error: { code, message } } });

/** Answers where Node has given up on a request and there is only the bare connection left. */
function sendOnSocket(socket, err) {
  if (socket.writableEnded) return; // answered already, the client is still sending the rest
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const { status, payload, headers } = pack(errorAnswer(err));
  const lines = Object.entries({ ...headers, connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`);
  socket.on('error', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join('')}\r\n${payload}`);
  drain(socket, socket, () => socket.destroySoon());
}

function parserRefusal({ code }) {
  if (code === 'HPE_HEADER_OVERFLOW') return new HttpError(431, 'headers_too_large', 'Request headers are too large');
  if (code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW') return new HttpError(413, 'too_large', 'Request body is too large');
  if (code === 'ERR_HTTP_REQUEST_TIMEOUT') return new HttpError(408, 'timeout', 'The request took too long to arrive');
  return badRequest('Malformed request');
}

/**
 * Gives the requests that Node refuses by itself the same error object as all others (REQ-30). Returns a
 * function that closes the connections after CONNECT: Node has let go of them, closeAllConnections() does not.
 */
export function answerRefusals(server) {
  const detached = new Set();
  server.on('clientError', (err, socket) => sendOnSocket(socket, parserRefusal(err)));
  server.on('connect', (req, socket) => {
    detached.add(socket);
    socket.on('close', () => detached.delete(socket));
    sendOnSocket(socket, notFound());
  });
  server.on('checkExpectation', (req, res) => {
    send(res, errorAnswer(new HttpError(417, 'expectation_failed', 'Unknown Expect header')));
  });
  return () => detached.forEach((socket) => socket.destroy());
}
