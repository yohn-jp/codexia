import type { ModuleStatus, UiContribution } from '@codexia/contracts';

const callableAvailability = new Set<ModuleStatus['availability']>(['enabled-idle', 'active']);

/** Workspace panels only; layout position is host-owned. */
export function workspaceContributions(contributions: UiContribution[], modules: ModuleStatus[]): UiContribution[] {
  const available = new Set(modules.filter(item => callableAvailability.has(item.availability)).map(item => item.id));
  const seen = new Set<string>();
  return contributions.filter(item => {
    if (!available.has(item.module) || item.kind !== 'panel' || !item.contexts.includes('workspace') || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}
