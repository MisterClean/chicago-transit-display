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
