import type { ModuleStatus } from '@codexia/contracts';

/**
 * The configuration the browser can honestly name from the module statuses it already reads: Core includes no
 * module, any other build includes at least one. Before the statuses are read, the configuration is unknown.
 */
export function profileLabel(modules: readonly ModuleStatus[]): 'Core' | 'Full' | null {
  if (modules.length === 0) return null;
  return modules.every(item => item.availability === 'not-included') ? 'Core' : 'Full';
}

export const PROFILE_DESCRIPTION = {
  Core: 'Core構成です。AIへの依頼とMCPの入口はFull構成で利用できます。',
  Full: '追加モジュールを含むFull構成です。',
} as const;
