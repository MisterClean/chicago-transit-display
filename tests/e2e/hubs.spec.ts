import { expect, test } from '@playwright/test';
import { createDemoBoard, defaultConfig } from '../../src/lib/demo';
import { nearbyLocationOptions } from '../../src/lib/location';
import type { BoardCard, BoardConfig, Catalog, Place } from '../../src/lib/types';

const locations = [
  { name: 'Belmont', id: '41320' },
  { name: 'Damen', id: '40590' },
  { name: 'Garfield', id: '40510' },
];

function belmontFixture(rush: boolean) {
  const origin = { lat: 41.939751, lon: -87.65338 };
  const response = createDemoBoard(defaultConfig);
  const [rail, bus, , dock, bikes, scooters] = response.cards;
  rail.place = { ...rail.place!, ...origin, name: 'Belmont', routes: ['Brown', 'Purple', 'Red'] };
  rail.title = 'Belmont';
  rail.events.push(...rail.events.map(event => ({ ...event, id: 'red-' + event.id, route: 'Red', destination: event.destination === 'Loop' ? '95th/Dan Ryan' : 'Howard' })));
  if (rush) rail.events.push(...rail.events.slice(0, 4).map(event => ({
    ...event, id: 'purple-' + event.id, route: 'Purple', destination: event.destination === 'Loop' ? 'Loop' : 'Linden',
  })));
  const buses: BoardCard[] = [
    ['77', 'Westbound', 'Cumberland', 'Belmont Red/Brown/Purple Line Station'],
    ['77', 'Eastbound', 'Diversey/Lake Shore', 'Belmont Red/Brown/Purple Line Station'],
    ['22', 'Northbound', 'Howard', 'Clark & Belmont'],
    ['22', 'Southbound', 'Harrison', 'Clark & Belmont'],
    ['8', 'Southbound', '79th', 'Halsted & Belmont'],
    ['8', 'Northbound', 'Waveland/Broadway', 'Halsted & Belmont'],
    ...(rush ? [
      ['156', 'Westbound', 'Union Station', 'Belmont & Halsted'],
      ['36', 'Southbound', 'LaSalle Metra', 'Broadway & Belmont'],
    ] : []),
  ].map(([route, direction, destination, title], index) => {
    const id = 'stop-' + index;
    const place = { ...bus.place!, id, name: title, routes: [route], direction, lat: origin.lat + index / 10000, lon: origin.lon + index / 2000 };
    return { ...bus, id, place, title, events: bus.events.map(event => ({ ...event, route, destination })) };
  });
  dock.title = 'Wilton Ave & Belmont Ave';
  dock.place = { ...dock.place!, name: dock.title, lat: origin.lat + .0003, lon: origin.lon + .0001 };
  for (const card of [bikes, scooters]) {
    card.vehicles.forEach(ride => {
      ride.lat += origin.lat - defaultConfig.origin.lat;
      ride.lon += origin.lon - defaultConfig.origin.lon;
      delete ride.location_label;
    });
  }
  response.cards = [rail, ...buses, dock, bikes, scooters];
  const { vehicles } = response.transit_positions!;
  vehicles[0] = { ...vehicles[0], route: '77', lat: origin.lat, lon: origin.lon - .003 };
  vehicles[1] = { ...vehicles[1], route: 'Red', lat: origin.lat + .003, lon: origin.lon };
  const places = response.cards.flatMap(card => card.place ?? []);
  const selections = response.cards.flatMap(card => card.place ? [{ id: card.id, place_id: card.place.id, limit: 2 }] : []);
  return { config: { ...defaultConfig, label: 'Belmont Station', origin, selections }, response, places };
}

