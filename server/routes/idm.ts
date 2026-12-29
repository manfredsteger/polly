import { Router, type Request, type Response } from "express";
import { authService } from "../services/authService";
import { endProviderSessions } from "../lib/session";
import {
  LogoutTokenRefused,
  recordBackchannelCall,
  verifyLogoutToken,
  type LogoutTarget,
  type RefusalReason,
} from "../services/backchannelLogout";

/**
 * Calls of the identity provider to Polly, under /api/v1/idm.
 *
 * Deliberately not under /api/v1/auth or /api/v1/admin: operators often close
 * those prefixes to the outside, and the provider calls from its server. The
 * call carries no cookie and no Origin; the signed logout token is its only
 * credential.
 */
const router = Router();

/**
 * Its own limit on calls per address: the provider calls once per ended
 * session, also many at once when an administrator signs everybody out. The
 * limit only keeps foreign senders from making Polly check signatures without
 * end. Not skipped in test mode.
 */
export const BACKCHANNEL_RATE_LIMIT = { windowMs: 15 * 60 * 1000, maxRequests: 1200 } as const;

class FixedWindowLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number; logged: boolean }>();

  constructor(private readonly limit: { windowMs: number; maxRequests: number }) {}

  /** Counts a call; limited once the address used up its window. firstRefusal: the first limited call of the window. */
  hit(key: string): { limited: boolean; retryAfterSeconds: number; firstRefusal: boolean } {
    const now = Date.now();
    if (this.windows.size > 10_000) {
      for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
    }
    let window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + this.limit.windowMs, logged: false };
      this.windows.set(key, window);
    }
    window.count++;
    const limited = window.count > this.limit.maxRequests;
    const firstRefusal = limited && !window.logged;
    if (firstRefusal) window.logged = true;
    return { limited, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)), firstRefusal };
  }

  clear(): void {
    this.windows.clear();
  }
}

export const backchannelRateLimiter = new FixedWindowLimiter(BACKCHANNEL_RATE_LIMIT);

const LOG = '[Back-channel logout]';

async function refuse(res: Response, reason: RefusalReason): Promise<void> {
  console.warn(`${LOG} refused: ${reason}`);
  await recordBackchannelCall({ refused: reason });
  // The same answer for every reason: the sender learns nothing about the check.
  res.status(400).json({ error: 'invalid_request' });
}

/**
 * Back-channel logout (OpenID Connect Back-Channel Logout 1.0). The provider
 * calls it from its server when a session ends there: signed out in another
 * application, sessions ended by an administrator, account locked. Polly ends
 * the matching sessions at once instead of letting them run on.
 *
 * Form field logout_token (application/x-www-form-urlencoded). Answers by
 * section 2.8: 200 with an empty body whether or not a session matched, 400
 * for a token that breaks the rules, 503 while the provider's keys cannot be
 * fetched. Without sign-in through the provider configured, the route is not
 * there (the request goes on as one to an unknown route).
 */
router.post('/idm/backchannel-logout', async (req: Request, res: Response, next) => {
  if (!authService.isKeycloakConfigured()) return next();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  const limit = backchannelRateLimiter.hit(req.ip || req.socket.remoteAddress || 'unknown');
  if (limit.limited) {
    if (limit.firstRefusal) console.warn(`${LOG} refused: too many calls from one address, further calls wait ${limit.retryAfterSeconds} s`);
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({ error: 'Zu viele Aufrufe. Bitte später erneut versuchen.', code: 'RATE_LIMITED' });
  }

  const body: unknown = req.is('application/x-www-form-urlencoded') ? req.body : undefined;
  const token = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).logout_token : undefined;
  if (typeof token !== 'string' || token === '') return refuse(res, 'missing_token');

  const context = authService.isKeycloakEnabled() ? authService.getLogoutTokenContext() : null;
  let target: LogoutTarget;
  try {
    if (!context) throw new Error('the discovery of the identity provider is not loaded');
    target = await verifyLogoutToken(context, token);
  } catch (error) {
    if (error instanceof LogoutTokenRefused) return refuse(res, error.reason);
    console.error(`${LOG} refused: keys_unavailable -`, error instanceof Error ? error.message : error);
    await recordBackchannelCall({ refused: 'keys_unavailable' });
    return res.status(503).json({ error: 'Die Schlüssel des Identity Providers sind nicht erreichbar.', code: 'IDP_UNAVAILABLE' });
  }

  let ended: number;
  try {
    ended = await endProviderSessions(target);
  } catch (error) {
    console.error(`${LOG} sessions could not be ended:`, error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Interner Fehler' });
  }
  console.log(`${LOG} accepted: ${ended > 0 ? `session ended (${ended})` : 'no session'}`);
  await recordBackchannelCall({ accepted: ended > 0 ? 'session_ended' : 'no_session' });
  res.status(200).end();
});

export default router;
