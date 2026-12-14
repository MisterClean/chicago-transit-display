import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createDemoBoard, defaultConfig, demoCatalog } from '../../src/lib/demo';
import type { BoardConfig, BoardQuery } from '../../src/lib/types';

const style = { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e7edf1' } }] };
const storedBoard = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1') ?? 'null') as BoardConfig | null);
const snapshot = createDemoBoard(defaultConfig);
const capabilities = {
  schema_version: 1, catalog_version: demoCatalog.version, providers: snapshot.providers,
  geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 },
};

test.beforeEach(async ({ page }) => {
  await page.route('https://api.protomaps.com/**', route => route.fulfill({ json: style }));
});

test('click and drag preview a new pin and only confirmation saves an unfiltered light board', async ({ page }) => {
  const queries: BoardQuery[] = [];
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/capabilities')) return route.fulfill({ json: capabilities });
    if (path.endsWith('/catalog')) return route.fulfill({ json: demoCatalog });
    if (path.endsWith('/board/query')) {
      const query = route.request().postDataJSON();
      queries.push(query);
      return route.fulfill({ json: createDemoBoard({ ...defaultConfig, ...query }) });
    }
    return route.abort();
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Where’s your display?' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const map = page.locator('.welcome-map');
  await map.getByRole('button', { name: 'Load map' }).click();
  await expect(map.getByRole('img', { name: 'Board location' })).toBeVisible();
  await page.getByText('Enter coordinates').click();
  const longitude = page.getByLabel('Longitude');
  const canvas = map.locator('canvas');
  const bounds = (await canvas.boundingBox())!;
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
  await page.mouse.click(x + 40, y);
  await expect.poll(async () => Number(await longitude.inputValue())).toBeGreaterThan(defaultConfig.origin.lon);
  await page.mouse.move(x - 100, y + 30);
  await page.mouse.down();
  await page.mouse.move(x - 20, y + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Number(await longitude.inputValue())).toBeLessThan(defaultConfig.origin.lon);
  const lon = Number(await longitude.inputValue());
  expect(await storedBoard(page)).toBeNull();
  expect(queries).toHaveLength(0);
  await expect(page.getByRole('list', { name: 'Included feeds' }).getByRole('listitem')).toHaveCount(4);
  const rides = page.getByRole('checkbox', { name: /Find nearby e-bikes/ });
  await expect(rides).not.toBeChecked();
  await rides.check();
  await page.getByRole('button', { name: 'Create display' }).click();
  await expect(page.getByLabel('Data mode')).toHaveValue('live');
  const saved = (await storedBoard(page))!;
  expect(new URL(page.url()).hash.slice(1).split('&')).toEqual(saved.selections.map(({ place_id }) => place_id
    .replace('cta:bus_stop:', 'bus=').replace('cta:rail_station:', 'train=')
    .replace('metra:metra_station:', 'metra=').replace('divvy:shared_station:', 'divvy=')));
  expect(saved.origin.lon).toBe(lon);
  expect(saved.preferences).toMatchObject({ theme: 'light', show_map: true, show_alerts: true });
  expect(saved.vehicle_rules.map(rule => rule.type)).toEqual(['electric', 'scooter']);
  expect(new Set(saved.selections.map(stop => stop.place_id.split(':')[1]))).toEqual(new Set(['bus_stop', 'rail_station', 'metra_station', 'shared_station']));
  expect(saved.selections.every(stop => !stop.route && !stop.destination)).toBe(true);
  await expect.poll(() => queries[0]?.origin).toEqual(saved.origin);
  await page.reload();
  await expect(page.getByRole('heading', { name: saved.label, exact: true })).toBeVisible();
  await expect(page.locator('.onboarding')).toHaveCount(0);
});

