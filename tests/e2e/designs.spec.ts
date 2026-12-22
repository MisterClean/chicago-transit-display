import { expect, test } from '@playwright/test';
import { createDemoBoard, defaultConfig, demoCatalog } from '../../src/lib/demo';
import { savedBoard } from './saved-board';

test('choosing a theme restyles the board, survives reload and travels in the link', async ({ page, browser }) => {
  await savedBoard(page);
  await page.route('https://api.protomaps.com/**', route => route.abort());
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-design', 'station');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByRole('button', { name: 'Rollsign', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Rollsign', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-design', 'rollsign');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#e6e9ea');
  expect(new URL(page.url()).hash).toContain('&design=rollsign');
  const shared = await browser.newPage();
  await shared.goto(page.url());
  await expect(shared.locator('html')).toHaveAttribute('data-design', 'rollsign');
  await shared.close();
});

for (const view of ['board', 'panels', 'timeline']) {
  for (const [width, height] of [[1920, 1080], [1280, 720], [1080, 1920], [390, 844], [320, 740]]) {
    test(`Rollsign ${view} fits ${width}×${height} without clipped signs`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height });
      await page.goto(`/display#train=40460:Brown&train=40380:Blue&bus=769:65&metra=CUS:BNSF&view=${view}&design=rollsign&mode=demo`);
      await expect(page.locator('.arrival-row').first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const clipped = await page.locator('.route-pill, .arrival-destination strong').evaluateAll(nodes => nodes
        .filter(node => node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1).map(node => node.textContent));
      expect(clipped).toEqual([]);
    });
  }
}

for (const [width, height] of [[1920, 1080], [1280, 720], [1080, 1920], [390, 844], [320, 740]]) {
  test(`Concourse fits every sign at ${width}×${height}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height });
    await page.goto('/display#train=40460:Brown&train=40380:Blue&bus=769:65&metra=CUS:BNSF&design=concourse&mode=demo');
    await expect(page.locator('.sign').first()).toBeVisible();
    await expect(page.getByRole('group', { name: 'Display view' })).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const collisions = await page.locator('.sign').evaluateAll(signs => signs.filter(sign => {
      const box = (name: string) => sign.querySelector(name)?.getBoundingClientRect();
      const [figure, unit, notes, place] = ['.sign-figure strong', '.sign-figure > span', '.sign-notes', '.sign-place'].map(box);
      return (unit && notes && unit.right > notes.left) || (figure && place && place.bottom > figure.top + 2) || sign.scrollWidth > sign.clientWidth;
    }).map(sign => sign.textContent));
    expect(collisions).toEqual([]);
  });
}

test('Concourse turns a sign yellow when it is time to walk', async ({ page }) => {
  await savedBoard(page);
  await page.route('https://api.protomaps.com/**', route => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByRole('button', { name: 'Concourse', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const kimball = page.getByRole('article', { name: /Brown to Kimball/ });
  await expect(kimball).toHaveClass(/is-go/);
  await expect(kimball).toContainText('Leave now');
  await expect(page.getByRole('article', { name: /Brown to Loop/ })).not.toHaveClass(/is-go/);
});

const bikes = '/display#train=40460:Brown&train=40380:Blue&bus=769:65&divvy=a3a5428e-a135-11e9-9cda-0a87ae2ba916&design=concourse&mode=demo';

test('Concourse gives a Divvy station its own sign, which stays put and never says go', async ({ page }) => {
  await page.goto(bikes);
  const dock = page.getByRole('article', { name: /divvy station$/ });
  await expect(dock).toContainText('19bikes');
  await expect(dock).toContainText('12 electric, 7 pedal');
  await expect(dock).toContainText('9 docks free');
  await expect(dock).not.toHaveClass(/is-go/);
  await expect(page.locator('.divvy-shelf, .divvy-card')).toHaveCount(0);
});

for (const [width, height] of [[1920, 1080], [1280, 720], [1080, 1920], [390, 844], [320, 740]]) {
  test(`Concourse bike signs hold every state at ${width}×${height}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height });
    await page.addInitScript(config => localStorage.setItem('near-next:board:v1', JSON.stringify(config)),
      { ...defaultConfig, preferences: { ...defaultConfig.preferences, design: 'concourse', show_map: false } });
    await savedBoard(page, 'live');
    const now = new Date();
    const board = createDemoBoard(defaultConfig, now);
    const [dock] = board.cards.filter(card => card.kind === 'shared_station');
    const [ebikes, scooters] = board.cards.filter(card => card.kind === 'vehicles');
    dock.title = 'Dusable Lake Shore Dr & Wellington Ave';
    dock.freshness = { ...dock.freshness!, fetched_at: new Date(+now - 12 * 60_000).toISOString(), source_observed_at: new Date(+now - 12 * 60_000).toISOString(), stale_at: new Date(+now - 1).toISOString() };
    dock.availability = { classic: null, electric: 1, scooters: 2, docks: 1, rental_state: 'available' };
    ebikes.vehicles = [];
    scooters.freshness = { ...scooters.freshness!, stale_at: new Date(+now - 1).toISOString() };
    await page.route('**/api/v1/**', route => {
      const url = route.request().url();
      const body = url.includes('capabilities')
        ? { schema_version: 1, catalog_version: demoCatalog.version, providers: [], geocoding: false, limits: { max_cards: 12, max_radius_m: 2000 } }
        : url.includes('catalog') ? demoCatalog : board;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto('/');
    const signs = page.locator('.sign-band .sign');
    await expect(signs).toHaveCount(3);
    await expect(signs.nth(0)).toContainText('1e-bike');
    await expect(signs.nth(0)).toContainText('3 min walk · 12 min old');
    await expect(signs.nth(1)).toContainText('None');
    await expect(signs.nth(2)).toContainText('Waiting for fresh availability');
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: `test-results/bike-signs-${width}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const collisions = await signs.evaluateAll(items => items.flatMap(sign => {
      const outer = sign.getBoundingClientRect();
      const parts = ['.ride-line .line-badge', '.ride-name', '.sign-figure, .sign-word', '.sign-notes']
        .flatMap(name => [...sign.querySelectorAll<HTMLElement>(name)]).filter(item => item.offsetHeight && item.textContent)
        .map(item => { const range = document.createRange(); range.selectNodeContents(item); const box = range.getBoundingClientRect();
          // A figure's box is taller than its digits.
          const trim = item.matches('.sign-figure') ? box.height * .2 : 0;
          return { left: box.left, right: box.right, top: box.top + trim, bottom: box.bottom - trim }; });
      const hit = parts.some((a, i) => a.right > outer.right + 1 || a.bottom > outer.bottom + 1
        || parts.slice(i + 1).some(b => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 2 && b.top < a.bottom - 2));
      return hit ? [sign.textContent] : [];
    }));
    expect(collisions).toEqual([]);
  });
}
