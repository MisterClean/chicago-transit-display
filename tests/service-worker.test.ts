import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

test('the offline cache tracks legal notices independently of route tiles', () => {
  const directory = mkdtempSync(join(tmpdir(), 'transit-sw-'));
  const script = resolve('scripts/build-sw.mjs');
  const generate = () => {
    execFileSync(process.execPath, [script], { cwd: directory });
    return readFileSync(join(directory, 'dist/sw.js'), 'utf8').match(/const CACHE = '([^']+)'/)?.[1];
  };
  try {
    mkdirSync(join(directory, 'dist/assets'), { recursive: true });
    mkdirSync(join(directory, 'dist/data'));
    for (const [path, body] of Object.entries({ 'index.html': '<html></html>', 'favicon.svg': '<svg/>', 'data-notices.html': 'Notice v1', 'privacy.html': 'Privacy v1' })) {
      writeFileSync(join(directory, 'dist', path), body);
    }
    writeFileSync(join(directory, 'dist/assets/maplibre-gl-test.js'), 'test');
    const original = generate();
    const worker = readFileSync(join(directory, 'dist/sw.js'), 'utf8');
    expect(worker).not.toContain('transit-routes.geojson');
    expect(worker).not.toContain('maplibre-gl-test.js');
    expect(original).toBeTruthy();
    expect(generate()).toBe(original);
    writeFileSync(join(directory, 'dist/data/transit-routes.geojson'), '{"imported_at":"2026-09-15"}');
    const refreshed = generate();
    expect(refreshed).toBe(original);
    writeFileSync(join(directory, 'dist/data-notices.html'), 'Notice v2');
    const notices = generate();
    expect(notices).not.toBe(refreshed);
    writeFileSync(join(directory, 'dist/privacy.html'), 'Privacy v2');
    expect(generate()).not.toBe(notices);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
