/**
 * A stand-in identity provider for tests: discovery document, key set,
 * authorization, token and end-session endpoint, served over HTTPS with a
 * certificate and signing keys of its own. Polly's real code (openid-client
 * discovery, code grant with PKCE, the check of a logout token against the
 * published keys) runs against it; nothing of the verification is mocked.
 *
 * openid-client only talks HTTPS, so the stand-in makes a self-signed
 * certificate for 127.0.0.1 and adds it to the CA certificates this process
 * trusts while it runs (tls.setDefaultCACertificates); close() takes it out
 * again.
 */
import https from 'node:https';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';

// Node 24.5 and later (the version Polly runs on); the @types/node of the
// lockfile does not know these two functions yet.
const trustStore = tls as typeof tls & {
  getCACertificates(type: 'default'): string[];
  setDefaultCACertificates(certificates: string[]): void;
};

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

export interface StandInIdentity {
  sub: string;
  /** Session at the provider; left out, the ID token carries no `sid`. */
  sid?: string;
  email: string;
  name?: string;
  preferredUsername?: string;
}

export interface LogoutTokenOptions {
  /** `published` (default) signs with the key of the key set, `unpublished` with one the provider never published. */
  key?: 'published' | 'unpublished';
  /** `kid` in the header; defaults to the kid of the chosen key. */
  kid?: string;
}

