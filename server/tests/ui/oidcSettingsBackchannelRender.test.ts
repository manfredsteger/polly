// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import fs from 'fs';
import path from 'path';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createInstance, type i18n as I18n } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { OIDCSettingsPanel } from '../../../client/src/components/admin/settings/OIDCSettingsPanel';

export const testMeta = {
  category: 'ui' as const,
  name: 'Anmeldung: Back-Channel-Logout im Admin-Bereich',
  description: 'Die Karte der Provider-Einstellungen zeigt die beim Provider einzutragende Adresse und was Polly dort empfangen hat (nichts, angenommen, abgelehnt), in Deutsch und Englisch',
  severity: 'medium' as const,
};

const LOCALES_DIR = path.resolve(__dirname, '../../../client/src/locales');
type Language = 'de' | 'en';

const ADDRESS = 'https://polly.example.com/api/v1/idm/backchannel-logout';

const EXPECTED: Record<Language, { hint: string; none: string; accepted: string; refused: string }> = {
  de: {
    hint: 'Beim Identity Provider im Client als „Backchannel logout URL“ eintragen und dort „Backchannel logout session required“ einschalten.',
    none: 'Noch kein Aufruf empfangen.',
    accepted: 'Letzter angenommener Aufruf: ',
    refused: 'Letzter abgelehnter Aufruf: ',
  },
  en: {
    hint: 'Enter it at the identity provider in the client as "Backchannel logout URL" and switch on "Backchannel logout session required" there.',
    none: 'No call received yet.',
    accepted: 'Last accepted call: ',
    refused: 'Last refused call: ',
  },
};
const OUTCOME: Record<Language, string> = { de: 'Sitzung beendet', en: 'session ended' };
const REASON: Record<Language, string> = { de: 'Signatur oder Schlüssel ungültig', en: 'signature or key not valid' };

async function createI18n(language: Language): Promise<I18n> {
  const instance = createInstance();
  await instance.use(initReactI18next).init({
    lng: language,
    resources: { [language]: { translation: JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${language}.json`), 'utf8')) } },
    interpolation: { escapeValue: false },
    fallbackLng: false,
    react: { useSuspense: false },
  });
  return instance;
}

async function renderPanel(language: Language, backchannelLogout: unknown) {
  const fixtures: Record<string, unknown> = {
    '/api/v1/auth/methods': { local: true, keycloak: true, registrationEnabled: true },
    '/api/v1/oidc-config': {
      configured: true,
      enabled: true,
      issuerUrl: 'https://idp.example.com/realms/polly',
      clientId: 'polly',
      hasClientSecret: true,
      callbackUrl: 'https://polly.example.com/api/v1/auth/keycloak/callback',
      backchannelLogoutUrl: ADDRESS,
      backchannelLogout,
    },
    '/api/v1/admin/settings': [],
    '/api/v1/admin/customization': {},
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const key = String(queryKey[0]);
          if (!(key in fixtures)) throw new Error(`Unexpected query in test: ${key}`);
          return fixtures[key];
        },
      },
    },
  });
  render(
    createElement(I18nextProvider, { i18n: await createI18n(language) },
      createElement(QueryClientProvider, { client: queryClient },
        createElement(OIDCSettingsPanel, { onBack: () => {} }),
      ),
    ),
  );
  return screen.findByTestId('input-keycloak-backchannel');
}

afterEach(() => cleanup());

const STATUS_HINT = {
  de: /nicht sehen, ob die Adresse beim Identity Provider eingetragen ist.*Die Anmeldung funktioniert auch ohne diese Einstellung\./,
  en: /cannot see whether the address is entered at the identity provider.*Signing in works without this setting\./,
} as const;

describe.each(['de', 'en'] as const)('Back-channel logout in the provider card (%s)', (language) => {
  it('shows the address to enter at the provider and that no call was received yet', async () => {
    const input = await renderPanel(language, { lastAccepted: null, lastRefused: null });
    expect((input as HTMLInputElement).value).toBe(ADDRESS);
    expect((input as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByText(EXPECTED[language].hint)).toBeTruthy();
    expect(screen.getByTestId('text-backchannel-none').textContent).toBe(EXPECTED[language].none);
    // What the indicator can tell and what it cannot, and that signing in does not depend on it.
    expect(screen.getByTestId('text-backchannel-hint').textContent).toMatch(STATUS_HINT[language]);
    expect(screen.queryByTestId('text-backchannel-accepted')).toBeNull();
    expect(screen.queryByTestId('text-backchannel-refused')).toBeNull();
  });

  it('shows the last accepted and the last refused call with time and outcome', async () => {
    await renderPanel(language, {
      lastAccepted: { at: '2026-12-29T09:15:00.000Z', outcome: 'session_ended' },
      lastRefused: { at: '2026-12-29T09:20:00.000Z', reason: 'signature' },
    });
    const accepted = screen.getByTestId('text-backchannel-accepted').textContent!;
    const refused = screen.getByTestId('text-backchannel-refused').textContent!;
    expect(accepted.startsWith(EXPECTED[language].accepted)).toBe(true);
    expect(accepted.endsWith(OUTCOME[language])).toBe(true);
    expect(accepted).toContain(new Date('2026-12-29T09:15:00.000Z').toLocaleString(language));
    expect(refused.startsWith(EXPECTED[language].refused)).toBe(true);
    expect(refused.endsWith(REASON[language])).toBe(true);
    expect(screen.queryByTestId('text-backchannel-none')).toBeNull();
    expect(document.body.textContent).not.toMatch(/admin\.oidc\.[\w.]+/);
  });
});
