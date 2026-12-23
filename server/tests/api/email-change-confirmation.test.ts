import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'node:http';
import request from 'supertest';
import type { Express } from 'express';
import type { Transporter } from 'nodemailer';
import { createTestApp } from '../testApp';
import { storage } from '../../storage';
import { emailService } from '../../services/emailService';
import { createLoggedInUser, type CreatedTestUser } from '../fixtures/users';

/**
 * Changing the e-mail address of an account, from the request to the mail that
 * leaves the server.
 *
 * From beta.1 to beta.10 the confirmation link went to the account's current
 * address instead of the new one. The owner of the account could confirm the
 * change alone, and the account then carried an address nobody had proven to
 * own: someone else's address, with everything Polly ties to an address (the
 * votes cast under it, the right to vote and to create polls with it).
 *
 * The earlier test replaced the mail service with a spy and compared the
 * arguments of the call, in the wrong order. These tests leave the service in
 * place and capture what it hands to the mail transport, so they see what a
 * mail server would see: who receives the link.
 */

interface SentMail {
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  subject?: string;
  html?: string;
  text?: string;
}

const CONFIRM_LINK = /\/email-bestaetigen\/([0-9a-f]{64})/;

// The app behind a server of its own on 127.0.0.1. The fixtures take it where
// they expect the Express app: supertest uses a listening server as it is.
// Left to itself supertest listens on all interfaces, and on macOS a request to
// 127.0.0.1 then reaches another local program that holds the same port number
// on that address; this test must not depend on what else runs on the machine.
let server: http.Server;
let app: Express;
// The mail service is one object for all test files (the suite runs them in one
// process without isolation), so what this file sets on it is put back.
const mailService = emailService as unknown as { transporter: unknown; isConfigured: boolean };
let transportBefore: { transporter: unknown; isConfigured: boolean };
const sent: SentMail[] = [];
const createdUsers: CreatedTestUser[] = [];

const recipients = (mail: SentMail): string[] =>
  [mail.to, mail.cc, mail.bcc]
    .flat()
    .filter((value): value is string => typeof value === 'string')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

const body = (mail: SentMail) => `${mail.html ?? ''}\n${mail.text ?? ''}`;
const carriesLink = (mail: SentMail) => CONFIRM_LINK.test(body(mail));
const tokenIn = (mail: SentMail) => body(mail).match(CONFIRM_LINK)![1];

async function newUser() {
  const user = await createLoggedInUser(app);
  createdUsers.push(user);
  return user;
}

const requestChange = (user: CreatedTestUser, newEmail: string) =>
  user.agent.post('/api/v1/auth/request-email-change').send({ newEmail, password: user.password });

const confirmChange = (token: string) =>
  request(app).post('/api/v1/auth/confirm-email-change').send({ token });

describe('E-mail change: the confirmation link reaches the new address only', () => {
  beforeAll(async () => {
    server = http.createServer(await createTestApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    app = server as unknown as Express;
    // The real service with a transport that records instead of sending.
    transportBefore = { transporter: mailService.transporter, isConfigured: mailService.isConfigured };
    emailService.configureForTesting({
      sendMail: async (mail: SentMail) => {
        sent.push(mail);
        return { messageId: 'captured' };
      },
    } as unknown as Transporter);
  });

  beforeEach(() => {
    sent.length = 0;
  });

  afterAll(async () => {
    mailService.transporter = transportBefore.transporter;
    mailService.isConfigured = transportBefore.isConfigured;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const user of createdUsers) await storage.deleteUser(user.id).catch(() => {});
  });

  it('sends exactly one mail with the link, to the new address', async () => {
    const user = await newUser();
    const target = `neu-${user.id}@test.example`;

    const res = await requestChange(user, target);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const withLink = sent.filter(carriesLink);
    expect(withLink).toHaveLength(1);
    expect(recipients(withLink[0])).toEqual([target]);
  });

  it('sends the link to no one at the current address', async () => {
    const user = await newUser();
    const target = `neu-${user.id}@test.example`;

    await requestChange(user, target);

    expect(sent.length).toBeGreaterThan(0);
    const toCurrentAddress = sent.filter((mail) => recipients(mail).includes(user.email));
    expect(toCurrentAddress.filter(carriesLink)).toEqual([]);
  });

  it('sends the link to the address the token stores, whatever the spelling of the request', async () => {
    const user = await newUser();
    const target = `neu-${user.id}@test.example`;

    const res = await requestChange(user, `NEU-${user.id}@Test.Example`);
    expect(res.body.success).toBe(true);

    const withLink = sent.filter(carriesLink);
    expect(withLink).toHaveLength(1);
    expect(recipients(withLink[0])).toEqual([target]);
    const stored = await storage.getEmailChangeToken(tokenIn(withLink[0]));
    expect(stored?.newEmail).toBe(target);
    expect(stored?.userId).toBe(user.id);
  });

  it('changes the address only with the token from the mail to the new address', async () => {
    const user = await newUser();
    const target = `neu-${user.id}@test.example`;

    await requestChange(user, target);
    // Asking for the change is not the change.
    expect((await storage.getUser(user.id))?.email).toBe(user.email);

    const mail = sent.find(carriesLink)!;
    expect(recipients(mail)).toEqual([target]);

    const confirmed = await confirmChange(tokenIn(mail));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.success).toBe(true);
    expect((await storage.getUser(user.id))?.email).toBe(target);
    expect((await storage.getUserByEmail(target))?.id).toBe(user.id);
  });

  it('names both addresses in the mail, each in its place', async () => {
    const user = await newUser();
    const target = `neu-${user.id}@test.example`;

    await requestChange(user, target);

    const text = sent.find(carriesLink)!.text ?? '';
    const currentAt = text.indexOf(user.email);
    const newAt = text.indexOf(target);
    expect(currentAt).toBeGreaterThan(-1);
    expect(newAt).toBeGreaterThan(-1);
    // The template lists the old address first, then the new one.
    expect(currentAt).toBeLessThan(newAt);
  });

  it('sends nothing when the password is wrong or the address is taken', async () => {
    const user = await newUser();
    const other = await newUser();

    const wrongPassword = await user.agent
      .post('/api/v1/auth/request-email-change')
      .send({ newEmail: `neu-${user.id}@test.example`, password: 'not-the-password' });
    expect(wrongPassword.status).toBe(401);

    const taken = await requestChange(user, other.email);
    expect(taken.status).toBe(400);

    expect(sent).toEqual([]);
  });
});
