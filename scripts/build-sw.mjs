import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';

// Vite copies public/ verbatim. Only publish intentional static files and
// bundles emitted by this build, including the lazy map worker.
const manifestPath = 'dist/.vite/manifest.json';
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const bundles = new Set(Object.values(manifest).flatMap(chunk => [
  chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? []),
]));
for (const name of bundles) {
  if (!/^assets\/[\w-]+-[\w-]{8}\.(js|css)$/.test(name)) throw new Error(`Unexpected bundle name: ${name}`);
}
const pages = ['index.html', 'privacy.html', 'data-notices.html'];
const icons = ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png'];
const fonts = ['dm-sans-latin-variable.woff2', 'manrope-latin-variable.woff2', 'big-shoulders-latin-variable.woff2', 'inter-latin-variable.woff2',
  'DM-Sans-OFL.txt', 'Manrope-OFL.txt', 'Big-Shoulders-OFL.txt', 'Inter-OFL.txt'];
const published = new Set([...pages, ...icons, ...fonts.map(name => `fonts/${name}`), ...bundles]);
const missing = new Set(published);
for (const entry of await readdir('dist', { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue;
  const name = relative('dist', join(entry.parentPath, entry.name)).split(sep).join('/');
  if (!entry.isFile() || (name !== '.vite/manifest.json' && !missing.delete(name))) {
    throw new Error(`Unexpected file in public build: ${name}`);
  }
}
if (missing.size) throw new Error(`Missing files from public build: ${[...missing].join(', ')}`);
await unlink(manifestPath);
const shell = await readFile('dist/index.html', 'utf8');
const assets = [...published].filter(name => !name.startsWith('assets/maplibre-gl')).map(name => `/${name}`);
// Route changes are versioned by the tile API, independently of the shell.
const hash = createHash('sha256').update(shell);
for (const path of [...assets].sort()) hash.update(path).update(await readFile(`dist${path}`));
const revision = hash.digest('hex').slice(0, 12);
await writeFile('dist/sw.js', `// Generated for this exact build. Caches only the offline shell. Live feeds, board queries and map tiles bypass it.
const CACHE = 'near-next-${revision}';
const ASSETS = ${JSON.stringify(assets)};
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('near-next-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/catalog/') || url.pathname.startsWith('/health/')) return;
  if (event.request.mode === 'navigate') {
    const path = ['/', '/display', '/display/'].includes(url.pathname) ? '/index.html' : url.pathname;
    if (!ASSETS.includes(path)) return;
    event.respondWith(fetch(event.request).catch(() => caches.open(CACHE).then(cache => cache.match(path, { ignoreVary: true }))));
  } else if (ASSETS.includes(url.pathname)) {
    // Immutable local build files have identical bytes for every Origin. Dev/preview
    // hosts may attach Vary: Origin, unlike the install-time cache.addAll request.
    event.respondWith(caches.open(CACHE).then(cache => cache.match(url.pathname, { ignoreVary: true })).then(cached => cached || fetch(event.request)));
  }
});
`);
console.log(`Offline shell generated: ${assets.length} local assets.`);
