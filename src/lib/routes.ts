import type { FeatureCollection } from 'geojson';
import { z } from 'zod';

const routesSchema = z.object({
  version: z.string().regex(/^[0-9a-f]{64}$/),
  imported_at: z.string().datetime({ offset: true }),
  minzoom: z.number().int().min(0).max(22),
  maxzoom: z.number().int().min(0).max(22),
});

export type RouteCollection = z.infer<typeof routesSchema> | { data: FeatureCollection; imported_at: string };

export async function loadRoutes(localMap = false): Promise<RouteCollection> {
  const response = await fetch('/api/v1/routes', { signal: AbortSignal.timeout(15000) });
  if (response.ok) return routesSchema.parse(await response.json());
  // Vite's frontend-only preview can still show a map without a server or
  // basemap key. Production always uses the small, versioned route tiles.
  if (import.meta.env.DEV && localMap) {
    const file = await fetch('/data/transit-routes.geojson');
    if (!file.ok) throw Error('Local route geometry unavailable');
    const data = await file.json();
    if (data.type === 'FeatureCollection' && Array.isArray(data.features) && typeof data.imported_at === 'string') return { data, imported_at: data.imported_at };
  }
  throw Error('Route geometry unavailable');
}
