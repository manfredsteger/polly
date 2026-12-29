import * as client from 'openid-client';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { storage } from '../storage';
import type { User } from '@shared/schema';
import { getBaseUrl } from '../utils/baseUrl';
import { normalizeEmailLanguage } from './emailI18n';

let oidcConfig: client.Configuration | null = null;

// Valid roles in Polly system
type PollyRole = 'user' | 'manager' | 'admin';

// Normalize role name (supports both 'admin' and 'polly-admin' formats)
function normalizeRoleName(roleName: string): PollyRole | null {
  const validRoles: PollyRole[] = ['admin', 'manager', 'user'];
  
  // Direct match
  if (validRoles.includes(roleName as PollyRole)) {
    return roleName as PollyRole;
  }
  
  // Match with polly- prefix
  for (const role of validRoles) {
    if (roleName === `polly-${role}`) {
      return role;
    }
  }
  
  return null;
}

// Extract role from Keycloak token claims
// Supports: realm_access.roles, resource_access[client].roles, and custom 'role'/'roles' claim
export function extractRoleFromClaims(claims: Record<string, unknown>): PollyRole | null {
  const validRoles: PollyRole[] = ['admin', 'manager', 'user'];
  
  // Priority 1: Check for direct 'role' claim (custom mapper)
  if (typeof claims.role === 'string') {
    const normalizedRole = normalizeRoleName(claims.role);
    if (normalizedRole) return normalizedRole;
  }
  
  // Priority 2: Check realm_access.roles (Keycloak realm roles)
  const realmAccess = claims.realm_access as { roles?: string[] } | undefined;
  if (realmAccess?.roles) {
    // Check in order of privilege (admin > manager > user)
    for (const role of validRoles) {
      if (realmAccess.roles.includes(role) || realmAccess.roles.includes(`polly-${role}`)) {
        return role;
      }
    }
  }
  
  // Priority 3: Check resource_access[client].roles (Keycloak client roles)
  const resourceAccess = claims.resource_access as Record<string, { roles?: string[] }> | undefined;
  if (resourceAccess) {
    // Check all clients for matching roles
    for (const clientRoles of Object.values(resourceAccess)) {
      if (clientRoles?.roles) {
        for (const role of validRoles) {
          if (clientRoles.roles.includes(role) || clientRoles.roles.includes(`polly-${role}`)) {
            return role;
          }
        }
      }
    }
  }
  
  // Priority 4: Check 'roles' array claim (custom mapper with array)
  if (Array.isArray(claims.roles)) {
    for (const role of validRoles) {
      if (claims.roles.includes(role) || claims.roles.includes(`polly-${role}`)) {
        return role;
      }
    }
  }
  
  return null; // No matching role found, will default to 'user'
}

