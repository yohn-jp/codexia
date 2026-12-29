import type { EffectClass } from '@codexia/contracts';
import type { CoauthorGrant } from '@codexia/core';
import type { ChangeSetResult } from '@codexia/persistence-contracts';
import type { WithCoauthorGrant } from './handler-context.js';

export async function invokeNativeChange<T extends { actorId: string }>(
  options: T,
  withCoauthorGrant: WithCoauthorGrant | undefined,
  effects: readonly EffectClass[],
  checkCancelled: () => void,
  invoke: (options: T & { coauthor?: CoauthorGrant }) => Promise<ChangeSetResult>,
): Promise<ChangeSetResult> {
  if (!withCoauthorGrant) return invoke(options);
  return withCoauthorGrant((grant, mayApply) => {
    checkCancelled();
    const apply = mayApply(effects.map(effect => ({ effect })));
    if (!grant || !apply) return invoke(options);
    return invoke({
      ...options,
      actorId: `mcp:${grant.clientId}:${grant.subject}`,
      coauthor: {
        ...grant,
        assertActive: () => {
          checkCancelled();
          grant.assertActive();
        },
      },
    });
  });
}
