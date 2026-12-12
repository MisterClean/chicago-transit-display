import { useEffect, useState } from 'react';
import { z } from 'zod';
import { catalogSchema } from './schema';
import { sharedMobility } from './features';
import type { Catalog, Origin, PlaceKind } from './types';

const result = catalogSchema.extend({ total: z.number().int().nonnegative() });
type Search = { origin: Origin; radius_m: number; kind?: PlaceKind; search?: string; suggestions?: boolean };

// Requests are private, debounced and scoped to the open editor. Never render
// the preceding neighborhood while resolving a new pin or search.
export function useNearby(catalog: Catalog, request: Search | null) {
  const body = catalog.localized && request ? JSON.stringify({ ...request, transit_only: !sharedMobility }) : '';
  const key = body + catalog.version;
  const [page, setPage] = useState({ key, offset: 0 });
  const offset = key === page.key ? page.offset : 0;
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ key: string; offset: number; data?: z.infer<typeof result> }>();
  const current = response?.key === key && response.offset === offset ? response : undefined;
  useEffect(() => {
    if (!body) return;
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => controller.abort(), 15000);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/v1/nearby', {
          method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...JSON.parse(body), offset }),
        });
        if (!res.ok) throw Error('Search unavailable');
        const data = result.parse(await res.json());
        if (active) setResponse({ key, offset, data });
      } catch { if (active) setResponse({ key, offset }); }
      finally { clearTimeout(timeout); }
    }, 180);
    return () => { active = false; clearTimeout(timer); clearTimeout(timeout); controller.abort(); };
  }, [key, body, offset, attempt]);
  const data = current?.data;
  return {
    places: body ? data?.places ?? [] : catalog.places,
    note: data?.coverage_note ?? catalog.coverage_note,
    total: data?.total, offset,
    go: (offset: number) => setPage({ key, offset }),
    loading: Boolean(body && !current), failed: Boolean(body && current && !data),
    retry: () => { setResponse(undefined); setAttempt(n => n + 1); },
  };
}
