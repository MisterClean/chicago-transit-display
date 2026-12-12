import { expect, test } from '@playwright/test';
import { defaultConfig } from '../../src/lib/demo';

const transit = {
  ...defaultConfig, vehicle_rules: [],
  selections: [defaultConfig.selections[0], { id: 'clark', place_id: 'cta:rail_station:40380', route: 'Blue', limit: 2 }, ...defaultConfig.selections.slice(1, 3)],
  preferences: { ...defaultConfig.preferences, show_map: false },
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(config => {
    if (!localStorage.getItem('near-next:board:v1')) {
      localStorage.setItem('near-next:mode', 'demo');
      localStorage.setItem('near-next:board:v1', JSON.stringify(config));
    }
  }, transit);
});

test('view switching preserves pins and settings across reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('article h3')).toHaveCount(4);
  const names = await page.locator('article h3').allTextContents();
  await page.getByRole('button', { name: 'Panels', exact: true }).click();
  await expect(page.locator('.stop-heading')).toHaveCount(4);
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  await expect(page.locator('.track')).toHaveCount(6);
  await expect(page.locator('.beyond .arrival-time')).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Timeline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article h3')).toHaveText(names);
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await page.getByRole('tab', { name: 'Display', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article h3')).toHaveText(names);
});

for (const [width, height] of [[320, 740], [390, 844], [768, 1024], [960, 704], [1280, 720], [1920, 1080], [1080, 1920], [3840, 2160]]) {
  test(`all transit views fit ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    for (const name of ['Board', 'Panels', 'Timeline']) {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(page.locator('.arrival-time').first()).toBeVisible();
      const bounds = await page.evaluate(() => {
        const area = document.querySelector('.board-section')!.getBoundingClientRect();
        const problems = [];
        for (const item of document.querySelectorAll<HTMLElement>('article, .arrival-row, .arrival-time, .line-badge, .arrival-destination, .stop-copy')) {
          const rect = item.getBoundingClientRect();
          // Font descenders can exceed the line box. Check clipping at the containing row.
          const clipped = item.matches('article, .arrival-row') && (item.scrollWidth > item.clientWidth + 2 || item.scrollHeight > item.clientHeight + 2);
          if (rect.left < area.left - 1 || rect.right > area.right + 1 || rect.bottom > area.bottom + 1 ||
            clipped) {
            problems.push([item.className, item.textContent, item.scrollWidth - item.clientWidth, item.scrollHeight - item.clientHeight]);
          }
        }
        return { problems, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight };
      });
      expect.soft(bounds, name).toEqual({ problems: [], width, height });
      if (width === 1280) {
        await page.screenshot({ path: `test-results/${name.toLowerCase()}.png`, animations: 'disabled' });
      }
    }
  });
}

test('a busy station continues across pages and automatic rotation can be paused', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.clock.install();
  await page.addInitScript(value => localStorage.setItem('near-next:board:v1', JSON.stringify(value)), {
    ...transit,
    selections: Array.from({ length: 10 }, (_, index) => ({
      ...transit.selections[0], id: 'direction-' + index, destination: 'Service ' + (index + 1),
    })),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Display mode' }).click();
  await expect(page.getByRole('button', { name: 'Pause rotation' })).toBeVisible();
  await page.clock.fastForward(26_000);
  await expect(page.getByText('Service 10', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Pause rotation' }).click();
  await page.clock.fastForward(26_000);
  await expect(page.getByText('Service 10', { exact: true })).toBeVisible();
});
