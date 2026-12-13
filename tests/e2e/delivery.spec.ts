import { expect, test, type WebSocketRoute } from '@playwright/test';
import { savedBoard } from './saved-board';
import { gzipSync } from 'node:zlib';
import { createDemoBoard, defaultConfig } from '../../src/lib/demo';

test('a live screen applies compressed changes and recovers a missing frame over HTTP', async ({ page }) => {
  await savedBoard(page, 'live');
  const { cards, providers, catalog_version, attributions, next_poll_after_s, server_time } = createDemoBoard(defaultConfig);
  const identity = cards.map(({ id, kind, title, subtitle, provider_id, place }) => ({ id, kind, title, subtitle, provider_id, place }));
  const availability = (classic: number) => ({ classic, electric: 4, scooters: 1, docks: 19, rental_state: 'available' });
  const snapshot = (classic: number) => ({
    seq: 0, next_poll_after_s, server_time, positions: null,
    metadata: { cards: identity, providers, catalog_version, attributions },
    cards: cards.map(card => card.availability ? { ...card, availability: availability(classic) } : card),
  });
  const requests: string[] = [];
  let stream: WebSocketRoute;
  let subscription: unknown;
  await page.route('https://api.protomaps.com/**', route => route.abort());
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    if (path.endsWith('/capabilities')) return route.fulfill({ json: {
      schema_version: 1, delivery: 1, catalog_version, providers, geocoding: false,
      limits: { max_cards: 12, max_radius_m: 2000 },
    } });
    if (path.endsWith('/board/updates')) {
      expect(route.request().postDataJSON()).toEqual({ query: subscription, revisions: [] });
      return route.fulfill({ json: { ...snapshot(8), revisions: Array(cards.length + 2).fill('a'.repeat(32)) } });
    }
    return route.abort();
  });
  await page.routeWebSocket('**/api/v1/board/stream', socket => {
    socket.onMessage(message => {
      stream = socket;
      subscription = JSON.parse(message.toString());
      socket.send(gzipSync(JSON.stringify(snapshot(2))));
    });
  });
  await page.goto('/');
  const counts = page.locator('.availability-counts strong');
  await expect(counts).toHaveText(['2', '4', '1', '19']);
  const patch = (seq: number) => gzipSync(JSON.stringify({
    seq, next_poll_after_s, server_time,
    cards: cards.map(card => card.availability ? { ...card, availability: availability(5) } : null),
  }));
  stream!.send(patch(1));
  await expect(counts).toHaveText(['5', '4', '1', '19']);
  stream!.send(patch(3));
  await expect(counts).toHaveText(['8', '4', '1', '19']);
  expect(requests).toContain('/api/v1/board/updates');
  expect(requests).not.toContain('/api/v1/catalog');
  expect(requests).not.toContain('/api/v1/board/query');
});
