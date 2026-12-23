import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * A mail function that takes two e-mail addresses as positional parameters can
 * be called with the two swapped: both are strings, so the compiler says
 * nothing. That happened to sendEmailChangeConfirmation(oldEmail, newEmail, …)
 * and sent the link that confirms a new address to the old one, from beta.1 to
 * beta.10.
 *
 * The rule this test keeps: a send function of the mail service has at most
 * one positional address. Where it needs two, it takes them as one object with
 * named fields, so that the call site says which address is which.
 */

const SERVICE_FILE = path.resolve(process.cwd(), 'server/services/emailService.ts');

interface SendFunction {
  name: string;
  /** Positional parameters that hold one e-mail address (not a list of them). */
  positionalAddresses: string[];
  /** Names of the fields when the first parameter is an object pattern. */
  namedFields: string[];
}

function sendFunctions(source: string): SendFunction[] {
  const file = ts.createSourceFile('emailService.ts', source, ts.ScriptTarget.Latest, true);
  const found: SendFunction[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.startsWith('send')) {
      const positionalAddresses = node.parameters
        .filter((parameter) => ts.isIdentifier(parameter.name))
        .filter((parameter) => /e-?mail/i.test((parameter.name as ts.Identifier).text))
        .filter((parameter) => {
          const type = parameter.type?.getText(file) ?? '';
          return /\bstring\b/.test(type) && !/\[\]|Array</.test(type);
        })
        .map((parameter) => (parameter.name as ts.Identifier).text);

      const first = node.parameters[0];
      const namedFields = first && ts.isObjectBindingPattern(first.name)
        ? first.name.elements.map((element) => element.name.getText(file))
        : [];

      found.push({ name: node.name.text, positionalAddresses, namedFields });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const withTwoPositionalAddresses = (functions: SendFunction[]) =>
  functions
    .filter((fn) => fn.positionalAddresses.length > 1)
    .map((fn) => `${fn.name}(${fn.positionalAddresses.join(', ')})`);

describe('Mail service: two addresses cannot be swapped at the call', () => {
  const functions = sendFunctions(fs.readFileSync(SERVICE_FILE, 'utf8'));

  it('reads the send functions of the mail service', () => {
    const names = functions.map((fn) => fn.name);
    expect(names.length).toBeGreaterThanOrEqual(15);
    expect(names).toContain('sendEmailChangeConfirmation');
    expect(names).toContain('sendPasswordResetEmail');
    expect(names).toContain('sendWelcomeEmail');
  });

  it('no send function takes two addresses as positional parameters', () => {
    expect(withTwoPositionalAddresses(functions)).toEqual([]);
  });

  it('the address-change mail takes its two addresses by name', () => {
    const change = functions.find((fn) => fn.name === 'sendEmailChangeConfirmation')!;
    expect(change.positionalAddresses).toEqual([]);
    expect(change.namedFields).toEqual(expect.arrayContaining(['currentEmail', 'newEmail', 'confirmLink']));
  });

  it('the rule finds the signature that caused the fault', () => {
    const faulty = sendFunctions(`
      class EmailService {
        async sendEmailChangeConfirmation(oldEmail: string, newEmail: string, confirmLink: string, languageHint?: string): Promise<void> {}
        async sendPasswordResetEmail(email: string, resetLink: string): Promise<void> {}
        async sendBulkInvitations(emails: string[], pollTitle: string): Promise<void> {}
        async sendDeletionRequestNotification(adminEmails: string[], userName: string, userEmail: string): Promise<void> {}
      }
    `);
    expect(withTwoPositionalAddresses(faulty)).toEqual(['sendEmailChangeConfirmation(oldEmail, newEmail)']);
  });
});
