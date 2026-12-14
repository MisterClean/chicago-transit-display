import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { savedBoard } from './saved-board';
import { defaultConfig } from '../../src/lib/demo';

test.beforeEach(async ({ page }) => {
  await savedBoard(page);
  await page.route('https://api.protomaps.com/**', route => route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { sessionStorage.setItem('clipboard', text); } }, configurable: true });
  });
});

test('keyboard setup and saved display preferences survive reload', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Close customization' })).toBeFocused();
  await page.getByRole('tab', { name: 'Connections', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Display', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel('Display label').fill('Test lobby');
  await expect(page.getByRole('button', { name: 'Imperial' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Metric', exact: true }).click();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '24 hour', exact: true }).click();
  await page.getByRole('switch', { name: 'Show neighborhood map' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Customize', exact: true })).toBeFocused();
  await page.reload();
  await expect(page.locator('.intro-copy h1')).toContainText('Test lobby');
  await expect(page.locator('.ride-distance').first()).toHaveText(/^\d+ m$/);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('complementary', { name: 'Map of selected stops and vehicles' })).toHaveCount(0);
  await expect(page.locator('.board-clock time')).not.toContainText(/AM|PM/);
});

test('pins, filters and reorders a stop, then preserves the selection', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('button', { name: 'Find nearby' }).click();
  await page.getByRole('button', { name: 'Pin Clark/Lake', exact: true }).click();
  await page.getByRole('button', { name: /Pinned & order/ }).click();
  await page.getByLabel('Route for Clark/Lake').selectOption('Blue');
  await page.getByLabel('Arrival limit for Clark/Lake').selectOption('1');
  await page.getByRole('button', { name: 'Move Clark/Lake up' }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload();
  const card = page.getByRole('article', { name: 'Clark/Lake, cta train' });
  await expect(card).toBeVisible();
  await expect(card.locator('.arrival-row')).toHaveCount(2);
  await expect(card.locator('.route-pill')).toHaveText(['Blue', 'Blue']);
  const cards = await page.locator('.mobility-card h3').allTextContents();
  expect(cards.indexOf('Clark/Lake')).toBeLessThan(cards.indexOf('Orleans St & Merchandise Mart Plaza'));
});

test('copying the address bar opens an independent display in a fresh browser', async ({ page, browser }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByLabel('Display label').fill('Private test label');
  const before = page.url();
  const entries = await page.evaluate(() => history.length);
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '24 hour', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const link = page.url();
  expect(link).not.toBe(before);
  expect(await page.evaluate(() => history.length)).toBe(entries);
  expect(new URL(link).search).toBe('');
  expect(new URL(link).hash).toMatch(/^#train=40460:Brown&bus=769:65&metra=CUS:BNSF&divvy=[a-f0-9-]+::3&theme=dark&clock=24h&mode=demo$/);
  const sharedContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const sharedPage = await sharedContext.newPage();
  await sharedPage.route('https://api.protomaps.com/**', route => route.abort());
  await sharedPage.goto(link);
  await expect(sharedPage.locator('html')).toHaveAttribute('data-theme', 'dark');
  const saved = await sharedPage.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(saved).toMatchObject({ no_pin: true, vehicle_rules: [], preferences: { time_format: '24h', show_map: false } });
  expect(saved).not.toHaveProperty('origin');
  expect(saved.selections.map((item: { place_id: string }) => item.place_id)).toEqual(defaultConfig.selections.map(item => item.place_id));
  await expect(sharedPage.getByLabel('Data mode')).toHaveValue('demo');
  await expect(sharedPage.locator('.intro-copy h1')).not.toContainText('Private test label');
  await expect(sharedPage.locator('.mobility-card')).toHaveCount(defaultConfig.selections.length);
  await expect(sharedPage.locator('.dock-distance')).toHaveCount(0);
  await sharedPage.getByRole('button', { name: 'Customize', exact: true }).click();
  await sharedPage.getByRole('tab', { name: 'Display', exact: true }).click();
  await sharedPage.getByLabel('Display label').fill('Independent board');
  await sharedPage.getByRole('button', { name: 'Done', exact: true }).click();
  await sharedPage.goto('/');
  await expect(sharedPage.locator('.intro-copy h1')).toContainText('Independent board');
  await page.reload();
  await expect(page.locator('.intro-copy h1')).toContainText('Private test label');
  await expect(page.locator('.ride-distance').first()).toBeVisible();
  await sharedContext.close();
});

test('hand-edited URL fields control display, routes and order and survive reload', async ({ browser }) => {
  const page = await browser.newPage();
  const link = '/display#train=40460:Brown&bus=769:65:3&view=timeline&theme=dark&mode=demo';
  await page.goto(link);
  await expect(page.getByRole('button', { name: 'Timeline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('article h3')).toHaveText(['Merchandise Mart', 'Grand & Franklin · WB']);
  await page.goto('/display#bus=769:65:3&train=40460:Purple&view=panels&mode=demo');
  await page.getByRole('button', { name: 'Use this display' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Panels', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(saved.selections).toMatchObject([
    { place_id: 'cta:bus_stop:769', route: '65', limit: 3 }, { place_id: 'cta:rail_station:40460', route: 'Purple', limit: 2 },
  ]);
  await page.close();
});

test('a pasted URL in the same tab protects the saved board and supports cancel and accept', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByLabel('Data mode')).toHaveValue('demo');
  const first = page.url();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  const second = page.url();
  expect(second).not.toBe(first);
  const saved = await page.evaluate(() => localStorage.getItem('near-next:board:v1'));
  await page.goto(first);
  await expect(page.getByRole('heading', { name: 'Review this display' })).toBeVisible();
  await expect(page.locator('.import-review')).toContainText('replaces River North');
  await expect(page.locator('.import-review')).toContainText('Your saved pin, label, typed destinations and nearby ride searches won’t carry over.');
  expect(await page.evaluate(() => localStorage.getItem('near-next:board:v1'))).toBe(saved);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(second);
  expect(await page.evaluate(() => localStorage.getItem('near-next:board:v1'))).toBe(saved);
  await expect(page.getByRole('button', { name: 'Timeline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goto(first);
  await page.getByRole('button', { name: 'Use this display' }).click();
  await expect(page).toHaveURL(first);
  await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Map', exact: true })).toBeDisabled();
});

test('mode changes update links, skip navigation preserves them and broken links recover', async ({ page }) => {
  await page.route('**/api/v1/**', route => route.fulfill({ status: 503 }));
  await page.goto('/');
  const mode = page.getByLabel('Data mode');
  await expect(mode).toHaveValue('demo');
  await mode.selectOption('live');
  expect(new URL(page.url()).hash).not.toContain('mode=');
  expect(new URL(page.url()).hash).toContain('train=40460:Brown');
  expect(await page.evaluate(() => localStorage.getItem('near-next:mode'))).toBe('live');
  await mode.selectOption('demo');
  const link = page.url();
  const skip = page.getByRole('link', { name: 'Skip to mobility board' });
  await skip.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#mobility-board')).toBeFocused();
  expect(page.url()).toBe(link);
  await page.goto('/display#v3=bad&mode=live');
  await expect(page.getByText(/Couldn’t open this link/)).toBeVisible();
  await expect(page).toHaveURL(link);
  await expect(mode).toHaveValue('demo');
});

test('a denied clipboard offers a selectable copy of the address', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Share' }).click();
  await page.getByRole('button', { name: 'Copy display link' }).click();
  const link = page.getByRole('textbox', { name: 'Display link', exact: true });
  await expect(link).toHaveValue(page.url());
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  expect(await link.evaluate((input: HTMLTextAreaElement) => input.selectionEnd - input.selectionStart)).toBe(page.url().length);
});

test('optional pin links require review and never replace the automatic address', async ({ page, browser }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Share' }).click();
  const link = page.url();
  await page.getByRole('button', { name: 'Copy display link' }).click();
  expect(await page.evaluate(() => sessionStorage.getItem('clipboard'))).toBe(link);
  await page.getByRole('checkbox', { name: /Include my precise pin/ }).check();
  await page.getByRole('button', { name: 'Copy link with pin' }).click();
  expect(page.url()).toBe(link);
  const precise = await page.evaluate(() => sessionStorage.getItem('clipboard')!);
  const recipient = await browser.newPage();
  await recipient.goto(precise);
  await expect(recipient.getByText(/Includes a precise location pin/)).toBeVisible();
  expect(await recipient.evaluate(() => localStorage.getItem('near-next:board:v1'))).toBeNull();
  await recipient.getByRole('button', { name: 'Use this display' }).click();
  await expect(recipient).toHaveURL(link);
  const next = await recipient.evaluate(() => JSON.parse(localStorage.getItem('near-next:board:v1')!));
  expect(next.origin).toEqual(defaultConfig.origin);
  expect(next.vehicle_rules).toEqual([]);
  await recipient.close();
});

test('imports a saved file and rejects invalid imports without erasing the board', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Share' }).click();
  await page.getByText('Back up or restore settings').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export settings', exact: true }).click();
  const download = await downloadPromise;
  const saved = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(saved).toEqual(defaultConfig);
  const imported = { ...saved, label: 'Imported lobby' };
  await page.getByLabel('Import settings file').setInputFiles({ name: 'board.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) });
  await page.getByRole('checkbox', { name: /Include nearby rides/ }).check();
  await page.getByRole('button', { name: 'Use this display' }).click();
  await expect(page.getByText('Settings imported.')).toBeVisible();
  await page.getByText('Back up or restore settings').click();
  await page.getByLabel('Settings JSON').fill('{"version":999}');
  await page.getByRole('button', { name: 'Import settings', exact: true }).click();
  await expect(page.locator('.setup-feedback')).toContainText('Invalid or unsupported');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.reload();
  await expect(page.locator('.intro-copy h1')).toContainText('Imported lobby');
  await expect(page.locator('.mobility-card')).toHaveCount(6);
});