export interface StandInProvider {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The identity the next authorization hands out. */
  nextIdentity: StandInIdentity | null;
  /** false: the key set answers 503, as a provider whose keys cannot be fetched. */
  keySetAvailable: boolean;
  /** false: the discovery document names no end_session_endpoint. */
  offersEndSession: boolean;
  /** Every ID token handed out, in order. */
  readonly issuedIdTokens: string[];
  /** Number of requests to the key set. */
  keySetRequests: number;
  /**
   * A logout token signed like the provider signs one. Claims set to
   * undefined are left out; the defaults are iss, aud, iat, jti and events.
   */
  logoutToken(claims?: Record<string, unknown>, options?: LogoutTokenOptions): Promise<string>;
  /** The same claims with `alg: none` and no signature. */
  unsignedLogoutToken(claims?: Record<string, unknown>): string;
  /** The same claims signed with HS256 and the given secret (the client secret, for the attack). */
  symmetricLogoutToken(secret: string, claims?: Record<string, unknown>): Promise<string>;
  /** Follows the authorization address Polly built; returns the callback address the browser is sent to. */
  authorize(authorizationUrl: string): Promise<URL>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// A self-signed certificate for 127.0.0.1, written in DER by hand: Node can
// make keys and signatures but no certificates, and the tests need no package
// for it.

function derLength(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const derSequence = (...parts: Buffer[]) => der(0x30, ...parts);

function derOid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * first + second];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let v = value >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function derUtcTime(date: Date): Buffer {
  const two = (n: number) => String(n).padStart(2, '0');
  const text = `${two(date.getUTCFullYear() % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}`
    + `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(text));
}

function selfSignedCertificate(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaWithSha256 = derSequence(derOid('1.2.840.10045.4.3.2'));
  const name = derSequence(der(0x31, derSequence(derOid('2.5.4.3'), der(0x0c, Buffer.from('Polly test stand-in provider')))));
  const now = Date.now();
  const subjectAltName = derSequence(
    derOid('2.5.29.17'),
    der(0x04, derSequence(der(0x87, Buffer.from([127, 0, 0, 1])), der(0x82, Buffer.from('localhost')))),
  );
  const tbs = derSequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(8)])),
    ecdsaWithSha256,
    name,
    derSequence(derUtcTime(new Date(now - 60_000)), derUtcTime(new Date(now + 24 * 3600_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, derSequence(subjectAltName)),
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = derSequence(tbs, ecdsaWithSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const lines = certificate.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

// ---------------------------------------------------------------------------

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function json(res: import('node:http').ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export interface StandInOptions {
  clientId?: string;
  clientSecret?: string;
  /** Port to listen on (0: any free port). */
  port?: number;
  /** Address to listen on (default 127.0.0.1). */
  host?: string;
  /** Issuer as Polly reaches it (default https://127.0.0.1:<port>). */
  issuer?: string;
  /** Base of the addresses a browser opens (authorization, end session); default: the issuer. */
  browserBase?: string;
  /** Trust the certificate in this process (default true). */
  trustCertificate?: boolean;
}

export async function startStandInProvider(options: StandInOptions = {}): Promise<StandInProvider> {
  const clientId = options.clientId ?? 'polly-test-client';
  const clientSecret = options.clientSecret ?? `stand-in-secret-${randomUUID()}`;
  const published = await generateKeyPair('RS256', { extractable: true });
  const unpublished = await generateKeyPair('RS256', { extractable: true });
  const publishedKid = `stand-in-${randomUUID()}`;
  const unpublishedKid = `stand-in-${randomUUID()}`;
  const publicJwk: JWK = { ...(await exportJWK(published.publicKey)), kid: publishedKid, alg: 'RS256', use: 'sig' };

  const codes = new Map<string, { codeChallenge: string; redirectUri: string; identity: StandInIdentity }>();
  const tlsMaterial = selfSignedCertificate();
  let issuer = options.issuer ?? '';
  let browserBase = options.browserBase ?? '';

  const provider: StandInProvider = {
    get issuer() { return issuer; },
    clientId,
    clientSecret,
    nextIdentity: null,
    keySetAvailable: true,
    offersEndSession: true,
    issuedIdTokens: [],
    keySetRequests: 0,

    async logoutToken(claims = {}, tokenOptions = {}) {
      const which = tokenOptions.key === 'unpublished' ? unpublished : published;
      const kid = tokenOptions.kid ?? (tokenOptions.key === 'unpublished' ? unpublishedKid : publishedKid);
      return new SignJWT(logoutClaims(claims))
        .setProtectedHeader({ alg: 'RS256', typ: 'logout+jwt', kid })
        .sign(which.privateKey as CryptoKey);
    },

    unsignedLogoutToken(claims = {}) {
      return `${base64url({ alg: 'none', typ: 'logout+jwt' })}.${base64url(logoutClaims(claims))}.`;
    },

    async symmetricLogoutToken(secret, claims = {}) {
      return new SignJWT(logoutClaims(claims))
        .setProtectedHeader({ alg: 'HS256', typ: 'logout+jwt' })
        .sign(new TextEncoder().encode(secret));
    },

    async authorize(authorizationUrl) {
      const res = await fetch(authorizationUrl, { redirect: 'manual' });
      if (res.status !== 302) throw new Error(`stand-in authorization answered ${res.status}`);
      return new URL(res.headers.get('location')!);
    },

    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (trustedBefore) trustStore.setDefaultCACertificates(trustedBefore);
    },
  };

  function logoutClaims(claims: Record<string, unknown>): Record<string, unknown> {
    const merged: Record<string, unknown> = {
      iss: issuer,
      aud: clientId,
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
      events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
      ...claims,
    };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    return merged;
  }

  async function idToken(identity: StandInIdentity): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      email: identity.email,
      email_verified: true,
      name: identity.name ?? 'Alex Example',
      preferred_username: identity.preferredUsername ?? identity.email.split('@')[0],
      ...(identity.sid ? { sid: identity.sid } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: publishedKid, typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setSubject(identity.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(published.privateKey as CryptoKey);
    provider.issuedIdTokens.push(token);
    return token;
  }

  const server = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(res, 200, {
          issuer,
          authorization_endpoint: `${browserBase}/auth`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          ...(provider.offersEndSession ? { end_session_endpoint: `${browserBase}/logout` } : {}),
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: ['authorization_code'],
          backchannel_logout_supported: true,
          backchannel_logout_session_supported: true,
        });
      }
      if (url.pathname === '/jwks') {
        provider.keySetRequests++;
        if (!provider.keySetAvailable) return json(res, 503, { error: 'temporarily_unavailable' });
        return json(res, 200, { keys: [publicJwk] });
      }
      if (url.pathname === '/auth') {
        const identity = provider.nextIdentity;
        const redirectUri = url.searchParams.get('redirect_uri');
        const codeChallenge = url.searchParams.get('code_challenge');
        if (!identity || !redirectUri || !codeChallenge || url.searchParams.get('client_id') !== clientId) {
          return json(res, 400, { error: 'invalid_request' });
        }
        const code = randomBytes(16).toString('base64url');
        codes.set(code, { codeChallenge, redirectUri, identity });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        const state = url.searchParams.get('state');
        if (state !== null) target.searchParams.set('state', state);
        res.writeHead(302, { Location: target.href });
        return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const params = new URLSearchParams(await readBody(req));
        let id = params.get('client_id');
        let secret = params.get('client_secret');
        const basic = req.headers.authorization;
        if (basic?.startsWith('Basic ')) {
          const [user, pass] = Buffer.from(basic.slice(6), 'base64').toString().split(':').map(decodeURIComponent);
          id = user;
          secret = pass;
        }
        if (id !== clientId || secret !== clientSecret) return json(res, 401, { error: 'invalid_client' });
        const code = params.get('code') ?? '';
        const pending = codes.get(code);
        codes.delete(code);
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (!pending || pending.codeChallenge !== challenge || params.get('redirect_uri') !== pending.redirectUri) {
          return json(res, 400, { error: 'invalid_grant' });
        }
        return json(res, 200, {
          access_token: randomBytes(24).toString('base64url'),
          token_type: 'Bearer',
          expires_in: 300,
          id_token: await idToken(pending.identity),
        });
      }
      if (url.pathname === '/logout') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><title>Signed out</title><p>Signed out at the stand-in provider.</p>');
      }
      res.writeHead(404);
      res.end();
    } catch (error) {
      json(res, 500, { error: 'server_error', detail: String(error) });
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  if (!issuer) issuer = `https://127.0.0.1:${port}`;
  if (!browserBase) browserBase = issuer;

  const trustedBefore = options.trustCertificate === false ? null : trustStore.getCACertificates('default');
  if (trustedBefore) trustStore.setDefaultCACertificates([...trustedBefore, tlsMaterial.cert]);

  return provider;
}
