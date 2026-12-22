import { expect, test } from '@playwright/test';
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
