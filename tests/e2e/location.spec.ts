import { expect, test } from '@playwright/test';
import { savedBoard } from './saved-board';
import { createDemoBoard, defaultConfig, demoCatalog } from '../../src/lib/demo';
import type { BoardQuery } from '../../src/lib/types';

test.beforeEach(async ({ page }) => {
  await savedBoard(page);
  await page.route('https://api.protomaps.com/**', route => route.abort());
});

test('denied location retains a useful manual entrance workflow', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', { value: {
      getCurrentPosition: (_success: unknown, failure: (error: { code: number }) => void) => failure({ code: 1 }),
    } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await page.getByRole('button', { name: 'Use my location', exact: true }).click();
  await expect(page.locator('.setup-feedback')).toContainText('Location permission was declined');
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude', { exact: true }).fill('41.9');
  await page.getByLabel('Longitude', { exact: true }).fill('-87.64');
  await page.getByRole('button', { name: 'Apply location', exact: true }).click();
  await expect(page.locator('.setup-feedback')).toContainText('Location applied');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(saved.origin).toEqual({ lat: 41.9, lon: -87.64 });
});

test('out-of-area GPS explains the limit and preserves the saved Chicago entrance', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 40.7, longitude: -74, accuracy: 10 });
  await page.goto('/');
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!).origin);
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await page.getByRole('button', { name: 'Use my location', exact: true }).click();
  await expect(page.locator('.setup-feedback')).toContainText(/Chicago service area/);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!).origin);
  expect(saved).toEqual(original);
});

test('ambiguous address search requires candidate and entrance confirmation without saving address text', async ({ page }) => {
  let submitted: unknown;
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: {
    schema_version: 1, catalog_version: demoCatalog.version, providers: [], geocoding: true, limits: { max_cards: 12, max_radius_m: 2000 },
  } }));
  await page.route('**/api/v1/catalog', route => route.fulfill({ json: demoCatalog }));
  await page.route('**/api/v1/board/query', route => route.fulfill({ json: createDemoBoard(defaultConfig) }));
  await page.route('**/api/v1/geocode', async route => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [
      { label: 'Fixture entrance east', lat: 41.9, lon: -87.64 },
      { label: 'Fixture entrance west', lat: 41.901, lon: -87.65 },
    ] }) });
  });
  await page.goto('/');
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!).origin);
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await expect(page.getByText('Find an address', { exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByRole('button', { name: 'Live', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await page.getByText('Find an address', { exact: true }).click();
  await page.getByLabel('Find a Chicago address').fill('Private submitted address');
  await page.getByRole('button', { name: 'Find address', exact: true }).click();
  await page.getByRole('button', { name: 'Fixture entrance west' }).click();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!).origin)).toEqual(original);
  await page.getByRole('button', { name: 'Apply location', exact: true }).click();
  const serialized = await page.evaluate(() => localStorage.getItem('near-next:board:v1')!);
  expect(JSON.parse(serialized).origin).toEqual({ lat: 41.901, lon: -87.65 });
  expect(serialized).not.toContain('Private submitted address');
  expect(submitted).toEqual({ query: 'Private submitted address' });
});

test('draft survives tabs, blocks accidental dismissal, and applies location with reviewed stops', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude', { exact: true }).fill('41.89');
  await page.getByLabel('Longitude', { exact: true }).fill('-87.635');
  await page.getByLabel('Location name', { exact: true }).fill('Test corner');
  await expect(page.getByRole('radio', { name: /Replace with nearby stops/ })).toBeChecked();
  const included = page.getByRole('checkbox', { name: /Include/ });
  expect(await included.count()).toBeGreaterThan(0);
  const chosenCount = await included.count();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Location', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('Location name', { exact: true })).toHaveValue('Test corner');
  await expect(page.getByRole('button', { name: 'Apply location', exact: true })).toBeFocused();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!))).toEqual(original);
  await page.getByRole('button', { name: 'Apply location', exact: true }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(saved.origin).toEqual({ lat: 41.89, lon: -87.635 });
  expect(saved.label).toBe('Test corner');
  expect(saved.selections).toHaveLength(chosenCount);
  expect(saved.vehicle_rules).toEqual(original.vehicle_rules);
  expect(saved.selections.every((selection: { id: string }) => selection.id.startsWith('location:'))).toBe(true);
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Test corner', exact: true })).toBeVisible();
});

