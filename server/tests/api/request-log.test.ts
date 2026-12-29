import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import createMemoryStore from 'memorystore';
import request from 'supertest';
import { readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import type { Server } from 'http';
import { registerRoutes } from '../../routes/index';
import { apiRateLimiter } from '../../services/apiRateLimiterService';
import { loggedPath, requestLog, requestLogLine, MASKED_SEGMENT } from '../../lib/requestLog';

/**
 * The line the server writes per API request holds method, path, status code
 * and duration. The path is the pattern of the route: a token that manages a
 * poll, changes a vote or confirms an address must not reach the log, and
 * neither must any part of the answer.
 */

const root = resolve(__dirname, '../../..');
const TOKEN = 'b08c8f9d4c0d159c39c27c45379872b65e70e40b7f5ab1af78f3efe023681860';
const OTHER = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('loggedPath', () => {
  it('writes the pattern of the route in place of the path', () => {
    expect(loggedPath(`/api/v1/polls/admin/${TOKEN}`, '/admin/:token')).toBe('/api/v1/polls/admin/:token');
    expect(loggedPath(`/api/v1/polls/admin/${TOKEN}/options/17`, '/admin/:token/options/:optionId')).toBe('/api/v1/polls/admin/:token/options/:optionId');
    expect(loggedPath(`/api/v1/votes/edit/${TOKEN}`, '/votes/edit/:editToken')).toBe('/api/v1/votes/edit/:editToken');
    expect(loggedPath(`/api/v1/calendar/${TOKEN}/feed.ics`, '/calendar/:calendarToken/feed.ics')).toBe('/api/v1/calendar/:calendarToken/feed.ics');
    expect(loggedPath('/api/v1/polls', '/')).toBe('/api/v1/polls');
    expect(loggedPath('/api/v1/polls/', '/')).toBe('/api/v1/polls');
    expect(loggedPath('/api/health', '/api/health')).toBe('/api/health');
  });

  it('writes a path no route answered only where its parts are plain words', () => {
    expect(loggedPath(`/api/v1/nothing/${TOKEN}`)).toBe(`/api/v1/nothing/${MASKED_SEGMENT}`);
    expect(loggedPath(`/api/polls/admin/${TOKEN}`)).toBe(`/api/polls/admin/${MASKED_SEGMENT}`);
    expect(loggedPath('/api/v1/admin/users/12')).toBe(`/api/v1/admin/users/${MASKED_SEGMENT}`);
    // Other shapes a token had or could have: short, with upper case, with a prefix of words.
    for (const token of ['Ab3dEf', 'example-survey-admin-0ZIlO5NXHQkdse31rr9A', 'abcdefghijklmnopqrstuvwxyzabcdefgh', 'a_b', '4711', 'ÄÖÜ']) {
      expect(loggedPath(`/api/v1/polls/admin/${token}`), token).toBe(`/api/v1/polls/admin/${MASKED_SEGMENT}`);
    }
  });

  it('never writes the query string', () => {
    expect(loggedPath(`/api/v1/polls/admin/${TOKEN}?confirmed=true&token=${OTHER}`, '/admin/:token')).toBe('/api/v1/polls/admin/:token');
    expect(loggedPath(`/api/v1/nothing?token=${OTHER}`)).toBe('/api/v1/nothing');
  });

  it('falls back to plain words when the pattern is no plain pattern or longer than the path', () => {
    expect(loggedPath(`/api/v1/polls/admin/${TOKEN}`, /admin/)).toBe(`/api/v1/polls/admin/${MASKED_SEGMENT}`);
    expect(loggedPath(`/api/v1/polls/admin/${TOKEN}`, '/admin/:token(\\d+)')).toBe(`/api/v1/polls/admin/${MASKED_SEGMENT}`);
    expect(loggedPath(`/x/${TOKEN}`, '/a/b/c/:token')).toBe(`/x/${MASKED_SEGMENT}`);
  });

  it('cuts an unknown path with very many parts', () => {
    const long = `/api/${Array.from({ length: 40 }, () => TOKEN).join('/')}`;
    const logged = loggedPath(long);
    expect(logged).not.toContain(TOKEN);
    expect(logged.length).toBeLessThan(60);
    expect(logged.endsWith('/…')).toBe(true);
  });

  it('holds no value of a parameter for any route of server/routes', () => {
    // Where server/routes/index.ts mounts each file below /api/v1.
    const mounts: Record<string, string> = { 'auth.ts': '/auth', 'polls.ts': '/polls', 'admin.ts': '/admin', 'ai.ts': '/ai' };
    const dir = resolve(root, 'server/routes');
    let checked = 0;
    let withParameter = 0;
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(resolve(dir, file), 'utf8');
      const declaration = /(?:router|v1Router)\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g;
      let match: RegExpExecArray | null;
      while ((match = declaration.exec(source))) {
        const pattern = match[2];
        const prefix = `/api/v1${mounts[file] ?? ''}`;
        const values: string[] = [];
        const actual = pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, () => {
          const value = values.length % 2 === 0 ? TOKEN : OTHER;
          values.push(value);
          return value;
        });
        const expected = `${prefix}${pattern}`.replace(/\/$/, '');
        expect(loggedPath(`${prefix}${actual}`, pattern), `${file} ${pattern}`).toBe(expected);
        // Without the route (an error before it, a wrong method) the values are masked as well.
        const unmatched = loggedPath(`${prefix}${actual}`);
        for (const value of values) expect(unmatched, `${file} ${pattern} without route`).not.toContain(value);
        checked += 1;
        if (values.length > 0) withParameter += 1;
      }
    }
    expect(checked).toBeGreaterThan(140);
    expect(withParameter).toBeGreaterThan(40);
  });

  it('builds the line from method, path, status code and duration', () => {
    expect(requestLogLine('PATCH', `/api/v1/polls/admin/${TOKEN}`, '/admin/:token', 200, 12)).toBe('PATCH /api/v1/polls/admin/:token 200 in 12ms');
  });
});

