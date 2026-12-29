# Polly - Self-Hosting Guide

This guide covers deploying Polly on your own infrastructure, including universities, government organizations, and private data centers.

## Table of Contents

1. [Quick Start](#quick-start)
2. [Prerequisites](#prerequisites)
3. [Deployment Options](#deployment-options)
4. [Configuration](#configuration)
5. [Security Hardening](#security-hardening)
6. [Reverse Proxy Setup](#reverse-proxy-setup)
7. [Backup & Recovery](#backup--recovery)
8. [Monitoring](#monitoring)
9. [Troubleshooting](#troubleshooting)

---

## Quick Start

```bash
# Download the pinned release configuration and create your local settings
git clone --branch v0.1.0-beta.12 --depth 1 https://github.com/manfredsteger/polly.git
cd polly
cp .env.example .env
# Set POSTGRES_PASSWORD, SESSION_SECRET and ADMIN_PASSWORD in .env

# Start the public beta image
docker compose -f docker-compose.image.yml up -d

# Open http://localhost:3080
```

The application auto-configures PostgreSQL and applies the database schema on first start.
Use the versioned image tag in `docker-compose.image.yml` for reproducible
deployments. The moving `:beta` tag is suitable for evaluation only.

---

## Prerequisites

### Docker Deployment (Recommended)

- Docker 20.10+
- Docker Compose V2+ (included with Docker Desktop)
- 2 GB RAM minimum
- 10 GB disk space

### Manual Deployment

- Node.js 22 LTS or higher
- PostgreSQL 15 or higher
- npm 10+

---

## Deployment Options

### Option 1: Docker Compose (Recommended)

Best for: Small to medium deployments, quick evaluation

```bash
# Source checkout: production with custom settings
git clone --branch v0.1.0-beta.12 --depth 1 https://github.com/manfredsteger/polly.git
cd polly
cp .env.example .env
nano .env  # Configure your settings

docker compose up -d
```

For the published Docker image (without a local source checkout), use
`docker-compose.image.yml` from this repository:

```bash
git clone --branch v0.1.0-beta.12 --depth 1 https://github.com/manfredsteger/polly.git
cd polly
cp .env.example .env
# Set POSTGRES_PASSWORD, SESSION_SECRET and ADMIN_PASSWORD to strong values
docker compose -f docker-compose.image.yml up -d
```

### Option 2: Docker with External Database

Best for: Organizations with existing PostgreSQL infrastructure

```bash
# Preferred: use the pinned image Compose file without a bundled PostgreSQL container
git clone --branch v0.1.0-beta.12 --depth 1 https://github.com/manfredsteger/polly.git
cd polly
cp .env.example .env
# Set DATABASE_URL, SESSION_SECRET and ADMIN_PASSWORD in .env
docker compose -f docker-compose.image.external-db.yml up -d

# Alternatively, run the container directly
docker run -d \
  --name polly \
  -p 3080:5000 \
  -e DATABASE_URL=postgresql://user:pass@your-db-host:5432/polly \
  -e SESSION_SECRET=your-secure-secret \
  -v polly-uploads:/app/uploads \
  manfredsteger/polly:0.1.0-beta.12
```

### Option 3: Portainer

On an x86_64 or ARM64 host, create a **Stack** in Portainer and point it to the
`v0.1.0-beta.12` release's `docker-compose.image.yml`, or paste its contents into the web
editor. Add the following environment values in Portainer's stack settings
before deploying:

```dotenv
POSTGRES_PASSWORD=use-a-long-random-password
SESSION_SECRET=use-openssl-rand-base64-32
ADMIN_PASSWORD=choose-a-unique-admin-password
APP_URL=https://poll.example.com
```

Portainer stores named volumes declared by the stack. Do not remove
`postgres_data` or `uploads_data` when updating the stack.

### Option 4: Synology Container Manager

1. In **Container Manager → Project**, create a project and import
   `docker-compose.image.yml` from the `v0.1.0-beta.12` release.
2. Create a `.env` file next to it containing the four variables shown in the
   Portainer example.
3. Deploy the project, then open `http://<nas-hostname>:3080`.
4. For external access, place the project behind Synology's reverse proxy,
   set `APP_URL` to the public HTTPS address, and set `FORCE_HTTPS=true`.

The release image is built for both `linux/amd64` and `linux/arm64`. Check the
CPU architecture of older Synology models before deploying; unsupported
architectures cannot run the prebuilt image.

### Option 5: Kubernetes / Helm

Best for: Large-scale enterprise deployments

```yaml
# Example Kubernetes deployment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: polly
spec:
  replicas: 2
  selector:
    matchLabels:
      app: polly
  template:
    metadata:
      labels:
        app: polly
    spec:
      containers:
      - name: polly
        image: polly:latest
        ports:
        - containerPort: 5000
        env:
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: polly-secrets
              key: database-url
        - name: SESSION_SECRET
          valueFrom:
            secretKeyRef:
              name: polly-secrets
              key: session-secret
        volumeMounts:
        - name: uploads
          mountPath: /app/uploads
      volumes:
      - name: uploads
        persistentVolumeClaim:
          claimName: polly-uploads
```

### Option 6: Manual Deployment

Best for: Development, special requirements

```bash
# Install dependencies
npm ci --production

# Build frontend
npm run build

# Push database schema
npm run db:push

# Start server
npm start
```

---

### Test database in Kubernetes or Rancher

This is optional for normal application operation, but required to run
database-backed tests from the admin panel. Use the [testing guide](../TESTING.md#automated-tests-and-database-isolation)
to create a dedicated PostgreSQL login/database and initialize its schema.
No production data copy is needed.

The existing PostgreSQL instance can host both databases on its existing PVC,
subject to available capacity. A PVC is storage, not a database. Do not replace
or delete the application PVC. Tests on the same instance share its resources.

1. Locate the PostgreSQL Service and have a database administrator create
   `polly_test` and its dedicated login. Verify access restrictions.
2. In the **application namespace**, create a Secret named `polly-test-database`
   with a `TEST_DATABASE_URL` key containing the test connection string. Use the
   PostgreSQL Service hostname, not a temporary pod IP. Do not commit credentials.
3. Edit the Polly workload (or its Helm/GitOps source) and add this environment
   entry to the application container, preserving its existing `DATABASE_URL`:

   ```yaml
   - name: TEST_DATABASE_URL
     valueFrom:
       secretKeyRef:
         name: polly-test-database
         key: TEST_DATABASE_URL
   ```

4. Configure `TEST_DATABASE_SSL` if required and roll out the updated workload.
5. In Rancher, open **Execute Shell** on the **Polly application container**.
   Verify the test database name and run the schema initialization command from
   the testing guide. If the image lacks tooling, use a job/container built from
   the same application version with the schema files and `drizzle-kit`.
6. Open **Admin → Tests → Run Tests**. Without a safe test URL the run is blocked;
   the rest of the application continues working.

Rancher menu labels vary by version. PostgreSQL creation commands run in `psql`
on the database server; Node/npm schema commands run in the application container.

## Configuration

### Required Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection URL | `postgresql://user:pass@host:5432/db` |
| `SESSION_SECRET` | Session encryption key (min 32 chars) | `your-secure-random-string` |

### External Database (Managed PostgreSQL)

If you use a managed or external PostgreSQL instance (e.g. AWS RDS, Azure Database, GWDG, Hetzner), you only need to set the `DATABASE_URL` environment variable. The entrypoint script automatically parses host and port from the URL using Node.js — special characters in passwords (`:`, `@`, `#`, URL-encoded like `%40`) are handled correctly.

```bash
# .env
DATABASE_URL=postgresql://user:pass@your-db-host:5432/polly
SESSION_SECRET=your-secure-random-string
```

- **PostgreSQL 14+ recommended**
- The bundled PostgreSQL port is published on `127.0.0.1` only. Set `POSTGRES_BIND_ADDRESS=0.0.0.0` if another host must reach the database, and set a strong `POSTGRES_PASSWORD` first.
- The `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` variables are only used by the bundled docker-compose PostgreSQL service — they are ignored when `DATABASE_URL` is set directly
- SSL connections are supported via query parameters: `?sslmode=require`

#### Using docker-compose with an external database

To use an external database, start only the `app` service (skip the bundled `postgres` container) and pass `DATABASE_URL` directly:

```bash
DATABASE_URL=postgresql://user:pass@your-db-host:5432/polly \
  docker compose up -d app
```

Alternatively, create a `docker-compose.override.yml` to override the database connection:

```yaml
# docker-compose.override.yml
services:
  app:
    depends_on: []
    environment:
      DATABASE_URL: postgresql://user:pass@your-db-host:5432/polly
```

Then start with `docker compose up -d app` (omit the `postgres` service).

### Application URL

| Variable | Description | Example |
|----------|-------------|---------|
| `APP_URL` | Public URL of your application (required for OIDC, emails, sharing) | `https://poll.example.com` |

> **Note:** `BASE_URL` and `VITE_APP_URL` are supported as deprecated aliases for backward compatibility. Use `APP_URL` for new deployments.

### Email Configuration (Optional)

| Variable | Description | Example |
|----------|-------------|---------|
| `SMTP_HOST` | SMTP server hostname | `smtp.example.com` |
| `SMTP_PORT` | SMTP port | `587` |
| `SMTP_SECURE` | Use TLS (`true`/`false`) | `false` |
| `SMTP_USER` | SMTP username | `user@example.com` |
| `SMTP_PASSWORD` | SMTP password | `password` |
| `FROM_EMAIL` | Sender address for outgoing emails | `noreply@example.com` |
| `FROM_NAME` | Sender display name | `Polly` |

> **Legacy aliases:** `EMAIL_FROM` (same as `FROM_EMAIL`), `SMTP_PASS` (same as `SMTP_PASSWORD`)

### Initial Admin Account (Docker)

When running via Docker, a missing initial admin account is created on startup. Existing accounts are preserved.

| Variable | Description | Default |
|----------|-------------|---------|
| `ADMIN_USERNAME` | Admin username | `admin` |
| `ADMIN_EMAIL` | Admin email address | `admin@polly.local` |
| `ADMIN_PASSWORD` | Admin password | `Admin123!` |
| `SITE_NAME` | Website name (main part) | `Poll` |
| `SITE_NAME_ACCENT` | Accented part of the site name | `y` |
| `FAVICON_URL` | Public URL of a custom favicon (PNG/ICO/SVG). Also uploadable via Admin Panel | `https://example.com/favicon.png` |
| `LOGO_URL` | Public URL of a custom logo | `https://example.com/logo.png` |
| `PRIMARY_COLOR` | Primary brand colour (hex) | `#F97316` |
| `POLLY_COPYRIGHT_TEXT` | Footer copyright text (limited HTML: links, basic markup). When set, the admin form field is locked (read-only) | `© 2026 My Org` |
| `MFA_ADMIN_REQUIRED` | Emergency override: set to `false` to disable the admin MFA requirement at the server level, overriding the database setting. Useful when all admin accounts have lost their authenticator app. Remove or leave unset to use the value configured in the admin panel. | *(unset)* |

`ADMIN_*` values bootstrap a missing account only. Restarting or changing these
variables does not reset an existing password, MFA, role, or first-login flag,
including for Keycloak-linked accounts. Use normal account-management/recovery
flows to change existing credentials. A username/email conflict preserves the
existing account.

> **Security Warning:** Change the default admin credentials after first login, or set custom values via environment variables before starting.

### Guest Access & Administrator MFA

The Admin Panel can independently allow or block guest poll creation and guest
voting. Disabling guest voting prevents new guest votes and changes to existing
guest votes, while public poll links remain viewable.

When the administrator MFA policy is enabled, admins without MFA are prompted
to enroll before they can continue. `MFA_ADMIN_REQUIRED=false` is deliberately
an emergency-only deployment override: remove it after recovering administrator
access so the policy configured in the Admin Panel takes effect again.

### HTTPS / Secure Cookies

| Variable | Description | Default |
|----------|-------------|---------|
| `FORCE_HTTPS` | Force secure cookies behind a TLS-terminating reverse proxy. Set to `true` if your proxy terminates TLS but Polly itself runs on HTTP | auto-detected from `APP_URL` |

> **Note:** On plain-HTTP deployments (e.g. `http://localhost:3080`) do **not** set `FORCE_HTTPS=true` — browsers will silently discard the session cookie and users cannot log in.

### SSO via OIDC — Keycloak, Authentik & other providers (Optional)

| Variable | Description | Example |
|----------|-------------|---------|
| `KEYCLOAK_REALM` | Keycloak realm name (not needed when `KEYCLOAK_ISSUER_URL` is set) | `university` |
| `KEYCLOAK_CLIENT_ID` | Client ID | `polly` |
| `KEYCLOAK_CLIENT_SECRET` | Client secret | `secret-uuid` |
| `KEYCLOAK_AUTH_SERVER_URL` | Keycloak base URL (not needed when `KEYCLOAK_ISSUER_URL` is set) | `https://keycloak.example.com` |
| `KEYCLOAK_ISSUER_URL` | Full OIDC issuer URL. Takes precedence over the Keycloak-style `{server}/realms/{realm}` construction and enables generic OIDC providers such as Authentik | `https://auth.example.com/application/o/polly/` |
| `KEYCLOAK_ADMIN_CLIENT_ID` | Client ID for Keycloak Admin API calls (e.g. email-exists checks via client_credentials). Defaults to `KEYCLOAK_CLIENT_ID` if not set | — |
| `KEYCLOAK_ADMIN_CLIENT_SECRET` | Client secret for Keycloak Admin API calls. Defaults to `KEYCLOAK_CLIENT_SECRET` if not set | — |
| `SSO_BUTTON_LABEL` | Custom login button text (default: "Login with Keycloak"). Also configurable in Admin → Authentication | `Kita Hub Login` |
| `HIDE_LOGIN_FORM` | Hide the local username+password login form. Set to `true` when SSO is the primary login method | `false` |
| `SSO_SINGLE_LOGOUT` | Signing out of a session that was signed in through the provider also ends the provider session (end_session_endpoint of the discovery document, with `id_token_hint`). On by default when the provider names such an endpoint; `false` signs out of Polly only. `<APP_URL>` must be a "Valid post logout redirect URI" of the client | `true` |

> **Legacy alias:** `KEYCLOAK_URL` (same as `KEYCLOAK_AUTH_SERVER_URL`)

#### Sessions that end at the provider (back-channel logout)

When a session ends at the identity provider – the person signs out in
another application, an administrator ends the sessions, the account is
locked, the password is changed with "sign out everywhere" – the provider can
tell Polly from its server, and Polly ends the matching session at once
(OpenID Connect Back-Channel Logout 1.0). Without it, a Polly session runs on
until it is idle for 24 hours.

**What to enter at the provider.** In the Keycloak client of Polly, set
**Backchannel logout URL** to

```
<APP_URL>/api/v1/idm/backchannel-logout
```

and switch on **Backchannel logout session required**. Admin → Authentication
shows the exact address in the card of the Keycloak settings. Other providers
call the setting "back-channel logout URI" and "session required" (`sid`).

- The route lives under `/api/v1/idm`, apart from `/api/v1/auth` and
  `/api/v1/admin`: if your reverse proxy closes those two prefixes to the
  outside, the provider still reaches this one. It must be reachable from the
  provider's **server**; it carries no cookie and needs none.
- Polly checks every logout token against the keys the provider publishes
  (`jwks_uri` of its discovery document): signature with an asymmetric
  algorithm, issuer, audience (Polly's client ID), a fresh `iat` (five minutes,
  so the clocks of both servers must be roughly right), the back-channel logout event,
  `sid` or `sub`, no `nonce`. Anything else is refused with `400`.
- It has its own limit of 1200 calls per address in 15 minutes, enough for the
  burst a provider sends when an administrator signs everybody out.

**Signing in works without it.** If the address is not entered, the provider
sends no `sid`, or its keys cannot be fetched (Polly answers the provider
`503` then, and ends nothing), signing in through the provider works exactly
as before; sessions just do not end when they end at the provider.

**Sessions opened before the update** hold nothing of the provider session.
Polly cannot tell which provider session they belong to, so the first valid
logout token that names the account (`sub`) ends all of that account's
sessions without a provider `sid`, with or without a `sid` in the token. New
sign-ins keep `sub`, `sid` and the ID token, and a token for one `sid` ends
exactly that session; the account's other browsers stay signed in. Signing
out of a session opened before the update stays local to Polly (there is no
ID token for `id_token_hint`).

**Check that it works.** Sign in to Polly through the provider, then end that
session at the provider (in Keycloak: *Sessions* → *Sign out*, or sign out in
the account console). Polly's next request in that browser lands on the
signed-out start page. Admin → Authentication then shows *Last accepted call*
with the time and "session ended". *No call received yet* means the provider
never called (address not entered, or not reachable from the provider's
server); *Last refused call* names the class of the reason (for example
signature, issuer, audience, time). The server log has one line per call
(`[Back-channel logout] accepted: …` / `refused: …`), never with the token or
anything of the person.

A request of that browser that is still running while the session ends must
not write the session back; Polly remembers the ended sessions for that in the
memory of its process. When you run several Polly instances behind a load
balancer, a request running in one instance while another ends the session can
still write it back. A single instance – the usual set-up – is not affected.

> **Authentik example:** set `KEYCLOAK_ISSUER_URL=https://auth.example.com/application/o/polly/` plus `KEYCLOAK_CLIENT_ID` and `KEYCLOAK_CLIENT_SECRET` — `KEYCLOAK_REALM` and `KEYCLOAK_AUTH_SERVER_URL` are not required. Existing Keycloak setups keep working unchanged; role mapping supports `realm_access.roles`, `resource_access[client].roles`, and custom `role`/`roles` claims (configurable in Authentik via property mappers).

### ClamAV Virus Scanning (Optional)

Polly supports optional antivirus scanning of all uploaded files using ClamAV.

#### Starting ClamAV with Docker Compose

ClamAV is available as an optional Docker Compose profile. To enable it:

```bash
# Start Polly with ClamAV scanning enabled
docker compose --profile clamav up -d

# Or use the Makefile shortcut
make start-with-clamav
```

#### Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `CLAMAV_HOST` | ClamAV daemon host | `clamav` |
| `CLAMAV_PORT` | ClamAV daemon port | `3310` |
| `CLAMAV_ENABLED` | Enable scanning | `true` |

> **Configuration priority:** Explicit non-empty `CLAMAV_ENABLED`, `CLAMAV_HOST`, and `CLAMAV_PORT` values override the persisted **Admin → Security** scanner setting at runtime. Leave all three unset to manage ClamAV in the Admin Panel. In particular, set `CLAMAV_ENABLED=false` to deliberately disable a stale enabled database setting.

#### Features

- **Automatic Scanning**: All file uploads are scanned before being stored
- **Audit Trail**: Every scan (clean, infected, error) is logged to the database
- **Admin Dashboard**: View scan history with filtering by status, date, and search
- **Email Alerts**: Administrators receive instant email notifications when a virus is detected
- **Statistics**: Real-time overview of total scans, clean files, and detected threats

#### First Startup Notes

ClamAV requires downloading virus definitions on first start (approximately 400MB). This may take 2-5 minutes depending on your internet connection. The service is ready when healthcheck passes.

```bash
# Check ClamAV status
docker compose ps clamav

# View ClamAV logs
docker compose logs clamav
```

#### Kubernetes / External ClamAV

If you have an existing ClamAV deployment, simply configure the environment variables to point to your ClamAV daemon:

```yaml
env:
  - name: CLAMAV_HOST
    value: "clamav-service.antivirus.svc.cluster.local"
  - name: CLAMAV_PORT
    value: "3310"
  - name: CLAMAV_ENABLED
    value: "true"
```

### AI Assistant (Optional)

Polly includes an optional AI assistant that helps users create polls through natural language. It uses any OpenAI-compatible API (recommended: GWDG SAIA).

#### Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `AI_API_URL` | OpenAI-compatible API endpoint | `https://saia.2.rahtiapp.fi/v1` |
| `AI_API_KEY` | API key. When set via ENV, AI chat is **auto-enabled** without admin toggle | `your-api-key` |
| `AI_API_KEY_FALLBACK` | Fallback key (used on HTTP 429 rate limit) | `your-fallback-key` |
| `AI_MODEL` | AI model name | `llama-3.3-70b-instruct` |

#### Voice Input

The Docker image includes ffmpeg for voice input (WebM → MP3 audio conversion). No additional setup required.

#### GDPR Compliance

When using GWDG SAIA, all AI processing stays within European data centers (GDPR-compliant).

#### Docker Compose Example

```yaml
environment:
  - AI_API_URL=https://saia.2.rahtiapp.fi/v1
  - AI_API_KEY=your-api-key
```

### Instance-Specific Branding

Polly supports instance-specific branding (colors, logo, site name) that persists across deployments without being committed to git. This is useful for organizations running their own branded instance.

#### How It Works

1. **Default Theme** (`branding.default.json`): WCAG 2.1 AA compliant colors, shipped with the open-source repo
2. **Local Overrides** (`branding.local.json`): Your instance-specific branding, gitignored

On server startup, Polly loads `branding.local.json` if present, otherwise falls back to `branding.default.json`.

#### Setting Up Custom Branding

```bash
# Copy the example file
cp branding.local.example.json branding.local.json

# Edit with your branding
nano branding.local.json
```

#### Configuration File Structure

```json
{
  "theme": {
    "primaryColor": "#1A6C41",
    "secondaryColor": "#A1DBA3",
    "scheduleColor": "#7DB942",
    "surveyColor": "#1A6C41",
    "organizationColor": "#72BEB7"
  },
  "branding": {
    "siteName": "Your App",
    "siteNameAccent": "App",
    "logoUrl": "/uploads/your-logo.svg"
  },
  "footer": {
    "description": "Your organization description",
    "copyrightText": "© 2026 Your Organization",
    "links": [
      { "label": "Imprint", "url": "/imprint" },
      { "label": "Privacy", "url": "/privacy" }
    ]
  },
  "wcag": {
    "enforcementEnabled": false,
    "enforceDefaultTheme": false
  }
}
```

#### WCAG Compliance Notes

- `enforceDefaultTheme: true` = Using WCAG AA compliant default colors (4.5:1 contrast)
- `enforceDefaultTheme: false` = Custom colors, admin takes responsibility for accessibility

When you customize colors via the Admin Panel or `branding.local.json`, `enforceDefaultTheme` is automatically set to `false`.

#### Docker Volume Mount

For Docker deployments, mount your branding file:

```yaml
volumes:
  - ./branding.local.json:/app/branding.local.json:ro
```

#### Resetting to Defaults

```bash
# Remove local branding file to use defaults
rm branding.local.json

# Restart server to apply
npm run dev  # or docker compose restart
```

#### Environment Override

Set `POLLY_WCAG_OVERRIDE=true` to disable default theme enforcement without creating a local config file.

### Progressive Web App (PWA)

Polly is installable as a PWA on Chrome, Edge, and Safari/iOS. The web manifest is served dynamically from `/site.webmanifest` and reflects your admin-configured branding:

| Manifest field | Source |
|----------------|--------|
| `name` / `short_name` | `branding.siteName` + `branding.siteNameAccent` |
| `theme_color` | `theme.primaryColor` |
| `background_color` (splash) | `#FFFFFF` (or `#0f172a` when `defaultThemeMode=dark`) |
| Icons (`any` and `maskable`) | bundled `android-chrome-*.png` files |

A vanilla service worker (`/sw.js`) registers in production builds only, caches the app shell, and falls back to `/offline.html` for navigation requests when the network is unreachable. No build configuration required — both the manifest and service worker work out of the box for self-hosters.

If you ship custom icons, replace `client/public/android-chrome-*.png` (and the `-maskable-*.png` variants — these need a safe-zone padding so Android's adaptive-icon mask doesn't crop your logo).

### Enable the Chromium Sandbox

PDF export keeps Chromium's sandbox disabled by default so the standard Docker
setup continues to work with Docker's default seccomp profile. Operators whose
Linux host allows unprivileged user namespaces can opt in while keeping Docker's
syscall filtering enabled. The repository includes a custom profile based on
[Docker Engine 27.5.1's default seccomp profile](https://github.com/moby/moby/blob/v27.5.1/profiles/seccomp/default.json).
It narrowly permits Chromium to create user, PID, and network namespaces with
`clone`, and a user namespace with `unshare`; other namespace types and syscalls
remain governed by the default profile.

For a source build, set `PDF_CHROMIUM_SANDBOX=true` in `.env` and start Polly
with the seccomp override:

```sh
docker compose -f docker-compose.yml -f docker-compose.seccomp.yml up -d --build
```

For the prebuilt image, use the same override:

```sh
docker compose -f docker-compose.image.yml -f docker-compose.seccomp.yml up -d
```

On Linux hosts, confirm that unprivileged user namespaces are enabled before
using the override. The profile is deliberately based on a pinned Docker default
profile: when upgrading Docker Engine, review and refresh
`docker/chromium-seccomp.json` against that engine's default profile rather than
silently losing newer default syscall rules. Do not replace it with
`seccomp:unconfined`. If Chromium cannot start in sandbox mode, PDF export logs
an error pointing back to this section. Without the override, leave
`PDF_CHROMIUM_SANDBOX` unset or `false` to keep the default configuration.

### Advanced Settings

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port inside the container | `5000` |
| `NODE_ENV` | Node environment (`production`, `development`) | `production` |
| `DATABASE_SSL` | Enable SSL for database connections (e.g., managed PostgreSQL with TLS) | `false` |
| `FORCE_HTTPS` | Force secure cookies even when `APP_URL` is not HTTPS (behind TLS-terminating proxy) | auto-detect from `APP_URL` |
| `DOCKER` | Legacy runtime marker used by some deployments to indicate container execution | `true` |
| `LOG_LEVEL` | Logging level: `debug`, `info`, `warn`, `error` | `info` (prod) / `debug` (dev) |
| `SEED_DEMO_DATA` | Seed demo polls showing all three poll types on first start | `false` |
| `PUPPETEER_EXECUTABLE_PATH` | Chromium path for PDF export (set automatically in Docker image) | auto-detected |
| `PDF_CHROMIUM_SANDBOX` | Enable Chromium's own sandbox for PDF export; requires host user namespaces and compatible container seccomp settings | `false` |
| `POLLY_WCAG_OVERRIDE` | Disable WCAG default theme enforcement without a `branding.local.json` | `false` |
| `PENTEST_TOOLS_API_TOKEN` | Pentest-Tools.com Pro API token for vulnerability scanning | — |
| `ENABLE_TEST_MODE` | Enables E2E test mode (`true`). Only for automated tests — never set in production | – |
| `TEST_MODE_SECRET` | `X-Test-Mode` header value for E2E test mode, min. 32 characters, random per run. Only for automated tests — never set in production | – |
| `TEST_DATABASE_URL` | Separate initialized database for automated tests; never the application database | — |
| `TEST_DATABASE_SSL` | Test connection SSL option, independent of application SSL | `false` |

---

## Security Hardening

### 1. Session Secret

Generate a secure session secret:

```bash
openssl rand -base64 32
```

### 2. Database Security

- Use a dedicated database user with limited permissions
- Enable SSL connections to PostgreSQL
- Use strong passwords (min 16 characters)

```sql
-- Create dedicated user
CREATE USER polly WITH PASSWORD 'secure-password';
CREATE DATABASE polly OWNER polly;
GRANT ALL PRIVILEGES ON DATABASE polly TO polly;
```

### 3. Network Security

- Deploy behind a reverse proxy (nginx, Traefik)
- Use HTTPS with valid TLS certificates
- Restrict database access to internal network

### 4. File Upload Security

- Configure ClamAV for virus scanning
- Limit upload file sizes
- Store uploads outside web root

---

## Reverse Proxy Setup

### Nginx

```nginx
server {
    listen 80;
    server_name poll.example.com;
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name poll.example.com;

    ssl_certificate /etc/letsencrypt/live/poll.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/poll.example.com/privkey.pem;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;

    location / {
        proxy_pass http://localhost:3080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }

    # WebSocket support for live voting
    location /ws/ {
        proxy_pass http://localhost:3080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400;
    }

    # Larger body size for file uploads
    client_max_body_size 10M;
}
```

### Traefik (Docker Labels)

```yaml
services:
  app:
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.polly.rule=Host(`poll.example.com`)"
      - "traefik.http.routers.polly.entrypoints=websecure"
      - "traefik.http.routers.polly.tls.certresolver=letsencrypt"
      - "traefik.http.services.polly.loadbalancer.server.port=5000"
```

---

## Backup & Recovery

### Database Backup

```bash
# Backup
docker compose exec postgres pg_dump -U polly polly > backup.sql

# Restore
docker compose exec -T postgres psql -U polly polly < backup.sql
```

### Automated Backups

Add to crontab:

```bash
# Daily backup at 2 AM
0 2 * * * docker compose -f /path/to/docker-compose.yml exec -T postgres pg_dump -U polly polly | gzip > /backups/polly-$(date +\%Y\%m\%d).sql.gz
```

### File Backup

```bash
# Backup uploads
tar -czf uploads-backup.tar.gz uploads/
```

---

## Monitoring

### Health Check Endpoint

```bash
curl http://localhost:3080/api/health
# Returns: {"status":"ok","timestamp":"..."}
```

### Docker Health Status

```bash
docker compose ps
docker inspect --format='{{.State.Health.Status}}' polly-app
```

### Prometheus Metrics (Optional)

Configure your monitoring stack to scrape the health endpoint.

### Request Log

Polly writes one line per API request to the container log (method, path, status code, duration), for example `GET /api/v1/polls/admin/:token 200 in 12ms`. The path is written as the pattern of its route, so the line holds no token of a poll, an edit link or an e-mail confirmation, and nothing of the answer. Versions up to 0.1.0-beta.10 wrote the path as it came and the start of the answer: see the release notes of 0.1.0-beta.11 before you keep or forward older logs.

---

## Troubleshooting

### Container Won't Start

```bash
# Check logs
docker compose logs app

# Common issues:
# - DATABASE_URL incorrect
# - PostgreSQL not ready yet
# - Port 5000 already in use
```

### Database Connection Issues

```bash
# Test connection from app container (bundled PostgreSQL)
docker compose exec app sh -c "pg_isready -h postgres -p 5432"

# Test connection to external database
docker compose exec app sh -c "pg_isready -h your-db-host -p 5432"

# Check environment variable
docker compose exec app sh -c "echo \$DATABASE_URL"
```

### Image Uploads Fail (EACCES / permission denied)

The container runs as a non-root user (UID:GID **1001:1001**, `nodejs`). If the
volume mounted at `/app/uploads` was created by another image or is owned by a
different user (common after upgrades or on Synology/Portainer setups), uploads
fail with `EACCES: permission denied` and the API returns a storage-permission
error.

The container logs a warning at startup when `/app/uploads` is not writable:

```
[Uploads] WARNING: /app/uploads is NOT writable by the container user (UID 1001).
```

**Fix:** change ownership of the uploads volume to `1001:1001` from the Docker host:

```bash
# Named volume (e.g. uploads_data from docker-compose):
docker run --rm -v uploads_data:/data alpine chown -R 1001:1001 /data

# Portainer: the volume name is usually prefixed with the stack name,
# e.g. polly_uploads_data — check Portainer → Volumes for the exact name.

# Bind mount (host directory):
sudo chown -R 1001:1001 /path/to/uploads
```

Then restart the container. No data is lost by this operation.

### Email Not Sending

1. Check SMTP settings in admin panel
2. Verify SMTP credentials
3. Check server logs for SMTP errors
4. Test with a simple SMTP client

```bash
# Test SMTP connection
docker compose exec app sh -c "nc -zv smtp.example.com 587"
```

### Performance Issues

1. Check container resource limits
2. Monitor PostgreSQL connections
3. Consider PostgreSQL connection pooling (PgBouncer)
4. Increase container memory if needed

### Reset Admin Password

```bash
# Connect to database
docker compose exec postgres psql -U polly polly

# Reset password (use bcrypt hash)
UPDATE users SET password = '$2b$10$...' WHERE role = 'admin';
```

---

## University-Specific Notes

### LDAP/Active Directory

Use Keycloak as an OIDC bridge to integrate with your existing LDAP/AD infrastructure:

1. Set up Keycloak with User Federation pointing to your LDAP
2. Configure Polly with Keycloak OIDC settings
3. Users can then log in with their university credentials

### Network Restrictions

If deploying in a restricted network:

- Ensure internal DNS resolves correctly
- Configure proxy settings if needed
- Whitelist the application in your firewall

### Data Privacy (GDPR)

- All data is stored in your PostgreSQL database
- No external analytics or tracking
- Configure data retention policies in admin panel
- Export/delete user data as needed

---

## Support

- GitHub Issues: Report bugs and feature requests
- Documentation: Check the `/docs` folder for additional guides
- Community: Join discussions on GitHub

---

## License

Polly is open source software licensed under the MIT License.
