import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express, { Router, type Express } from 'express';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import createMemoryStore from 'memorystore';
import request from 'supertest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { Server } from 'http';
import { registerRoutes } from '../../routes/index';
import { errorHandler } from '../../lib/errorHandler';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';

/**
 * The lines the server writes next to the request log (request-log.test.ts):
 * the line of a redirected old path, the error log and the lines of live
 * voting. None of them holds a token that manages a poll or changes a vote
 * or the name of a voter.
 */

const root = resolve(__dirname, '../../..');
const TOKEN = 'b08c8f9d4c0d159c39c27c45379872b65e70e40b7f5ab1af78f3efe023681860';
const OTHER = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('line of a redirected old path', () => {
  const MemoryStore = createMemoryStore(session);
  let app: Express;
  let server: Server;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(session({ secret: 'test-secret-key', resave: false, saveUninitialized: false, name: 'polly.sid', store: new MemoryStore({ checkPeriod: 86400000 }) }));
    server = await registerRoutes(app);
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('masks the token; the redirect itself keeps it', async () => {
    const written: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { written.push(parts.map(String).join(' ')); });
    const res = await request(app).get(`/api/polls/admin/${TOKEN}?confirmed=${OTHER}`);
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe(`/api/v1/polls/admin/${TOKEN}?confirmed=${OTHER}`);
    expect(written.filter((line) => line.startsWith('[API Redirect]'))).toEqual([
      '[API Redirect] GET /api/polls/admin/:x -> /api/v1/polls/admin/:x',
    ]);
  });
});

describe('error log of a route with a token in its path', () => {
  function appWithFailingRoute(error: Error): Express {
    const app = express();
    const polls = Router();
    polls.patch('/admin/:token/options/:optionId', (_req, _res, next) => next(error));
    app.use('/api/v1/polls', polls);
    app.use(errorHandler);
    return app;
  }

  it('writes the pattern of the route', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const res = await request(appWithFailingRoute(new AppError('Nicht erlaubt', 403, 'FORBIDDEN', true)))
      .patch(`/api/v1/polls/admin/${TOKEN}/options/17?confirmed=${OTHER}`)
      .set('X-Forwarded-For', '203.0.113.7');
    expect(res.status).toBe(403);
    expect(warn.mock.calls[0]).toEqual([
      'ERROR',
      'Nicht erlaubt',
      expect.objectContaining({ method: 'PATCH', path: '/api/v1/polls/admin/:token/options/:optionId', statusCode: 403, errorCode: 'FORBIDDEN' }),
    ]);
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(TOKEN);
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain(OTHER);
  });

  it('does the same for an error nobody expected', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await request(appWithFailingRoute(new Error('kaputt'))).patch(`/api/v1/polls/admin/${TOKEN}/options/17`);
    expect(res.status).toBe(500);
    const [category, message, data] = error.mock.calls[0] as [string, string, Record<string, unknown>];
    expect([category, message]).toEqual(['ERROR', 'kaputt']);
    expect(data).toMatchObject({ method: 'PATCH', path: '/api/v1/polls/admin/:token/options/:optionId', statusCode: 500 });
    expect(String(data.path)).not.toContain(TOKEN);
  });
});

describe('lines of live voting', () => {
  it('name neither a voter nor the token of a poll nor what a client sent', () => {
    const source = readFileSync(resolve(root, 'server/services/liveVotingService.ts'), 'utf8');
    const calls = source.split('\n').filter((line) => /console\.(log|warn|error)\(/.test(line));
    expect(calls.length).toBeGreaterThan(0);
    for (const line of calls) {
      expect(line, line).not.toMatch(/pollToken|voterName|voter\.name|message\.type|slotUpdates/);
    }
  });
});
