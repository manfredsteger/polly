import { test, expect } from '@playwright/test';
import { nanoid } from 'nanoid';

// The X-Test-Mode header value comes from the per-run TEST_MODE_SECRET that the
// server under test was started with (together with ENABLE_TEST_MODE=true).
function testModeHeaders(): Record<string, string> {
  const secret = process.env.TEST_MODE_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      'TEST_MODE_SECRET (min. 32 chars) must be set for E2E runs, and the server must run with ENABLE_TEST_MODE=true and the same secret.',
    );
  }
  return { 'X-Test-Mode': secret };
}

test.describe('Sitzungen nach einem Passwortwechsel', () => {
  test('ändert ein Browser das Passwort, ist der andere beim nächsten Aufruf abgemeldet', async ({ browser }) => {
    const headers = testModeHeaders();
    const suffix = nanoid(6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    const account = {
      username: `e2esess_${suffix}`,
      email: `e2e-sess-${suffix}@example.com`,
      name: 'Alex Example',
      password: 'E2ePassword123!',
    };
    const newPassword = 'E2eNewPassword456!';

    // Two browsers of the same account: the owner's and another one.
    const owner = await browser.newContext({ extraHTTPHeaders: headers });
    const other = await browser.newContext({ extraHTTPHeaders: headers });
    try {
      const registered = await owner.request.post('/api/v1/auth/register', { data: account });
      expect(registered.status(), await registered.text()).toBe(200);
      const signedIn = await other.request.post('/api/v1/auth/login', {
        data: { usernameOrEmail: account.username, password: account.password },
      });
      expect(signedIn.status(), await signedIn.text()).toBe(200);

      const otherPage = await other.newPage();
      await otherPage.goto('/profil');
      await expect(otherPage.getByTestId('input-username')).toHaveValue(account.username);

      const ownerPage = await owner.newPage();
      await ownerPage.goto('/profil');
      await ownerPage.getByTestId('button-change-password').click();
      await ownerPage.getByTestId('input-current-password').fill(account.password);
      await ownerPage.getByTestId('input-new-password').fill(newPassword);
      await ownerPage.getByTestId('input-confirm-password').fill(newPassword);
      await ownerPage.getByTestId('button-submit-password').click();
      await expect(ownerPage.getByText(/anderen Geräten wurden Sie abgemeldet|signed out on your other devices/).first()).toBeVisible();

      // The owner's browser stays signed in.
      await ownerPage.reload();
      await expect(ownerPage.getByTestId('input-username')).toHaveValue(account.username);

      // The other browser is signed out at its next request and sees what a
      // signed-out visitor sees, no error page.
      await otherPage.reload();
      await expect(otherPage.getByText(/Bitte melden Sie sich an, um Ihr Profil zu sehen|Please log in to view your profile/)).toBeVisible();
      await expect(otherPage.getByTestId('input-username')).toHaveCount(0);
      await otherPage.goto('/meine-umfragen');
      await expect(otherPage).toHaveURL(/\/anmelden/);
      await expect(otherPage.getByTestId('input-login-email').first()).toBeVisible();

      // The other browser signs in again with the new password.
      const again = await other.request.post('/api/v1/auth/login', {
        data: { usernameOrEmail: account.username, password: newPassword },
      });
      expect(again.status()).toBe(200);
    } finally {
      await owner.close();
      await other.close();
    }
  });
});
