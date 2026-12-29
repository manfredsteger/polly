# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-beta.13] - 2026-12-29

Security release for installations that sign in through an OpenID Connect provider such as Keycloak. 0.1.0-beta.12 ended an account's other sessions when a password or second factor stored in Polly changed; a session opened through the provider still lived on after it had ended there. Installations with local accounts only need no action. Signing in through the provider works as before, with or without the new setting at the provider.

### Security
- **A session signed in through the provider ends in Polly when it ends at the provider** (OpenID Connect Back-Channel Logout 1.0). The provider calls Polly when a person signs out in another application, an administrator ends their sessions or the account is locked, and Polly ends the matching sessions at once. Before, such a session stayed valid for 24 hours after its last request, so a session in use never ended.
- **Logout tokens are checked strictly** against the keys the provider publishes: asymmetric algorithms only, issuer, audience, an `iat` at most five minutes old, the back-channel logout event, `sid` or `sub`, and no `nonce`. Every refusal gets the same answer, and the answer does not tell whether a session existed.
- **Signing out of a provider session sends `id_token_hint`** to the `end_session_endpoint` of the provider's discovery document, so the session at the provider ends as well. The address is no longer written to the log.
- **The `state` of the provider sign-in comes from the crypto generator** (32 random bytes) instead of `Math.random()`.

### Added
- `POST /api/v1/idm/backchannel-logout` (form field `logout_token`), on its own prefix apart from `/api/v1/auth` and `/api/v1/admin`, limited to 1200 calls per address in 15 minutes. It exists only when sign-in through the provider is configured.
- Admin → Settings → Authentication shows the back-channel logout address to enter at the provider, and time and outcome of the last accepted and the last refused call. Polly cannot read the provider's settings; an accepted call is the proof that the setting works.

### Changed
- **`SSO_SINGLE_LOGOUT` is on by default** for sessions signed in through the provider, whenever the provider names an `end_session_endpoint`; `SSO_SINGLE_LOGOUT=false` keeps signing out local to Polly. The address comes from the discovery document, no longer from `<issuer>/protocol/openid-connect/logout`. `docker-compose.yml` defaults to `true`.
- `GET /api/v1/oidc-config` additionally returns `backchannelLogoutUrl` and `backchannelLogout`.
- Dependencies: the GitHub Actions of the pipelines, jsdom 31, nanoid 6, the types of supertest 7, TypeScript 5.9, esbuild 0.28 and the minor and patch updates of Radix, TanStack Query, i18next, marked and typescript-eslint. `jose` is now a direct dependency at the version the lockfile already held.
- Dependabot holds `drizzle-zod` below 0.8 until the Zod 4 migration: 0.8 produces Zod 4 types and fails the type check with Zod 3.
- Dependabot holds `tailwind-merge` below 3 until the Tailwind CSS 4 migration: version 3 no longer supports Tailwind CSS 3.

### Fixed
- `GET /api/v1/auth/me` answers a session whose account no longer exists only after the session is removed from the store. Before, the answer could come first, and a request sent right after it could still find the session.

### Deployment notes
- **Enter the back-channel logout address at the provider.** In the client of Polly: "Backchannel logout URL" = `<APP_URL>/api/v1/idm/backchannel-logout`, "Backchannel logout session required" on. The address is shown under Admin → Settings → Authentication and must be reachable from the provider's server. Without this setting everything works as before and sessions do not end from the provider. To check it, end a session at the provider and look at the status on the same admin page. The clocks of both servers must be roughly right (five-minute window).
- **Signing out now leads to the provider.** An installation that never set `SSO_SINGLE_LOGOUT` sends a provider session on to the provider at sign-out. `<APP_URL>` must be a valid post-logout redirect URI of the client there, otherwise the provider shows an error page after signing out. Set `SSO_SINGLE_LOGOUT=false` to keep the former behaviour.
- **Sessions opened before the update** hold nothing of the provider. The first valid logout token that names the account ends all of them; signing out of such a session stays local to Polly. Nobody has to sign in again because of the update.
- **Several Polly instances behind a load balancer:** a request still running in one instance can write back a session another instance just ended. A single instance is not affected.

### Documentation
- `docs/SELF-HOSTING.md` describes the set-up at the provider, what happens without it and how to check it; `docs/openapi.yaml` and `docs/API-DOCUMENTATION.md` describe the new route and the changed sign-out answer.

## [0.1.0-beta.12] - 2026-12-29

Security release for every version from 0.1.0-beta.1 to 0.1.0-beta.11. Updating is recommended. After the update everybody signs in once.