interface KeycloakConfig {
  realm?: string;
  serverUrl?: string;
  issuerUrl?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

const getKeycloakConfig = (): KeycloakConfig | null => {
  const realm = process.env.KEYCLOAK_REALM;
  const serverUrl = process.env.KEYCLOAK_AUTH_SERVER_URL || process.env.KEYCLOAK_URL;
  // Generic OIDC providers (e.g. Authentik) can set the issuer URL directly.
  // When set, realm/serverUrl are optional; when unset, behavior is unchanged.
  const issuerUrl = process.env.KEYCLOAK_ISSUER_URL;
  const clientId = process.env.KEYCLOAK_CLIENT_ID;
  const clientSecret = process.env.KEYCLOAK_CLIENT_SECRET;

  if (!clientId || (!issuerUrl && (!realm || !serverUrl))) {
    return null;
  }

  return {
    realm,
    serverUrl,
    issuerUrl,
    clientId,
    clientSecret,
    redirectUri: `${getBaseUrl()}/api/v1/auth/keycloak/callback`
  };
};

// Resolve the effective OIDC issuer URL: explicit KEYCLOAK_ISSUER_URL wins,
// otherwise fall back to the Keycloak-specific {serverUrl}/realms/{realm} construction.
export const resolveIssuerUrl = (config: Pick<KeycloakConfig, 'realm' | 'serverUrl' | 'issuerUrl'> | null): string => {
  if (!config) return '';
  if (config.issuerUrl) return config.issuerUrl;
  if (config.serverUrl && config.realm) return `${config.serverUrl}/realms/${config.realm}`;
  return '';
};

export const authService = {
  async initializeKeycloak(): Promise<boolean> {
    const config = getKeycloakConfig();
    if (!config) {
      oidcConfig = null;
      console.log('Keycloak not configured - OIDC login disabled');
      return false;
    }

    try {
      const issuerUrl = new URL(resolveIssuerUrl(config));
      oidcConfig = await client.discovery(issuerUrl, config.clientId, config.clientSecret);
      console.log('Keycloak OIDC client initialized successfully');
      return true;
    } catch (error) {
      console.error('Failed to initialize Keycloak client:', error);
      return false;
    }
  },

  isKeycloakEnabled(): boolean {
    return oidcConfig !== null;
  },

  /** Sign-in through the provider is configured (whether or not its discovery succeeded). */
  isKeycloakConfigured(): boolean {
    return getKeycloakConfig() !== null;
  },

  /**
   * What the check of a logout token needs: the discovery Polly loaded for
   * sign-in (issuer, jwks_uri) and its own client. Null while sign-in through
   * the provider is not available.
   */
  getLogoutTokenContext(): { configuration: client.Configuration; clientId: string } | null {
    const config = getKeycloakConfig();
    if (!oidcConfig || !config) return null;
    return { configuration: oidcConfig, clientId: config.clientId };
  },

  /**
   * RP-initiated logout: the end_session_endpoint of the discovery document
   * with id_token_hint, client_id and post_logout_redirect_uri. Null when the
   * provider names no such endpoint.
   */
  buildEndSessionUrl(idToken: string): string | null {
    if (!oidcConfig || !oidcConfig.serverMetadata().end_session_endpoint) return null;
    return client.buildEndSessionUrl(oidcConfig, {
      id_token_hint: idToken,
      // Land on the public homepage after signing out, not the login page.
      post_logout_redirect_uri: getBaseUrl(),
    }).href;
  },

  getDisplayConfig(): {
    configured: boolean;
    enabled: boolean;
    issuerUrl: string;
    clientId: string;
    hasClientSecret: boolean;
    callbackUrl: string;
    backchannelLogoutUrl: string;
  } {
    const config = getKeycloakConfig();
    const issuerUrl = resolveIssuerUrl(config);

    return {
      configured: config !== null,
      enabled: oidcConfig !== null,
      issuerUrl,
      clientId: config?.clientId || '',
      hasClientSecret: !!(config?.clientSecret),
      callbackUrl: config?.redirectUri || '',
      backchannelLogoutUrl: config ? `${getBaseUrl()}/api/v1/idm/backchannel-logout` : '',
    };
  },

  async testOidcConnection(): Promise<{ success: boolean; error?: string; details?: string }> {
    const config = getKeycloakConfig();
    if (!config) {
      return { success: false, error: 'Keycloak not configured' };
    }
    try {
      const wellKnownUrl = `${resolveIssuerUrl(config).replace(/\/+$/, '')}/.well-known/openid-configuration`;
      const discoveryResponse = await fetch(wellKnownUrl, { signal: AbortSignal.timeout(10000) });
      if (!discoveryResponse.ok) {
        return { success: false, error: `Discovery endpoint: HTTP ${discoveryResponse.status} ${discoveryResponse.statusText}` };
      }
      const discoveryData = await discoveryResponse.json();
      if (!discoveryData.issuer) {
        return { success: false, error: 'Invalid OpenID Configuration: missing issuer' };
      }

      if (config.clientSecret && discoveryData.token_endpoint) {
        try {
          const tokenResponse = await fetch(discoveryData.token_endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'client_credentials',
              client_id: config.clientId,
              client_secret: config.clientSecret,
            }),
            signal: AbortSignal.timeout(10000),
          });
          let tokenData: any;
          try {
            tokenData = await tokenResponse.json();
          } catch {
            return { success: true, details: `Discovery OK, token endpoint returned non-JSON (HTTP ${tokenResponse.status})` };
          }
          if (tokenResponse.ok && tokenData.access_token) {
            return { success: true, details: 'Discovery OK, client credentials verified' };
          }
          if (tokenData.error === 'invalid_client') {
            return { success: false, error: `Client authentication failed: ${tokenData.error_description || tokenData.error}` };
          }
          if (tokenData.error === 'unauthorized_client' || tokenData.error === 'unsupported_grant_type') {
            return { success: true, details: 'Discovery OK, client_credentials grant not enabled (normal for authorization-code clients)' };
          }
          return { success: true, details: `Discovery OK, token endpoint responded: ${tokenData.error || 'unknown'}` };
        } catch (tokenError: any) {
          return { success: false, error: `Discovery OK, but token endpoint unreachable: ${tokenError.message}` };
        }
      }

