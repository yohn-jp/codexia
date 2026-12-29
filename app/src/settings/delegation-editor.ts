import {
  CHANGE_OPERATION_EFFECTS,
  COAUTHOR_EFFECTS,
  COAUTHOR_PERMISSIONS,
  delegationPreset,
  type EffectClass,
  type ProjectDelegation,
  type ProjectDelegations,
} from '@codexia/contracts';

export type Preset = 'read' | 'propose' | 'apply';
export type DelegationMode = ProjectDelegation['effects'][EffectClass];

export const PRESETS: Record<Preset, string> = { read: '閲覧・分析', propose: '提案', apply: '共同執筆' };
export const MODE_LABELS: Record<DelegationMode, string> = { deny: '不可', propose: '提案', apply: '直接反映' };
export const EFFECT_LABELS: Record<EffectClass, string> = {
  manuscript: '原稿本文',
  structure: '巻・章・シーン構成',
  metadata: '知識・設定資料',
  'project-settings': '作品設定',
  settings: 'モジュール設定',
  migration: '移行提案',
};

/** Presentation limits only; every request is checked again by the server. */
export function allowedModes(effect: EffectClass, permissions?: readonly string[]): DelegationMode[] {
  const canPropose = permissions === undefined || permissions.includes('propose');
  const canApply =
    (COAUTHOR_EFFECTS as readonly EffectClass[]).includes(effect) &&
    (permissions === undefined ||
      (canPropose &&
        COAUTHOR_PERMISSIONS.every(permission => permissions.includes(permission)) &&
        (effect !== 'project-settings' || permissions.includes('manage'))));
  return ['deny', ...(canPropose ? ['propose' as const] : []), ...(canApply ? ['apply' as const] : [])];
}

export function delegationForPreset(preset: Preset, permissions?: readonly string[]): ProjectDelegation {
  return limitDelegation(delegationPreset(preset), permissions);
}

export function limitDelegation(requested: ProjectDelegation, permissions?: readonly string[]): ProjectDelegation {
  const effects = { ...requested.effects };
  for (const effect of CHANGE_OPERATION_EFFECTS) {
    const allowed = allowedModes(effect, permissions);
    if (!allowed.includes(effects[effect])) effects[effect] = allowed.at(-1) ?? 'deny';
  }
  return { ...requested, effects };
}

export function sameDelegation(a: ProjectDelegation, b: ProjectDelegation): boolean {
  return a.compute === b.compute && CHANGE_OPERATION_EFFECTS.every(effect => a.effects[effect] === b.effects[effect]);
}

export function delegationLabel(delegation: ProjectDelegation): string {
  const preset = (Object.keys(PRESETS) as Preset[]).find(key => sameDelegation(delegation, delegationPreset(key)));
  return preset === undefined ? '個別設定' : PRESETS[preset];
}

export function delegationSummary(delegation: ProjectDelegation): string {
  return [
    delegationLabel(delegation),
    `分析: ${delegation.compute ? '可' : '不可'}`,
    ...CHANGE_OPERATION_EFFECTS.map(effect => `${EFFECT_LABELS[effect]}: ${MODE_LABELS[delegation.effects[effect]]}`),
  ].join(' / ');
}

/** The HTTP contract disallows direct apply in these two existing proposal-only classes. */
export function delegationWire(delegations: ProjectDelegations) {
  return Object.fromEntries(
    Object.entries(delegations).map(([id, delegation]) => {
      const { settings, migration } = delegation.effects;
      if (settings === 'apply' || migration === 'apply') throw new Error('直接反映できない権限です。');
      return [id, { compute: delegation.compute, effects: { ...delegation.effects, settings, migration } }] as const;
    }),
  );
}
