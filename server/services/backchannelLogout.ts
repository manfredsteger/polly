import type * as client from 'openid-client';
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { storage } from '../storage';

/**
 * OpenID Connect Back-Channel Logout 1.0: the check of a logout token the
 * identity provider sends when a session ends there, and the record of the
 * last calls the administrator sees (server/routes/idm.ts answers the call,
 * server/lib/session.ts ends the sessions).
 */

/** Event of a logout token (Back-Channel Logout 1.0, 2.4). */
export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

/** Asymmetric algorithms only: a token signed with the client secret, or with none, never counts. */
const LOGOUT_TOKEN_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

/**
 * How old a logout token may be. The provider sends it right when the session
 * ends; five minutes leave room for clocks that drift, and a token sent twice
 * only ends the same session again.
 */
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 300;
const CLOCK_TOLERANCE_SECONDS = 30;

/** Why a call was refused; the classes the administrator sees, nothing of the token. */
export type RefusalReason =
  | 'missing_token'
  | 'malformed'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'time'
  | 'claims'
  | 'not_a_logout_token'
  | 'no_subject'
  | 'keys_unavailable';

export type AcceptedOutcome = 'session_ended' | 'no_session';

/** The logout token breaks a rule of section 2.6: the call is answered with 400. */
export class LogoutTokenRefused extends Error {
  constructor(readonly reason: RefusalReason) {
    super(`logout token refused: ${reason}`);
  }
}

/** The provider's keys could not be fetched: the call is answered with 503 and may come again. */
export class ProviderKeysUnavailable extends Error {}

export interface LogoutTarget {
  sid: string | null;
  sub: string | null;
}

// The provider's published keys, per discovery: jose fetches the key set
// again when a token names a key it does not know yet.
const keySets = new WeakMap<client.Configuration, JWTVerifyGetKey>();

function keySetOf(configuration: client.Configuration): JWTVerifyGetKey {
  let keySet = keySets.get(configuration);
  if (!keySet) {
    const jwksUri = configuration.serverMetadata().jwks_uri;
    if (!jwksUri) throw new ProviderKeysUnavailable('the discovery document names no jwks_uri');
    keySet = createRemoteJWKSet(new URL(jwksUri));
    keySets.set(configuration, keySet);
  }
  return keySet;
}

function refusalOf(error: unknown): RefusalReason | null {
  if (
    error instanceof errors.JOSEAlgNotAllowed ||
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys ||
    error instanceof errors.JOSENotSupported
  ) {
    return 'signature';
  }
  if (error instanceof errors.JWTExpired) return 'time';
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === 'iss') return 'issuer';
    if (error.claim === 'aud') return 'audience';
    if (error.claim === 'iat' || error.claim === 'nbf' || error.claim === 'exp') return 'time';
    return 'claims';
  }
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid) return 'malformed';
  return null;
}

/**
 * Checks a logout token by Back-Channel Logout 1.0, section 2.6: signature
 * with a key the provider publishes (jwks_uri of the discovery Polly loaded
 * for sign-in), asymmetric algorithms only, iss, aud = Polly's client, iat
 * fresh, events with the back-channel logout event, sid or sub, no nonce (an
 * ID token must not pass as a logout token).
 */
export async function verifyLogoutToken(
  context: { configuration: client.Configuration; clientId: string },
  token: string,
): Promise<LogoutTarget> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keySetOf(context.configuration), {
      issuer: context.configuration.serverMetadata().issuer,
      audience: context.clientId,
      algorithms: LOGOUT_TOKEN_ALGORITHMS,
      requiredClaims: ['iat'],
      maxTokenAge: LOGOUT_TOKEN_MAX_AGE_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    }));
  } catch (error) {
    if (error instanceof ProviderKeysUnavailable) throw error;
    const reason = refusalOf(error);
    if (reason) throw new LogoutTokenRefused(reason);
    // Anything else: the key set could not be fetched or read (timeout,
    // answer other than 200, no valid key set, network).
    throw new ProviderKeysUnavailable(error instanceof Error ? error.message : 'key set not available');
  }

  const events = payload.events;
  if (
    typeof events !== 'object' || events === null || Array.isArray(events) ||
    typeof (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT] !== 'object'
  ) {
    throw new LogoutTokenRefused('not_a_logout_token');
  }
  if (payload.nonce !== undefined) throw new LogoutTokenRefused('not_a_logout_token');

  const sid = typeof payload.sid === 'string' && payload.sid !== '' ? payload.sid : null;
  const sub = typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : null;
  if (sid === null && sub === null) throw new LogoutTokenRefused('no_subject');
  return { sid, sub };
}

// ---------------------------------------------------------------------------
// The record the administrator sees: when the last call was accepted (and
// whether it ended a session) and when the last one was refused (and the class
// of the reason). Polly cannot read the provider's client settings, so what it
// received is the honest indicator. Times and classes only.

export const BACKCHANNEL_STATUS_KEY = 'oidc_backchannel_status';

export interface BackchannelStatus {
  lastAccepted: { at: string; outcome: AcceptedOutcome } | null;
  lastRefused: { at: string; reason: RefusalReason } | null;
}

const OUTCOMES: readonly AcceptedOutcome[] = ['session_ended', 'no_session'];
const REASONS: readonly RefusalReason[] = [
  'missing_token', 'malformed', 'signature', 'issuer', 'audience', 'time', 'claims',
  'not_a_logout_token', 'no_subject', 'keys_unavailable',
];

function validTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** The stored record, reduced to its known fields. */
export async function getBackchannelStatus(): Promise<BackchannelStatus> {
  const stored = (await storage.getSetting(BACKCHANNEL_STATUS_KEY))?.value as Partial<Record<keyof BackchannelStatus, Record<string, unknown> | null>> | undefined;
  const accepted = stored?.lastAccepted;
  const refused = stored?.lastRefused;
  return {
    lastAccepted: accepted && validTime(accepted.at) && OUTCOMES.includes(accepted.outcome as AcceptedOutcome)
      ? { at: accepted.at, outcome: accepted.outcome as AcceptedOutcome }
      : null,
    lastRefused: refused && validTime(refused.at) && REASONS.includes(refused.reason as RefusalReason)
      ? { at: refused.at, reason: refused.reason as RefusalReason }
      : null,
  };
}

/** Notes a call; a failure to write it never changes the answer to the provider. */
export async function recordBackchannelCall(
  call: { accepted: AcceptedOutcome } | { refused: RefusalReason },
): Promise<void> {
  try {
    const status = await getBackchannelStatus();
    const at = new Date().toISOString();
    if ('accepted' in call) status.lastAccepted = { at, outcome: call.accepted };
    else status.lastRefused = { at, reason: call.refused };
    await storage.setSetting({
      key: BACKCHANNEL_STATUS_KEY,
      value: status,
      description: 'Back-channel logout of the identity provider: time and outcome of the last calls',
    });
  } catch (error) {
    console.error('[Back-channel logout] status could not be stored:', error instanceof Error ? error.message : error);
  }
}
