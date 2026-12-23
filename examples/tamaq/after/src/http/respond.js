import { STATUS_CODES } from 'node:http';
import { finished } from 'node:stream';
import { HttpError, badRequest, notFound } from './errors.js';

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
  const { req } = res;
  if (!req.socket.writable) return; // closed meanwhile, by the client or by a refusal (see below)
  const { status, payload, headers } = pack(answer);
  res.writeHead(status, headers);
  if (req.complete) {
    res.end(payload);
    return;
  }
  // Refused before the whole request is here. The answer goes out now, but end() waits for the rest: with
  // "Connection: close" Node closes the connection there, and while the client is still sending that would
  // reset it and lose the answer. For the rest there is as much time as for any request (requestTimeout).
  res.flushHeaders(); // for HEAD, where write() sends nothing
  res.write(payload);
  finished(req, { writable: false }, () => res.end());
  req.resume();
}

export const errorAnswer = ({ status, code, message, headers }) => ({ status, headers, body: { error: { code, message } } });

function rawAnswer(err) {
  const { status, payload, headers } = pack(errorAnswer(err));
  const lines = Object.entries({ ...headers, connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`);
  return `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join('')}\r\n${payload}`;
}

function parserRefusal({ code }) {
  if (code === 'HPE_HEADER_OVERFLOW') return new HttpError(431, 'headers_too_large', 'Request headers are too large');
  if (code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW') return new HttpError(413, 'too_large', 'Request body is too large');
  if (code === 'ERR_HTTP_REQUEST_TIMEOUT') return new HttpError(408, 'timeout', 'The request took too long to arrive');
  return badRequest('Malformed request');
}

/**
 * Gives the requests that Node refuses by itself the same error object as all others (REQ-30).
 *
 * Node sends the answers on a connection in the order of the requests and closes it after the last one, but only
 * as long as it understands what arrives. After a broken request or CONNECT there is only the bare connection.
 * Then this function does the same: the refusal waits until the earlier requests are answered, and only after it
 * the connection is closed. Returns a function that closes all such connections at once.
 */
export function answerRefusals(server) {
  const unanswered = new WeakMap(); // connection -> the responses still due on it, in order
  const givenUp = new Set(); // connections from which nothing more is accepted

  function remember({ socket }, res) {
    if (!unanswered.has(socket)) unanswered.set(socket, new Set());
    const responses = unanswered.get(socket).add(res);
    res.on('close', () => responses.delete(res));
  }

  function refuse(socket, err) {
    if (socket.destroyed || givenUp.has(socket)) return; // Node can report the same connection again
    givenUp.add(socket);
    socket.on('close', () => givenUp.delete(socket));
    socket.on('error', () => {}); // the client may go away at any time
    // From now on everything that arrives is read and dropped. Node's parser must not see it: after a timeout it
    // would go on where it stopped, and a request that has been refused would still be carried out.
    socket.removeAllListeners('data');
    socket.on('data', () => {}); // this also ends the parser's direct access to the connection
    socket.resume();

    const earlier = [...unanswered.get(socket) ?? []];
    // If the newest request is still arriving, it is the broken one, and nobody else will finish its response.
    const broken = earlier.at(-1)?.req.complete === false ? earlier.pop() : null;
    const finish = () => {
      if (!socket.writable) return;
      socket.end(broken?.headersSent ? '' : rawAnswer(err));
      // As in send(): the client may still be sending. It gets as much time as for the head of a request,
      // not only the few seconds for which Node keeps an idle connection after an answer.
      socket.setTimeout(0);
      const timer = setTimeout(() => socket.destroy(), server.headersTimeout);
      socket.on('close', () => clearTimeout(timer));
    };
    if (earlier.length > 0) earlier.at(-1).on('close', finish);
    else finish();
  }

  // Otherwise Node drops the answers that are still due when the client closes its own direction.
  server.httpAllowHalfOpen = true;
  server.on('request', remember);
  server.on('checkExpectation', (req, res) => {
    remember(req, res);
    send(res, errorAnswer(new HttpError(417, 'expectation_failed', 'Unknown Expect header')));
  });
  server.on('clientError', (err, socket) => refuse(socket, parserRefusal(err)));
  server.on('connect', (req, socket) => refuse(socket, notFound()));
  return () => givenUp.forEach((socket) => socket.destroy());
}
