#!/usr/bin/env node
/**
 * Dependency audit gate for CI.
 *
 * Fails when `npm audit` reports a high or critical advisory that is not listed
 * in scripts/audit-allowlist.json. An allowlist entry needs a reason and an
 * expiry date; once it has expired, the advisory fails the gate again, so an
 * accepted risk is looked at again instead of being forgotten.
 *
 * Usage: node scripts/audit-gate.mjs [path-to-npm-audit.json]
 * Without an argument it runs `npm audit --json` itself.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BLOCKING = new Set(['high', 'critical']);
const allowlistPath = fileURLToPath(new URL('./audit-allowlist.json', import.meta.url));

function readAudit(file) {
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  try {
    return JSON.parse(execFileSync('npm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch (error) {
    // npm audit exits non-zero when it finds anything; the report is still on stdout.
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
}

const advisoryId = (url) => /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/.exec(url ?? '')?.[0] ?? url;

export function evaluate(audit, allowlist, today = new Date().toISOString().slice(0, 10)) {
  if (!audit || typeof audit.vulnerabilities !== 'object') {
    throw new Error(`npm audit returned no report: ${audit?.error?.summary ?? audit?.message ?? 'unknown error'}`);
  }
  const found = new Map();
  for (const entry of Object.values(audit.vulnerabilities)) {
    for (const via of entry.via) {
      if (typeof via !== 'object' || !BLOCKING.has(via.severity)) continue;
      const id = advisoryId(via.url);
      if (!found.has(id)) found.set(id, { id, package: via.name, severity: via.severity, title: via.title, range: via.range });
    }
  }

  const invalid = allowlist.filter((a) => !a.id || !a.reason || !/^\d{4}-\d{2}-\d{2}$/.test(a.expires ?? ''));
  const allowed = new Map(allowlist.filter((a) => !invalid.includes(a)).map((a) => [a.id, a]));
  const blocking = [];
  const accepted = [];
  for (const advisory of found.values()) {
    const entry = allowed.get(advisory.id);
    if (entry && entry.expires >= today) accepted.push({ ...advisory, ...entry });
    else blocking.push({ ...advisory, expired: entry?.expires });
  }
  const stale = [...allowed.values()].filter((a) => !found.has(a.id));
  return { blocking, accepted, stale, invalid, counts: audit.metadata?.vulnerabilities ?? {} };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = evaluate(readAudit(process.argv[2]), JSON.parse(readFileSync(allowlistPath, 'utf8')));
  console.log('npm audit totals:', JSON.stringify(result.counts));
  for (const a of result.accepted) console.log(`accepted until ${a.expires}: ${a.severity} ${a.package} ${a.id}: ${a.reason}`);
  for (const a of result.stale) console.log(`allowlist entry no longer needed, please remove: ${a.id} (${a.package ?? '?'})`);
  for (const a of result.invalid) console.error(`invalid allowlist entry (needs id, reason and expires as YYYY-MM-DD): ${JSON.stringify(a)}`);
  for (const a of result.blocking) {
    console.error(`BLOCKING ${a.severity} ${a.package} ${a.id}: ${a.title} (affected: ${a.range})${a.expired ? `, allowlist entry expired on ${a.expired}` : ''}`);
  }
  if (result.blocking.length > 0 || result.invalid.length > 0) {
    console.error('\nUpdate the dependency, or add a dated entry with a reason to scripts/audit-allowlist.json.');
    process.exit(1);
  }
  console.log('Audit gate passed: no unaccepted high or critical advisories.');
}
