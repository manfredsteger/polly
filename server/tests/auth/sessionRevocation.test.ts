import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import { sql } from 'drizzle-orm';
import type { Express } from 'express';
import { createTestApp } from '../testApp';
import { storage } from '../../storage';
import { db } from '../../db';
import { authService } from '../../services/authService';
import { emailService } from '../../services/emailService';
import { generateTotpForTest, generateTotpSecret } from '../../lib/totpService';
import { loginAdminAgent, type TestAgent } from '../fixtures/users';

export const testMeta = {
  category: 'auth' as const,
  name: 'Sitzungen enden mit dem Wechsel der Zugangsdaten',
  description: 'Passwort- und MFA-Wechsel (selbst, per Link, durch Admin) beenden die anderen Sitzungen des Kontos; zwei echte Sitzungen im PostgreSQL-Store',
  severity: 'critical' as const,
};

// Two independent browsers of the same account against the real session store
// (PostgreSQL through connect-pg-simple, the set-up of server/index.ts): "the
// owner's browser" acts, "the other one" is the one a thief would hold.

const PASSWORD = 'TestPassword123!';
const NEW_PASSWORD = 'NewPassword456!';

let app: Express;
const createdUserIds: number[] = [];

interface Account { id: number; username: string; email: string }
interface Browser { agent: TestAgent; sid: string }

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

async function createAccount(overrides: Record<string, unknown> = {}): Promise<Account> {
  const suffix = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  const username = `sess_${suffix}`;
  const email = `sess-${suffix}@example.com`;
  const user = await storage.createUser({
    username,
    email,
    name: 'Alex Example',
    passwordHash: await bcrypt.hash(PASSWORD, 4),
    role: 'user',
    provider: 'local',
    isTestData: true,
    ...overrides,
  } as any);
  await storage.updateUser(user.id, { emailVerified: true } as any);
  createdUserIds.push(user.id);
  return { id: user.id, username, email };
}

