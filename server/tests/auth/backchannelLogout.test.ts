import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Express } from 'express';
import { createTestApp } from '../testApp';
import { storage } from '../../storage';
import { db } from '../../db';
import { authService } from '../../services/authService';
import { getBaseUrl } from '../../utils/baseUrl';
import { generateTotpForTest, generateTotpSecret } from '../../lib/totpService';
import { createLoggedInUser, loginAdminAgent, type TestAgent } from '../fixtures/users';
import { startStandInProvider, BACKCHANNEL_LOGOUT_EVENT, type StandInIdentity, type StandInProvider } from '../fixtures/oidcStandIn';

export const testMeta = {
  category: 'auth' as const,
  name: 'Abmeldung beim Identity Provider beendet die Sitzung in Polly',
  description: 'Back-Channel-Logout (OpenID Connect) gegen einen Ersatz-Provider mit eigenen Schlüsseln: genau die beendete Provider-Sitzung endet, gefälschte Logout-Tokens werden abgelehnt, die Anmeldung bleibt unabhängig davon; Abmelden mit id_token_hint',
  severity: 'critical' as const,
};

// Two browsers of one account sign in through the provider (two provider
// sessions, two `sid`), beside other accounts and local sessions. The provider
// then calls Polly from its server with a signed logout token, as Keycloak does
// when a session ends there (sign-out in another application, an administrator
// ends the sessions, the account is locked).

const API = '/api/v1';
const BACKCHANNEL = `${API}/idm/backchannel-logout`;
const STATUS_KEY = 'oidc_backchannel_status';
const ENV_KEYS = [
  'KEYCLOAK_REALM', 'KEYCLOAK_AUTH_SERVER_URL', 'KEYCLOAK_URL', 'KEYCLOAK_ISSUER_URL',
  'KEYCLOAK_CLIENT_ID', 'KEYCLOAK_CLIENT_SECRET', 'SSO_SINGLE_LOGOUT',
] as const;

let app: Express;
let provider: StandInProvider;
const savedEnv: Record<string, string | undefined> = {};
const createdUserIds = new Set<number>();

interface Browser { agent: TestAgent; sid: string }
interface Person { identity: StandInIdentity; id?: number }

function sidFromSetCookie(setCookie: string[] | string | undefined): string | null {
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const raw = cookies.find(c => c.startsWith('polly.sid='));
  if (!raw) return null;
  const value = decodeURIComponent(raw.slice('polly.sid='.length).split(';')[0]);
  if (!value.startsWith('s:')) return null;
  return value.slice(2, value.lastIndexOf('.'));
}

async function sessionRow(sid: string): Promise<Record<string, unknown> | null> {
  const result = await db.execute(sql`select sess from "session" where sid = ${sid}`);
  const row = result.rows[0] as { sess: Record<string, unknown> } | undefined;
  return row ? row.sess : null;
}

function person(options: { sid?: boolean } = {}): Person {
  const suffix = randomUUID().slice(0, 8);
  return {
    identity: {
      sub: `sub-${randomUUID()}`,
      ...(options.sid === false ? {} : { sid: `sid-${randomUUID()}` }),
      email: `alex-${suffix}@example.com`,
      name: 'Alex Example',
      preferredUsername: `alex_${suffix}`,
    },
  };
}

/** A new provider session of the same person (another browser: another `sid`). */
function anotherBrowserOf(p: Person, options: { sid?: boolean } = {}): StandInIdentity {
  const rest: StandInIdentity = { ...p.identity };
  delete rest.sid;
  return options.sid === false ? rest : { ...rest, sid: `sid-${randomUUID()}` };
}

/** The whole sign-in through the provider, as a browser does it. */
async function signInThroughProvider(p: Person, identity: StandInIdentity = p.identity, expectedLocation = '/'): Promise<Browser> {
  const agent = request.agent(app);
  const start = await agent.get(`${API}/auth/keycloak`);
  expect(start.status, JSON.stringify(start.body)).toBe(302);
  provider.nextIdentity = identity;
  const callback = await provider.authorize(start.headers.location);
  const done = await agent.get(callback.pathname + callback.search);
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe(expectedLocation);
  const sid = sidFromSetCookie(done.headers['set-cookie']);
  expect(sid).toBeTruthy();
  const account = await storage.getUserByKeycloakId(identity.sub);
  expect(account).toBeDefined();
  p.id = account!.id;
  createdUserIds.add(account!.id);
  return { agent, sid: sid! };
}