### Security
- **Changing the password or the second factor now ends the account's other sessions.** In every version up to 0.1.0-beta.11 a session that was already open stayed valid after the password was changed by the user, by a mailed reset link or by an administrator, and after the second factor was switched on, switched off or reset. A session that somebody else had got hold of therefore survived the very step meant to lock them out, for as long as it was used. A session is now bound to the credentials it was opened with and is checked on every request: when the password or the second factor changes, every other session of the account ends at its next request, and the browser that made the change stays signed in. A login that still waits for its second factor ends as well.
- **A new password ends the links mailed before it.** A password-reset link, and a link that confirms a new e-mail address, stayed usable after the password had been changed another way. Whoever knew the old password could have kept such a link and used it afterwards. Both kinds of link are now invalid as soon as the account gets a new password.
- **A session of a deleted account is refused** on every route. Before, some routes still answered it.

### Changed
- The profile page says that the other devices were signed out when the password was changed.
- The session set-up (cookie, store, inactivity timeout, forced password change of the initial administrator) lives in `server/lib/session.ts` and is the same in the server and in the tests; `signInSession()` is the only place that signs a session in, and a test fails when another place does.

### Deployment notes
- **Everybody signs in once after the update.** Sessions opened before it carry no credential stamp and end at their next request. Nothing has to be configured, and there is no migration.
- If you suspect that somebody had access to an account, change its password after the update: that ends every other session of the account and every link mailed before.

### Documentation
- `SECURITY.md`, `docs/ARCHITECTURE.md` and `docs/API-DOCUMENTATION.md` describe that sessions end when the credentials change.

## [0.1.0-beta.11] - 2026-12-23

Security and maintenance release: three fixes for every version from 0.1.0-beta.1 to 0.1.0-beta.10, four further security gaps closed, and dependencies, base image and CI brought up to date. Updating is recommended. No new features and no database migration.

### Security
- **Changing the e-mail address of an account now confirms the new address.** The confirmation link was sent to the account's current address instead of the new one, in every version from 0.1.0-beta.1 to 0.1.0-beta.10. A signed-in user could therefore make any address that was not yet registered the address of their account without having access to it. Polly ties votes and sign-ups to the address: the polls in which that address had voted then appeared under "My polls" of the account, the chosen dates in its calendar feed, and the account could vote under the address, and the owner of the address was told to sign in when voting or creating a poll with it. The link now goes to the new address only. Address changes that were confirmed in the past can be listed in the database: `SELECT user_id, new_email, used_at FROM email_change_tokens WHERE used_at IS NOT NULL ORDER BY used_at;`
- **The vote lookup by e-mail address no longer returns votes.** `POST /api/v1/polls/:token/votes-by-email`, which the voting page calls to see whether an address has already been used, answered with the votes of any address it was asked about: the chosen options, the name and the comment. Anyone who had the link of a poll and knew an address could read them, also in a poll whose results are visible to the organiser only, in every version from 0.1.0-beta.1 to 0.1.0-beta.10. The route now answers `{ "hasVoted": true }` or `{ "hasVoted": false }` and nothing else. On a sign-up list, a guest whose address already holds sign-ups is pointed to the private link instead of seeing those sign-ups loaded into the form. Changing or withdrawing a vote was not affected: that has required the account or the private link since 0.1.0-beta.10.
- **The request log no longer contains tokens or parts of answers.** For every API request Polly writes one line to the container log. In every version from 0.1.0-beta.1 to 0.1.0-beta.10 that line held the path as it came and the start of the JSON answer, cut at 80 characters. For an organiser route that is 54 or 55 of the 64 characters of the poll's admin token, for the page behind a private edit link up to 56 of the 64 characters of the edit token, and for short paths the start of an answer, which can be a name or an e-mail address. The line is now method, path, status code and duration, with the path written as the pattern of its route (`GET /api/v1/polls/admin/:token 200 in 12ms`), and the answer is not read. Three rarer lines wrote a complete token or a name and no longer do: the line for a redirected old path (`/api/polls/…` without `v1`), the error log, which wrote the path of a failed request as it came, and the lines of live voting, which named voters and the token of the poll. Logs written by earlier versions still hold these values; treat them, and copies in log collectors and backups, like other files with personal data.
- **Voice transcription follows the AI access rules.** `POST /api/v1/ai/transcribe` accepted uploads of up to 100 MB from anyone, without login, quota or rate limit, and forwarded them to the configured AI provider. It now applies the same checks as AI poll creation (feature enabled, role or guest access allowed, hourly quota not used up) plus a limit of 10 transcriptions per minute and client. Both run before the upload is read. Only audio files up to 25 MB are accepted; larger files get `413`, other file types `400`.
- **Bundled PostgreSQL and ClamAV are no longer published on all network interfaces.** `docker-compose.yml` bound the database port to `0.0.0.0` with the default password `polly_secret`, and ClamAV (which has no authentication) likewise. Both are now published on `127.0.0.1` only. `POSTGRES_BIND_ADDRESS` restores the old database behaviour when another host must connect.
- **Startup warning for an unsafe `SESSION_SECRET`.** With `NODE_ENV=production`, Polly logs `[SECURITY]` when the secret is missing, shorter than 32 characters or one of the public defaults from this repository (including the zero-config Compose default). The secret is not replaced automatically, because that would sign every user out and make returning guests unrecognisable for their earlier votes.
- **Dependency updates for known vulnerabilities.** `npm audit` went from 67 findings (2 critical, 38 high) to 9 (0 critical, 1 high). Reachable from the network before the update: denial of service in `multer` (uploads, 2.1.1 → 2.5.0) and `ws` (live voting, 8.18.3 → 8.23.4), and SMTP/header injection and address-parsing issues in `nodemailer` (7 → 10). Also updated, among others: `dompurify` 3.5.2, `sharp` 0.35.6, `nanoid` 5.1.16, `vite` 6.4.6, `undici` 7.30.5. The remaining high finding is in Zod 3 and is fixed only in Zod 4; it is recorded with a reason and an expiry date in `scripts/audit-allowlist.json`.
- **CI now fails on vulnerable dependencies.** The audit step ran with `|| true` and could never fail. `scripts/audit-gate.mjs` fails the pipeline (GitHub and GitLab) on high or critical advisories that are not on the dated allowlist.

