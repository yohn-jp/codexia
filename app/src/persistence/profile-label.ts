import type { ModuleStatus } from '@codexia/contracts';

export function profileLabel(modules: readonly ModuleStatus[]): string | null {
  return modules.some(item => item.availability !== 'not-included') ? '追加モジュールあり' : null;
}