function sendLogoutToken(token?: string) {
  return request(app).post(BACKCHANNEL).type('form').send(token === undefined ? {} : { logout_token: token });
}

async function signedInAs(browser: Browser): Promise<number | null> {
  const res = await browser.agent.get(`${API}/auth/me`);
  expect(res.status).toBe(200);
  return res.body.user?.id ?? null;
}

// A route behind requireAuth: 401 for anybody without a session.
async function guardedStatus(browser: Browser): Promise<number> {
  return (await browser.agent.get(`${API}/auth/mfa/status`)).status;
}

async function expectSignedIn(browser: Browser, p: Person) {
  expect(await signedInAs(browser)).toBe(p.id);
  expect(await guardedStatus(browser)).toBe(200);
}

/** Refused at its next request: the row is gone, the cookie cleared, the request goes on as a visitor's. */
async function expectSignedOut(browser: Browser) {
  expect(await sessionRow(browser.sid)).toBeNull();
  const next = await browser.agent.get(`${API}/auth/me`);
  expect(next.status).toBe(200);
  expect(next.body.user).toBeNull();
  const cleared = ([] as string[]).concat(next.headers['set-cookie'] ?? []).find(c => c.startsWith('polly.sid='));
  expect(cleared).toMatch(/^polly\.sid=;.*Expires=Thu, 01 Jan 1970/);
  expect(await guardedStatus(browser)).toBe(401);
}

beforeAll(async () => {
  provider = await startStandInProvider();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ['KEYCLOAK_REALM', 'KEYCLOAK_AUTH_SERVER_URL', 'KEYCLOAK_URL', 'SSO_SINGLE_LOGOUT'] as const) delete process.env[key];
  process.env.KEYCLOAK_ISSUER_URL = provider.issuer;
  process.env.KEYCLOAK_CLIENT_ID = provider.clientId;
  process.env.KEYCLOAK_CLIENT_SECRET = provider.clientSecret;
  app = await createTestApp();
  expect(await authService.initializeKeycloak()).toBe(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  // Sign-in through the provider off again for the files that run after this one.
  await authService.initializeKeycloak();
  await provider.close();
  for (const id of createdUserIds) await storage.deleteUser(id).catch(() => {});
});

