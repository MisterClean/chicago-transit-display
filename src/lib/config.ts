import { configSchema } from './schema';
import { defaultConfig } from './demo';
import type { BoardConfig, DataMode } from './types';

export const MAX_CONFIG_BYTES = 16384;
export const STORAGE_KEY = 'near-next:board:v1';

export function resetConfig(): BoardConfig { return structuredClone(defaultConfig); }
export function importConfig(text: string): BoardConfig {
  if (new TextEncoder().encode(text).length > MAX_CONFIG_BYTES) throw new Error('Settings must be smaller than 16 KiB.');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error('This is not a valid settings JSON file.'); }
  if (parsed && typeof parsed === 'object' && 'no_pin' in parsed && parsed.no_pin === true) {
    parsed = { ...parsed, origin: defaultConfig.origin };
  }
  const result = configSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Invalid or unsupported board settings: ${result.error.issues[0]?.message ?? 'check the file'}`);
  return result.data;
}
export function serializeConfig(config: BoardConfig): string {
  const valid = configSchema.parse(config);
  return JSON.stringify(valid.no_pin ? { ...valid, origin: undefined } : valid, null, 2);
}
export function exportConfig(config: BoardConfig): void {
  const url = URL.createObjectURL(new Blob([serializeConfig(config)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = 'chicago-transit-settings.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// A pinless board uses the public Chicago starting point only as a seed for
// the location editor. Do not display distances or send it with requests.
export function withoutPin(config: BoardConfig): BoardConfig {
  return { ...config, no_pin: true, origin: { ...defaultConfig.origin }, vehicle_rules: [],
    preferences: { ...config.preferences, show_map: false } };
}

export function displayLink(config: BoardConfig, mode: DataMode = 'live', includePin = false): string {
  const precise = includePin && !config.no_pin;
  const board = configSchema.parse(precise ? config : withoutPin(config));
  const safe = {
    ...board, label: 'My neighborhood', origin: precise ? board.origin : undefined,
    selections: board.selections.map(({ place_id, limit, route }, i) => ({ id: 'stop-' + i, place_id, limit, route })),
    vehicle_rules: board.vehicle_rules.map((rule, i) => ({ ...rule, id: 'ride-' + i })),
    preferences: { ...board.preferences, show_map: false },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(safe));
  if (bytes.length > MAX_CONFIG_BYTES) throw new Error('This board is too large to share as a link. Export settings instead.');
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const url = new URL('/display', window.location.origin); url.hash = `v2=${encoded}&mode=${mode}`;
  return url.href;
}
export function configFromHash(hash: string): BoardConfig | null {
  if (!hash || hash === '#') return null;
  if (!/^#v[12]=/.test(hash)) throw new Error('Unsupported display link version.');
  const parts = hash.slice(4).split('&');
  if (parts.length > 2 || (parts.length === 2 && !/^mode=(demo|live)$/.test(parts[1]))) throw new Error('Invalid display link.');
  const raw = parts[0];
  if (raw.length > Math.ceil(MAX_CONFIG_BYTES * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('Invalid display link.');
  try {
    const binary = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
    return importConfig(text);
  } catch { throw new Error('Invalid display link settings. Import a saved settings file to recover.'); }
}
export function loadConfig(): { config: BoardConfig | null; pending?: BoardConfig; warning?: string } {
  let pending: BoardConfig | undefined;
  let warning: string | undefined;
  try {
    const hash = window.location.hash;
    const fromHash = hash === '#mobility-board' ? null : configFromHash(hash);
    if (fromHash) pending = fromHash;
  } catch {
    // A broken link should never replace a valid board on this device.
    warning = 'Couldn’t open this display link.';
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return { config: saved ? importConfig(saved) : null, pending, warning };
  } catch {
    return { config: null, pending, warning: 'Couldn’t load saved settings in this browser.' };
  }
}
