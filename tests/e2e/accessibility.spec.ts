import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { savedBoard } from './saved-board';

test.beforeEach(async ({ page }) => {
  await savedBoard(page);
});

for (const design of ['Station', 'Rollsign', 'Concourse']) for (const theme of ['dark', 'light'] as const) {
  test(`board and settings meet automated accessibility checks in ${design} ${theme} mode`, async ({ page }) => {
    await page.route('https://api.protomaps.com/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': theme === 'dark' ? '#13242b' : '#eef0ee' } }] }) }));
    await page.goto('/');
    if (theme === 'dark' || design !== 'Station') {
      await page.getByRole('button', { name: 'Customize', exact: true }).click();
      await page.getByRole('tab', { name: 'Display', exact: true }).click();
      await page.getByRole('button', { name: design, exact: true }).click();
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click();
      await page.getByRole('button', { name: 'Done', exact: true }).click();
    }
    await expect(page.locator('.map-state')).toHaveCount(0, { timeout: 15_000 });
    const board = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(board.violations).toEqual([]);
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.getByRole('button', { name: 'Customize', exact: true }).click();
    const settings = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(settings.violations).toEqual([]);
    await page.getByRole('tab', { name: 'Share', exact: true }).click();
    await page.getByText('Back up or restore settings').click();
    await page.getByRole('tab', { name: 'Display', exact: true }).click();
    const display = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(display.violations).toEqual([]);
    await page.getByRole('tab', { name: 'Share', exact: true }).click();
    const sharing = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(sharing.violations).toEqual([]);
    expect(await page.locator('.setup-body').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.getByRole('tab', { name: 'Location', exact: true }).click();
    await page.getByLabel('Location name', { exact: true }).fill('A new corner');
    await page.getByRole('radio', { name: /Replace with nearby stops/ }).check();
    const location = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(location.violations).toEqual([]);
    await expect(page.getByRole('button', { name: 'Apply location', exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await expect(page.locator('main')).toHaveAttribute('inert', '');
  });
}