describe('The attack: a session that ended at the provider lives on in Polly', () => {
  it('a logout token for one sid ends exactly that session; the other browser of the account stays', async () => {
    const alex = person();
    const first = await signInThroughProvider(alex);
    const second = await signInThroughProvider(alex, anotherBrowserOf(alex));
    const other = person();
    const otherBrowser = await signInThroughProvider(other);
    const local = await createLoggedInUser(app);
    createdUserIds.add(local.id);

    const res = await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }));
    expect(res.status).toBe(200);

    await expectSignedOut(first);
    await expectSignedIn(second, alex);
    await expectSignedIn(otherBrowser, other);
    expect((await local.agent.get(`${API}/auth/me`)).body.user?.id).toBe(local.id);
  });

  it('a logout token with sub and no sid ends every session of that account that came from the provider', async () => {
    const alex = person();
    const first = await signInThroughProvider(alex);
    const second = await signInThroughProvider(alex, anotherBrowserOf(alex));
    const other = person();
    const otherBrowser = await signInThroughProvider(other);
    const local = await createLoggedInUser(app);
    createdUserIds.add(local.id);

    const res = await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub }));
    expect(res.status).toBe(200);

    await expectSignedOut(first);
    await expectSignedOut(second);
    await expectSignedIn(otherBrowser, other);
    expect((await local.agent.get(`${API}/auth/me`)).body.user?.id).toBe(local.id);
  });

  it('a logout token with only a sid ends that session', async () => {
    const alex = person();
    const first = await signInThroughProvider(alex);
    const second = await signInThroughProvider(alex, anotherBrowserOf(alex));

    expect((await sendLogoutToken(await provider.logoutToken({ sid: alex.identity.sid }))).status).toBe(200);

    await expectSignedOut(first);
    await expectSignedIn(second, alex);
  });

  it('sessions of the account without a provider sid end when a valid token names its sub, with or without sid', async () => {
    const alex = person({ sid: false });
    // The provider sent no sid at this sign-in.
    const withoutSid = await signInThroughProvider(alex);
    expect((await sessionRow(withoutSid.sid))!.userId).toBe(alex.id);
    // Signed in before this version: the session holds nothing of the provider.
    const beforeUpdate = await signInThroughProvider(alex, anotherBrowserOf(alex));
    await db.execute(sql`update "session" set sess = (sess::jsonb - 'providerLogin')::json where sid = ${beforeUpdate.sid}`);
    await expectSignedIn(beforeUpdate, alex);
    const withSid = anotherBrowserOf(alex);
    const current = await signInThroughProvider(alex, withSid);

    // The provider ends a session Polly does not hold; Polly cannot tell which
    // of the sessions without sid it was, so those end, the one with another sid stays.
    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: `sid-${randomUUID()}` }))).status).toBe(200);
    await expectSignedOut(withoutSid);
    await expectSignedOut(beforeUpdate);
    await expectSignedIn(current, alex);

    const again = await signInThroughProvider(alex, anotherBrowserOf(alex, { sid: false }));
    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub }))).status).toBe(200);
    await expectSignedOut(again);
    await expectSignedOut(current);
  });

  it('the half-finished login with a pending second factor ends too, and carries the provider session through to the finished login', async () => {
    const alex = person();
    const pending = await signInThroughProvider(alex);
    const secret = generateTotpSecret();
    await storage.updateUser(alex.id!, { totpSecret: secret, totpEnabled: true } as any);

    // Waiting for the second factor: the session holds the provider session as well.
    const waiting = await signInThroughProvider(alex, anotherBrowserOf(alex), '/anmelden?mfa=verify');
    expect((await sessionRow(waiting.sid))!.pendingMfaUserId).toBe(alex.id);
    const waitingSid = ((await sessionRow(waiting.sid))!.providerLogin as { sid: string }).sid;
    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: waitingSid }))).status).toBe(200);
    expect(await sessionRow(waiting.sid)).toBeNull();
    expect((await waiting.agent.post(`${API}/auth/mfa/validate`).send({ token: generateTotpForTest(secret) })).status).toBe(400);

    // Finished with the second factor: the provider session is still known.
    const finishing = await signInThroughProvider(alex, anotherBrowserOf(alex), '/anmelden?mfa=verify');
    const finishingSid = ((await sessionRow(finishing.sid))!.providerLogin as { sid: string }).sid;
    const validated = await finishing.agent.post(`${API}/auth/mfa/validate`).send({ token: generateTotpForTest(secret) });
    expect(validated.status, JSON.stringify(validated.body)).toBe(200);
    const signedIn: Browser = { agent: finishing.agent, sid: sidFromSetCookie(validated.headers['set-cookie'])! };
    await expectSignedIn(signedIn, alex);
    expect(((await sessionRow(signedIn.sid))!.providerLogin as { sid: string }).sid).toBe(finishingSid);

    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: finishingSid }))).status).toBe(200);
    await expectSignedOut(signedIn);
    // The session of the first sign-in ended anyway when the second factor was switched on.
    expect(await guardedStatus(pending)).toBe(401);
  });

  it('a request that is still running when the provider ends the session does not bring the session back', async () => {
    const alex = person();
    const browser = await signInThroughProvider(alex);

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    let held = false;
    const getSetting = storage.getSetting.bind(storage);
    vi.spyOn(storage, 'getSetting').mockImplementation(async (key: string) => {
      if (key === 'session_timeout_settings' && !held) {
        held = true;
        entered();
        await gate;
      }
      return getSetting(key);
    });

    // The browser's request is inside the session middleware; it marks the
    // activity and writes the session back when it ends.
    const running = browser.agent.get(`${API}/auth/me`).then((r) => r);
    try {
      await inside;
      expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }))).status).toBe(200);
      expect(await sessionRow(browser.sid)).toBeNull();
    } finally {
      release();
      await running;
    }
    expect(await sessionRow(browser.sid)).toBeNull();
    await expectSignedOut(browser);
  });
});

