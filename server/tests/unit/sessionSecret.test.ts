import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  getSessionSecretProblem,
  logSessionSecretStatus,
  MIN_SESSION_SECRET_LENGTH,
  PUBLIC_SESSION_SECRETS,
} from '../../lib/sessionSecret';

export const testMeta = {
  category: 'security' as const,
  name: 'Session-Secret-Prüfung beim Start',
  description: 'Warnt in Produktion vor fehlendem, öffentlich bekanntem oder zu kurzem SESSION_SECRET',
  severity: 'high' as const,
};

const root = resolve(__dirname, '../../..');
const DEFAULT_SOURCES = ['docker-compose.yml', '.env.example', 'server/index.ts', 'server/services/deviceTokenService.ts'];
// docker-compose.yml is not part of the production image, where the admin test panel runs this file.
const inRepo = DEFAULT_SOURCES.every((file) => existsSync(resolve(root, file)));
const STRONG = 'k3Jx9Q0mVw7Zr2Tn5Yb8Lc1Hd4Gf6Sa0Pu3Ei7Ro';

describe('session secret startup check', () => {
  it('accepts a random secret of sufficient length', () => {
    expect(STRONG.length).toBeGreaterThanOrEqual(MIN_SESSION_SECRET_LENGTH);
    expect(getSessionSecretProblem({ SESSION_SECRET: STRONG })).toBeNull();
  });

  it('reports a missing, public or short secret', () => {
    expect(getSessionSecretProblem({})).toBe('missing');
    expect(getSessionSecretProblem({ SESSION_SECRET: '' })).toBe('missing');
    expect(getSessionSecretProblem({ SESSION_SECRET: 'short-but-private' })).toBe('short');
    for (const secret of PUBLIC_SESSION_SECRETS) {
      expect(getSessionSecretProblem({ SESSION_SECRET: secret }), secret).toBe('public');
    }
  });

  it('warns once in production and names the remedy', () => {
    const warn = vi.fn();
    const messages = logSessionSecretStatus(
      { NODE_ENV: 'production', SESSION_SECRET: PUBLIC_SESSION_SECRETS[0] },
      { warn },
    );
    expect(messages).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(messages[0]).toContain('[SECURITY]');
    expect(messages[0]).toContain('openssl rand');
    // The secret itself must never be written to the log.
    expect(messages[0]).not.toContain(PUBLIC_SESSION_SECRETS[0]);
  });

  it('stays silent for a strong secret and outside production', () => {
    const warn = vi.fn();
    expect(logSessionSecretStatus({ NODE_ENV: 'production', SESSION_SECRET: STRONG }, { warn })).toEqual([]);
    expect(logSessionSecretStatus({ NODE_ENV: 'development' }, { warn })).toEqual([]);
    expect(logSessionSecretStatus({ NODE_ENV: 'test', SESSION_SECRET: 'x' }, { warn })).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.skipIf(!inRepo)('knows every default that ships in the repository', () => {
    const shipped = [
      /SESSION_SECRET:\s*\$\{SESSION_SECRET:-([^}]+)\}/.exec(readFileSync(resolve(root, 'docker-compose.yml'), 'utf8'))?.[1],
      /^SESSION_SECRET=(.+)$/m.exec(readFileSync(resolve(root, '.env.example'), 'utf8'))?.[1],
      /SESSION_SECRET \|\| '([^']+)'/.exec(readFileSync(resolve(root, 'server/index.ts'), 'utf8'))?.[1],
      /SESSION_SECRET \|\| '([^']+)'/.exec(readFileSync(resolve(root, 'server/services/deviceTokenService.ts'), 'utf8'))?.[1],
    ];
    for (const value of shipped) {
      expect(value, 'default not found in source file').toBeTruthy();
      expect(PUBLIC_SESSION_SECRETS).toContain(value);
    }
  });
});
