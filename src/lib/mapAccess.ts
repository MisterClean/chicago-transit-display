import { useSyncExternalStore } from 'react';

const MAP_ACCESS_KEY = 'near-next:map-access';
const style = import.meta.env.VITE_MAP_STYLE_URL;
const source = style || (import.meta.env.VITE_PROTOMAPS_API_KEY ? 'https://api.protomaps.com' : '/');
function mapProvider() {
  try { return new URL(source, location.origin); }
  catch { return null; }
}
const provider = mapProvider();
export const mapHost = provider?.host;
const scope = provider?.origin + (style ? '/custom' : '/default');

function remembered() {
  try { return localStorage.getItem(MAP_ACCESS_KEY) === scope; }
  catch { return false; }
}

let allowed = Boolean(mapHost) && remembered();
const changes = new EventTarget();
function subscribe(update: () => void) {
  changes.addEventListener('change', update);
  return () => changes.removeEventListener('change', update);
}

export function useMapAccess() {
  return useSyncExternalStore(subscribe, () => allowed);
}

export function setMapAccess(enable: boolean, remember = false) {
  allowed = enable;
  try {
    if (enable && remember) localStorage.setItem(MAP_ACCESS_KEY, scope);
    else localStorage.removeItem(MAP_ACCESS_KEY);
  } catch { /* The choice still applies to this page. */ }
  changes.dispatchEvent(new Event('change'));
}
