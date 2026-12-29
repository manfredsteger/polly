import type { Express, NextFunction, Request, Response } from "express";
import session from "express-session";
import createMemoryStore from "memorystore";
import connectPgSimple from "connect-pg-simple";
import pg from "pg";
import { storage } from "../storage";

/**
 * The session set-up of Polly: cookie, store and the middlewares that read a
 * signed-in session before any route does. server/index.ts and the test app
 * (server/tests/testApp.ts) both mount it through installSessions(), so the
 * tests run the same set-up as production.
 */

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

export interface SessionOptions {
  secret: string;
  /** Secure cookie attribute, see server/utils/sessionConfig.ts. */
  secure: boolean;
  store: session.Store;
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
        const user = await storage.getUser(req.session.userId);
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
async function forcedPasswordChange(req: Request, res: Response, next: NextFunction) {
  if (!req.session?.userId) return next();
  if (!req.path.startsWith('/api/')) return next();

  const allowedPaths = ['/api/v1/auth/me', '/api/v1/auth/logout', '/api/v1/auth/change-password'];
  if (allowedPaths.some(p => req.path === p)) return next();

  try {
    const user = await storage.getUser(req.session.userId);
    if (user?.isInitialAdmin) {
      return res.status(403).json({
        error: 'Passwortänderung erforderlich',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
  } catch (err) {
    console.error('Force password change middleware error:', err);
  }

  next();
}

/** Mounts the session middleware and everything that has to run right after it. */
export function installSessions(app: Express, options: SessionOptions): void {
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
    store: options.store,
  }));
  app.use(inactivityTimeout);
  app.use(forcedPasswordChange);
}