### Changed
- Docker image is built on Debian 13 (`node:24-trixie-slim`) instead of Debian 12, which is in LTS-only maintenance. This brings Chromium, ffmpeg 7.1 and the PostgreSQL 17 client from the current stable release. The native build toolchain and the Cairo/Pango development packages are gone, because no dependency compiles native code any more.
- Major upgrades: `nodemailer` 10 (ships its own types, `@types/nodemailer` removed), `puppeteer` 26, `i18next` 27 with `react-i18next` 18. All other dependencies were updated within their declared version ranges.
- Removed 15 packages that no source file imports: `@sendgrid/client`, `@sendgrid/mail`, `@usewaypoint/email-builder`, `canvas`, `framer-motion`, `i18next-http-backend`, `otplib`, `pdfkit`, `react-icons`, `react-image-gallery`, `zod-validation-error`, `next-themes`, `tw-animate-css`, `@tailwindcss/vite`, `@jridgewell/trace-mapping`. The lockfile shrinks from 1,388 to 1,122 packages.
- Dependabot configuration added (`.github/dependabot.yml`): weekly grouped pull requests for npm, GitHub Actions and the Docker base image. Major upgrades of React, Express, Zod, Vite, Tailwind, TypeScript and Node are excluded; they are planned migrations.
- CI: the sandboxed PDF job runs on the same Debian release as the production image; the GitLab E2E job uses the Playwright 1.66.1 image to match the updated test runner.

### Fixed
- `docker-compose.image.yml`, `docker-compose.image.external-db.yml` and `docs/SELF-HOSTING.md` still pointed at 0.1.0-beta.9 and now reference this release.
- Version History table lists 0.1.0-beta.10.

### Deployment notes
- **If something outside the Docker host connects to the bundled PostgreSQL** (backup job, BI tool, a second server): set `POSTGRES_BIND_ADDRESS=0.0.0.0` in `.env` and choose a strong `POSTGRES_PASSWORD`. Connections from the host itself (`localhost:5432`) and from the app container keep working unchanged.
- **If the log shows `[SECURITY] SESSION_SECRET …`:** set `SESSION_SECRET` in `.env` (`openssl rand -base64 32`) and restart. Users sign in again once; guests are treated as new devices for votes cast before the change.
- Voice recordings above 25 MB are rejected. Dictated poll descriptions are far below that.
- Rebuild or pull the image to get the Debian 13 base; no manual step is needed.

### Documentation
- README: states the problem Polly solves up front, with six feature lines and quick links; optional settings collapsed; outdated versions, ports, commands and API paths corrected.
- README: the two recordings and the three screenshots of the admin area that the README shows are back, taken anew at a local instance with example data.
- CONTRIBUTING: branch strategy now matches the GitLab/GitHub workflow (branch from `main`, PR against `main`).
- DOCKERHUB: version examples updated.
- RELEASING: checklist reminds to update version strings in README and DOCKERHUB.

