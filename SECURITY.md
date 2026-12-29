# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.1.x   | :white_check_mark: |

## Reporting a Vulnerability

**Please report security vulnerabilities to:** polly@kita.bayern

**Do NOT open public issues for security vulnerabilities.**

### What to Include

When reporting a vulnerability, please include:

- Description of the vulnerability
- Steps to reproduce the issue
- Potential impact assessment
- Any suggested fixes (optional)

### Response Timeline

| Action | Timeframe |
|--------|-----------|
| Initial response | 48 hours |
| Status update | 5 business days |
| Resolution target | 30 days (critical), 90 days (non-critical) |

## Security Features

Polly implements the following security measures:

- **Session-based authentication** with PostgreSQL-backed session store; changing the password or the second factor (by the user, by a reset link or by an admin) ends every other session of the account; a new password also ends every reset link and every e-mail change link mailed before
- **Sessions end with the identity provider session** — with OpenID Connect sign-in, a session that ends at the provider (signed out elsewhere, ended by an administrator, account locked) ends in Polly too: back-channel logout at `/api/v1/idm/backchannel-logout`, every logout token checked against the provider's published keys (asymmetric algorithms only, issuer, audience, fresh `iat`, logout event, no `nonce`). Signing out of a provider session also ends the provider session (`id_token_hint`); see [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)
- **Bcrypt password hashing** with salt rounds
- **CSRF protection** via SameSite=Lax cookies
- **Rate limiting** on login, registration, and API endpoints
- **Server-side validation** with Zod schemas
- **HTTP-only secure session cookies**
- **Role-based access control** (User, Admin, Manager)
- **AI API key proxying** — Keys stored server-side only, never exposed to frontend
- **Permissions-Policy headers** — Microphone restricted to same-origin, camera/geolocation/payment disabled
- **Audio upload validation** — Voice transcription follows the AI access rules (feature enabled, role or guest access allowed, hourly quota) and a per-client rate limit; both are checked before the upload is read. Only audio files up to 25 MB are accepted
- **Session secret check** — With `NODE_ENV=production`, Polly logs `[SECURITY]` at startup when `SESSION_SECRET` is missing, shorter than 32 characters or one of the publicly known defaults from this repository
- **Dependency audit gate** — CI fails on high or critical `npm audit` findings that are not listed, with a reason and an expiry date, in `scripts/audit-allowlist.json`
- **Hardened PDF export** — Poll titles, option texts, participant names, branding values and test-report fields are HTML-escaped before Chromium renders them; only allow-listed Markdown is rendered in descriptions. Links must be http(s), images must be inline `data:` images or an https logo. The render page runs with JavaScript disabled and aborts every network request except inline resources and an explicitly configured https logo; uploaded logos are inlined from disk. Chromium's own sandbox is disabled by default for Docker compatibility, but self-hosters can enable it with `PDF_CHROMIUM_SANDBOX=true` when host user namespaces and container seccomp settings permit it (see `docs/SELF-HOSTING.md#enable-the-chromium-sandbox`)
- **Test mode gate** — The E2E `X-Test-Mode` header is ignored unless `ENABLE_TEST_MODE=true` and a `TEST_MODE_SECRET` of at least 32 characters are both set; the header is compared in constant time and there is no default secret

## Security Best Practices for Self-Hosting

1. **Change default admin credentials** immediately after installation, and set `SESSION_SECRET`, `POSTGRES_PASSWORD` and `ADMIN_PASSWORD` yourself before going live: the zero-config `docker compose up` uses public defaults that are meant for local evaluation only
2. **Use HTTPS** in production (configure reverse proxy with TLS)
3. **Keep dependencies updated** regularly
4. **Restrict database access** to application server only — the bundled PostgreSQL and ClamAV containers are published on `127.0.0.1` only; leave `POSTGRES_BIND_ADDRESS` unset unless another host must reach the database, and set a strong `POSTGRES_PASSWORD` first
5. **Configure firewall rules** appropriately
6. **Keep the container log** if you need a record of access — Polly has no audit log and no setting for one. It writes one line per API request to its standard output (method, path, status code, duration). The path is written as the pattern of its route, for example `/api/v1/polls/admin/:token`: the line holds neither the token of a poll or of an edit link nor anything of the answer. Collect and retain that log with the tooling of your platform
7. **Protect AI API keys** — Use environment variables, never commit keys to source control
8. **Monitor AI usage** — Check admin panel for unusual AI request patterns
9. **Never enable test mode in production** — Do not set `ENABLE_TEST_MODE` or `TEST_MODE_SECRET`. Existing installations that set `TEST_MODE_SECRET` (e.g. from an older `docker-compose.yml`) should remove both variables. If test mode is active with `NODE_ENV=production`, Polly logs `[SECURITY] Test mode is enabled` at startup

## Acknowledgments

We appreciate responsible disclosure and will acknowledge security researchers who report valid vulnerabilities (with permission) in our release notes.