test('a move selects nearby CTA, Metra, and Divvy stations and sends both vehicle rules to the new pin', async ({ page }) => {
  const origin = { lat: 41.9397, lon: -87.6711 };
  const kinds = ['bus_stop', 'rail_station', 'metra_station', 'shared_station'] as const;
  const nearby = kinds.map((kind, index) => ({
    ...demoCatalog.places.find(place => place.kind === kind)!,
    id: `nearby:${kind}`, name: `Nearby ${kind}`, lat: origin.lat + (index + 1) / 10000, lon: origin.lon,
  }));
  const vehicleRules = [defaultConfig.vehicle_rules[0], { id: 'nearby-scooters', provider_id: 'divvy', type: 'scooter', radius_m: 400, limit: 2 }] as const;
  await page.addInitScript(config => {
    localStorage.setItem('near-next:mode', 'live');
    localStorage.setItem('near-next:board:v1', JSON.stringify(config));
  }, { ...defaultConfig, vehicle_rules: vehicleRules });
  let lastQuery: BoardQuery | undefined;
  const snapshot = { ...createDemoBoard(defaultConfig), cards: [] };
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/board/query')) lastQuery = route.request().postDataJSON();
    const data = path.endsWith('/capabilities')
      ? { schema_version: 1, catalog_version: demoCatalog.version, providers: snapshot.providers, geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } }
      : path.endsWith('/catalog') ? { ...demoCatalog, places: [...demoCatalog.places, ...nearby] } : snapshot;
    return route.fulfill({ json: data });
  });
  await page.goto('/');
  await expect.poll(() => lastQuery?.origin).toEqual(defaultConfig.origin);
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude', { exact: true }).fill(String(origin.lat));
  await page.getByLabel('Longitude', { exact: true }).fill(String(origin.lon));
  await expect(page.getByRole('radio', { name: /Replace with nearby stops/ })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: /Include Nearby/ })).toHaveCount(4);
  await page.getByRole('button', { name: 'Apply location', exact: true }).click();
  await expect.poll(() => lastQuery?.selections.map(selection => selection.place_id)).toEqual(nearby.map(place => place.id));
  expect(lastQuery?.origin).toEqual(origin);
  expect(lastQuery?.vehicle_rules).toEqual(vehicleRules);
});

test('the keep option preserves pins and applies the new location', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude', { exact: true }).fill('41.895');
  await expect(page.getByRole('radio', { name: /Replace with nearby stops/ })).toBeChecked();
  await page.getByRole('radio', { name: /Keep my pinned stops/ }).check();
  await page.getByLabel('Longitude', { exact: true }).fill('-87.64');
  await expect(page.getByRole('radio', { name: /Keep my pinned stops/ })).toBeChecked();
  await page.getByRole('button', { name: 'Apply location', exact: true }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(saved.origin).toEqual({ lat: 41.895, lon: -87.64 });
  expect(saved.selections).toEqual(defaultConfig.selections);
});

test('discard restores the saved pin and invalid coordinates cannot be applied', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  const original = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude', { exact: true }).fill('');
  await expect(page.getByRole('button', { name: 'Apply location', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Close customization' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
  await expect(page.getByLabel('Latitude', { exact: true })).toHaveValue(original.origin.lat.toFixed(6));
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!))).toEqual(original);
});

for (const display of [
  { width: 320, height: 740, zoom: 1, direction: 'ltr' },
  { width: 390, height: 844, zoom: 1, direction: 'ltr' },
  { width: 852, height: 903, zoom: 1, direction: 'ltr' },
  { width: 1280, height: 720, zoom: 1, direction: 'ltr' },
  { width: 1440, height: 1000, zoom: 2, direction: 'ltr' },
  { width: 390, height: 844, zoom: 1, direction: 'rtl' },
]) {
  test(`location actions remain visible at ${display.width}px, ${display.zoom * 100}% scale, ${display.direction}`, async ({ page }) => {
    await page.setViewportSize(display);
    await page.goto('/');
    await page.evaluate(({ zoom, direction }) => { document.documentElement.style.zoom = String(zoom); document.documentElement.dir = direction; }, display);
    await page.getByRole('button', { name: 'Customize', exact: true }).click();
    await page.getByRole('tab', { name: 'Location', exact: true }).click();
    await page.getByLabel('Location name', { exact: true }).fill('A long neighborhood display label for the new corner');
    for (const name of ['Apply location', 'Discard changes']) {
      const bounds = await page.getByRole('button', { name, exact: true }).boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(display.width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(display.height);
    }
  });
}