async function signIn(account: Account, password = PASSWORD): Promise<Browser> {
  const agent = request.agent(app);
  const res = await agent.post('/api/v1/auth/login').send({ usernameOrEmail: account.username, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.user?.id).toBe(account.id);
  const sid = sidFromSetCookie(res.headers['set-cookie']);
  expect(sid).toBeTruthy();
  return { agent, sid: sid! };
}

async function signInWithMfa(account: Account, secret: string): Promise<Browser> {
  const agent = request.agent(app);
  const first = await agent.post('/api/v1/auth/login').send({ usernameOrEmail: account.username, password: PASSWORD });
  expect(first.body.requiresMfa).toBe(true);
  const second = await agent.post('/api/v1/auth/mfa/validate').send({ token: generateTotpForTest(secret) });
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  // The anti-replay guard refuses the same code twice; the next browser of
  // this test signs in within the same 30 seconds.
  await storage.updateUser(account.id, { lastUsedTotpToken: null } as any);
  return { agent, sid: sidFromSetCookie(second.headers['set-cookie'])! };
}

async function enableMfa(account: Account): Promise<string> {
  const secret = generateTotpSecret();
  await storage.updateUser(account.id, { totpSecret: secret, totpEnabled: true } as any);
  return secret;
}

async function signedInAs(browser: Browser): Promise<number | null> {
  const res = await browser.agent.get('/api/v1/auth/me');
  expect(res.status).toBe(200);
  return res.body.user?.id ?? null;
}

// A route behind requireAuth: 401 for anybody without a session.
async function guardedStatus(browser: Browser): Promise<number> {
  return (await browser.agent.get('/api/v1/auth/mfa/status')).status;
}

async function expectSignedIn(browser: Browser, account: Account) {
  expect(await signedInAs(browser)).toBe(account.id);
  expect(await guardedStatus(browser)).toBe(200);
}

async function expectSignedOut(browser: Browser) {
  expect(await guardedStatus(browser)).toBe(401);
  expect(await signedInAs(browser)).toBeNull();
  expect(await sessionRow(browser.sid)).toBeNull();
}

describe('Sessions end when the credentials of the account change', () => {
  let resetLinks: string[];

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(() => {
    resetLinks = [];
    vi.spyOn(emailService, 'sendPasswordChangedEmail').mockResolvedValue(undefined as any);
    vi.spyOn(emailService, 'sendPasswordResetEmail').mockImplementation(async (_email: string, link: string) => {
      resetLinks.push(link);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const id of createdUserIds) await storage.deleteUser(id).catch(() => {});
  });

  async function requestResetToken(account: Account): Promise<string> {
    const res = await request(app).post('/api/v1/auth/request-password-reset').send({ email: account.email });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(resetLinks.length).toBeGreaterThan(0));
    return resetLinks.pop()!.split('/').pop()!;
  }

  it('keeps sessions in the PostgreSQL store, with no password hash or second-factor secret in them', async () => {
    const account = await createAccount();
    const secret = await enableMfa(account);
    const browser = await signInWithMfa(account, secret);

    const row = await sessionRow(browser.sid);
    expect(row).not.toBeNull();
    expect(row!.userId).toBe(account.id);
    const user = await storage.getUser(account.id);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(user!.passwordHash!);
    expect(stored).not.toContain(secret);
  });

  describe('password', () => {
    it('change-password keeps the acting session and signs the other one out', async () => {
      const account = await createAccount();
      const owner = await signIn(account);
      const other = await signIn(account);

      const res = await owner.agent.post('/api/v1/auth/change-password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedIn(owner, account);
      await expectSignedOut(other);
    });

    it('reset-password with the mailed link signs every session out, also one opened after the mail', async () => {
      const account = await createAccount();
      const before = await signIn(account);
      const token = await requestResetToken(account);
      const after = await signIn(account);

      const res = await request(app).post('/api/v1/auth/reset-password').send({ token, newPassword: NEW_PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedOut(before);
      await expectSignedOut(after);
      await signIn(account, NEW_PASSWORD);
    });

    it('admin set-password signs every session of the user out and keeps the admin signed in', async () => {
      const account = await createAccount();
      const first = await signIn(account);
      const second = await signIn(account);
      const admin = await loginAdminAgent(app);
      const adminId = (await admin.get('/api/v1/auth/me')).body.user.id;

      const res = await admin.post(`/api/v1/admin/users/${account.id}/set-password`).send({ password: NEW_PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedOut(first);
      await expectSignedOut(second);
      expect((await admin.get('/api/v1/auth/me')).body.user.id).toBe(adminId);
      expect((await admin.get('/api/v1/admin/users')).status).toBe(200);
    });

    it('an administrator who sets their own password through the admin route stays signed in; their other session ends', async () => {
      const account = await createAccount({ role: 'admin' });
      const acting = await signIn(account);
      const other = await signIn(account);

      const res = await acting.agent.post(`/api/v1/admin/users/${account.id}/set-password`).send({ password: NEW_PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedIn(acting, account);
      expect((await acting.agent.get('/api/v1/admin/users')).status).toBe(200);
      await expectSignedOut(other);
    });

    it('a change of one account signs nobody of another account out', async () => {
      const changing = await createAccount();
      const bystander = await createAccount();
      const actor = await signIn(changing);
      const bystanderBrowser = await signIn(bystander);

      const res = await actor.agent.post('/api/v1/auth/change-password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedIn(bystanderBrowser, bystander);
      await expectSignedIn(actor, changing);
    });
  });

  describe('second factor', () => {
    it('mfa/setup-confirm keeps the acting session and signs the other one out', async () => {
      const account = await createAccount();
      const owner = await signIn(account);
      const other = await signIn(account);

      const init = await owner.agent.post('/api/v1/auth/mfa/setup-init');
      expect(init.status).toBe(200);
      const confirm = await owner.agent.post('/api/v1/auth/mfa/setup-confirm')
        .send({ token: generateTotpForTest(init.body.secret) });
      expect(confirm.status).toBe(200);

      await expectSignedIn(owner, account);
      await expectSignedOut(other);
    });

    it('mfa/disable keeps the acting session and signs the other one out', async () => {
      const account = await createAccount();
      const secret = await enableMfa(account);
      const owner = await signInWithMfa(account, secret);
      const other = await signInWithMfa(account, secret);

      const res = await owner.agent.post('/api/v1/auth/mfa/disable').send({ password: PASSWORD });
      expect(res.status).toBe(200);

      await expectSignedIn(owner, account);
      await expectSignedOut(other);
    });

    it('admin reset-mfa signs every session of the user out', async () => {
      const account = await createAccount();
      const secret = await enableMfa(account);
      const first = await signInWithMfa(account, secret);
      const second = await signInWithMfa(account, secret);
      const admin = await loginAdminAgent(app);

      const res = await admin.post(`/api/v1/admin/users/${account.id}/reset-mfa`);
      expect(res.status).toBe(200);

      await expectSignedOut(first);
      await expectSignedOut(second);
      expect((await admin.get('/api/v1/admin/users')).status).toBe(200);
    });
  });

  describe('second factor, reset by an administrator for their own account', () => {
    it('keeps the acting session and signs the other one out', async () => {
      const account = await createAccount({ role: 'admin' });
      const secret = await enableMfa(account);
      const acting = await signInWithMfa(account, secret);
      const other = await signInWithMfa(account, secret);

      const res = await acting.agent.post(`/api/v1/admin/users/${account.id}/reset-mfa`).send({});
      expect(res.status).toBe(200);

      await expectSignedIn(acting, account);
      await expectSignedOut(other);
    });
  });

  describe('half-finished login', () => {
    it('a pending second-factor step cannot be completed after the password changed', async () => {
      const account = await createAccount();
      const secret = await enableMfa(account);
      const agent = request.agent(app);
      const first = await agent.post('/api/v1/auth/login').send({ usernameOrEmail: account.username, password: PASSWORD });
      expect(first.body.requiresMfa).toBe(true);

      const admin = await loginAdminAgent(app);
      expect((await admin.post(`/api/v1/admin/users/${account.id}/set-password`).send({ password: NEW_PASSWORD })).status).toBe(200);

      const second = await agent.post('/api/v1/auth/mfa/validate').send({ token: generateTotpForTest(secret) });
      expect(second.status).toBe(400);
      expect((await agent.get('/api/v1/auth/me')).body.user).toBeNull();
    });

    it('a forced second-factor set-up cannot be completed after the password changed', async () => {
      const account = await createAccount({ mfaRequired: true });
      const agent = request.agent(app);
      const first = await agent.post('/api/v1/auth/login').send({ usernameOrEmail: account.username, password: PASSWORD });
      expect(first.body.requiresMfaSetup).toBe(true);
      const init = await agent.post('/api/v1/auth/mfa/setup-init');
      expect(init.status).toBe(200);

      await storage.updateUser(account.id, { passwordHash: await bcrypt.hash(NEW_PASSWORD, 4) } as any);

      const confirm = await agent.post('/api/v1/auth/mfa/setup-confirm')
        .send({ token: generateTotpForTest(init.body.secret) });
      expect(confirm.status).toBe(401);
      expect((await agent.get('/api/v1/auth/me')).body.user).toBeNull();
      expect((await storage.getUser(account.id))!.totpEnabled).toBe(false);
    });
  });

  describe('password-reset links', () => {
    it('a link requested before the password was changed another way no longer works', async () => {
      const account = await createAccount();
      const token = await requestResetToken(account);
      const owner = await signIn(account);
      expect((await owner.agent.post('/api/v1/auth/change-password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);

      const res = await request(app).post('/api/v1/auth/reset-password').send({ token, newPassword: 'Third789!Password' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Ungültiger oder abgelaufener Link');
      await signIn(account, NEW_PASSWORD);
    });

    it('a second mailed link no longer works once the first one set a new password', async () => {
      const account = await createAccount();
      const firstToken = await requestResetToken(account);
      const secondToken = await requestResetToken(account);

      expect((await request(app).post('/api/v1/auth/reset-password')
        .send({ token: firstToken, newPassword: NEW_PASSWORD })).status).toBe(200);
      const res = await request(app).post('/api/v1/auth/reset-password')
        .send({ token: secondToken, newPassword: 'Third789!Password' });
      expect(res.status).toBe(400);
      await signIn(account, NEW_PASSWORD);
    });
  });

  describe('links that confirm a new e-mail address', () => {
    // Whoever knew the old password could have asked for a new address and kept
    // the link: confirmed after the password changed, it would hand the account
    // over (new address, then "forgot password").
    it('a link requested before the password changed no longer works', async () => {
      const account = await createAccount();
      const owner = await signIn(account);
      const links: string[] = [];
      vi.spyOn(emailService, 'sendEmailChangeConfirmation').mockImplementation(async (details: { confirmLink: string }) => {
        links.push(details.confirmLink);
      });
      const newEmail = `sess-new-${nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x')}@example.com`;
      const asked = await owner.agent.post('/api/v1/auth/request-email-change').send({ newEmail, password: PASSWORD });
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      const token = links[0].split('/').pop()!;

      expect((await owner.agent.post('/api/v1/auth/change-password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);

      const res = await request(app).post('/api/v1/auth/confirm-email-change').send({ token });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Ungültiger oder abgelaufener Link');
      expect((await storage.getUser(account.id))!.email).toBe(account.email);
    });

    it('a link still works while the password stays the same', async () => {
      const account = await createAccount();
      const owner = await signIn(account);
      const links: string[] = [];
      vi.spyOn(emailService, 'sendEmailChangeConfirmation').mockImplementation(async (details: { confirmLink: string }) => {
        links.push(details.confirmLink);
      });
      const newEmail = `sess-new-${nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x')}@example.com`;
      expect((await owner.agent.post('/api/v1/auth/request-email-change').send({ newEmail, password: PASSWORD })).status).toBe(200);

      const res = await request(app).post('/api/v1/auth/confirm-email-change').send({ token: links[0].split('/').pop()! });
      expect(res.status).toBe(200);
      expect((await storage.getUser(account.id))!.email).toBe(newEmail);
      // The address is no credential: the session stays.
      expect(await guardedStatus(owner)).toBe(200);
    });
  });

  describe('sessions the store hands out', () => {
    it('a session without a stamp (opened before this check existed) is not accepted', async () => {
      const account = await createAccount();
      const browser = await signIn(account);
      await db.execute(sql`update "session" set sess = (sess::jsonb - 'credentialStamp')::json where sid = ${browser.sid}`);

      await expectSignedOut(browser);
    });

    it('a session whose stamp was altered is not accepted', async () => {
      const account = await createAccount();
      const browser = await signIn(account);
      await db.execute(sql`update "session" set sess = jsonb_set(sess::jsonb, '{credentialStamp}', '"0000"')::json where sid = ${browser.sid}`);

      await expectSignedOut(browser);
    });

    it('a session of a deleted account is not accepted', async () => {
      const account = await createAccount();
      const browser = await signIn(account);
      await storage.deleteUser(account.id);

      await expectSignedOut(browser);
    });

    it('an account of the identity provider (no password hash) keeps its session', async () => {
      const suffix = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x');
      const user = await storage.createUser({
        username: `sso_${suffix}`,
        email: `sso-${suffix}@example.com`,
        name: 'Alex Example',
        passwordHash: null,
        keycloakId: `kc-${suffix}`,
        role: 'user',
        provider: 'keycloak',
        isTestData: true,
      } as any);
      createdUserIds.push(user.id);
      const account = { id: user.id, username: user.username, email: user.email };

      vi.spyOn(authService, 'isKeycloakEnabled').mockReturnValue(true);
      vi.spyOn(authService, 'initiateKeycloakLogin').mockResolvedValue({
        authUrl: 'https://sso.example.com/auth', codeVerifier: 'verifier', state: 'st',
      });
      vi.spyOn(authService, 'handleKeycloakCallback').mockResolvedValue(user);
      const agent = request.agent(app);
      await agent.get('/api/v1/auth/keycloak');
      const callback = await agent.get('/api/v1/auth/keycloak/callback?code=c&state=st');
      expect(callback.status).toBe(302);
      expect(callback.headers.location).toBe('/');
      const browser = { agent, sid: sidFromSetCookie(callback.headers['set-cookie'])! };

      await expectSignedIn(browser, account);
      await expectSignedIn(browser, account);
      expect((await sessionRow(browser.sid))!.userId).toBe(account.id);
    });

    it('a browser whose first request with a refused cookie is the login itself is signed in by it', async () => {
      const account = await createAccount();
      const browser = await signIn(account);
      await storage.updateUser(account.id, { passwordHash: await bcrypt.hash(NEW_PASSWORD, 4) } as any);

      const res = await browser.agent.post('/api/v1/auth/login').send({ usernameOrEmail: account.username, password: NEW_PASSWORD });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // The answer clears the refused cookie and sets the new one; the new one comes last and wins.
      const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []).filter(c => c.startsWith('polly.sid='));
      expect(cookies.length).toBeGreaterThan(0);
      expect(cookies[cookies.length - 1]).toMatch(/^polly\.sid=s%3A/);
      expect(await guardedStatus(browser)).toBe(200);
      expect(await signedInAs(browser)).toBe(account.id);
      expect(await sessionRow(browser.sid)).toBeNull();
    });

    it('a refused session is removed from the store, its cookie is cleared and the request goes on as a visitor', async () => {
      const account = await createAccount();
      const browser = await signIn(account);
      await storage.updateUser(account.id, { passwordHash: await bcrypt.hash(NEW_PASSWORD, 4) } as any);

      // A public route answers the refused request as for anybody.
      const publicRes = await browser.agent.get('/api/v1/auth/methods');
      expect(publicRes.status).toBe(200);
      expect(publicRes.body.local).toBe(true);
      const setCookie = ([] as string[]).concat(publicRes.headers['set-cookie'] ?? []);
      const cleared = setCookie.find(c => c.startsWith('polly.sid='));
      expect(cleared).toBeDefined();
      expect(cleared).toMatch(/^polly\.sid=;/);
      expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
      expect(await sessionRow(browser.sid)).toBeNull();

      // A guarded route answers as it does without any cookie.
      const second = await signIn(account, NEW_PASSWORD);
      await storage.updateUser(account.id, { passwordHash: await bcrypt.hash(PASSWORD, 4) } as any);
      const refused = await second.agent.get('/api/v1/auth/mfa/status');
      const anonymous = await request(app).get('/api/v1/auth/mfa/status');
      expect(refused.status).toBe(401);
      expect(refused.body).toEqual(anonymous.body);
      expect(await sessionRow(second.sid)).toBeNull();

      // The browser signs in again as usual.
      await signIn(account, PASSWORD);
    });
  });
});
