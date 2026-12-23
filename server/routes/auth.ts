import { Router } from "express";
import { storage } from "../storage";
import { authService } from "../services/authService";
import { tokenService } from "../services/tokenService";
import { emailService } from "../services/emailService";
import { getRequestLanguage } from "../services/emailLanguage";
import { normalizeEmailLanguage } from "../services/emailI18n";
import { z } from "zod";
import {
  extractUserId,
  requireAuth,
  loginSchema,
  registerSchema,
  loginRateLimiter,
  emailCheckRateLimits,
  EMAIL_CHECK_LIMIT,
  EMAIL_CHECK_WINDOW,
} from "./common";
import { registrationRateLimiter, passwordResetRateLimiter } from "../services/apiRateLimiterService";
import bcrypt from 'bcryptjs';
import { validatePasswordAgainstPolicy } from "../lib/passwordPolicy";
import { generateTotpSecret, generateTotpQrCode, verifyTotpToken } from "../lib/totpService";
import {
  getEffectiveAdminMfaRequired,
  requiresTotpChallenge,
} from "../lib/mfaPolicy";

const router = Router();

// Initialize Keycloak and Token validation (optional)
authService.initializeKeycloak().catch(console.error);
tokenService.initializeOIDC().catch(console.error);

// Get current user (supports both Cookie-Session and Bearer Token)
router.get('/me', async (req, res) => {
  try {
    const userId = await extractUserId(req);
    
    if (!userId) {
      return res.json({ user: null });
    }
    
    const user = req.tokenUser || await storage.getUser(userId);
    if (!user) {
      if (req.session?.userId) {
        req.session.destroy(() => {});
      }
      return res.json({ user: null });
    }
    res.json({ user: authService.sanitizeUser(user) });
  } catch (error) {
    console.error('Error getting current user:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Request account deletion (GDPR Art. 17)
router.post('/request-deletion', requireAuth, async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Nicht autorisiert' });
    }

    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    // Check if already requested
    if (user.deletionRequestedAt) {
      return res.status(400).json({ 
        error: 'Löschung wurde bereits beantragt',
        deletionRequestedAt: user.deletionRequestedAt 
      });
    }

    const updatedUser = await storage.requestDeletion(userId);
    console.log(`[GDPR] User ${user.email} requested account deletion`);

    try {
      const adminUsers = await storage.getAdminUsers();
      const adminEmails = adminUsers.map(a => a.email).filter(Boolean) as string[];
      if (adminEmails.length > 0) {
        const { getBaseUrl } = await import('../utils/baseUrl');
        const adminPanelUrl = `${getBaseUrl()}/admin?tab=deletion-requests`;
        emailService.sendDeletionRequestNotification(adminEmails, user.name || '', user.email, adminPanelUrl)
          .catch(err => console.error('[GDPR] Failed to notify admins:', err));
      }
    } catch (notifyError) {
      console.error('[GDPR] Error notifying admins about deletion request:', notifyError);
    }
    
    res.json({ 
      success: true, 
      message: 'Ihr Löschantrag wurde erfolgreich übermittelt. Ein Administrator wird Ihren Antrag bearbeiten.',
      deletionRequestedAt: updatedUser.deletionRequestedAt
    });
  } catch (error) {
    console.error('Error requesting deletion:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Cancel deletion request
router.delete('/request-deletion', requireAuth, async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Nicht autorisiert' });
    }

    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    if (!user.deletionRequestedAt) {
      return res.status(400).json({ error: 'Kein Löschantrag vorhanden' });
    }

    const updatedUser = await storage.cancelDeletionRequest(userId);
    console.log(`[GDPR] User ${user.email} cancelled deletion request`);
    
    res.json({ 
      success: true, 
      message: 'Ihr Löschantrag wurde zurückgezogen.',
      user: authService.sanitizeUser(updatedUser)
    });
  } catch (error) {
    console.error('Error cancelling deletion request:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Check auth methods available
router.get('/methods', async (req, res) => {
  try {
    const registrationSetting = await storage.getSetting('registration_enabled');
    const registrationEnabled = registrationSetting?.value !== false;
    
    // Build Keycloak account URL if configured.
    // The /account console is a Keycloak convention, not a generic OIDC endpoint —
    // only expose it when the Keycloak-style config (realm + server URL) is present.
    let keycloakAccountUrl: string | undefined;
    const isKeycloakStyleConfig = !!(process.env.KEYCLOAK_REALM && (process.env.KEYCLOAK_AUTH_SERVER_URL || process.env.KEYCLOAK_URL));
    if (authService.isKeycloakEnabled() && process.env.KEYCLOAK_ISSUER_URL && isKeycloakStyleConfig) {
      keycloakAccountUrl = `${process.env.KEYCLOAK_ISSUER_URL.replace(/\/+$/, '')}/account`;
    }
    
    // Custom SSO button label: DB setting > ENV > undefined (frontend uses default i18n)
    let ssoButtonLabel: string | undefined;
    if (authService.isKeycloakEnabled()) {
      const labelSetting = await storage.getSetting('oidc_button_label');
      const dbLabel = typeof labelSetting?.value === 'string' ? labelSetting.value : undefined;
      ssoButtonLabel = dbLabel || process.env.SSO_BUTTON_LABEL || undefined;
    }
    
    // Hide local login form: ENV HIDE_LOGIN_FORM=true hides username/password form (default: visible)
    // Safety: if SSO is not available, always show the local form to prevent lockout
    const hideLoginFormEnv = process.env.HIDE_LOGIN_FORM;
    const hideLoginForm = hideLoginFormEnv !== undefined && hideLoginFormEnv.toLowerCase() === 'true';
    const showLoginForm = !authService.isKeycloakEnabled() ? true : !hideLoginForm;

    // Skip the login page entirely and send the user straight to the SSO provider.
    // ENV SSO_AUTO_REDIRECT=true (default: false). Only honoured when Keycloak is
    // configured, so a misconfigured deployment can never lock itself out.
    const autoRedirectSso =
      authService.isKeycloakEnabled() &&
      process.env.SSO_AUTO_REDIRECT?.toLowerCase() === 'true';

    res.json({
      local: true,
      keycloak: authService.isKeycloakEnabled(),
      bearerToken: tokenService.isOIDCEnabled(),
      registrationEnabled,
      keycloakAccountUrl,
      ssoButtonLabel,
      showLoginForm,
      autoRedirectSso,
    });
  } catch (error) {
    console.error('Error getting auth methods:', error);
    res.json({
      local: true,
      keycloak: authService.isKeycloakEnabled(),
      bearerToken: tokenService.isOIDCEnabled(),
      registrationEnabled: true,
      showLoginForm: true,
    });
  }
});

// Check if email belongs to a registered user (for voting security)
router.post('/check-email', async (req, res) => {
  try {
    const { email } = req.body;
    
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'E-Mail ist erforderlich' });
    }

    // Validate email format
    const emailSchema = z.string().email();
    try {
      emailSchema.parse(email);
    } catch {
      return res.status(400).json({ error: 'Ungültiges E-Mail-Format' });
    }

    // Rate limiting by IP
    const clientIP = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const rateLimit = emailCheckRateLimits.get(clientIP);
    
    if (rateLimit) {
      if (now < rateLimit.resetTime) {
        if (rateLimit.count >= EMAIL_CHECK_LIMIT) {
          return res.status(429).json({ 
            error: 'Zu viele Anfragen. Bitte warten Sie einen Moment.',
            retryAfter: Math.ceil((rateLimit.resetTime - now) / 1000)
          });
        }
        rateLimit.count++;
      } else {
        rateLimit.count = 1;
        rateLimit.resetTime = now + EMAIL_CHECK_WINDOW;
      }
    } else {
      emailCheckRateLimits.set(clientIP, { count: 1, resetTime: now + EMAIL_CHECK_WINDOW });
    }

    // Clean up old rate limit entries periodically
    if (Math.random() < 0.1) {
      const keysToDelete: string[] = [];
      emailCheckRateLimits.forEach((value, key) => {
        if (now > value.resetTime + EMAIL_CHECK_WINDOW) {
          keysToDelete.push(key);
        }
      });
      keysToDelete.forEach(key => emailCheckRateLimits.delete(key));
    }

    // Add small constant delay to prevent timing attacks
    await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 50));

    // Check if email is registered in Polly DB (Scenario 2)
    const existingUser = await storage.getUserByEmail(email.trim());

    // If no Polly record, check Keycloak — user may exist there but never logged in (Scenario 3)
    let isKitaHubUser = false;
    console.log('[check-email] oidcEnabled:', tokenService.isOIDCEnabled(), 'existingUser:', !!existingUser);
    if (!existingUser && tokenService.isOIDCEnabled()) {
      isKitaHubUser = await tokenService.checkEmailExistsInKeycloak(email.trim());
      console.log('[check-email] keycloak result:', isKitaHubUser);
    }

    // If user is currently logged in, check if it's their own email
    let isOwnEmail = false;
    if (req.session.userId) {
      const currentUser = await storage.getUser(req.session.userId);
      if (currentUser && currentUser.email.toLowerCase() === email.toLowerCase().trim()) {
        isOwnEmail = true;
      }
    }

    res.json({
      registered: !!existingUser || isKitaHubUser,
      requiresLogin: (!!existingUser || isKitaHubUser) && !isOwnEmail,
      isOwnEmail,
      isKitaHubUser,
    });
  } catch (error) {
    console.error('Error checking email:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Local login
router.post('/login', async (req, res) => {
  try {
    const data = loginSchema.parse(req.body);
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
    
    const rateLimitCheck = await loginRateLimiter.checkRateLimit(data.usernameOrEmail, clientIp);
    if (!rateLimitCheck.allowed) {
      return res.status(429).json({ 
        error: rateLimitCheck.message || 'Zu viele Anmeldeversuche',
        retryAfter: rateLimitCheck.retryAfter
      });
    }

    const user = await authService.localLogin(data.usernameOrEmail, data.password, req.isTestMode || false);
    
    if (!user) {
      const result = await loginRateLimiter.recordFailedAttempt(data.usernameOrEmail, clientIp);
      
      if (result.locked) {
        return res.status(429).json({ 
          error: `Zu viele fehlgeschlagene Anmeldeversuche. Bitte warten Sie ${Math.ceil(result.retryAfter! / 60)} Minute${result.retryAfter! > 60 ? 'n' : ''}.`,
          retryAfter: result.retryAfter
        });
      }
      
      return res.status(401).json({ 
        error: 'Ungültige Anmeldedaten',
        remainingAttempts: result.remainingAttempts
      });
    }

    await loginRateLimiter.recordSuccessfulLogin(data.usernameOrEmail, clientIp);

    const loginCustomization = await storage.getCustomizationSettings();
    const adminMfaRequired = getEffectiveAdminMfaRequired(loginCustomization.mfa?.adminMfaRequired ?? false);

    // An enrolled MFA factor must always be challenged. The organisation policy
    // controls whether unenrolled admins are forced to set MFA up; it must not
    // silently turn an enrolled admin's MFA into password-only login.
    //
    // MFA_ADMIN_REQUIRED=false is the sole break-glass exception for admins who
    // have lost their authenticator app.
    const mfaRequiredForThisUser = requiresTotpChallenge(user);

    if (mfaRequiredForThisUser) {
      // MFA configured → pending step
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ error: 'Interner Fehler' });
        req.session.pendingMfaUserId = user.id;
        req.session.save((saveErr) => {
          if (saveErr) return res.status(500).json({ error: 'Interner Fehler' });
          return res.json({ requiresMfa: true });
        });
      });
    } else if (user.provider === 'local' && (user.mfaRequired || (user.role === 'admin' && adminMfaRequired))) {
      // User without MFA but policy requires it (per-user flag or admin-wide policy) → force setup
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ error: 'Interner Fehler' });
        req.session.pendingMfaUserId = user.id;
        req.session.save((saveErr) => {
          if (saveErr) return res.status(500).json({ error: 'Interner Fehler' });
          return res.json({ requiresMfaSetup: true });
        });
      });
    } else {
      req.session.regenerate((regenerateErr) => {
        if (regenerateErr) {
          console.error('Session regenerate error:', regenerateErr);
          return res.status(500).json({ error: 'Interner Fehler' });
        }
        req.session.userId = user.id;
        req.session.save((err) => {
          if (err) {
            console.error('Session save error:', err);
            return res.status(500).json({ error: 'Interner Fehler' });
          }
          res.json({ user: authService.sanitizeUser(user) });
        });
      });
    }
  } catch (error) {
    // Validation errors are expected for missing/invalid fields,
    // return 400 without treating them as server errors.
    if (error instanceof z.ZodError) {
      return res
        .status(400)
        .json({ error: 'Ungültige Eingabe', details: error.errors });
    }

    console.error('Login error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Local register (with rate limiting)
router.post('/register', registrationRateLimiter, async (req, res) => {
  try {
    // Check if registration is enabled
    const registrationSetting = await storage.getSetting('registration_enabled');
    if (registrationSetting?.value === false) {
      return res.status(403).json({ error: 'Registrierung ist deaktiviert' });
    }
    
    const data = registerSchema.parse(req.body);

    const customizationReg = await storage.getCustomizationSettings();
    const regPolicyErrors = validatePasswordAgainstPolicy(data.password, customizationReg.passwordPolicy);
    if (regPolicyErrors.length > 0) {
      return res.status(400).json({ error: regPolicyErrors[0] });
    }

    const user = await authService.localRegister(
      data.username,
      data.email,
      data.name,
      data.password,
      req.isTestMode || false
    );
    
    if (!user) {
      console.log('[Register] Registration blocked: username or email already taken');
      return res.status(400).json({ error: 'Registrierung fehlgeschlagen. Bitte überprüfen Sie Ihre Eingaben.' });
    }

    // Remember the UI language the account was created in, so every later
    // email (welcome mail included) arrives in that language.
    const requestLanguage = getRequestLanguage(req);
    if (requestLanguage && requestLanguage !== user.languagePreference) {
      try {
        const updated = await storage.updateUser(user.id, { languagePreference: requestLanguage });
        user.languagePreference = updated.languagePreference;
      } catch (langError) {
        console.error('[Register] Failed to store language preference:', langError);
      }
    }

    try {
      const verificationToken = await storage.createEmailVerificationToken(user.id);
      const { getBaseUrl } = await import('../utils/baseUrl');
      const baseUrl = getBaseUrl();
      const verificationLink = `${baseUrl}/email-bestaetigen/${verificationToken.token}`;
      
      emailService.sendWelcomeEmail(user.email, user.name, verificationLink, getRequestLanguage(req))
        .then(() => console.log(`[Welcome Email] Sent to ${user.email}`))
        .catch((emailError) => console.error(`[Welcome Email] Failed to send to ${user.email}:`, emailError));
    } catch (emailError) {
      console.error('Failed to create verification token or send welcome email:', emailError);
    }

    req.session.regenerate((regenerateErr) => {
      if (regenerateErr) {
        console.error('Session regenerate error:', regenerateErr);
        return res.status(500).json({ error: 'Interner Fehler' });
      }
      req.session.userId = user.id;
      req.session.save((err) => {
        if (err) {
          console.error('Session save error:', err);
          return res.status(500).json({ error: 'Interner Fehler' });
        }
        res.json({ user: authService.sanitizeUser(user) });
      });
    });
  } catch (error) {
    // Validation errors should not be logged as server errors;
    // they are expected when input is invalid.
    if (error instanceof z.ZodError) {
      return res
        .status(400)
        .json({ error: 'Ungültige Eingabe', details: error.errors });
    }

    console.error('Register error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Verify email address
router.get('/verify-email/:token', async (req, res) => {
  try {
    const { token } = req.params;
    
    const verificationToken = await storage.getEmailVerificationToken(token);
    if (!verificationToken) {
      return res.status(400).json({ 
        error: 'Ungültiger oder abgelaufener Verifizierungslink',
        expired: true 
      });
    }
    
    await storage.verifyEmail(verificationToken.userId);
    await storage.deleteEmailVerificationToken(token);
    
    res.json({ success: true, message: 'E-Mail-Adresse wurde erfolgreich bestätigt' });
  } catch (error) {
    console.error('Email verification error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Resend verification email
router.post('/resend-verification', requireAuth, async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Nicht autorisiert' });
    }
    
    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }
    
    if (user.emailVerified) {
      return res.status(400).json({ error: 'E-Mail-Adresse bereits bestätigt' });
    }
    
    const verificationToken = await storage.createEmailVerificationToken(user.id);
    const { getBaseUrl } = await import('../utils/baseUrl');
    const baseUrl = getBaseUrl();
    const verificationLink = `${baseUrl}/email-bestaetigen/${verificationToken.token}`;
    
    await emailService.sendWelcomeEmail(user.email, user.name, verificationLink, getRequestLanguage(req));
    
    res.json({ success: true, message: 'Bestätigungslink wurde erneut gesendet' });
  } catch (error) {
    console.error('Resend verification error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Build the Keycloak RP-initiated logout (end-session) URL so the browser can
// terminate the IdP SSO session, not just the local app session.
// Gated behind SSO_SINGLE_LOGOUT=true (default: off) because the
// post_logout_redirect_uri must be registered in the Keycloak client; an
// unregistered URI makes Keycloak show an error page instead of returning.
async function buildKeycloakLogoutUrl(): Promise<string | null> {
  if (process.env.SSO_SINGLE_LOGOUT?.toLowerCase() !== 'true') {
    console.log('[SLO] skipped: SSO_SINGLE_LOGOUT is not "true"');
    return null;
  }
  if (!authService.isKeycloakEnabled()) {
    console.log('[SLO] skipped: Keycloak is not enabled');
    return null;
  }

  const cfg = authService.getDisplayConfig();
  if (!cfg.issuerUrl || !cfg.clientId) {
    console.log('[SLO] skipped: missing issuerUrl or clientId', { issuerUrl: cfg.issuerUrl, clientId: cfg.clientId });
    return null;
  }

  const { getBaseUrl } = await import('../utils/baseUrl');
  // Land on the public homepage after SSO logout, not the login page.
  const postLogoutRedirectUri = getBaseUrl();
  const endSession = `${cfg.issuerUrl.replace(/\/+$/, '')}/protocol/openid-connect/logout`;
  return `${endSession}?post_logout_redirect_uri=${encodeURIComponent(postLogoutRedirectUri)}&client_id=${encodeURIComponent(cfg.clientId)}`;
}

// Logout
router.post('/logout', async (req, res) => {
  // Only Keycloak-provisioned sessions get single-logout; local accounts are unaffected.
  let keycloakLogoutUrl: string | null = null;
  try {
    const userId = req.session?.userId;
    if (userId) {
      const user = await storage.getUser(userId);
      if (user?.provider === 'keycloak') {
        keycloakLogoutUrl = await buildKeycloakLogoutUrl();
        console.log('[SLO] keycloak session logout, url =', keycloakLogoutUrl);
      } else {
        console.log('[SLO] not a keycloak session, provider =', user?.provider);
      }
    }
  } catch (err) {
    console.error('Logout: failed to build Keycloak logout URL:', err);
  }

  req.session.destroy((err: Error | null) => {
    if (err) {
      console.error('Logout error:', err);
      return res.status(500).json({ error: 'Fehler beim Abmelden' });
    }
    res.json({ success: true, keycloakLogoutUrl: keycloakLogoutUrl ?? undefined });
  });
});

// Public: current password policy (needed by frontend for real-time validation)
router.get('/password-policy', async (_req, res) => {
  try {
    const customization = await storage.getCustomizationSettings();
    res.json(customization.passwordPolicy);
  } catch (error) {
    console.error('Password policy fetch error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Request password reset (for local accounts, with rate limiting)
router.post('/request-password-reset', passwordResetRateLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'E-Mail-Adresse erforderlich' });
    }

    const user = await storage.getUserByEmail(email.toLowerCase().trim());
    
    // Always return success to prevent email enumeration
    if (!user || user.provider !== 'local') {
      console.log(`[Password Reset] Request for non-existent or non-local user: ${email}`);
      return res.json({ success: true, message: 'Falls ein Konto mit dieser E-Mail existiert, wurde eine E-Mail gesendet.' });
    }

    const resetToken = await storage.createPasswordResetToken(user.id);
    const { getBaseUrl } = await import('../utils/baseUrl');
    const baseUrl = getBaseUrl();
    const resetLink = `${baseUrl}/passwort-zuruecksetzen/${resetToken.token}`;

    // Send email asynchronously - don't wait for it to complete
    emailService.sendPasswordResetEmail(user.email, resetLink, user.name, getRequestLanguage(req))
      .then(() => console.log(`[Password Reset] Email sent to ${user.email}`))
      .catch((emailError) => console.error(`[Password Reset] Failed to send email to ${user.email}:`, emailError));
    
    res.json({ success: true, message: 'Falls ein Konto mit dieser E-Mail existiert, wurde eine E-Mail gesendet.' });
  } catch (error) {
    console.error('Password reset request error:', error);
    res.json({ success: true, message: 'Falls ein Konto mit dieser E-Mail existiert, wurde eine E-Mail gesendet.' });
  }
});

// Reset password with token
router.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token und neues Passwort erforderlich' });
    }

    const resetCustomization = await storage.getCustomizationSettings();
    const resetPolicyErrors = validatePasswordAgainstPolicy(newPassword, resetCustomization.passwordPolicy);
    if (resetPolicyErrors.length > 0) {
      return res.status(400).json({ error: resetPolicyErrors[0] });
    }

    const resetToken = await storage.getPasswordResetToken(token);
    if (!resetToken) {
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Link' });
    }

    const user = await storage.getUser(resetToken.userId);
    if (!user) {
      return res.status(400).json({ error: 'Benutzer nicht gefunden' });
    }

    // Hash new password and update user
    const bcrypt = await import('bcryptjs');
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await storage.updateUser(user.id, { passwordHash: hashedPassword });

    // Mark token as used
    await storage.markPasswordResetTokenUsed(token);

    // Send notification email
    emailService.sendPasswordChangedEmail(user.email, user.name, getRequestLanguage(req))
      .catch((emailError) => console.error(`[Password Changed] Failed to send notification to ${user.email}:`, emailError));

    res.clearCookie('polly.sid', { path: '/' });

    if (req.session?.userId) {
      req.session.destroy((sessionError) => {
        if (sessionError) {
          console.error('Password reset logout error:', sessionError);
        }
        res.json({ success: true, message: 'Passwort wurde erfolgreich zurückgesetzt' });
      });
      return;
    }

    res.json({ success: true, message: 'Passwort wurde erfolgreich zurückgesetzt' });
  } catch (error) {
    console.error('Password reset error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Change password (authenticated users)
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Nicht autorisiert' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Aktuelles und neues Passwort erforderlich' });
    }

    const user = await storage.getUser(userId);
    if (!user || user.provider !== 'local') {
      return res.status(400).json({ error: 'Passwort kann nur für lokale Konten geändert werden' });
    }

    // Verify current password
    const bcrypt = await import('bcryptjs');
    if (!user.passwordHash) {
      return res.status(400).json({ error: 'Kein Passwort gesetzt' });
    }
    const isValid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!isValid) {
      return res.status(400).json({ error: 'Aktuelles Passwort ist falsch' });
    }

    const changeCustomization = await storage.getCustomizationSettings();
    const changePolicyErrors = validatePasswordAgainstPolicy(newPassword, changeCustomization.passwordPolicy);
    if (changePolicyErrors.length > 0) {
      return res.status(400).json({ error: changePolicyErrors[0] });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const updateData: Record<string, any> = { passwordHash: hashedPassword };
    if (user.isInitialAdmin) {
      updateData.isInitialAdmin = false;
    }
    await storage.updateUser(user.id, updateData);

    // Send notification email
    emailService.sendPasswordChangedEmail(user.email, user.name, getRequestLanguage(req))
      .catch((emailError) => console.error(`[Password Changed] Failed to send notification to ${user.email}:`, emailError));

    res.json({ success: true, message: 'Passwort wurde erfolgreich geändert' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Request email change
router.post('/request-email-change', requireAuth, async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Nicht autorisiert' });
    }

    const { newEmail, password } = req.body;
    if (!newEmail || typeof newEmail !== 'string') {
      return res.status(400).json({ error: 'Neue E-Mail-Adresse erforderlich' });
    }

    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Passwort erforderlich' });
    }

    const emailSchema = z.string().email();
    try {
      emailSchema.parse(newEmail);
    } catch {
      return res.status(400).json({ error: 'Ungültiges E-Mail-Format' });
    }

    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    }

    // Verify current password
    if (!user.passwordHash) {
      return res.status(400).json({ error: 'Passwort-Authentifizierung nicht verfügbar' });
    }

    const bcrypt = await import('bcryptjs');
    const passwordValid = await bcrypt.compare(password, user.passwordHash);
    if (!passwordValid) {
      return res.status(401).json({ error: 'Falsches Passwort' });
    }

    // Check if new email is already in use
    const existingUser = await storage.getUserByEmail(newEmail.toLowerCase().trim());
    if (existingUser) {
      return res.status(400).json({ error: 'Diese E-Mail-Adresse wird bereits verwendet' });
    }

    // Create email change token
    const emailChangeToken = await storage.createEmailChangeToken(userId, newEmail.toLowerCase().trim());
    const { getBaseUrl } = await import('../utils/baseUrl');
    const baseUrl = getBaseUrl();
    const confirmLink = `${baseUrl}/email-bestaetigen/${emailChangeToken.token}`;

    // The link goes to the new address, in the spelling the token stores: only
    // someone who reads mail there can confirm it.
    await emailService.sendEmailChangeConfirmation(
      { currentEmail: user.email, newEmail: emailChangeToken.newEmail, confirmLink },
      getRequestLanguage(req)
    );

    res.json({ success: true, message: 'Bestätigungs-E-Mail wurde gesendet' });
  } catch (error) {
    console.error('Email change request error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Confirm email change
router.post('/confirm-email-change', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: 'Token erforderlich' });
    }

    const emailChangeToken = await storage.getEmailChangeToken(token);
    if (!emailChangeToken) {
      return res.status(400).json({ error: 'Ungültiger oder abgelaufener Link' });
    }

    const user = await storage.getUser(emailChangeToken.userId);
    if (!user) {
      return res.status(400).json({ error: 'Benutzer nicht gefunden' });
    }

    // Update email
    await storage.updateUser(user.id, { email: emailChangeToken.newEmail });
    await storage.markEmailChangeTokenUsed(token);

    res.json({ success: true, message: 'E-Mail-Adresse wurde erfolgreich geändert' });
  } catch (error) {
    console.error('Email change confirmation error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Keycloak OAuth flow - initiate
router.get('/keycloak', async (req, res) => {
  try {
    if (!authService.isKeycloakEnabled()) {
      return res.status(404).json({ error: 'Keycloak nicht konfiguriert' });
    }

    const redirect = typeof req.query.redirect === 'string' ? req.query.redirect : null;
    req.session.keycloakReturnTo =
      redirect && redirect.startsWith('/') && !redirect.startsWith('//') && !redirect.startsWith('/anmelden')
        ? redirect
        : '/';

    // A browser redirect carries no language header, so the client passes its
    // UI language as a query parameter; a new account starts in that language.
    req.session.keycloakLanguage = normalizeEmailLanguage(req.query.lang);

    const { authUrl, codeVerifier, state } = await authService.initiateKeycloakLogin(req);
    req.session.keycloakCodeVerifier = codeVerifier;
    req.session.keycloakState = state;
    
    req.session.save((err) => {
      if (err) {
        console.error('Session save error:', err);
        return res.status(500).json({ error: 'Interner Fehler' });
      }
      res.redirect(authUrl);
    });
  } catch (error) {
    console.error('Keycloak auth error:', error);
    res.status(500).json({ error: 'Interner Fehler' });
  }
});

// Keycloak OAuth callback
router.get('/keycloak/callback', async (req, res) => {
  try {
    if (!authService.isKeycloakEnabled()) {
      return res.status(404).json({ error: 'Keycloak nicht konfiguriert' });
    }

    const { code, state } = req.query;
    if (!code || typeof code !== 'string') {
      return res.redirect('/?error=no_code');
    }

    // Verify state
    if (state !== req.session.keycloakState) {
      return res.redirect('/?error=invalid_state');
    }

    const codeVerifier = req.session.keycloakCodeVerifier;
    if (!codeVerifier) {
      return res.redirect('/?error=no_verifier');
    }

    const user = await authService.handleKeycloakCallback(code, codeVerifier, req);
    if (!user) {
      return res.redirect('/?error=auth_failed');
    }

    // Clear Keycloak session data and regenerate session to prevent fixation
    const keycloakUserId = user.id;
    const keycloakReturnTo =
      typeof req.session.keycloakReturnTo === 'string' &&
      req.session.keycloakReturnTo.startsWith('/') &&
      !req.session.keycloakReturnTo.startsWith('//')
        ? req.session.keycloakReturnTo
        : '/';

    // Keycloak proves the primary identity, but it must not bypass an app-level
    // TOTP factor that the user already enrolled. Keep the documented
    // MFA_ADMIN_REQUIRED=false break-glass exception limited to administrators.
    const requiresMfaChallenge = requiresTotpChallenge(user);
    const mfaLoginUrl =
      keycloakReturnTo === '/'
        ? '/anmelden?mfa=verify'
        : `/anmelden?mfa=verify&redirect=${encodeURIComponent(keycloakReturnTo)}`;

    req.session.regenerate((err) => {
      if (err) {
        console.error('Session regeneration error:', err);
        return res.redirect('/?error=session_error');
      }

      if (requiresMfaChallenge) {
        req.session.pendingMfaUserId = keycloakUserId;
        return req.session.save((saveErr) => {
          if (saveErr) {
            console.error('Session save error:', saveErr);
            return res.redirect('/?error=session_error');
          }
          return res.redirect(mfaLoginUrl);
        });
      }

      req.session.userId = keycloakUserId;
      req.session.lastActivity = Date.now();
      req.session.save((saveErr) => {
        if (saveErr) {
          console.error('Session save error:', saveErr);
          return res.redirect('/?error=session_error');
        }
        res.redirect(keycloakReturnTo);
      });
    });
  } catch (error) {
    console.error('Keycloak callback error:', error);
    res.redirect('/?error=auth_error');
  }
});

// ============================================================
// MFA / TOTP Endpoints
// ============================================================

// GET /mfa/status — current user's MFA status (requires auth)
router.get('/mfa/status', requireAuth, async (req, res) => {
  try {
    const userId = await extractUserId(req);
    const user = await storage.getUser(userId!);
    if (!user) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    return res.json({ enabled: user.totpEnabled });
  } catch {
    return res.status(500).json({ error: 'Interner Fehler' });
  }
});

// POST /mfa/setup-init — generate TOTP secret + QR code (requires auth or pending session)
router.post('/mfa/setup-init', async (req, res) => {
  try {
    const userId = req.session?.userId ?? req.session?.pendingMfaUserId;
    if (!userId) return res.status(401).json({ error: 'Nicht authentifiziert' });

    const user = await storage.getUser(userId);
    if (!user) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    if (user.totpEnabled) return res.status(400).json({ error: 'MFA ist bereits aktiviert' });

    const secret = generateTotpSecret();
    const customization = await storage.getCustomizationSettings();
    const siteName = customization.branding?.siteName || 'Polly';
    const qrCode = await generateTotpQrCode(user.email, secret, siteName);

    // Temporarily store secret in session until confirmed
    (req.session as any).pendingTotpSecret = secret;
    await new Promise<void>((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );

    return res.json({ secret, qrCode });
  } catch {
    return res.status(500).json({ error: 'Interner Fehler' });
  }
});

// POST /mfa/setup-confirm — verify TOTP code and enable MFA
router.post('/mfa/setup-confirm', async (req, res) => {
  try {
    const userId = req.session?.userId ?? req.session?.pendingMfaUserId;
    if (!userId) return res.status(401).json({ error: 'Nicht authentifiziert' });

    const { token } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'TOTP-Code fehlt' });
    }

    const secret = (req.session as any).pendingTotpSecret;
    if (!secret) return res.status(400).json({ error: 'Kein laufendes MFA-Setup gefunden' });

    if (!verifyTotpToken(token.replace(/\s/g, ''), secret)) {
      return res.status(400).json({ error: 'Ungültiger TOTP-Code' });
    }

    await storage.updateUser(userId, { totpSecret: secret, totpEnabled: true, mfaRequired: false });
    delete (req.session as any).pendingTotpSecret;

    // If this was a forced-setup flow (admin must configure MFA), complete login now
    if (!req.session.userId && req.session.pendingMfaUserId) {
      const setupUserId = req.session.pendingMfaUserId;
      await new Promise<void>((resolve, reject) =>
        req.session.regenerate((err) => (err ? reject(err) : resolve()))
      );
      req.session.userId = setupUserId;
      await new Promise<void>((resolve, reject) =>
        req.session.save((err) => (err ? reject(err) : resolve()))
      );
      const updatedUser = await storage.getUser(setupUserId);
      return res.json({ success: true, user: updatedUser ? authService.sanitizeUser(updatedUser) : null });
    }

    await new Promise<void>((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: 'Interner Fehler' });
  }
});

// POST /mfa/validate — second step: validate TOTP during login
router.post('/mfa/validate', async (req, res) => {
  try {
    const pendingUserId = req.session?.pendingMfaUserId;
    if (!pendingUserId) {
      return res.status(400).json({ error: 'Kein ausstehender MFA-Login' });
    }

    // Rate limiting: failed MFA attempts share the same lockout as login failures
    const clientIp = req.ip || 'unknown';
    const mfaRateLimitKey = `mfa:${pendingUserId}`;
    const rateLimitCheck = await loginRateLimiter.checkRateLimit(mfaRateLimitKey, clientIp);
    if (!rateLimitCheck.allowed) {
      return res.status(429).json({
        error: rateLimitCheck.message || 'Zu viele Anmeldeversuche',
        retryAfter: rateLimitCheck.retryAfter,
      });
    }

    const { token } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'TOTP-Code fehlt' });
    }

    const user = await storage.getUser(pendingUserId);
    if (!user || !user.totpSecret || !user.totpEnabled) {
      return res.status(400).json({ error: 'MFA nicht konfiguriert' });
    }

    const cleanToken = token.replace(/\s/g, '');

    // Anti-replay: reject a TOTP code that has already been used in this time window
    if (user.lastUsedTotpToken && user.lastUsedTotpToken === cleanToken) {
      await loginRateLimiter.recordFailedAttempt(mfaRateLimitKey, clientIp);
      return res.status(401).json({ error: 'Dieser TOTP-Code wurde bereits verwendet' });
    }

    if (!verifyTotpToken(cleanToken, user.totpSecret)) {
      await loginRateLimiter.recordFailedAttempt(mfaRateLimitKey, clientIp);
      return res.status(401).json({ error: 'Ungültiger TOTP-Code' });
    }

    // Mark token as used before completing the session upgrade
    await storage.updateUser(user.id, { lastUsedTotpToken: cleanToken });
    await loginRateLimiter.recordSuccessfulLogin(mfaRateLimitKey, clientIp);

    // Complete the login
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve()))
    );
    req.session.userId = user.id;
    await new Promise<void>((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );

    return res.json({ user: authService.sanitizeUser(user) });
  } catch {
    return res.status(500).json({ error: 'Interner Fehler' });
  }
});