test('a narrow screen can retry a failed search, move away from empty results and finish by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: { ...capabilities, delivery: 1 } }));
  let fail = true;
  await page.route('**/api/v1/catalog', route => {
    if (fail) return route.fulfill({ status: 503 });
    const places = [{ ...demoCatalog.places[0], ...defaultConfig.origin, lat: 41.94, name: 'New station' }];
    return route.fulfill({ json: { ...demoCatalog, places, total: places.length } });
  });
  await page.route('**/api/v1/routes', route => route.abort());
  await page.routeWebSocket('**/api/v1/board/stream', () => {});
  await page.goto('/');
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  expect(await storedBoard(page)).toBeNull();
  await page.reload();
  const create = page.getByRole('button', { name: 'Create display' });
  await expect(create).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText(/No stops near this pin/)).toBeVisible();
  await expect(create).toBeDisabled();
  await page.getByText('Enter coordinates').click();
  await page.getByLabel('Latitude').fill('42.5');
  await expect(create).toBeDisabled();
  await page.getByLabel('Latitude').fill('41.94');
  await expect(create).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'New station' })).toBeVisible();
  await expect(page.locator('.map-state')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(audit.violations).toEqual([]);
  await create.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#mobility-board')).toBeFocused();
  expect((await storedBoard(page))?.origin.lat).toBe(41.94);
});

test('GPS previews a pin, and a host without Divvy creates a transit-only board', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 41.891, longitude: -87.635 });
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/capabilities')) return route.fulfill({ json: {
      ...capabilities, providers: capabilities.providers.map(provider => provider.id === 'divvy'
        ? { ...provider, connection_state: 'pending' } : provider),
    } });
    if (path.endsWith('/catalog')) return route.fulfill({ json: demoCatalog });
    return route.abort();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(page.getByText('41.89100, -87.63500')).toBeVisible();
  await expect(page.getByText('Divvy', { exact: true })).toHaveCount(0);
  expect(await storedBoard(page)).toBeNull();
  await page.getByRole('button', { name: 'Create display' }).click();
  await expect(page.getByLabel('Data mode')).toBeVisible();
  const board = (await storedBoard(page))!;
  expect(board.origin).toEqual({ lat: 41.891, lon: -87.635 });
  expect(board.vehicle_rules).toEqual([]);
  expect(board.preferences.show_map).toBe(false);
  expect(board.selections.some(place => place.place_id.startsWith('divvy:'))).toBe(false);
});

test('missing backend and map still allow an explicit demo, with no automatic sample board', async ({ page }) => {
  await page.route('https://api.protomaps.com/**', route => route.abort());
  await page.route('**/api/v1/**', route => route.fulfill({ status: 503 }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Load map' }).click();
  await expect(page.getByText('Map unavailable')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create display' })).toBeDisabled();
  expect(await storedBoard(page)).toBeNull();
  await page.getByRole('button', { name: 'Try the River North demo' }).click();
  await page.getByRole('button', { name: 'Create display' }).click();
  await expect(page.getByLabel('Data mode')).toHaveValue('demo');
  await expect(page.locator('.arrival-time').first()).toBeVisible();
});

test('search and draft coordinates stay local and a board can start without a pin or map', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    if (path.endsWith('/capabilities')) return route.fulfill({ json: { ...capabilities, delivery: 1 } });
    if (path.endsWith('/catalog')) return route.fulfill({ path: 'server/data/catalog.json' });
    return route.abort();
  });
  const frames: BoardQuery[] = [];
  await page.routeWebSocket('**/api/v1/board/stream', socket => {
    socket.onMessage(text => { frames.push(JSON.parse(text.toString())); });
  });
  let maps = 0;
  await page.route('https://api.protomaps.com/**', route => { maps++; return route.abort(); });
  await page.goto('/');
  await page.getByText('Enter coordinates', { exact: true }).click();
  await page.getByLabel('Latitude').fill('41.901234');
  await page.getByRole('button', { name: /Search by stop name/ }).click();
  const input = page.getByLabel('Stop or station name');
  await input.fill('private search fixture');
  await expect(page.getByText('No matching stops')).toBeVisible();
  await input.fill('Damen');
  await expect(page.getByRole('button', { name: /^Damen · rail station/ })).toHaveCount(4);
  await input.fill('Damen Blue');
  await expect(page.getByRole('button', { name: /^Damen · rail station Blue$/ })).toBeVisible();
  await input.fill('Clark/Lake');
  await page.getByRole('button', { name: /Clark\/Lake/ }).first().click();
  await expect.poll(() => frames.length).toBe(1);
  expect(frames[0]).not.toHaveProperty('origin');
  expect(frames[0]).not.toHaveProperty('include_positions');
  expect(frames[0].vehicle_rules).toEqual([]);
  expect((await storedBoard(page))!).not.toHaveProperty('origin');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('button', { name: 'Find stops', exact: true }).click();
  await page.getByLabel('Search stops and stations').fill('another synthetic search');
  await expect(page.getByText('No stops in this search.')).toBeVisible();
  await page.getByRole('tab', { name: 'Location', exact: true }).click();
  await expect(page.getByText('Find an address')).toHaveCount(0);
  expect(requests.filter(path => !['/api/v1/catalog', '/api/v1/capabilities'].includes(path))).toEqual([]);
  expect(maps).toBe(0);
  expect(frames).toHaveLength(1);
});

