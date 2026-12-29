import type { Express, NextFunction, Request, Response } from "express";
import session, { type SessionData } from "express-session";
import createMemoryStore from "memorystore";
import connectPgSimple from "connect-pg-simple";
import pg from "pg";
import { createHash, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { users, type User } from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";

/**
 * The session set-up of Polly: cookie, store and the middlewares that read a
 * signed-in session before any route does. server/index.ts and the test app
 * (server/tests/testApp.ts) both mount it through installSessions(), so the
 * tests run the same set-up as production.
 *
 * A session is bound to the credentials it was opened with: at sign-in it
 * gets a stamp (credentialFingerprint) of the account's password hash and
 * second factor. The store hands a session out only while the account still
 * exists and its stamp still matches; when the password or the second factor
 * changes - by the user, by a mailed reset link, by an administrator, by any
 * future route - every session opened before ends at its next request.
 * signInSession() is the only place that signs a session in.
 *
 * A session signed in through the identity provider also keeps the provider
 * session it came from (providerLogin: sub, sid, ID token). When that session
 * ends at the provider, the provider calls Polly (back-channel logout,
 * server/routes/idm.ts) and endProviderSessions() removes the matching rows.
 */

declare module "express-session" {
  interface SessionData {
    /** credentialFingerprint() of the account when this session was signed in. */
    credentialStamp?: string;
    /** The same for a login that still waits for its second factor. */
    pendingMfaStamp?: string;
    /** The provider session a sign-in through the identity provider came from. */
    providerLogin?: ProviderLogin;
  }
}

/**
 * What a session keeps of the identity provider: the account there (`sub`),
 * the provider session (`sid`, when the ID token names one) and the ID token
 * itself, sent back as id_token_hint when the person signs out. Nothing of it
 * is a precondition of a sign-in.
 */
export interface ProviderLogin {
  sub: string;
  sid?: string;
  idToken: string;
}

// req.sessionAccount (declared with the other request fields in
// server/routes/common.ts): the account of the signed-in session, loaded once
// by the session store.

export const SESSION_COOKIE_NAME = "polly.sid";
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

const MemoryStore = createMemoryStore(session);
const PgSession = connectPgSimple(session);

// Use PostgreSQL session store for production persistence
// Falls back to MemoryStore only if DATABASE_URL is not configured
export function createSessionStore(): session.Store {
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
    });
    console.log('Session store: PostgreSQL (persistent)');
    return new PgSession({
      pool,
      tableName: 'session',
      createTableIfMissing: true,
      pruneSessionInterval: 60 * 15, // Prune every 15 minutes
    });
  }
  console.log('Session store: MemoryStore (non-persistent - sessions lost on restart)');
  return new MemoryStore({
    checkPeriod: 86400000,
  });
}

type Credentials = Pick<User, 'id' | 'passwordHash' | 'totpEnabled' | 'totpSecret'>;

/**
 * Fingerprint of the credentials of an account: password hash and second
 * factor (enabled, and its secret). It changes whenever one of them changes.
 * Only this hash goes into the session, never the password hash or the secret.
 */
export function credentialFingerprint(account: Credentials): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'polly-session-v1',
      account.id,
      account.passwordHash ?? '',
      account.totpEnabled ? 1 : 0,
      account.totpSecret ?? '',
    ]))
    .digest('base64url');
}

