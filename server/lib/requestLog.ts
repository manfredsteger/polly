import type { Request, RequestHandler } from 'express';

/**
 * The line the server writes for every API request: method, path, status code
 * and duration. Nothing of the answer is written.
 *
 * The path is not written as it came. Polls are managed, votes changed and
 * addresses confirmed with a token in the path (`/polls/admin/<token>`,
 * `/votes/edit/<token>`, `/auth/verify-email/<token>`); written as it came,
 * the log would hold these credentials. What is written instead is the
 * pattern of the route that answered: `/api/v1/polls/admin/:token`.
 */

/** Stands for a part of a path that is no known word of a route. */
export const MASKED_SEGMENT = ':x';

/** More parts than any route has: the rest of an unknown path is left out. */
const MAX_SEGMENTS = 12;

/**
 * A part of a path that may be written although no route named it: a word of
 * lower-case letters and hyphens as the routes use them (`polls`, `vote-bulk`)
 * or the version (`v1`). A token, an id, a number or anything else is not.
 */
const PLAIN_WORD = /^(v\d|[a-z]+(-[a-z]+)*)$/;

function plainOrMasked(segment: string): string {
  return segment.length <= 24 && PLAIN_WORD.test(segment) ? segment : MASKED_SEGMENT;
}

/** The parts of a route pattern such as `/admin/:token/options/:optionId`, or null if it is no plain pattern. */
function patternSegments(routePath: unknown): string[] | null {
  if (typeof routePath !== 'string') return null;
  const segments = routePath.split('/').filter(Boolean);
  // A parameter is written by its name, any other part must be a literal of the route.
  const plain = segments.every((segment) => /^:[A-Za-z][A-Za-z0-9]*$/.test(segment) || /^[A-Za-z0-9._-]+$/.test(segment));
  return plain ? segments : null;
}

/**
 * The path of a request as the log shows it.
 *
 * `path` is the path without the query string. `routePath` is the pattern of
 * the route that answered (`req.route.path`), if one did: it covers the last
 * parts of the path, and its parameters are written by their names. The parts
 * before it (where the router is mounted) and the whole path of a request no
 * route answered are written only where they are plain words.
 */
export function loggedPath(path: string, routePath?: unknown): string {
  const actual = path.split('?')[0].split('/').filter(Boolean);
  const pattern = patternSegments(routePath);
  const matched = pattern && pattern.length <= actual.length ? pattern : [];
  const before = actual.slice(0, actual.length - matched.length).map(plainOrMasked);
  const segments = [...before, ...matched];
  const shown = segments.length > MAX_SEGMENTS ? [...segments.slice(0, MAX_SEGMENTS), '…'] : segments;
  return `/${shown.join('/')}`;
}

/** The whole line: `GET /api/v1/polls/admin/:token 200 in 12ms`. */
export function requestLogLine(method: string, path: string, routePath: unknown, statusCode: number, durationMs: number): string {
  return `${method} ${loggedPath(path, routePath)} ${statusCode} in ${durationMs}ms`;
}

/**
 * Writes the line of every request below `/api` when its answer is sent.
 * The answer itself is not read: its start can be a name, an address or a token.
 */
export function requestLog(write: (line: string) => void): RequestHandler {
  return (req: Request, res, next) => {
    const start = Date.now();
    // Read now: inside a router `req.path` is the rest behind its mount point.
    const path = req.path;
    res.on('finish', () => {
      if (!path.startsWith('/api')) return;
      write(requestLogLine(req.method, path, req.route?.path, res.statusCode, Date.now() - start));
    });
    next();
  };
}
