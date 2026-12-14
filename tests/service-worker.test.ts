import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

function buildFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'transit-sw-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const script = resolve('scripts/build-sw.mjs');
  const dist = join(directory, 'dist');
  const worker = join(dist, 'sw.js');
  mkdirSync(join(dist, '.vite'), { recursive: true });
  mkdirSync(join(dist, 'assets'));
  cpSync('public/fonts', join(dist, 'fonts'), { recursive: true });
  const manifest = {
    'index.html': { file: 'assets/index-test1234.js', css: ['assets/index-test1234.css'] },
    'worker': { file: 'assets/maplibre-gl-test1234.js' },
  };
  for (const path of ['index.html', 'favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'data-notices.html', 'privacy.html',
    manifest['index.html'].file, ...manifest['index.html'].css, manifest.worker.file]) {
    writeFileSync(join(dist, path), path);
  }
  const generate = () => {
    // Each Vite build recreates the manifest and clears the last worker.
    rmSync(worker, { force: true });
    writeFileSync(join(dist, '.vite/manifest.json'), JSON.stringify(manifest));
    execFileSync(process.execPath, [script], { cwd: directory, stdio: 'pipe' });
    return readFileSync(worker, 'utf8').match(/const CACHE = '([^']+)'/)?.[1];
  };
  return { directory, dist, worker, generate };
}

test('the offline cache tracks legal notices independently of route tiles', () => {
  const { directory, dist, worker, generate } = buildFixture();
  const original = generate();
  const content = readFileSync(worker, 'utf8');
  expect(content).not.toContain('transit-routes.geojson');
  expect(content).not.toContain('maplibre-gl-test1234.js');
  expect(content).toContain('index-test1234.css');
  expect(original).toBeTruthy();
  expect(generate()).toBe(original);
  mkdirSync(join(directory, '.cache/routes'), { recursive: true });
  writeFileSync(join(directory, '.cache/routes/transit-routes.geojson'), '{"imported_at":"2026-09-15"}');
  expect(generate()).toBe(original);
  writeFileSync(join(dist, 'data-notices.html'), 'Notice v2');
  const notices = generate();
  expect(notices).not.toBe(original);
  writeFileSync(join(dist, 'privacy.html'), 'Privacy v2');
  expect(generate()).not.toBe(notices);
});

test.each(['favicon.ico', 'apple-touch-icon.png'])('the offline shell requires and versions %s', file => {
  const { dist, generate } = buildFixture();
  const before = generate();
  writeFileSync(join(dist, file), 'new icon');
  expect(generate()).not.toBe(before);
  rmSync(join(dist, file));
  expect(generate).toThrow('Missing files from public build');
});

test.each(['.env', 'fonts/notes.txt', 'assets/extra-12345678.js', 'assets/index-test1234.js.map'])(
  'the release build rejects an unlisted file %s', file => {
    const { dist, generate } = buildFixture();
    writeFileSync(join(dist, file), 'fixture');
    expect(generate).toThrow('Unexpected file in public build');
  },
);

test('missing lazy bundles stop the release before publication', () => {
  const { dist, generate } = buildFixture();
  rmSync(join(dist, 'assets/maplibre-gl-test1234.js'));
  expect(generate).toThrow('Missing files from public build');
});