## [0.1.0-beta.10] - 2026-11-09

### Changed
- Removed the automatic GitHub ↔ GitLab sync (GitLab `sync-from-github` job, GitHub `mirror-gitlab` release job). The GitLab pipeline now tests the pushed GitLab branch instead of cloning GitHub `main`. Development happens in GitLab; releases are pushed to GitHub by hand and merged there (see `docs/RELEASING.md`).
- GitLab E2E job: Playwright image 1.57.0, Playwright starts the dev server itself, and E2E failures now fail the pipeline.

### Security
- **Test mode is now off unless explicitly enabled.** Previously the `X-Test-Mode` header fell back to the public default `polly-e2e-test-mode`, so anyone could bypass API rate limits, suppress emails, flag data as test data and log in to test accounts on any installation, including production. Test mode is now active only when `ENABLE_TEST_MODE=true` **and** `TEST_MODE_SECRET` (at least 32 characters) are both set; otherwise the header is ignored. The header is compared in constant time, the default value was removed from `docker-compose.yml`, CI/E2E runs generate a random secret per run, and the server logs `[SECURITY] Test mode is enabled` at startup when test mode is active with `NODE_ENV=production`.
- **PDF export no longer renders user input as HTML.** Poll titles, option texts and participant names were inserted into the server-side Chromium template without escaping, so anyone able to create a poll or vote could inject markup or scripts into a PDF export (including public `/export/pdf` downloads) and make the server-side browser load internal or external URLs. All dynamic values in the poll and test-report PDFs are now HTML-escaped, URLs are restricted to http(s) and images to inline `data:` images or an https logo, the render page runs with JavaScript disabled, and every other network request is blocked. Markdown in poll descriptions still renders as before, and a quote-based attribute break-out in description links was closed. Uploaded branding logos are now embedded directly, so they also appear in PDFs.
- Filter public poll/results responses to exclude account secrets, private voter credentials, other voters' emails, and votes when results are private.
- Require authenticated ownership or a valid private token for vote changes and withdrawal; deliver guest management links by email rather than in guest responses.
- Isolate database-backed tests using an explicit `TEST_DATABASE_URL`; reject unsafe configurations before test setup can modify application accounts.
- Preserve existing accounts during startup admin seeding instead of resetting credentials or initial-login flags.

### Fixed
- Respect vote-edit permissions and withdrawal deadlines in the private edit page.
- Show a withdrawal confirmation screen and send participant confirmation plus optional organizer notifications.
- Include saved Yes/Maybe/No answers in confirmation/update emails, omit unanswered options, and hide results sections for private polls.
- Use withdrawal wording for withdrawal-only management links and report guest confirmation-email failures accurately.
- Save test reports in writable per-run temporary directories and include the changelog in test-capable images.

### Deployment notes
- **Action required:** Remove `TEST_MODE_SECRET` and `ENABLE_TEST_MODE` from production environments (`.env`, Compose overrides, Kubernetes secrets). They are only for automated test runs. The old default `polly-e2e-test-mode` no longer has any effect.
- No application database migration is required for these fixes. To run database-backed tests, provision a separate database with the current schema and configure `TEST_DATABASE_URL`; existing deployments without it can use normal app features but cannot start those tests.
- `ADMIN_*` environment values are bootstrap credentials, not a mechanism to reset an existing account.
- See [TESTING.md](TESTING.md) and [SELF-HOSTING.md](docs/SELF-HOSTING.md) for setup. Guest identity verification before the first vote and persistent organizer withdrawal history remain deferred.

## [0.1.0-beta.9] - 2026-08-25

### Added
- **Generic OIDC / Authentik support**: In addition to the existing Keycloak realm configuration, Polly can now use any standards-compliant OIDC provider via `KEYCLOAK_ISSUER_URL`, `KEYCLOAK_CLIENT_ID`, and `KEYCLOAK_CLIENT_SECRET`. This supports Authentik without breaking existing Keycloak installations. OIDC discovery, browser login, bearer-token validation, connection testing, and role mapping use the configured issuer URL. The self-hosting guide and environment template include an Authentik configuration example.

## [0.1.0-beta.8] - 2026-08-25

