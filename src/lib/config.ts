import { formatBoardFragment, parseBoardFragment } from './boardFragment';
import { configSchema, displayLinkSchema } from './schema';
import { defaultConfig } from './demo';
import { visibleConfig } from './features';
import type { BoardConfig, DataMode } from './types';

export const MAX_CONFIG_BYTES = 16384;
export const MODE_KEY = 'near-next:mode';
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

export function displayLink(config: BoardConfig, mode: DataMode = 'live'): string {
  const data = displayLinkSchema.parse({
    stops: visibleConfig(config).selections.map(({ place_id, limit, route }) => [place_id, limit, route ?? null]),
    preferences: config.preferences,
  });
  return window.location.origin + '/display' + formatBoardFragment(data, mode);
}

// Only an explicit copy may include a pin. Leave this on the reviewed v2 format.
export function pinnedDisplayLink(config: BoardConfig, mode: DataMode): string {
  if (config.no_pin) return displayLink(config, mode);
  const board = configSchema.parse(config);
  const safe = {
    ...board, label: 'My neighborhood',
    selections: board.selections.map(({ place_id, limit, route }, i) => ({ id: 'stop-' + i, place_id, limit, route })),
    vehicle_rules: board.vehicle_rules.map((rule, i) => ({ ...rule, id: 'ride-' + i })),
    preferences: { ...board.preferences, show_map: false },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(safe));
  if (bytes.length > MAX_CONFIG_BYTES) throw new Error('This board is too large to share as a link. Export settings instead.');
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${window.location.origin}/display#v2=${encoded}&mode=${mode}`;
}

type DisplayLink = { board: BoardConfig; mode: DataMode; legacy: boolean };

export function linkFromHash(hash: string): DisplayLink | null {
  if (!hash || hash === '#' || hash === '#mobility-board') return null;
  if (hash.length > Math.ceil(MAX_CONFIG_BYTES * 4 / 3) + '#v3=&mode=demo'.length) throw new Error('Display link is too large.');
  try {
    const encoded = /^#v([123])=([A-Za-z0-9_-]+)(?:&mode=(demo|live))?$/.exec(hash);
    let link: ReturnType<typeof parseBoardFragment>;
    if (encoded) {
      const [, version, payload, rawMode] = encoded;
      const mode = rawMode === 'demo' ? 'demo' : 'live';
      const binary = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
      if (binary.length > MAX_CONFIG_BYTES) throw new Error('Display link is too large.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
      if (version !== '3') return { board: importConfig(text), mode, legacy: true };
      if (!rawMode) throw new Error('Missing display mode.');
      link = { data: displayLinkSchema.parse(JSON.parse(text)), mode };
    } else {
      link = parseBoardFragment(hash);
    }
    const { data: { stops, preferences }, mode } = link;
    const board: BoardConfig = {
      version: 1, no_pin: true, label: 'My neighborhood', origin: { ...defaultConfig.origin },
      selections: stops.map(([place_id, limit, route], i) => ({ id: 'stop-' + i, place_id, limit, route: route ?? undefined })),
      preferences: { ...preferences, show_map: false }, vehicle_rules: [],
    };
    return { board, mode, legacy: false };
  } catch { throw new Error('Invalid display link settings.'); }
}

export type LinkReview = { pending?: { board: BoardConfig; mode: DataMode }; warning?: string };
type Settings = LinkReview & { config: BoardConfig | null; mode: DataMode };

export function resolveLink(hash: string, config: BoardConfig | null, mode: DataMode): Settings {
  try {
    const incoming = linkFromHash(hash);
    if (!incoming) return { config, mode };
    if (!incoming.legacy) {
      if (!config) return { config: incoming.board, mode: incoming.mode };
      // Compare the public settings, so an equivalent edit or v3 bookmark
      // restores the full local board, including its private fields.
      if (displayLink(incoming.board, incoming.mode) === displayLink(config, mode)) return { config, mode };
    }
    return { config, mode, pending: { board: incoming.board, mode: incoming.mode } };
  } catch {
    return { config, mode, warning: 'Couldn’t open this link. Check the stop IDs and options or ask for a new copy.' };
  }
}

export function loadConfig(): Settings {
  let mode: DataMode = 'live';
  let config: BoardConfig | null = null;
  let warning: string | undefined;
  try {
    if (localStorage.getItem(MODE_KEY) === 'demo') mode = 'demo';
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) config = importConfig(saved);
  } catch {
    warning = 'Couldn’t load saved settings. Open a display link or set up a board.';
  }
  const settings = resolveLink(window.location.hash, config, mode);
  if (!settings.config && !settings.warning) settings.warning = warning;
  return settings;
}

export function saveSettings(config: BoardConfig | null, mode: DataMode): string | undefined {
  const warnings: string[] = [];
  if (config) {
    try {
      localStorage.setItem(STORAGE_KEY, serializeConfig(config));
      localStorage.setItem(MODE_KEY, mode);
    } catch {
      warnings.push('Couldn’t save on this device. Export settings to keep a full copy.');
    }
  }
  try {
    const url = config ? displayLink(config, mode) : window.location.origin + window.location.pathname;
    if (url !== window.location.href) history.replaceState(history.state, '', url);
  } catch {
    warnings.push('The address bar is out of date. Use Customize → Share to copy a link.');
  }
  return warnings.join(' ') || undefined;
}
