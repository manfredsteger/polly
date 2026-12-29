import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const testMeta = {
  category: 'auth' as const,
  name: 'Nur eine Stelle meldet eine Sitzung an',
  description: 'Quelltext-Wächter: session.userId und pendingMfaUserId werden nur in server/lib/session.ts gesetzt, damit jede Anmeldung den Zugangsdaten-Stempel trägt',
  severity: 'high' as const,
};

const root = resolve(__dirname, '../../..');
const serverDir = join(root, 'server');
const SIGN_IN_MODULE = 'server/lib/session.ts';

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(root, full);
    if (rel === 'server/tests' || rel === 'server/privacy-tests') continue;
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

// session.userId = …, session?.userId = …, session['userId'] = …, Object.assign(req.session, …)
const SESSION_KEYS = ['userId', 'pendingMfaUserId', 'credentialStamp', 'pendingMfaStamp'];
const patterns = [
  ...SESSION_KEYS.map(key => new RegExp(`session\\s*(?:\\?\\.|\\.)\\s*${key}\\s*=(?!=)`)),
  ...SESSION_KEYS.map(key => new RegExp(`session\\s*\\[\\s*['"\`]${key}['"\`]\\s*\\]\\s*=(?!=)`)),
  /Object\.assign\(\s*req\.session\b/,
  /\(req\.session as any\)\.(?:userId|pendingMfaUserId|credentialStamp|pendingMfaStamp)\s*=(?!=)/,
];

describe('signing a session in', () => {
  it('happens only in server/lib/session.ts', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(serverDir)) {
      const rel = relative(root, file);
      if (rel === SIGN_IN_MODULE) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (patterns.some(p => p.test(line))) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the guard recognises an assignment', () => {
    expect(patterns.some(p => p.test('req.session.userId = user.id;'))).toBe(true);
    expect(patterns.some(p => p.test("req.session['pendingMfaUserId'] = id;"))).toBe(true);
    expect(patterns.some(p => p.test('if (req.session.userId === id) {'))).toBe(false);
  });
});