### Fixed
- **Self-hosted upgrades (database schema)**: Upgrading an existing self-hosted installation to beta.5+ broke poll and survey creation with `column "response_mode" does not exist`, because container startup only applied the initial migration plus an incomplete hand-maintained column list. Startup now applies every migration file from the migration journal in order (idempotently), the fallback column list includes `polls.response_mode` / `polls.max_selections`, and the previously migration-less `ai_usage_logs` table is created as well. A regression test fails whenever a schema column is missing from the startup schema mechanism.
- **Image uploads (volume permissions)**: When the volume mounted at `/app/uploads` is not writable by the container user (UID:GID 1001:1001) — common after upgrades or on Synology/Portainer setups — uploads failed with a generic 500. The container now logs an actionable warning at startup, upload failures caused by missing filesystem permissions return a distinct `storagePermission` error (HTTP 507) naming the required ownership, and the self-hosting docs describe the `chown -R 1001:1001` fix.

## [0.1.0-beta.7] - 2026-08-24

### Fixed
- **Changelog accuracy**: The `v0.1.0-beta.6` release notes incorrectly repeated the `v0.1.0-beta.5` feature/fix entries instead of describing only its own (documentation/lockfile) changes. This release corrects the changelog history; no application behavior changes.

## [0.1.0-beta.6] - 2026-08-24

### Fixed
- **Release documentation**: Corrected lingering `v0.1.0-beta.4` references in the self-hosting guide and the external-database Docker Compose template that were left over from the `v0.1.0-beta.5` release, and regenerated `package-lock.json` to match the published version. No application behavior changes; supersedes `v0.1.0-beta.5`, whose Docker image and GitHub release remain published but whose docs pointed at the wrong version.

## [0.1.0-beta.5] - 2026-08-24

### Added
- **Simple choice voting mode**: Schedule and survey polls can now use a "Simple" response mode alongside the classic Yes/Maybe/No voting — participants pick a single option (radio) or up to a configurable number of options (checkboxes) with a clear, high-contrast selected state instead of per-option Yes/Maybe/No. Fully supported by the AI poll assistant, translations, poll editing, and results display; existing "classic" polls are unaffected.

### Fixed
- **Theming**: Selected options (and other elements using the primary brand color) could render with no visible background instead of the configured brand color, because the `--primary` / `--primary-foreground` CSS variables were defined as raw color components instead of a valid CSS color value — an invalid value that browsers silently ignore. Both the base stylesheet and the runtime branding code that applies a custom primary color from the admin panel are corrected, and a regression test guards the format going forward.

## [0.1.0-beta.4] - 2026-08-23

### Fixed
- **Image uploads (branding & polls)**: A stale persisted scanner setting could keep blocking uploads even though `CLAMAV_ENABLED=false` was set at runtime, returning `503` for valid images. Explicit, non-empty ClamAV environment values (`CLAMAV_ENABLED`, `CLAMAV_HOST`, `CLAMAV_PORT`) now take precedence over the stored admin configuration; without them the admin panel remains authoritative.
- **Upload security hardening**: Scanner, connection and configuration errors stay fail-secure. When scanning is effectively enabled — or its admin-managed state cannot be read — uploads are blocked instead of silently allowed.
- **Survey voting**: Submitting a vote no longer requires a second click. The submit button is no longer disabled by the background email check triggered when leaving the email field, and duplicate submissions during an in-flight vote are prevented.
- **MFA enforcement**: An admin with an enrolled authenticator app is now always challenged for a TOTP code after password or Keycloak browser login, even when the server-wide admin MFA setup policy is disabled. `MFA_ADMIN_REQUIRED=false` remains an emergency recovery override only.

### Changed
- **Docker Compose**: ClamAV environment variables are passed through empty when unset instead of exporting defaults, so admin-managed scanner settings are no longer unintentionally overridden by Compose. The documented ClamAV service host for the Compose profile is `clamav`.

## [0.1.0-beta.3] - 2026-08-22

### Fixed
- **Image uploads**: A valid image signature is no longer reported as an invalid file type when image re-encoding fails later in processing. This keeps upload validation feedback accurate across supported Sharp environments.

## [0.1.0-beta.2] - 2026-08-22

### Added

#### Guest Access & Admin Security
- **Guest access controls**: Administrators can independently allow or disable guest poll creation and guest voting from the admin settings.
- **Guest poll creation protection**: The guest-creation policy covers both the standard poll form and AI-assisted poll creation.
- **Guest voting protection**: Disabling guest voting also blocks guest vote edits and withdrawals while keeping public poll links readable.
- **Admin MFA policy**: Optional server-wide requirement for administrator MFA, with a pre-activation warning and MFA coverage indicator in the admin panel.
- **MFA emergency override**: `MFA_ADMIN_REQUIRED=false` lets self-hosters recover access without changing the database setting when administrator authenticators are unavailable.

