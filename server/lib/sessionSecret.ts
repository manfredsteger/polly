/**
 * Startup check for SESSION_SECRET.
 *
 * The secret signs session cookies and guest device tokens. The values below
 * ship in this repository (Compose default, examples, documentation, code
 * fallbacks) and are therefore public: an installation that runs with one of
 * them has no secret at all. The zero-config `docker compose up` deliberately
 * keeps working for evaluation, so this check warns instead of refusing to
 * start, and it never replaces the secret on its own: rotating it signs every
 * user out and makes returning guests unrecognisable for their earlier votes.
 */
export const MIN_SESSION_SECRET_LENGTH = 32;

export const PUBLIC_SESSION_SECRETS: readonly string[] = [
  "change-this-in-production-to-a-secure-random-string",
  "change-this-to-a-secure-random-string-at-least-32-chars",
  "polly-dev-secret-key-change-in-production",
  "device-token-secret-key-change-in-production",
  "your-secure-random-string",
  "your-secure-secret",
  "use-openssl-rand-base64-32",
  "ihr-sicheres-geheimnis-mindestens-32-zeichen",
];

type Env = Record<string, string | undefined>;

export type SessionSecretProblem = "missing" | "public" | "short";

/** Returns why the configured secret is unsafe, or null when it is acceptable. */
export function getSessionSecretProblem(env: Env = process.env): SessionSecretProblem | null {
  const secret = env.SESSION_SECRET;
  if (!secret) return "missing";
  if (PUBLIC_SESSION_SECRETS.includes(secret)) return "public";
  if (secret.length < MIN_SESSION_SECRET_LENGTH) return "short";
  return null;
}

/**
 * Startup diagnostics. Returns the messages that were logged so callers and
 * tests can inspect them. Only production is checked: development and test
 * runs use throwaway secrets on purpose.
 */
export function logSessionSecretStatus(
  env: Env = process.env,
  logger: Pick<Console, "warn"> = console,
): string[] {
  const messages: string[] = [];
  if (env.NODE_ENV !== "production") return messages;

  const problem = getSessionSecretProblem(env);
  if (problem === null) return messages;

  const reason = {
    missing: "SESSION_SECRET is not set, so a fallback value from the source code is used",
    public: "SESSION_SECRET is a publicly known default or documentation example",
    short: `SESSION_SECRET is shorter than ${MIN_SESSION_SECRET_LENGTH} characters`,
  }[problem];

  messages.push(
    `[SECURITY] ${reason}. Session cookies and guest device tokens are signed with it. ` +
      "This is acceptable for a local evaluation only. Before going live, set SESSION_SECRET to a random value " +
      "(for example `openssl rand -base64 32`); changing it signs all users out once.",
  );

  for (const message of messages) logger.warn(message);
  return messages;
}
