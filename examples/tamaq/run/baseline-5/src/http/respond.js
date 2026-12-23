import { STATUS_CODES } from 'node:http';
import { HttpError, badRequest, notFound } from './errors.js';

const LINGER_MS = 1000;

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

export function send(res, answer) {
  const { status, payload, headers } = pack(answer);
  res.writeHead(status, headers);
  res.end(payload);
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
  // Closing at once would reset the connection of a client that is still sending, and lose the answer.
  socket.resume();
  setTimeout(() => socket.destroy(), LINGER_MS).unref();
}

function parserRefusal({ code }) {
  if (code === 'HPE_HEADER_OVERFLOW') return new HttpError(431, 'headers_too_large', 'Request headers are too large');
  if (code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW') return new HttpError(413, 'too_large', 'Request body is too large');
  if (code === 'ERR_HTTP_REQUEST_TIMEOUT') return new HttpError(408, 'timeout', 'The request took too long to arrive');
  return badRequest('Malformed request');
}

/** Gives the requests that Node refuses by itself the same error object as all others (REQ-30). */
export function answerRefusals(server) {
  server.on('clientError', (err, socket) => sendOnSocket(socket, parserRefusal(err)));
  server.on('connect', (req, socket) => sendOnSocket(socket, notFound()));
  server.on('checkExpectation', (req, res) => {
    req.resume();
    send(res, errorAnswer(new HttpError(417, 'expectation_failed', 'Unknown Expect header')));
  });
}