#### Branding
- **Branding**: Favicon upload directly in the admin panel and `FAVICON_URL` ENV-Var support
- **Footer**: New rich default footer with MIT-License link, GitHub repository icon and "Made in Bayern" tagline
- **Footer**: `POLLY_COPYRIGHT_TEXT` ENV-Var locks the copyright line and disables the form field in the admin panel
- **Footer**: Copyright year is rendered dynamically from the current date
- **Admin AI Settings**: KISSKI service-partner block with logo, GDPR notice (DE/EN) and contact link
- **Service Partners**: Centralised in `shared/servicePartners.ts` so README and admin panel stay in sync

### Fixed
- **Auth (Docker)**: Session cookie was marked `Secure` whenever `NODE_ENV=production`, which silently broke login on plain-HTTP Docker deployments (`http://localhost:3080`). Browsers dropped the cookie and bounced users back to the login page with no error. Cookies are now only marked `Secure` when the app is actually served over HTTPS (`FORCE_HTTPS=true`, `https://` `APP_URL`, or Replit hosting). Covered by `server/tests/unit/sessionConfig.test.ts`.
- **Docker**: KISSKI logo moved from `attached_assets/` (excluded from Docker context) to `client/src/assets/` so the production image builds successfully

### Documentation
- README roadmap section synchronised with `ROADMAP.md` (Beta runs Q1 2025 – Q2 2026, AI/Voice Control + OpenAI-compatible API marked as done)
- Project structure section updated to reflect the modular `server/routes/` layout
- New `Branding (ENV)` section in README and `.env.example` covering `SITE_NAME`, `SITE_NAME_ACCENT`, `FAVICON_URL`, `LOGO_URL`, `PRIMARY_COLOR`, `POLLY_COPYRIGHT_TEXT`
 - Release and self-hosting documentation now reflects the public `feature/guest-access-control` beta branch, Docker tags, guest access controls, and the administrator MFA override.

### Tests
- `packageMeta.test.ts` — guards `name` and `version` in `package.json`
- `changelogSync.test.ts` — fails when `[Unreleased]` is empty without a matching version block
- `depsHygiene.test.ts` — flags accidental re-introduction of unused dependencies (passport)
- `envDocsSync.test.ts` — every `process.env.X` read in server code must be documented
- `loginCookieFlow.test.ts` — full login + `/me` round-trip on plain HTTP (Docker scenario)
- `sessionConfig.test.ts` — secure-cookie decision for HTTPS / HTTP / Replit / Docker
- `openapiSync.test.ts` — flags routes missing from `docs/openapi.yaml`

---

### Previously prepared beta.2 features

#### AI-Powered Poll Creation (GWDG KISSKI Integration)
- AI assistant for poll creation via natural language input (German & English)
- **Free tier included** for all Polly installations (GWDG SAIA / KISSKI)
- Voice input (speech-to-text) via GWDG Whisper API with real-time waveform visualization
- Audio transcription endpoint (`POST /api/v1/ai/transcribe`) with ffmpeg WebM→MP3 conversion
- Whisper hallucination filter (removes artifacts like "Vielen Dank fürs Zuschauen")
- Large audio file chunking (>20 MB split into 150 s segments for transcription)
- Microphone permission handling with user-friendly error messages
- Drag-and-drop reordering for organization poll slots and AI suggestions
- AI suggestion preview with inline editing, follow-up refinement, and one-click apply
- AI rate limiting with configurable guest/user limits via admin panel

#### Schedule Poll Improvements
- **Video conference URL**: Optional Videokonferenz-Link for schedule polls (shown in confirmation email and ICS)
- Chronological sorting of date options in finalization view
- Finalize button visible directly on the best-voted option
- Labeled voting links in calendar event descriptions (direct Yes/Maybe/No links)

#### Notifications & Email
- **End Poll notifications for all poll types** (was Schedule-only before):
  - Survey: winning option text shown in email ("Festgelegtes Ergebnis: …")
  - Organization: compact slot summary in email (up to 5 slots with filled/capacity)
  - Schedule: sends full date + time + ICS if a date was previously confirmed; generic notification otherwise
- Frontend "End Poll" notify-participants toggle is now wired to the backend (was disconnected in beta.1)
- Creator email always included in all finalization notification recipient lists
- Email deliverability improvements: correct bulk headers, List-Unsubscribe, precedence settings