describe('request log of the server', () => {
  const MemoryStore = createMemoryStore(session);
  const lines: string[] = [];
  let app: Express;
  let server: Server;

  /** The line of the request that was just answered. */
  async function lineOf<T>(send: () => Promise<T>): Promise<{ answer: T; line: string }> {
    const before = lines.length;
    const answer = await send();
    // The line is written when the answer has been sent, which can be a tick after the client has it.
    for (let attempt = 0; attempt < 50 && lines.length === before; attempt += 1) {
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(lines.length, 'one line per request').toBe(before + 1);
    return { answer, line: lines[before] };
  }

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use((req, _res, next) => {
      req.isTestMode = true;
      next();
    });
    app.use(session({ secret: 'test-secret-key', resave: false, saveUninitialized: false, name: 'polly.sid', store: new MemoryStore({ checkPeriod: 86400000 }) }));
    app.use(requestLog((line) => lines.push(line)));
    server = await registerRoutes(app);
    apiRateLimiter.updateConfig({
      pollCreation: { windowSeconds: 60, maxRequests: 10000, enabled: false },
      apiGeneral: { windowSeconds: 60, maxRequests: 10000, enabled: false },
    });
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('is what server/index.ts installs, and the answer is no longer read there', () => {
    const index = readFileSync(resolve(root, 'server/index.ts'), 'utf8');
    expect(index).toContain('app.use(requestLog(log));');
    expect(index).not.toContain('capturedJsonResponse');
    expect(index).not.toMatch(/res\.json\s*=/);
  });

  it('writes neither the tokens of a poll nor any part of an answer', async () => {
    const title = `Sommerfest ${Date.now()}`;
    const created = await lineOf(() =>
      request(app).post('/api/v1/polls').send({
        title,
        type: 'survey',
        creatorEmail: 'alex.example@example.com',
        options: [{ text: 'Grillen' }, { text: 'Buffet' }],
      }),
    );
    expect(created.answer.status, JSON.stringify(created.answer.body)).toBe(200);
    const { adminToken, publicToken, poll } = created.answer.body as { adminToken: string; publicToken: string; poll: { id: string } };
    expect(adminToken).toMatch(/^[0-9a-f]{64}$/);
    // The answer of the create route holds both tokens, the title and the address.
    expect(created.line).toMatch(/^POST \/api\/v1\/polls 200 in \d+ms$/);

    const organiser = await lineOf(() => request(app).get(`/api/v1/polls/admin/${adminToken}`));
    expect(organiser.answer.status).toBe(200);
    expect(organiser.answer.body.creatorEmail).toBe('alex.example@example.com');
    expect(organiser.line).toMatch(/^GET \/api\/v1\/polls\/admin\/:token 200 in \d+ms$/);

    const edit = await lineOf(() => request(app).patch(`/api/v1/polls/admin/${adminToken}`).send({ title: `${title} neu` }));
    expect(edit.answer.status).toBe(200);
    expect(edit.line).toMatch(/^PATCH \/api\/v1\/polls\/admin\/:token 200 in \d+ms$/);

    const optionId = (organiser.answer.body.options as Array<{ id: number }>)[0].id;
    const option = await lineOf(() => request(app).patch(`/api/v1/polls/admin/${adminToken}/options/${optionId}?confirmed=${adminToken}`).send({ text: 'Grillen am Abend' }));
    expect(option.answer.status).toBe(200);
    expect(option.line).toMatch(/^PATCH \/api\/v1\/polls\/admin\/:token\/options\/:optionId 200 in \d+ms$/);

    const publicPage = await lineOf(() => request(app).get(`/api/v1/polls/public/${publicToken}`));
    expect(publicPage.line).toMatch(/^GET \/api\/v1\/polls\/public\/:token 200 in \d+ms$/);

    const results = await lineOf(() => request(app).get(`/api/v1/polls/${publicToken}/results`));
    expect(results.line).toMatch(/^GET \/api\/v1\/polls\/:token\/results 200 in \d+ms$/);

    // An administrator's route names the poll by its public token; without a login the error handler answers.
    const admin = await lineOf(() => request(app).patch(`/api/v1/admin/polls/${publicToken}`).send({ isActive: false }));
    expect(admin.answer.status).toBe(401);
    expect(admin.line).toMatch(/^PATCH \/api\/v1\/admin\/polls\/:id 401 in \d+ms$/);

    for (const line of lines) {
      for (const secret of [adminToken, publicToken, adminToken.slice(0, 12), publicToken.slice(0, 12), poll.id, title, 'alex.example', 'Grillen']) {
        expect(line, `"${secret}" in the log`).not.toContain(secret);
      }
    }
  });

  it('writes no token of a voter, of an e-mail confirmation or of a calendar', async () => {
    const editLink = await lineOf(() => request(app).get(`/api/v1/votes/edit/${TOKEN}`));
    expect(editLink.line).toMatch(/^GET \/api\/v1\/votes\/edit\/:editToken 404 in \d+ms$/);

    const confirmation = await lineOf(() => request(app).get(`/api/v1/auth/verify-email/${TOKEN}`));
    expect(confirmation.line).toMatch(/^GET \/api\/v1\/auth\/verify-email\/:token \d{3} in \d+ms$/);

    const calendar = await lineOf(() => request(app).get(`/api/v1/calendar/${TOKEN}/feed.ics`));
    expect(calendar.line).toMatch(/^GET \/api\/v1\/calendar\/:calendarToken\/feed\.ics \d{3} in \d+ms$/);

    for (const line of lines) expect(line).not.toContain(TOKEN.slice(0, 12));
  });

  it('writes nothing of the answer of /auth/me', async () => {
    const me = await lineOf(() => request(app).get('/api/v1/auth/me'));
    expect(me.line).toMatch(/^GET \/api\/v1\/auth\/me \d{3} in \d+ms$/);
    expect(me.line).not.toContain('{');
  });

  it('masks the token in a path no route answers and in the older path without version', async () => {
    const unknown = await lineOf(() => request(app).get(`/api/v1/nothing/${TOKEN}?token=${OTHER}`));
    expect(unknown.answer.status).toBe(404);
    expect(unknown.line).toMatch(/^GET \/api\/v1\/nothing\/:x 404 in \d+ms$/);

    const older = await lineOf(() => request(app).get(`/api/polls/admin/${TOKEN}`).redirects(0));
    expect(older.answer.status).toBe(308);
    expect(older.line).toMatch(/^GET \/api\/polls\/admin\/:x 308 in \d+ms$/);

    for (const line of lines) {
      expect(line).not.toContain(TOKEN.slice(0, 12));
      expect(line).not.toContain(OTHER.slice(0, 12));
    }
  });
});

describe('documents that describe the request log', () => {
  it('say that the path is the pattern of the route and that nothing of the answer is written', () => {
    for (const [file, pattern] of [
      ['SECURITY.md', /pattern of its route.*neither the token.*nor anything of the answer/],
      ['docs/SELF-HOSTING.md', /pattern of its route.*no token.*nothing of the answer/],
      ['PRODUCTION-SETUP.md', /Muster der Route.*weder das Token.*noch etwas aus der Antwort/],
    ] as const) {
      expect(readFileSync(resolve(root, file), 'utf8'), file).toMatch(pattern);
    }
  });
});
