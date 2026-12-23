import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp } from '../testApp';
import { loginAdminAgent, type TestAgent } from '../fixtures/users';

/**
 * `POST /api/v1/polls/:token/votes-by-email` is open to everyone who has the
 * link of a poll. Up to 0.1.0-beta.10 it answered with the votes of any address
 * it was asked about: the chosen options, the name and the comment. Knowing an
 * address does not prove that its votes are one's own, so the route may only
 * say whether the address has voted.
 */

let app: Express;
let organiser: TestAgent;

const NAME = 'Vorname Nachname-Geheim';
const COMMENT = 'Bitte nicht weitersagen: komme später';

const inDays = (days: number, hour: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};

const KINDS: Array<{ kind: string; body: Record<string, unknown>; endpoint: 'vote' | 'vote-bulk' }> = [
  {
    kind: 'scheduling poll',
    endpoint: 'vote-bulk',
    body: {
      type: 'schedule',
      options: [
        { text: 'Slot A', startTime: inDays(10, 9), endTime: inDays(10, 10) },
        { text: 'Slot B', startTime: inDays(11, 9), endTime: inDays(11, 10) },
      ],
    },
  },
  {
    kind: 'survey',
    endpoint: 'vote-bulk',
    body: { type: 'survey', options: [{ text: 'Ja' }, { text: 'Nein' }] },
  },
  {
    kind: 'sign-up list',
    endpoint: 'vote',
    body: { type: 'organization', options: [{ text: 'Kuchen', maxCapacity: 3 }, { text: 'Aufbau', maxCapacity: 3 }] },
  },
];

describe('Vote lookup by e-mail address: only the fact, never the vote', () => {
  beforeAll(async () => {
    app = await createTestApp();
    organiser = await loginAdminAgent(app);
  });

  for (const { kind, body, endpoint } of KINDS) {
    for (const resultsPublic of [true, false]) {
      it(`${kind}, results ${resultsPublic ? 'public' : 'private'}: answers { hasVoted } and nothing of the vote`, async () => {
        const created = await organiser.post('/api/v1/polls').send({
          title: `Lookup ${kind} ${Date.now()}`,
          resultsPublic,
          ...body,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const token: string = created.body.publicToken;
        const optionId: number = created.body.poll.options[0].id;
        const address = `lookup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@guest.example`;

        const voted = await request(app).post(`/api/v1/polls/${token}/${endpoint}`).send({
          voterName: NAME,
          voterEmail: address,
          votes: [{ optionId, response: 'yes', comment: COMMENT }],
        });
        expect(voted.status, JSON.stringify(voted.body)).toBe(200);

        // Somebody else, without a session and without the private link, asks about the address.
        const asked = await request(app).post(`/api/v1/polls/${token}/votes-by-email`).send({ email: address.toUpperCase() });
        expect(asked.status).toBe(200);
        expect(asked.body).toEqual({ hasVoted: true });
        expect(asked.text).not.toContain(NAME);
        expect(asked.text).not.toContain(COMMENT);
        expect(asked.text).not.toContain(String(optionId));

        const other = await request(app).post(`/api/v1/polls/${token}/votes-by-email`).send({ email: `nobody-${Date.now()}@guest.example` });
        expect(other.body).toEqual({ hasVoted: false });
      });
    }
  }
});