test('a shared schedule timeline leaves page buttons and Customize reachable', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/capabilities')) return route.fulfill({ json: capabilities });
    if (path.endsWith('/catalog')) return route.fulfill({ json: demoCatalog });
    if (!path.endsWith('/board/query')) return route.abort();
    const board = createDemoBoard({ ...defaultConfig, ...route.request().postDataJSON() });
    for (const card of board.cards) {
      for (const event of card.events) {
        event.time_basis = 'schedule';
        event.scheduled_at = event.expected_at ?? event.scheduled_at;
        event.expected_at = null;
      }
    }
    return route.fulfill({ json: board });
  });
  await page.goto('/display#train=40460:Brown&bus=769&bus=4626&train=40380:Blue&metra=CUS:BNSF&train=40710&view=timeline&scale=1.1&orientation=portrait');
  await expect(page.locator('.arrival-row').first()).toBeVisible();
  const pages = await page.locator('.page-dot').count();
  expect(pages).toBeGreaterThan(1);
  for (let index = 0; index < pages; index++) {
    const overflow = await page.locator('.departures').evaluate(el => el.scrollHeight - el.clientHeight);
    expect(overflow).toBeLessThanOrEqual(2);
    await page.getByRole('button', { name: 'Next board page' }).click({ timeout: 3000 });
  }
  await page.getByRole('button', { name: 'Customize', exact: true }).click({ timeout: 3000 });
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('remembered map access is revocable and reset clears this board only', async ({ page }) => {
  await page.route('**/api/v1/**', route => route.fulfill({ status: 503 }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try the River North demo' }).click();
  await page.getByLabel('Remember on this device').check();
  await page.getByRole('button', { name: 'Load map' }).click();
  await page.getByRole('button', { name: 'Create display' }).click();
  await expect(page.locator('.mobility-map-canvas')).toBeVisible();
  await page.reload();
  await expect(page.locator('.mobility-map-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByRole('button', { name: /Stop map requests/ }).click();
  await expect(page.locator('.mobility-map-canvas')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Load map' })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('unrelated-setting', 'keep'));
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Share' }).click();
  await page.getByRole('button', { name: 'Reset this device' }).click();
  await page.getByRole('button', { name: 'Confirm reset' }).click();
  await expect(page.getByRole('heading', { name: 'Where’s your display?' })).toBeVisible();
  expect(await storedBoard(page)).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('unrelated-setting'))).toBe('keep');
  await expect(page).toHaveURL('/');
  expect(await page.evaluate(() => localStorage.getItem('near-next:mode'))).toBeNull();
});
