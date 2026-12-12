import type { BoardConfig } from './types';

export const sharedMobility = import.meta.env?.VITE_DIVVY_ENABLED === 'true'
  || (!import.meta.env?.PROD && import.meta.env?.VITE_DIVVY_ENABLED !== 'false');

export function visibleConfig(config: BoardConfig): BoardConfig {
  return sharedMobility ? config : { ...config, selections: config.selections.filter(s => !s.place_id.startsWith('divvy:')), vehicle_rules: [] };
}
