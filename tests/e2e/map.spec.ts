import { defaultConfig } from '../../src/lib/demo';
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('near-next:mode')) localStorage.setItem('near-next:mode', 'demo');
  });
});

test('map renderer loads its bundled worker and keeps text alternatives available', async ({ page }) => {
  const failures: { path: string; error: string | null }[] = [];
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (url.pathname.includes('worker')) failures.push({ path: url.pathname, error: request.failure()?.errorText ?? null });
  });
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
    version: 8,
    sources: {
      fixture: { type: 'geojson', data: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-87.6354, 41.8895] }, properties: {} }] } },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#13242b' } },
      { id: 'fixture-point', type: 'circle', source: 'fixture', paint: { 'circle-radius': 6, 'circle-color': '#f7be64' } },
    ],
  }) }));
  await page.goto('/');
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('.map-state')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('article', { name: 'Merchandise Mart, cta train' })).toBeVisible();
  await expect(page.locator('.map-attribution')).toContainText('Protomaps');
  await expect(page.locator('.stop-bus_stop .stop-symbol')).toBeVisible();
  await expect(page.locator('.stop-rail_station .stop-symbol')).toBeVisible();
  await expect(page.locator('.stop-shared_station .stop-symbol')).toBeVisible();
  await expect(page.locator('.map-vehicle.is-bike svg')).toHaveCount(3);
  await expect(page.locator('.map-vehicle.is-scooter svg')).toHaveCount(3);
  const bus = page.getByRole('button', { name: /^Demo bus 65/ });
  const train = page.getByRole('button', { name: /^Demo Brown Line train/ });
  await expect(train).toBeVisible();
  await bus.click();
  await expect(page.getByRole('region', { name: 'Bus 65 details' })).toContainText('Demo data');
  await expect(page.getByRole('region', { name: 'Bus 65 details' })).toContainText('Heading W');
  await page.keyboard.press('Escape');
  await expect(bus).toBeFocused();
  await page.getByRole('button', { name: 'CTA bus', exact: true }).click();
  await expect(bus).toHaveCount(0);
  await expect(train).toBeVisible();
  await expect(page.locator('.stop-bus_stop')).toBeVisible();
  await page.locator('.map-vehicle.is-scooter').first().click();
  await expect(page.getByRole('region', { name: /Divvy scooter details/ })).toContainText(/(ft|mi) NE from board/);
  expect(failures).toEqual([]);
});

test('half-screen map preserves all places during pagination, displays both directions and typed bike counts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  // The Divvy panel is always visible. Add transit pins to force a second page.
  await page.addInitScript(config => localStorage.setItem('near-next:board:v1', JSON.stringify(config)), {
    ...defaultConfig,
    selections: [...defaultConfig.selections, ...Array.from({ length: 5 }, (_, index) => ({
      ...defaultConfig.selections[1], id: 'extra-' + index, destination: 'Extra ' + index,
    }))],
  });
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#13242b' } }] }) }));
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.locator('.map-state')).toHaveCount(0, { timeout: 15_000 });
  const mart = page.getByRole('button', { name: 'Merchandise Mart. Show stop details', exact: true });
  await expect(mart).toHaveAttribute('title', /Brown/);
  expect(await page.locator('.map-marker').evaluateAll(items =>
    items.every(item => item.querySelector('svg') && item.textContent === ''))).toBe(true);
  const divvy = page.getByRole('button', { name: 'Orleans St & Merchandise Mart Plaza. Show stop details', exact: true });
  await divvy.click();
  const stationDetails = page.getByRole('region', { name: 'Orleans St & Merchandise Mart Plaza details' });
  await expect(stationDetails).toContainText('7 pedal');
  await expect(stationDetails).toContainText('12 e-bikes');
  await page.getByRole('button', { name: 'Close stop details' }).click();
  await expect(page.locator('.map-vehicle')).toHaveCount(6);
  const geo = await page.locator('.dashboard-layout').evaluate(element => {
    const panes = [...element.children].map(e => e.getBoundingClientRect());
    return { list: panes[0].width, map: panes[1].width, listRight: panes[0].right, mapLeft: panes[1].left };
  });
  expect(Math.abs(geo.list - geo.map)).toBeLessThan(2);
  expect(geo.mapLeft).toBeGreaterThan(geo.listRight);
  await page.getByRole('button', { name: 'Next board page' }).click();
  await expect(mart).toBeVisible();
  await expect(divvy).toBeVisible();
  await expect(page.locator('.map-vehicle')).toHaveCount(6);
  await page.getByRole('button', { name: 'CTA bus', exact: true }).click();
  await expect(page.getByRole('button', { name: 'CTA bus', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await mart.focus();
  await page.keyboard.press('Enter');
  const details = page.getByRole('region', { name: 'Merchandise Mart details' });
  await expect(details).toBeVisible();
  await expect(details).toContainText('Kimball');
  await expect(details).toContainText('Loop');
  await expect(details.locator('.map-times > span')).toHaveCount(4);
  await page.getByRole('button', { name: 'Close stop details' }).click();
  await expect(mart).toBeFocused();
  expect(errors).toEqual([]);
});

test('dropping a pin preserves the zoom and viewport instead of recentering', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#13242b' } }] }) }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  const map = page.locator('.setup-map');
  await expect(map.locator('.map-state')).toHaveCount(0);
  await map.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await map.getByRole('button', { name: 'Zoom in', exact: true }).click();
  const canvas = map.locator('canvas');
  const bounds = await canvas.boundingBox();
  const target = { x: bounds!.width / 2 + 80, y: bounds!.height / 2 - 40 };
  await canvas.click({ position: target });
  await expect(page.getByRole('button', { name: 'Apply location', exact: true })).toBeEnabled();
  await expect.poll(async () => {
    const point = await map.locator('.map-origin').evaluate(element => ({ x: parseFloat((element as HTMLElement).style.left), y: parseFloat((element as HTMLElement).style.top) }));
    return Math.hypot(point.x - target.x, point.y - target.y);
  }).toBeLessThan(2);
  const first = Number(await page.getByLabel('Longitude', { exact: true }).inputValue());
  await canvas.click({ position: { x: target.x + 40, y: target.y } });
  const second = Number(await page.getByLabel('Longitude', { exact: true }).inputValue());
  // At zoom 16.4 a 40px movement is about .00033 degrees, rather than .0013 at 14.4.
  expect(second - first).toBeGreaterThan(0.0002);
  expect(second - first).toBeLessThan(0.0005);
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
});