      return { success: true, details: 'Discovery OK (no client secret configured for credential verification)' };
    } catch (error: any) {
      return { success: false, error: error.message || 'Connection failed' };
    }
  },

  async getKeycloakAuthUrl(state: string): Promise<{ url: string; codeVerifier: string } | null> {
    if (!oidcConfig) return null;

    const config = getKeycloakConfig();
    if (!config) return null;

    const codeVerifier = client.randomPKCECodeVerifier();
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
    
    const parameters: Record<string, string> = {
      redirect_uri: config.redirectUri,
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    };

    const redirectTo = client.buildAuthorizationUrl(oidcConfig, parameters);
    
    return { url: redirectTo.href, codeVerifier };
  },

  async initiateKeycloakLogin(req: any): Promise<{ authUrl: string; codeVerifier: string; state: string }> {
    // 32 bytes from the crypto generator: the state binds the callback to the
    // browser that started the sign-in and must not be guessable.
    const state = randomBytes(32).toString('base64url');
    const result = await this.getKeycloakAuthUrl(state);
    if (!result) {
      throw new Error('Keycloak not configured');
    }
    return {
      authUrl: result.url,
      codeVerifier: result.codeVerifier,
      state,
    };
  },

  async handleKeycloakCallback(code: string, codeVerifier: string, req?: any): Promise<User | null> {
    if (!oidcConfig) return null;

    const config = getKeycloakConfig();
    if (!config) return null;

    try {
      const currentUrl = new URL(`${config.redirectUri}?code=${code}`);
      
      const tokens = await client.authorizationCodeGrant(oidcConfig, currentUrl, {
        pkceCodeVerifier: codeVerifier,
        expectedState: undefined,
      });

      const claims = tokens.claims();
      if (!claims) {
        console.error('No claims in token');
        return null;
      }

      const keycloakId = claims.sub;
      const email = claims.email as string;
      const name = claims.name as string || claims.preferred_username as string || email;
      const username = claims.preferred_username as string || email?.split('@')[0];
      
      // Extract role from Keycloak token claims
      // Supports realm_access.roles and resource_access[client].roles
      const keycloakRole = extractRoleFromClaims(claims);

      if (!keycloakId || !email) {
        console.error('Missing required claims:', { keycloakId, email });
        return null;
      }

      let user = await storage.getUserByKeycloakId(keycloakId);
      
      if (!user) {
        const existingUser = await storage.getUserByEmail(email);
        if (existingUser) {
          // Update existing user with Keycloak ID and sync role from token
          const updateData: Record<string, any> = {
            keycloakId,
            provider: 'keycloak',
            emailVerified: true,
          };
          if (keycloakRole) {
            updateData.role = keycloakRole;
          }
          user = await storage.updateUser(existingUser.id, updateData);
          await storage.updateUserLastLogin(user.id);
        } else {
          user = await storage.createUser({
            username,
            email,
            name,
            role: keycloakRole || 'user',
            keycloakId,
            provider: 'keycloak',
            emailVerified: true,
            // Undefined → storage falls back to the site default language.
            languagePreference: normalizeEmailLanguage(req?.session?.keycloakLanguage),
          });
          await storage.updateUserLastLogin(user.id);
        }
      } else {
        const syncData: Record<string, any> = {};
        if (keycloakRole && user.role !== keycloakRole) {
          syncData.role = keycloakRole;
        }
        if (!user.emailVerified) {
          syncData.emailVerified = true;
        }
        if (Object.keys(syncData).length > 0) {
          user = await storage.updateUser(user.id, syncData);
        }
        await storage.updateUserLastLogin(user.id);
      }

      // The provider session this sign-in came from, for the back-channel
      // logout and the sign-out with id_token_hint. An addition: a sign-in
      // without it (no ID token string, no sid) goes on as before.
      if (req && tokens.id_token) {
        const sid = typeof claims.sid === 'string' && claims.sid !== '' ? claims.sid : undefined;
        req.providerLogin = { sub: keycloakId, ...(sid ? { sid } : {}), idToken: tokens.id_token };
      }

      return user;
    } catch (error) {
      console.error('Keycloak callback error:', error);
      return null;
    }
  },

  async localLogin(usernameOrEmail: string, password: string, isTestMode: boolean = false): Promise<User | null> {
    let user = await storage.getUserByUsername(usernameOrEmail);
    if (!user) {
      user = await storage.getUserByEmail(usernameOrEmail);
    }

    if (!user || !user.passwordHash) {
      return null;
    }

    // Block login for test accounts (unless in test mode)
    if (user.isTestData && !isTestMode) {
      console.log(`[Auth] Blocked login attempt for test account: ${user.email}`);
      return null;
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return null;
    }

    await storage.updateUserLastLogin(user.id);
    return user;
  },

  async localRegister(username: string, email: string, name: string, password: string, isTestMode: boolean = false): Promise<User | null> {
    const existingUser = await storage.getUserByEmail(email);
    if (existingUser) {
      return null;
    }

    const existingUsername = await storage.getUserByUsername(username);
    if (existingUsername) {
      return null;
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const user = await storage.createUser({
      username,
      email,
      name,
      role: 'user',
      passwordHash,
      provider: 'local',
      isTestData: isTestMode,
    });

    return user;
  },

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 12);
  },

  async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  },

  sanitizeUser(user: User): Omit<User, 'passwordHash' | 'totpSecret'> {
    const { passwordHash, totpSecret, ...safeUser } = user as User & { passwordHash?: string; totpSecret?: string | null };
    return safeUser;
  }
};