// Set CHECK_LIVE_HUBS=1 to exercise the local server and current provider
// snapshots. Routine CI uses fixed times and does not contact any provider.
const live = process.env.CHECK_LIVE_HUBS === '1';
const cases = live ? locations : [locations[0], { ...locations[0], name: 'Belmont rush hour' }];
for (const hub of cases) {
  const rush = hub.name === 'Belmont rush hour';
  test(`${hub.name} keeps nearby rides visible across dense departure pages`, async ({ page, request }) => {
    let config: BoardConfig;
    if (live) {
      const catalog = await (await request.get('/api/v1/catalog')).json() as Catalog;
      const { lat, lon } = catalog.places.find(place => place.id === 'cta:rail_station:' + hub.id)!;
      const { suggestions } = nearbyLocationOptions({ lat, lon }, catalog.places);
      config = { ...defaultConfig, origin: { lat, lon }, label: hub.name + ' Station',
        selections: suggestions.map((place: Place) => ({ id: place.id, place_id: place.id, limit: 2 })) };
    } else {
      const fixture = belmontFixture(rush);
      config = fixture.config;
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname;
        const data = path.endsWith('catalog') ? { version: 'demo-1', coverage_note: '', places: fixture.places }
          : path.endsWith('capabilities') ? { schema_version: 1, catalog_version: 'demo-1', providers: fixture.response.providers, geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } }
          : fixture.response;
        return route.fulfill({ json: data });
      });
    }
    await page.route('https://api.protomaps.com/**', route => route.fulfill({ json: {
      version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#303840' } }],
    } }));
    await page.addInitScript(value => localStorage.setItem('near-next:board:v1', JSON.stringify(value)), config);
    await page.setViewportSize({ width: 1388, height: 819 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Load map' }).click();
    await expect(page.locator('.divvy-card')).toHaveCount(3);
    await expect(page.locator('.map-state')).toHaveCount(0);
    await expect(page.locator('.arrival-row').first()).toBeVisible();
    if (live) {
      await expect(page.locator('.divvy-electric, .divvy-scooter')).toHaveCount(2);
      console.log(hub.name, config.selections.length, 'pinned stops,', await page.locator('.vehicle-row').count(), 'fresh rides,',
        await page.locator('.map-transit.is-bus').count(), 'buses,', await page.locator('.map-transit.is-train').count(), 'trains');
    } else {
      await expect(page.locator('.map-vehicle')).toHaveCount(6);
      if (rush) {
        await expect(page.locator('.no-estimate')).toHaveCount(0);
        await expect(page.locator('.route-pill').filter({ hasText: 'Purple' })).toHaveCount(2);
      } else await expect(page.locator('.no-estimate')).toContainText('Purple');
      await expect(page.locator('.vehicle-row .ride-distance')).toHaveCount(6);
      await expect(page.locator('.vehicle-row .bearing')).toHaveCount(6);
      await expect(page.locator('.map-leaders, .ride-code')).toHaveCount(0);
      await expect(page.locator('.divvy-shelf')).not.toContainText(/\b[BS]\d+\b/);
    }
    for (const [width, height] of [[1388, 819], [1280, 720], [960, 704], [1920, 1080], [1080, 1920], [3840, 2160]]) {
      await page.setViewportSize({ width, height });
      if (!live) {
        const markers = page.locator('.map-vehicle, .map-stop-label');
        await expect(markers).toHaveCount(config.selections.length + 6);
        await expect(page.locator('.map-transit.is-bus')).toHaveCount(1);
        await expect(page.locator('.map-transit.is-train')).toHaveCount(1);
        const overlap = () => page.locator('.map-marker, .map-origin, .position-key, .map-navigation, .map-layer-controls, .map-key').evaluateAll(items => {
          const rects = items.map(el => el.getBoundingClientRect());
          return rects.some((a, i) => rects.slice(i + 1).some(b =>
            a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
        });
        await expect.poll(overlap, { message: `Map label collisions at ${width}px`, timeout: 2000 }).toBe(false);
      }
      for (const view of ['Board', 'Panels', 'Timeline']) {
        await page.getByRole('button', { name: view, exact: true }).click();
        const pages = Math.max(1, await page.locator('.page-dot').count());
        if (!live && !rush && width === 1388 && view === 'Panels') expect(pages).toBe(1);
        const directions: string[] = [];
        let stops = 0;
        for (let index = 0; index < pages; index++) {
          await expect(page.locator('.divvy-shelf .divvy-card')).toHaveCount(3);
          directions.push(...await page.locator('.arrival-destination strong').allTextContents());
          stops += await page.locator('.departures article').count();
          const overflow = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('html, .departures, .departures article, .arrival-row, .divvy-card, .map-section')]
            .filter(el => el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2)
            .map(el => [el.className, el.scrollHeight - el.clientHeight, el.scrollWidth - el.clientWidth]));
          expect.soft(overflow, `${width} ${view} #${index}`).toEqual([]);
          const densePreview = rush && view === 'Panels' && index === 0 && (width === 960 || width === 1388);
          if (densePreview || (live && (width === 1388 || overflow.length))) {
            await page.screenshot({ path: `test-results/${hub.name}-${width}-${view}-${index}.png` });
          }
          if (index + 1 < pages) await page.getByRole('button', {name: 'Next board page'}).click();
        }
        if (!live) {
          expect.soft(directions.length, `${view} ${width} ${directions.join(', ')}`).toBe(rush ? 14 : 10);
          if (rush) expect.soft(directions).toContain('Linden');
        }
        expect.soft(stops, `${width} ${view} pins`).toBeGreaterThanOrEqual(config.selections.length - 1);
      }
    }
  });
}