// POST /mfa/disable — disable MFA (requires TOTP code or current password as fallback)
router.post('/mfa/disable', requireAuth, async (req, res) => {
  try {
    const userId = await extractUserId(req);
    const user = await storage.getUser(userId!);
    if (!user) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
    if (!user.totpEnabled) return res.status(400).json({ error: 'MFA ist nicht aktiviert' });

    // Policy check: when adminMfaRequired is active, admins cannot self-service-disable MFA.
    // Doing so would circumvent the organisational security policy. Another admin must use
    // the admin panel to reset MFA (e.g. when the admin loses their authenticator device).
    const disableCustomization = await storage.getCustomizationSettings();
    const adminMfaPolicy = getEffectiveAdminMfaRequired(disableCustomization.mfa?.adminMfaRequired ?? false);
    if (adminMfaPolicy && user.role === 'admin') {
      return res.status(403).json({
        error: 'MFA-Deaktivierung nicht erlaubt: Die Admin-MFA-Pflicht ist aktiv. Wenden Sie sich an einen anderen Administrator.',
        code: 'ADMIN_MFA_POLICY_ACTIVE',
      });
    }

    const { token, password } = req.body;

    if (token) {
      const cleanToken = String(token).replace(/\s/g, '');
      // Anti-replay: reject a TOTP code that has already been used in this time window
      if (user.lastUsedTotpToken && user.lastUsedTotpToken === cleanToken) {
        return res.status(400).json({ error: 'Dieser TOTP-Code wurde bereits verwendet' });
      }
      if (!verifyTotpToken(cleanToken, user.totpSecret!)) {
        return res.status(400).json({ error: 'Ungültiger TOTP-Code' });
      }
      await storage.updateUser(userId!, { lastUsedTotpToken: cleanToken });
    } else if (password) {
      const valid = await bcrypt.compare(String(password), user.passwordHash!);
      if (!valid) return res.status(400).json({ error: 'Ungültiges Passwort' });
    } else {
      return res.status(400).json({ error: 'TOTP-Code oder Passwort erforderlich' });
    }

    await storage.updateUser(userId!, { totpSecret: null, totpEnabled: false, lastUsedTotpToken: null });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: 'Interner Fehler' });
  }
});

export default router;
