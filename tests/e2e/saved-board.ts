import type { Page } from '@playwright/test';
import { defaultConfig } from '../../src/lib/demo';
import type { DataMode } from '../../src/lib/types';

// Start board-specific workflows as a returning visitor. Preserve subsequent edits.
export async function savedBoard(page: Page, mode: DataMode = 'demo') {
  await page.addInitScript(({ config, mode }) => {
    if (!localStorage.getItem('near-next:board:v1')) localStorage.setItem('near-next:board:v1', JSON.stringify(config));
    if (!localStorage.getItem('near-next:mode')) localStorage.setItem('near-next:mode', mode);
  }, { config: defaultConfig, mode });
}
