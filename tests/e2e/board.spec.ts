import { expect, test } from '@playwright/test';
import { createDemoBoard, defaultConfig, demoCatalog } from '../../src/lib/demo';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('near-next:mode')) localStorage.setItem('near-next:mode', 'demo');
  });
  // Browser workflows remain deterministic and do not spend map-provider quota.
  await page.route('https://api.protomaps.com/**', route => route.abort());
});

test('demo is explicit, accessible, and opens its sources dialog by keyboard', async ({ page }) => {
  const exceptions: string[] = [];
  page.on('pageerror', error => exceptions.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'River North' })).toBeVisible();
  await expect(page.getByLabel('Data mode')).toHaveValue('demo');
  await expect(page.getByText('Sample arrivals & availability · not for trip planning')).toBeVisible();
  await expect(page.locator('.mobility-card')).toHaveCount(6);
  await page.getByRole('button', { name: 'Data sources and about' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText(/All arrivals and vehicle availability on this board are sample data/)).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/This site provides applications using data that has been modified/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Metra static data license' })).toHaveAttribute('href', /gtfs_license_agreement\.pdf$/);
  await expect(page.getByRole('link', { name: 'Divvy published data license' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Data sources and about' })).toBeFocused();
  expect(exceptions).toEqual([]);
});

test('a live API outage never falls back to sample arrivals', async ({ page }) => {
  await page.route('**/api/v1/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Fixture service unavailable' }) }));
  await page.goto('/');
  await expect(page.getByText('DEMO DATA').first()).toBeVisible();
  await page.getByLabel('Data mode').selectOption('live');
  await expect(page.getByText('Connection interrupted · retrying')).toBeVisible();
  await expect(page.getByText('DEMO DATA')).toHaveCount(0);
  await expect(page.getByText('Sample arrivals & availability · not for trip planning')).toHaveCount(0);
  await expect(page.locator('.arrival-time')).toHaveCount(0);
  await expect(page.getByLabel('Data mode')).toHaveValue('live');
});

test('offline displays hide individual vehicle availability and recover the shell', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.locator('.vehicle-row').first()).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText(/You’re offline. Saved settings are safe/)).toBeVisible();
  await expect(page.locator('.vehicle-row')).toHaveCount(0);
  await expect(page.getByText('Availability hidden while offline')).toHaveCount(2);
  await context.setOffline(false);
  await expect(page.getByText('Preview with sample data')).toBeVisible();
  await expect(page.locator('.vehicle-row').first()).toBeVisible();
});

test('retained live snapshots expire locally even when the next server poll is far away', async ({ page }) => {
  const fixedTime = new Date('2026-09-14T17:00:00Z');
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ json: {
    version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#13242b' } }],
  } }));
  await page.clock.install({ time: fixedTime });
  await page.addInitScript(() => localStorage.setItem('near-next:mode', 'live'));
  const snapshot = { ...createDemoBoard(defaultConfig, fixedTime), next_poll_after_s: 3600 };
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url());
    const body = url.pathname.endsWith('/capabilities')
      ? { schema_version: 1, catalog_version: demoCatalog.version, providers: [], geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } }
      : url.pathname.endsWith('/catalog') ? demoCatalog : snapshot;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/');
  await expect(page.locator('.vehicle-row')).toHaveCount(6);
  await expect(page.locator('.map-transit')).toHaveCount(2);
  await page.getByRole('button', { name: /^Live Brown Line train/ }).click();
  await expect(page.getByRole('region', { name: 'Brown Line train details' })).toContainText('Position reported');
  await expect(page.locator('.availability-counts strong')).toHaveText(['7', '12', '—', '9']);
  await page.clock.fastForward(91_000);
  await expect(page.locator('.map-transit, .map-selected-detail, .map-vehicle, .position-key')).toHaveCount(0);
  await expect(page.locator('.map-stop-label')).toHaveCount(4);
  await page.clock.fastForward(30_000);
  await expect(page.locator('.vehicle-row')).toHaveCount(0);
  await expect(page.locator('.availability-counts strong')).toHaveText(['7', '12', '—', '9']);
  await page.clock.fastForward(60_000);
  await expect(page.locator('.arrival-time')).toHaveCount(0);
  await expect(page.locator('.availability-counts strong')).toHaveText(['7', '12', '—', '9']);
  await expect(page.locator('.divvy-station .last-known')).toHaveText('Last known · 3 min ago');
  await expect(page.getByText('Waiting for fresh data')).toHaveCount(5);
  await page.locator('.stop-shared_station').click();
  await expect(page.locator('.map-selected-detail .availability-counts strong')).toHaveText(['7', '12', '—', '9']);
  await expect(page.locator('.map-selected-detail .last-known')).toHaveText('Last known · 3 min ago');
});

for (const viewport of [{ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, { width: 3840, height: 2160 }]) {
  test(`display fits ${viewport.width}×${viewport.height} without scrolling or clipped cards`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await expect(page.locator('.mobility-card')).toHaveCount(6);
    const geometry = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
      cards: [...document.querySelectorAll('.mobility-card')].map(element => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, scroll: element.scrollHeight, client: element.clientHeight };
      }),
    }));
    expect(geometry.width).toBeLessThanOrEqual(viewport.width);
    expect(geometry.height).toBeLessThanOrEqual(viewport.height);
    for (const card of geometry.cards) {
      expect(card.top).toBeGreaterThanOrEqual(0);
      expect(card.left).toBeGreaterThanOrEqual(0);
      expect(card.right).toBeLessThanOrEqual(viewport.width);
      expect(card.bottom).toBeLessThanOrEqual(viewport.height);
      expect(card.scroll).toBeLessThanOrEqual(card.client + 1);
    }
    await page.screenshot({ path: `test-results/display-${viewport.width}x${viewport.height}.png`, fullPage: true });
  });
}
