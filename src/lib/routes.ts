import { z } from 'zod';

const routesSchema = z.object({
  version: z.string().regex(/^[0-9a-f]{64}$/),
  imported_at: z.string().datetime({ offset: true }),
  minzoom: z.number().int().min(0).max(22),
  maxzoom: z.number().int().min(0).max(22),
});

export type RouteCollection = z.infer<typeof routesSchema>;

export async function loadRoutes(signal?: AbortSignal): Promise<RouteCollection> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch('/api/v1/routes', { cache: 'no-cache', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw Error('Route geometry unavailable');
  return routesSchema.parse(await response.json());
}
