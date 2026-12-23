import { isIP } from 'node:net';

/**
 * The address of the client that sent a request. Behind the gateway every connection comes from the
 * gateway itself, so the address is read from the header that the gateway sets, if one is configured.
 * Without such a gateway anybody could write the header; that is why none is trusted by default.
 */
export function clientAddress(req, header) {
  const value = header ? req.headers[header.toLowerCase()] : undefined;
  // A gateway that appends to the header puts the address it saw last.
  const address = value?.split(',').at(-1).trim() ?? '';
  return isIP(address) ? address : req.socket.remoteAddress;
}