function sameStamp(stamp: unknown, account: Credentials): boolean {
  if (typeof stamp !== 'string') return false;
  const expected = Buffer.from(credentialFingerprint(account));
  const actual = Buffer.from(stamp);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function loadAccount(id: number): Promise<User | undefined> {
  // Its own query, not storage.getUser: what a route does with the account
  // stays apart from the check of the session.
  const [account] = await db.select().from(users).where(eq(users.id, id));
  return account;
}

// Accounts the store loaded for a session, handed to createSession() of the
// same request; keyed by the session data object the store returned.
const accountOfSession = new WeakMap<SessionData, User>();
// Requests whose session came out of the store (not a fresh one).
const loadedFromStore = new WeakSet<Request>();

/**
 * Wraps the real store (PostgreSQL or memory). A signed-in session (or one
 * waiting for its second factor) is handed out only when its account exists
 * and the stamp matches; otherwise its row is deleted and express-session
 * goes on as for a request without a session.
 */
class CredentialCheckedStore extends session.Store {
  constructor(private readonly inner: session.Store) {
    super();
    if (typeof inner.touch === 'function') {
      this.touch = (sid, data, callback) => {
        if (endedByProvider(sid)) return callback?.();
        inner.touch!(sid, data, callback);
      };
    }
  }

  get(sid: string, callback: (err: unknown, data?: SessionData | null) => void): void {
    this.inner.get(sid, (err, data) => {
      if (err || !data) return callback(err, data ?? null);
      // The callback runs outside the promise, as it would from the inner
      // store: what express-session does next must not end up as a rejection.
      this.accept(data).then((accepted) => process.nextTick(() => {
        if (accepted) return callback(null, data);
        this.inner.destroy(sid, (destroyErr) => callback(destroyErr ?? null, null));
      }), (lookupErr) => process.nextTick(() => callback(lookupErr)));
    });
  }

  private async accept(data: SessionData): Promise<boolean> {
    const signedIn = data.userId != null;
    const accountId = signedIn ? data.userId : data.pendingMfaUserId;
    if (accountId == null) return true; // a visitor's session
    const account = await loadAccount(accountId);
    if (!account || !sameStamp(signedIn ? data.credentialStamp : data.pendingMfaStamp, account)) {
      return false;
    }
    if (signedIn) accountOfSession.set(data, account);
    return true;
  }

  createSession(req: Request, data: SessionData) {
    const created = super.createSession(req, data);
    loadedFromStore.add(req);
    const account = accountOfSession.get(data);
    if (account) {
      req.sessionAccount = account;
      accountOfSession.delete(data);
    }
    return created;
  }

  set(sid: string, data: SessionData, callback?: (err?: unknown) => void): void {
    // A request of a session the provider ended may still be running; when it
    // ends, express-session writes the session back. That must not revive it.
    if (endedByProvider(sid)) return callback?.();
    this.inner.set(sid, data, callback);
  }

  destroy(sid: string, callback?: (err?: unknown) => void): void {
    this.inner.destroy(sid, callback);
  }
}

function regenerate(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

function save(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
}

// The provider session of the login this request finishes: a login through
// the provider that waited for its second factor carries it on.
function providerLoginOfPendingStep(req: Request, account: User): ProviderLogin | undefined {
  if (req.session?.userId != null || req.session?.pendingMfaUserId !== account.id) return undefined;
  return req.session.providerLogin;
}

/**
 * The only place that signs a session in: a new session id, the account and
 * the stamp of its current credentials. Pass the account as it is stored now.
 * providerLogin: the provider session of a sign-in through the identity provider.
 */
export async function signInSession(
  req: Request,
  account: User,
  options: { markActivity?: boolean; providerLogin?: ProviderLogin } = {},
): Promise<void> {
  const providerLogin = options.providerLogin ?? providerLoginOfPendingStep(req, account);
  await regenerate(req);
  req.session.userId = account.id;
  req.session.credentialStamp = credentialFingerprint(account);
  if (providerLogin) req.session.providerLogin = providerLogin;
  if (options.markActivity) req.session.lastActivity = Date.now();
  await save(req);
}

/** Password (or identity provider) accepted, the second factor is still to come. */
export async function beginSecondFactorStep(
  req: Request,
  account: User,
  options: { providerLogin?: ProviderLogin } = {},
): Promise<void> {
  await regenerate(req);
  req.session.pendingMfaUserId = account.id;
  req.session.pendingMfaStamp = credentialFingerprint(account);
  if (options.providerLogin) req.session.providerLogin = options.providerLogin;
  await save(req);
}

// Session ids the identity provider ended, for as long as a request of them
// may still be running. In memory: one Polly process holds its own requests.
const ENDED_SESSION_MEMORY_MS = 10 * 60 * 1000;
const endedSessions = new Map<string, number>();

function endedByProvider(sid: string): boolean {
  const until = endedSessions.get(sid);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  endedSessions.delete(sid);
  return false;
}

function rememberEnded(sids: Iterable<string>): void {
  const now = Date.now();
  for (const [sid, until] of endedSessions) if (until <= now) endedSessions.delete(sid);
  for (const sid of sids) endedSessions.set(sid, now + ENDED_SESSION_MEMORY_MS);
}

/**
 * Ends the sessions of a provider session that ended at the identity provider
 * (OpenID Connect Back-Channel Logout): every session with that `sid`; without
 * `sid` every session of the account `sub`. Sessions of the account that hold
 * no provider `sid` (opened before Polly kept it, or the provider sent none)
 * could be the one that ended and end as well; with a `sid`, sessions of the
 * account with another `sid` stay. Covers half-finished logins waiting for
 * their second factor. Returns the number of sessions ended.
 */
export async function endProviderSessions(target: { sid: string | null; sub: string | null }): Promise<number> {
  const ended = new Set<string>();
  const subjects = new Set<string>(target.sub ? [target.sub] : []);

  if (target.sid) {
    const bySid = await db.execute(sql`
      delete from "session" where sess -> 'providerLogin' ->> 'sid' = ${target.sid}
      returning sid, sess -> 'providerLogin' ->> 'sub' as sub`);
    for (const row of bySid.rows as Array<{ sid: string; sub: string | null }>) {
      ended.add(row.sid);
      if (!target.sub && row.sub) subjects.add(row.sub);
    }
  }

  for (const subject of subjects) {
    const accountIds = sql`(select ${users.id}::text from ${users} where ${users.keycloakId} = ${subject})`;
    const ofAccount = sql`(sess -> 'providerLogin' ->> 'sub' = ${subject}
      or sess ->> 'userId' in ${accountIds}
      or sess ->> 'pendingMfaUserId' in ${accountIds})`;
    const which = target.sid ? sql`${ofAccount} and sess -> 'providerLogin' ->> 'sid' is null` : ofAccount;
    const bySubject = await db.execute(sql`delete from "session" where ${which} returning sid`);
    for (const row of bySubject.rows as Array<{ sid: string }>) ended.add(row.sid);
  }

  rememberEnded(ended);
  return ended.size;
}

/**
 * After the signed-in user changed their own password or second factor: the
 * acting session takes the new stamp and stays; all others end.
 */
export async function restampSession(req: Request, account: User): Promise<void> {
  if (req.session?.userId !== account.id) return;
  req.session.credentialStamp = credentialFingerprint(account);
  await save(req);
}

export interface SessionOptions {
  secret: string;
  /** Secure cookie attribute, see server/utils/sessionConfig.ts. */
  secure: boolean;
  store: session.Store;
}

function hasSessionCookie(req: Request): boolean {
  return (req.headers.cookie ?? '').split(';').some(part => part.trim().startsWith(`${SESSION_COOKIE_NAME}=`));
}

// Ends a signed-in session after the inactivity time of the account's role,
// when the administrator switched the timeout on.
async function inactivityTimeout(req: Request, res: Response, next: NextFunction) {
  if (!req.session?.userId) return next();

  const now = Date.now();

  try {
    if (req.session.lastActivity) {
      const setting = await storage.getSetting('session_timeout_settings');
      const config = setting?.value as { enabled?: boolean; adminTimeoutMinutes?: number; managerTimeoutMinutes?: number; userTimeoutMinutes?: number } | null;

      if (config?.enabled) {
        const user = req.sessionAccount;
        if (user) {
          let timeoutMs: number;
          if (user.role === 'admin') {
            timeoutMs = (config.adminTimeoutMinutes || 480) * 60 * 1000;
          } else if (user.role === 'manager') {
            timeoutMs = (config.managerTimeoutMinutes || 240) * 60 * 1000;
          } else {
            timeoutMs = (config.userTimeoutMinutes || 60) * 60 * 1000;
          }

          const elapsed = now - req.session.lastActivity;
          if (elapsed > timeoutMs) {
            return req.session.destroy((err) => {
              if (err) console.error('Session timeout destroy error:', err);
              res.status(401).json({ error: 'Session abgelaufen', code: 'SESSION_EXPIRED' });
            });
          }
        }
      }
    }

    req.session.lastActivity = now;
  } catch (err) {
    console.error('Session timeout middleware error:', err);
  }

  next();
}

// The initial admin must change the seeded password before using the API.
function forcedPasswordChange(req: Request, res: Response, next: NextFunction) {
  if (!req.session?.userId) return next();
  if (!req.path.startsWith('/api/')) return next();

  const allowedPaths = ['/api/v1/auth/me', '/api/v1/auth/logout', '/api/v1/auth/change-password'];
  if (allowedPaths.some(p => req.path === p)) return next();

  if (req.sessionAccount?.isInitialAdmin) {
    return res.status(403).json({
      error: 'Passwortänderung erforderlich',
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
  }

  next();
}

/** Mounts the session middleware and everything that has to run right after it. */
export function installSessions(app: Express, options: SessionOptions): void {
  const cookieOptions = { path: '/', httpOnly: true, secure: options.secure, sameSite: 'lax' as const };
  app.use(session({
    secret: options.secret,
    resave: false,
    saveUninitialized: false,
    name: SESSION_COOKIE_NAME,
    cookie: {
      secure: options.secure,
      httpOnly: true,
      maxAge: SESSION_MAX_AGE_MS,
      sameSite: 'lax',
      path: '/',
    },
    store: new CredentialCheckedStore(options.store),
  }));
  // A cookie whose session the store did not hand out (refused, expired,
  // forged) is cleared; the request goes on as one of a visitor. Should the
  // route sign in, its new cookie follows this one and wins.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!loadedFromStore.has(req) && hasSessionCookie(req)) {
      res.clearCookie(SESSION_COOKIE_NAME, cookieOptions);
    }
    next();
  });
  app.use(inactivityTimeout);
  app.use(forcedPasswordChange);
}