#### Administration & Configuration
- System-wide default language setting in admin panel
- Matrix Chat Integration admin panel — "Coming Soon" placeholder (planned for v1.0)
- Poll owner now gets admin/finalize features directly on the public poll URL (no separate admin link required)
- Finalize button visibility fixed for all poll types and for poll owners

#### Export & Calendar
- CSV export now includes participant summary and total rows at the bottom
- ICS calendar: CANCELLED events removed from exports and email attachments
- ICS email status corrected (METHOD:REQUEST with TENTATIVE/CONFIRMED prefixes)
- Calendar events automatically cleaned up (old options marked CANCELLED, removed on re-export)

#### Developer Experience
- OpenAPI 3.0 API documentation (`docs/openapi.yaml`) — full endpoint reference
- Architecture documentation (`docs/ARCHITECTURE.md`) updated with current structure
- Accessibility (a11y) testing with axe-core and Playwright (WCAG 2.1 AA compliance)
- README badges: Build Status, License, TypeScript version, Docker
- Flutter integration guide (`docs/FLUTTER_INTEGRATION.md`)

### Fixed
- Multi-day organization poll time slots from AI suggestions now correctly preserve start/end times
- Date regex for AI-generated slots now accepts single-digit day/month formats (e.g., `5.9.2026`)
- Permissions-Policy header updated to allow microphone access (`microphone=(self)`)
- Pentest-Tools scan ID extraction (now correctly reads `created_id` from API response)
- Missing admin warning translations (`defaultAdminAccount`, `defaultAdminWarning`, `createNewAdminWarning`)
- Docker schema migration for `language_preference` column in `ensureSchema.ts`
- Duplicate date/time display removed from finalized poll confirmation view
- Vote deselection: re-submitting a vote form no longer clears already-selected options
- Missing translations added for vote editing and multiple UI strings (de + en)
- Test suite race conditions in auth tests resolved — all 55 tests pass reliably

### Security
- File content validation: actual byte-level content type verified, not just MIME header
- Strengthened password hashing (increased bcrypt rounds)
- Inline scripts removed from HTML pages (CSP hardening)
- Stricter cookie settings (HttpOnly, Secure, SameSite enforcement)
- AI API keys proxied server-side — never exposed to the frontend
- `microphone` Permissions-Policy restricted to same-origin only

---

## [0.1.0-beta.1] - 2025-02-24

### Added

#### Poll Types & Core Features
- **Three poll types**: Schedule (Terminumfrage), Survey (Umfrage), Organization (Orga-Liste)
- **Real-time voting**: WebSocket-based live updates with fullscreen presentation mode
- **Matrix results view**: Visual participant × options grid with color-coded responses
- **Vote management**: Configurable vote editing, unique edit links, vote withdrawal support
- **Anonymous & authenticated voting**: Works for guests and registered users

#### Multi-Language Support
- **Internationalization (i18n)**: Complete German (de) and English (en) interface
- **Automatic language detection**: Browser-based detection with user preference storage
- **Language switcher**: Globe icon in navigation for manual language selection

#### Notifications & Communication
- **Email notifications**: Vote confirmation, edit links, expiry reminders via SMTP
- **Customizable email templates**: JSON-based templates with variable substitution and admin preview
- **Notification preferences**: Per-user email notification settings

#### Export & Sharing
- **CSV export**: Download poll results as spreadsheet
- **PDF export**: High-quality HTML/CSS-based PDF generation via Puppeteer
- **QR code sharing**: Easy poll distribution with QR code generation
- **Calendar integration**: ICS export and webcal:// subscription for schedule polls
- **Dynamic calendar status**: Tentative/Confirmed prefixes with automatic cleanup

#### Administration
- **Admin dashboard**: Comprehensive management panel with tabbed interface
- **Branding customization**: Theme colors, logo, site name configuration
- **Dark mode support**: System-wide dark mode with admin-configurable defaults
- **User management**: View, edit, delete users with role-based permissions
- **Email template editor**: Customize all system emails with live preview
- **Test data management**: `isTestData` flags with admin purge functionality

#### Authentication & SSO
- **Local authentication**: Email/password with secure session management
- **Keycloak OIDC integration**: Enterprise SSO with automatic role mapping
- **Role-based access control**: User, Admin, Manager roles
- **Password reset flow**: Secure token-based password reset via email
- **Email change verification**: Two-step email change with confirmation codes

