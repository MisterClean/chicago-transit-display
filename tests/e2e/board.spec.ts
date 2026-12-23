import { expect, test, type Page } from '@playwright/test';
import { savedBoard } from './saved-board';
import { createDemoBoard, defaultConfig, demoCatalog } from '../../src/lib/demo';

test.beforeEach(async ({ page }) => {
  await savedBoard(page);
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

const fixedTime = new Date('2026-09-14T17:00:00Z');
async function liveMap(page: Page, snapshot = createDemoBoard(defaultConfig, fixedTime)) {
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ json: {
    version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#13242b' } }],
  } }));
  await page.clock.install({ time: fixedTime });
  await page.addInitScript(() => localStorage.setItem('near-next:mode', 'live'));
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url());
    const body = url.pathname.endsWith('/capabilities')
      ? { schema_version: 1, catalog_version: demoCatalog.version, providers: [], geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } }
      : url.pathname.endsWith('/catalog') ? demoCatalog : { ...snapshot, next_poll_after_s: 3600 };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/');
}

test('estimated markers move between reports and respect reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const snapshot = createDemoBoard(defaultConfig, fixedTime);
  const bus = snapshot.transit_positions!.vehicles[0];
  bus.estimate = [[60, bus.lat, bus.lon - .006]];
  await liveMap(page, snapshot);
  const marker = page.getByRole('button', { name: /^Estimated bus 65/ });
  await expect(marker).toBeVisible();
  await expect(page.locator('.position-key')).toContainText('Estimated');
  await expect(page.getByRole('button', { name: /^Live Brown Line train/ })).toBeVisible();
  const initial = (await marker.boundingBox())!.x;
  await page.clock.fastForward(20_000);
  await expect.poll(async () => (await marker.boundingBox())!.x).toBeLessThan(initial - 5);
  await marker.focus();
  await page.keyboard.press('Enter');
  const details = page.getByRole('region', { name: 'Bus 65 details' });
  await expect(details).toContainText(/Estimated position · Last CTA report 2\ds ago/);
  await page.keyboard.press('Escape');
  await expect(marker).toBeFocused();
  await page.setViewportSize({ width: 1080, height: 1920 });
  await expect(marker).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.fastForward(1000);
  await expect(page.getByRole('button', { name: /^Live bus 65/ })).toBeVisible();
  await expect(page.locator('.position-key')).not.toContainText('Estimated');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.fastForward(1000);
  await expect(marker).toBeVisible();
  await page.clock.fastForward(70_000);
  await expect(page.locator('.map-transit, .position-key')).toHaveCount(0);
});

test('retained live snapshots expire locally even when the next server poll is far away', async ({ page }) => {
  await liveMap(page);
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