describe('Logout tokens that are refused: 400, nothing ended', () => {
  const alex = person();
  let browser: Browser;
  let idTokenOfTheLogin: string;

  beforeAll(async () => {
    browser = await signInThroughProvider(alex);
    idTokenOfTheLogin = provider.issuedIdTokens[provider.issuedIdTokens.length - 1];
  });

  const target = () => ({ sub: alex.identity.sub, sid: alex.identity.sid });
  const cases: Array<[string, () => Promise<string | undefined>]> = [
    ['a wrong signature', async () => {
      const [header, , signature] = (await provider.logoutToken(target())).split('.');
      const forged = Buffer.from(JSON.stringify({ ...target(), iss: provider.issuer, aud: provider.clientId, iat: Math.floor(Date.now() / 1000), events: { [BACKCHANNEL_LOGOUT_EVENT]: {} } })).toString('base64url');
      return `${header}.${forged}.${signature}`;
    }],
    ['a key the provider does not publish', () => provider.logoutToken(target(), { key: 'unpublished' })],
    ['a key the provider does not publish, under the kid of a published one', async () => {
      const [publishedHeader] = (await provider.logoutToken(target())).split('.');
      const [, payload, signature] = (await provider.logoutToken(target(), { key: 'unpublished' })).split('.');
      return `${publishedHeader}.${payload}.${signature}`;
    }],
    ['alg: none', async () => provider.unsignedLogoutToken(target())],
    ['a symmetric algorithm (HS256 with the client secret)', () => provider.symmetricLogoutToken(provider.clientSecret, target())],
    ['a wrong iss', () => provider.logoutToken({ ...target(), iss: 'https://idp.example.com/realms/other' })],
    ['a wrong aud', () => provider.logoutToken({ ...target(), aud: 'another-client' })],
    ['no events entry for back-channel logout', () => provider.logoutToken({ ...target(), events: undefined })],
    ['events without the back-channel logout entry', () => provider.logoutToken({ ...target(), events: { 'http://schemas.openid.net/event/other': {} } })],
    ['a nonce', () => provider.logoutToken({ ...target(), nonce: 'n-0S6_WzA2Mj' })],
    ['an iat that is too old', () => provider.logoutToken({ ...target(), iat: Math.floor(Date.now() / 1000) - 15 * 60 })],
    ['no iat', () => provider.logoutToken({ ...target(), iat: undefined })],
    ['neither sid nor sub', () => provider.logoutToken({ sid: undefined, sub: undefined })],
    ['no logout_token field', async () => undefined],
    ['something that is no token', async () => 'not-a-token'],
    ['the ID token of the sign-in sent as logout token', async () => idTokenOfTheLogin],
  ];

  const bodies: unknown[] = [];
  it.each(cases)('refuses %s', async (_name, make) => {
    const res = await sendLogoutToken(await make());
    expect(res.status).toBe(400);
    bodies.push(res.body);
    await expectSignedIn(browser, alex);
    expect(await sessionRow(browser.sid)).not.toBeNull();
  });

  it('every refusal answers the same, without saying why', () => {
    expect(bodies.length).toBe(cases.length);
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    expect(JSON.stringify(bodies[0])).not.toMatch(/signature|issuer|audience|nonce|iat|events|sid|sub/i);
  });

  it('a token four minutes old is still accepted, one six minutes old is not: clocks may drift', async () => {
    const kim = person();
    const kimsBrowser = await signInThroughProvider(kim);
    const kimsSession = { sub: kim.identity.sub, sid: kim.identity.sid };
    const now = Math.floor(Date.now() / 1000);
    expect((await sendLogoutToken(await provider.logoutToken({ ...kimsSession, iat: now - 6 * 60 }))).status).toBe(400);
    await expectSignedIn(kimsBrowser, kim);
    expect((await sendLogoutToken(await provider.logoutToken({ ...kimsSession, iat: now - 4 * 60 }))).status).toBe(200);
    await expectSignedOut(kimsBrowser);
  });

  it('a valid token for this session still ends it afterwards', async () => {
    expect((await sendLogoutToken(await provider.logoutToken(target()))).status).toBe(200);
    await expectSignedOut(browser);
  });
});