#### Organization Polls (Orga-Listen)
- **Slot booking with capacity limits**: Define maximum participants per slot
- **Real-time slot reservation**: PostgreSQL row-level locking prevents overbooking
- **Advisory locks**: `pg_advisory_xact_lock()` prevents race conditions
- **Live slot updates**: WebSocket broadcasts current availability to all clients

#### Developer Experience
- **Docker deployment**: Zero-config setup with `docker compose up -d`
- **Auto-schema application**: Database schema applied automatically on first start
- **Demo data seeding**: `SEED_DEMO_DATA=true` for instant testing
- **Comprehensive test suite**: 200+ unit/integration tests with Vitest
- **E2E testing**: Playwright-based end-to-end tests
- **CI/CD pipelines**: GitHub Actions and GitLab CI workflows

### Security
- **Session-based authentication**: PostgreSQL-backed session store with connect-pg-simple
- **Server-side validation**: Zod schemas for all API endpoints
- **Email ownership verification**: Email confirmation for sensitive operations
- **CSRF protection**: SameSite=Lax cookies with signed session tokens
- **Bcrypt password hashing**: Secure password storage with salt rounds
- **Rate limiting**: Configurable limits for login, registration, poll creation, voting
- **ClamAV integration**: Optional virus scanning for file uploads
- **npm audit integration**: Dependency vulnerability scanning in admin panel
- **Pentest-Tools.com integration**: Automated security vulnerability scanning
- **GDPR compliance**: Account deletion workflow with data export

### Infrastructure
- **PostgreSQL database**: Drizzle ORM with type-safe queries
- **Express.js backend**: TypeScript with modular route structure (156 endpoints)
- **React frontend**: Vite, Shadcn/ui, TanStack Query v5, Wouter
- **WebSocket server**: Real-time communication for live voting features
- **Nix environment**: Reproducible development environment

---

## Version History

| Version | Date | Description |
|---------|------|-------------|
| 0.1.0-beta.13 | 2026-12-29 | Security: a session signed in through the OpenID Connect provider ends in Polly when it ends at the provider (back-channel logout); sign-out with `id_token_hint` |
| 0.1.0-beta.12 | 2026-12-29 | Security: a change of password or second factor ends the account's other sessions; a new password ends reset and e-mail change links mailed before |
| 0.1.0-beta.11 | 2026-12-23 | Security and maintenance: e-mail change confirms the new address, vote lookup returns no votes, transcription access rules, localhost-only database port, dependency and base-image updates |
| 0.1.0-beta.10 | 2026-11-09 | Security hardening: test mode off by default, PDF export escaping, vote ownership |
| 0.1.0-beta.9 | 2026-08-25 | Generic OIDC / Authentik support via configurable issuer URL |
| 0.1.0-beta.8 | 2026-08-25 | Self-hosted upgrade fixes: startup migrations + uploads volume permissions |
| 0.1.0-beta.7 | 2026-08-24 | Changelog history correction (supersedes beta.6) |
| 0.1.0-beta.6 | 2026-08-24 | Release documentation/lockfile correction (supersedes beta.5) |
| 0.1.0-beta.5 | 2026-08-24 | Simple choice voting mode + brand color theming fix |
| 0.1.0-beta.3 | 2026-08-22 | Public beta release with corrected image-upload error classification |
| 0.1.0-beta.2 | 2026-08-22 | Guest access controls, administrator MFA policy, AI integration, branding, Docker reliability, and notification improvements |
| 0.1.0-beta.1 | 2025-02-24 | Initial beta release |

---

[Unreleased]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.13...HEAD
[0.1.0-beta.13]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.12...v0.1.0-beta.13
[0.1.0-beta.12]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.11...v0.1.0-beta.12
[0.1.0-beta.11]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.10...v0.1.0-beta.11
[0.1.0-beta.10]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.9...v0.1.0-beta.10
[0.1.0-beta.9]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.8...v0.1.0-beta.9
[0.1.0-beta.8]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.7...v0.1.0-beta.8
[0.1.0-beta.7]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.6...v0.1.0-beta.7
[0.1.0-beta.6]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.5...v0.1.0-beta.6
[0.1.0-beta.5]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.4...v0.1.0-beta.5
[0.1.0-beta.4]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.3...v0.1.0-beta.4
[0.1.0-beta.3]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.2...v0.1.0-beta.3
[0.1.0-beta.2]: https://github.com/manfredsteger/polly/compare/v0.1.0-beta.1...v0.1.0-beta.2
[0.1.0-beta.1]: https://github.com/manfredsteger/polly/releases/tag/v0.1.0-beta.1
