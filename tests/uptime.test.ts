// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { checkUptime } from '../scripts/check-uptime.mjs';

const origin = 'https://board.example.org';
const shell = '<div id="root"></div><script src="/assets/index-12345678.js"></script>';
const api = JSON.stringify({ schema_version: 1, catalog_version: 'edition', providers: [] });
function reply(body: string, type: string, cache = 'DYNAMIC') {
  return new Response(body, {
    headers: { 'content-type': type, 'cf-ray': 'test', 'cf-cache-status': cache },
  });
}
function healthy(url: string) {
  return url.endsWith('/') ? reply(shell, 'text/html; charset=utf-8') : reply(api, 'application/json');
}

afterEach(() => vi.restoreAllMocks());

test.each([undefined, 'http://board.example.org', 'https://user:password@board.example.org', origin + '/path'])(
  'rejects an invalid origin before making requests (%s)', async value => {
    const request = vi.fn();
    await expect(checkUptime(value, request)).rejects.toThrow('BOARD_UPTIME_ORIGIN');
    expect(request).not.toHaveBeenCalled();
  },
);

test('checks the normal public routes with bounded requests and no redirects', async () => {
  const request = vi.fn(healthy);
  const pause = vi.fn();
  await checkUptime(origin, request, pause);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    'https://board.example.org/', 'https://board.example.org/api/v1/capabilities',
  ]);
  expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    redirect: 'manual', signal: expect.any(AbortSignal),
  }));
  expect(pause).not.toHaveBeenCalled();
});

test('a transient gateway error warns once and retries the entire pair', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const request = vi.fn(healthy).mockImplementationOnce(() => new Response('private', { status: 502 }));
  const pause = vi.fn();
  await checkUptime(origin, request, pause);
  expect(request).toHaveBeenCalledTimes(4);
  expect(pause).toHaveBeenCalledWith(15_000);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/ HTTP 502'));
  expect(warn.mock.calls.flat().join()).not.toContain('private');
});

test.each([
  ['redirect', () => new Response(null, { status: 302 }), 'HTTP 302'],
  ['gateway', () => new Response('private', { status: 502 }), 'HTTP 502'],
  ['challenge', () => reply('private', 'text/html'), 'unexpected response'],
  ['origin bypass', () => new Response(shell), 'missing Cloudflare response header'],
  ['timeout', () => { throw new DOMException('private', 'TimeoutError'); }, 'timed out'],
  ['network', () => { throw new Error('private'); }, 'network failure'],
  ['cached API', () => reply(api, 'application/json', 'HIT'), 'expected an uncached API response'],
  ['bad JSON', () => reply('private', 'application/json'), 'unexpected response'],
  ['wrong schema', () => reply('{}', 'application/json'), 'unexpected response'],
  ['wrong MIME', () => reply(api, 'text/plain'), 'unexpected content type'],
] as const)('fails a persistent %s without printing upstream data', async (name, broken, reason) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const apiFailure = ['cached API', 'bad JSON', 'wrong schema', 'wrong MIME'].includes(name);
  const request = vi.fn((url: string) => url.endsWith('/') === apiFailure ? healthy(url) : broken());
  const path = apiFailure ? '/api/v1/capabilities' : '/';
  await expect(checkUptime(origin, request, vi.fn())).rejects.toThrow(new Error(path + ' ' + reason));
  expect(request).toHaveBeenCalledTimes(4);
  expect(warn.mock.calls.flat().join()).not.toContain('private');
});