describe('What the provider learns from the answer', () => {
  it('a valid token answers 200, with the same body and no-store, whether a session matched or not', async () => {
    const alex = person();
    await signInThroughProvider(alex);
    const matched = await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }));
    const unmatched = await sendLogoutToken(await provider.logoutToken({ sub: `sub-${randomUUID()}`, sid: `sid-${randomUUID()}` }));
    expect(matched.status).toBe(200);
    expect(unmatched.status).toBe(200);
    expect(matched.text).toBe(unmatched.text);
    expect(matched.headers['content-type']).toBe(unmatched.headers['content-type']);
    for (const res of [matched, unmatched]) expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('is not blocked by what guards browser requests: no cookie, no Origin, a form from a server', async () => {
    const alex = person();
    const browser = await signInThroughProvider(alex);
    const token = await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid });
    const res = await request(app)
      .post(BACKCHANNEL)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(`logout_token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    await expectSignedOut(browser);
  });
});

describe('Sign-in stays independent of the back-channel logout', () => {
  it('the provider keys cannot be fetched: 503, nothing ended, and signing in through the provider still works', async () => {
    const alex = person();
    provider.keySetAvailable = false;
    try {
      // As after a restart: Polly holds no keys of the provider yet.
      expect(await authService.initializeKeycloak()).toBe(true);
      const browser = await signInThroughProvider(alex);
      const requestsBefore = provider.keySetRequests;
      const res = await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }));
      expect(res.status).toBe(503);
      expect(provider.keySetRequests).toBeGreaterThan(requestsBefore);
      await expectSignedIn(browser, alex);
      const second = await signInThroughProvider(alex, anotherBrowserOf(alex));
      await expectSignedIn(second, alex);
    } finally {
      provider.keySetAvailable = true;
    }
    // Once the keys are back, the call works.
    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub }))).status).toBe(200);
  });

  it('sign-in through the provider configured but its discovery failed: 503, nothing ended', async () => {
    const local = await createLoggedInUser(app);
    createdUserIds.add(local.id);
    vi.spyOn(authService, 'isKeycloakEnabled').mockReturnValue(false);
    const res = await sendLogoutToken(await provider.logoutToken({ sub: `sub-${randomUUID()}` }));
    expect(res.status).toBe(503);
    expect((await local.agent.get(`${API}/auth/me`)).body.user?.id).toBe(local.id);
  });

  it('sign-in through the provider not configured: the route answers as an unknown route does', async () => {
    const alex = person();
    const browser = await signInThroughProvider(alex);
    const token = await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid });
    const clientId = process.env.KEYCLOAK_CLIENT_ID;
    delete process.env.KEYCLOAK_CLIENT_ID;
    try {
      const res = await sendLogoutToken(token);
      const unknown = await request(app).post(`${API}/idm/no-such-route`).type('form').send({ logout_token: token });
      expect(unknown.status).toBe(404);
      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toBe(unknown.headers['content-type']);
    } finally {
      process.env.KEYCLOAK_CLIENT_ID = clientId;
    }
    await expectSignedIn(browser, alex);
  });

  it('a provider whose discovery names no end_session_endpoint signs in and out as before', async () => {
    const alex = person();
    provider.offersEndSession = false;
    try {
      expect(await authService.initializeKeycloak()).toBe(true);
      const browser = await signInThroughProvider(alex);
      await expectSignedIn(browser, alex);
      const res = await browser.agent.post(`${API}/auth/logout`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
      expect(await sessionRow(browser.sid)).toBeNull();
      expect(await signedInAs(browser)).toBeNull();
    } finally {
      provider.offersEndSession = true;
      expect(await authService.initializeKeycloak()).toBe(true);
    }
  });
});

describe('Signing out of a provider session', () => {
  it('returns the end_session_endpoint of the discovery document with id_token_hint, client_id and post_logout_redirect_uri', async () => {
    const alex = person();
    const browser = await signInThroughProvider(alex);
    const idToken = provider.issuedIdTokens[provider.issuedIdTokens.length - 1];

    const res = await browser.agent.post(`${API}/auth/logout`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['keycloakLogoutUrl', 'success']);
    const url = new URL(res.body.keycloakLogoutUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${provider.issuer}/logout`);
    expect(url.searchParams.get('id_token_hint')).toBe(idToken);
    expect(url.searchParams.get('client_id')).toBe(provider.clientId);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(getBaseUrl());
    expect(await sessionRow(browser.sid)).toBeNull();
    expect(await signedInAs(browser)).toBeNull();
  });

  it('a local session gets no provider address', async () => {
    const local = await createLoggedInUser(app);
    createdUserIds.add(local.id);
    const res = await local.agent.post(`${API}/auth/logout`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });

  it('SSO_SINGLE_LOGOUT=false switches the provider address off', async () => {
    const alex = person();
    const browser = await signInThroughProvider(alex);
    process.env.SSO_SINGLE_LOGOUT = 'false';
    try {
      const res = await browser.agent.post(`${API}/auth/logout`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
    } finally {
      delete process.env.SSO_SINGLE_LOGOUT;
    }
    expect(await signedInAs(browser)).toBeNull();
  });

  it('the ID token appears in no log line and in no answer except inside that address', async () => {
    const lines: string[] = [];
    const text = (a: unknown): string => {
      if (a instanceof Error) return `${a.message} ${a.stack}`;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(text).join(' '));
      });
    }
    const alex = person();
    const browser = await signInThroughProvider(alex);
    const idToken = provider.issuedIdTokens[provider.issuedIdTokens.length - 1];
    const answers: string[] = [];
    answers.push(JSON.stringify((await browser.agent.get(`${API}/auth/me`)).body));
    const admin = await loginAdminAgent(app);
    answers.push(JSON.stringify((await admin.get(`${API}/oidc-config`)).body));
    answers.push(JSON.stringify((await admin.get(`${API}/admin/settings`)).body));
    const logout = await browser.agent.post(`${API}/auth/logout`);
    answers.push(JSON.stringify({ ...logout.body, keycloakLogoutUrl: undefined }));
    expect(new URL(logout.body.keycloakLogoutUrl).searchParams.get('id_token_hint')).toBe(idToken);

    const second = await signInThroughProvider(alex, anotherBrowserOf(alex));
    const logoutToken = await provider.logoutToken({ sub: alex.identity.sub });
    expect((await sendLogoutToken(logoutToken)).status).toBe(200);
    await expectSignedOut(second);
    expect((await sendLogoutToken(provider.unsignedLogoutToken({ sub: alex.identity.sub }))).status).toBe(400);

    const [, idTokenPayload, idTokenSignature] = idToken.split('.');
    for (const entry of [...lines, ...answers]) {
      expect(entry).not.toContain(idTokenPayload);
      expect(entry).not.toContain(idTokenSignature);
      expect(entry).not.toContain(logoutToken.split('.')[2]);
    }
    const backchannelLines = lines.filter(l => /back-channel/i.test(l));
    expect(backchannelLines.length).toBeGreaterThanOrEqual(2);
    for (const line of backchannelLines) {
      expect(line).not.toContain(alex.identity.sub);
      expect(line).not.toContain(alex.identity.email);
      expect(line).not.toContain(alex.identity.sid!);
    }
  });
});

