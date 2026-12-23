import { badRequest, notFound } from './errors.js';

function decode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw badRequest('Malformed path');
  }
}

const split = (path) => path.slice(1).split('/');

function matchParts(parts, segments) {
  if (parts.length !== segments.length) return null;
  const params = {};
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].startsWith(':')) params[parts[i].slice(1)] = segments[i];
    else if (parts[i] !== segments[i]) return null;
  }
  return params;
}

export class Router {
  #routes = [];

  add(method, pattern, handler) {
    this.#routes.push({ method, pattern, parts: split(pattern), handler });
  }

  get(pattern, handler) { this.add('GET', pattern, handler); }
  post(pattern, handler) { this.add('POST', pattern, handler); }
  patch(pattern, handler) { this.add('PATCH', pattern, handler); }

  match(method, path) {
    const segments = split(path).map(decode);
    for (const route of this.#routes) {
      const params = route.method === method && matchParts(route.parts, segments);
      if (params) return { route, params };
    }
    throw notFound();
  }
}
