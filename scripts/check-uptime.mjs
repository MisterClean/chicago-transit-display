// Exercise the same public entry points a new browser uses. Never print response bodies.
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const checks = [
  {
    path: '/',
    type: 'text/html',
    valid: body => body.includes('<div id="root">') && body.includes('src="/assets/index-'),
  },
  {
    path: '/api/v1/capabilities',
    type: 'application/json',
    valid(body) {
      const data = JSON.parse(body);
      return data?.schema_version === 1 && typeof data.catalog_version === 'string'
        && data.catalog_version.length > 0 && Array.isArray(data.providers);
    },
  },
];

async function probe(origin, { path, type, valid }, request) {
  let response;
  let body;
  try {
    response = await request(origin + path, {
      redirect: 'manual',
      headers: { 'User-Agent': 'ChicagoTransitDisplay-Uptime/1.0', 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status !== 200) return path + ' HTTP ' + response.status;
    body = await response.text();
  } catch (error) {
    return path + (error?.name === 'TimeoutError' ? ' timed out' : ' network failure');
  }

  if (!response.headers.has('cf-ray')) return path + ' missing Cloudflare response header';
  if (path === '/api/v1/capabilities'
    && !['DYNAMIC', 'BYPASS'].includes(response.headers.get('cf-cache-status'))) {
    return path + ' expected an uncached API response';
  }
  if (response.headers.get('content-type')?.split(';')[0] !== type) {
    return path + ' unexpected content type';
  }
  try {
    if (valid(body)) return null;
  } catch {
    // JSON parser messages may quote part of a response.
  }
  return path + ' unexpected response';
}

export async function checkUptime(origin, request = fetch, pause = sleep) {
  if (!URL.canParse(origin) || !origin.startsWith('https://') || new URL(origin).origin !== origin) {
    throw new Error('Set BOARD_UPTIME_ORIGIN to an HTTPS origin without a trailing slash.');
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    const results = await Promise.all(checks.map(check => probe(origin, check, request)));
    const failures = results.filter(Boolean);
    if (!failures.length) return;
    const message = failures.join(', ');
    if (attempt === 2) throw new Error(message);
    console.warn('::warning::' + message + '. Retrying both checks in 15 seconds.');
    await pause(15_000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await checkUptime(process.env.BOARD_UPTIME_ORIGIN);
    console.log('Public board and capabilities are available through Cloudflare.');
  } catch (error) {
    console.error('::error::' + error.message);
    process.exitCode = 1;
  }
}