describe('The state of the sign-in', () => {
  it('comes from the crypto generator: 32 random bytes, base64url', async () => {
    const states = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const start = await request.agent(app).get(`${API}/auth/keycloak`);
      expect(start.status).toBe(302);
      const state = new URL(start.headers.location).searchParams.get('state')!;
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      states.add(state);
    }
    expect(states.size).toBe(5);
  });

  it('Math.random is not used in server/services/authService.ts', () => {
    const source = readFileSync(resolve(__dirname, '../../services/authService.ts'), 'utf8');
    expect(source).not.toMatch(/Math\s*\.\s*random/);
  });
});

describe('Status for the administrator', () => {
  it('shows the address to enter at the provider, and time and outcome of the last calls, without anything of a person', async () => {
    await db.execute(sql`delete from system_settings where key = ${STATUS_KEY}`);
    const admin = await loginAdminAgent(app);

    const before = await admin.get(`${API}/oidc-config`);
    expect(before.status).toBe(200);
    expect(before.body.backchannelLogoutUrl).toBe(`${getBaseUrl()}/api/v1/idm/backchannel-logout`);
    expect(before.body.backchannelLogout).toEqual({ lastAccepted: null, lastRefused: null });

    const alex = person();
    await signInThroughProvider(alex);
    const startedAt = Date.now() - 1000;
    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }))).status).toBe(200);
    const ended = (await admin.get(`${API}/oidc-config`)).body.backchannelLogout;
    expect(ended.lastAccepted.outcome).toBe('session_ended');
    expect(Date.parse(ended.lastAccepted.at)).toBeGreaterThanOrEqual(startedAt);
    expect(ended.lastRefused).toBeNull();

    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, sid: alex.identity.sid }))).status).toBe(200);
    expect((await admin.get(`${API}/oidc-config`)).body.backchannelLogout.lastAccepted.outcome).toBe('no_session');

    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub }, { key: 'unpublished' }))).status).toBe(400);
    const refused = (await admin.get(`${API}/oidc-config`)).body.backchannelLogout;
    expect(refused.lastRefused.reason).toBe('signature');
    expect(Date.parse(refused.lastRefused.at)).toBeGreaterThanOrEqual(startedAt);
    expect(refused.lastAccepted.outcome).toBe('no_session');

    expect((await sendLogoutToken(await provider.logoutToken({ sub: alex.identity.sub, aud: 'another-client' }))).status).toBe(400);
    expect((await admin.get(`${API}/oidc-config`)).body.backchannelLogout.lastRefused.reason).toBe('audience');

    const stored = JSON.stringify((await storage.getSetting(STATUS_KEY))!.value);
    const answer = JSON.stringify((await admin.get(`${API}/oidc-config`)).body);
    for (const text of [stored, answer]) {
      expect(text).not.toContain(alex.identity.sub);
      expect(text).not.toContain(alex.identity.sid!);
      expect(text).not.toContain(alex.identity.email);
      expect(text).not.toMatch(/userId|"sub"|"sid"/);
    }
  });

  it('only administrators read it', async () => {
    const local = await createLoggedInUser(app);
    createdUserIds.add(local.id);
    expect((await local.agent.get(`${API}/oidc-config`)).status).toBe(403);
    expect((await request(app).get(`${API}/oidc-config`)).status).toBe(401);
  });
});

