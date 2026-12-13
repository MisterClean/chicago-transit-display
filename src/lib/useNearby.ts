import { useEffect, useState } from 'react';
import { catalogSchema } from './schema';
import { sharedMobility } from './features';
import type { Catalog } from './types';

// Fetch only public data, only while picking stops. A live board otherwise
// needs just the small catalog of places in its current response.
export function useNearby(catalog: Catalog, active: boolean) {
  const version = active && catalog.localized ? catalog.version : '';
  const [response, setResponse] = useState<{ version: string; data?: Catalog }>();
  const current = response?.version === version ? response : undefined;
  useEffect(() => {
    if (!version || current) return;
    let disposed = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    async function load() {
      try {
        const res = await fetch('/api/v1/catalog', { signal: controller.signal });
        if (!res.ok) throw Error('Catalog unavailable');
        const data = catalogSchema.parse(await res.json());
        if (!sharedMobility) data.places = data.places.filter(place => place.kind !== 'shared_station');
        if (!disposed) setResponse({ version, data });
      } catch {
        if (!disposed) setResponse({ version });
      } finally { clearTimeout(timeout); }
    }
    void load();
    return () => { disposed = true; clearTimeout(timeout); controller.abort(); };
  }, [version, current]);
  const data = version ? current?.data : catalog;
  return {
    places: data?.places ?? [],
    note: data?.coverage_note,
    loading: Boolean(version && !current),
    failed: Boolean(version && current && !data),
    retry: () => setResponse(undefined),
  };
}