describe('Calls per address', () => {
  it('a burst as the provider sends when an administrator signs everybody out stays below the limit; above it the address waits', async () => {
    const { BACKCHANNEL_RATE_LIMIT, backchannelRateLimiter } = await import('../../routes/idm');
    backchannelRateLimiter.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const burst = 300;
    expect(BACKCHANNEL_RATE_LIMIT.maxRequests).toBeGreaterThanOrEqual(burst * 2);

    const tokens = await Promise.all(Array.from({ length: burst }, () => provider.logoutToken({ sub: `sub-${randomUUID()}`, sid: `sid-${randomUUID()}` })));
    for (let i = 0; i < burst; i += 25) {
      const answers = await Promise.all(tokens.slice(i, i + 25).map(t => sendLogoutToken(t)));
      for (const res of answers) expect(res.status).toBe(200);
    }
    // Up to the limit, calls are answered (here: refused for the missing token, cheaply).
    for (let sent = burst; sent < BACKCHANNEL_RATE_LIMIT.maxRequests; sent += 50) {
      const answers = await Promise.all(Array.from({ length: Math.min(50, BACKCHANNEL_RATE_LIMIT.maxRequests - sent) }, () => sendLogoutToken()));
      for (const res of answers) expect(res.status).toBe(400);
    }
    const limited = await sendLogoutToken(tokens[0]);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    backchannelRateLimiter.clear();
    expect((await sendLogoutToken(tokens[0])).status).toBe(200);
  });
});
