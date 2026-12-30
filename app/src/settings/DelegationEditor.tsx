import { CHANGE_OPERATION_EFFECTS, type ProjectDelegation, type ProjectDelegations } from '@codexia/contracts';
import { useState } from 'react';
import { CheckInput, Select } from '../ui/Field';
import {
  allowedModes,
  delegationForPreset,
  delegationLabel,
  delegationSummary,
  EFFECT_LABELS,
  MODE_LABELS,
  PRESETS,
  type Preset,
} from './delegation-editor';
import * as styles from './identity-management.css';

interface Work {
  readonly id: string;
  readonly title: string;
  readonly permissions?: readonly string[];
}

/** Same explicit delegation editor for the owner and additional users. */
export function DelegationEditor({
  works,
  value,
  disabled,
  onChange,
}: {
  works: readonly Work[];
  value: ProjectDelegations;
  disabled: boolean;
  onChange: (value: ProjectDelegations) => void;
}) {
  const [custom, setCustom] = useState<Record<string, boolean>>({});
  return (
    <fieldset disabled={disabled}>
      <legend>作品ごとの許可</legend>
      {works.length === 0 && <p className={styles.empty}>利用できる作品がありません。</p>}
      {works.map(work => {
        const delegation = value[work.id];
        const update = (next: ProjectDelegation | undefined) => {
          const changed = { ...value };
          if (next) changed[work.id] = next;
          else delete changed[work.id];
          onChange(changed);
        };
        const preset = delegation && (Object.keys(PRESETS) as Preset[]).find(item => PRESETS[item] === delegationLabel(delegation));
        return (
          <fieldset key={work.id} className={styles.itemMain}>
            <legend>{work.title}</legend>
            <label className={styles.meta}>
              <Select
                aria-label={work.title}
                value={delegation ? (custom[work.id] ? 'custom' : (preset ?? 'custom')) : 'none'}
                onChange={event => {
                  const choice = event.target.value;
                  setCustom(previous => ({ ...previous, [work.id]: choice === 'custom' }));
                  if (choice === 'none') update(undefined);
                  else if (choice === 'custom') update(delegation ?? delegationForPreset('read', work.permissions));
                  else update(delegationForPreset(choice as Preset, work.permissions));
                }}
              >
                <option value="none">利用しない</option>
                <option value="read">閲覧・分析</option>
                {(work.permissions === undefined || work.permissions.includes('propose')) && <option value="propose">提案のみ</option>}
                {CHANGE_OPERATION_EFFECTS.some(effect => allowedModes(effect, work.permissions).includes('apply')) && (
                  <option value="apply">共同執筆</option>
                )}
                <option value="custom">カスタム</option>
              </Select>
            </label>
            {delegation ? (
              <>
                <details open={custom[work.id] || preset === undefined}>
                  <summary>詳細設定</summary>
                  <div className={styles.itemMain}>
                    <label className={styles.meta}>
                      <CheckInput
                        type="checkbox"
                        checked={delegation.compute}
                        onChange={event => update({ ...delegation, compute: event.target.checked })}
                      />{' '}
                      分析を許可
                    </label>
                    {CHANGE_OPERATION_EFFECTS.map(effect => (
                      <label className={styles.meta} key={effect}>
                        {EFFECT_LABELS[effect]}{' '}
                        <Select
                          value={delegation.effects[effect]}
                          onChange={event =>
                            update({
                              ...delegation,
                              effects: {
                                ...delegation.effects,
                                [effect]: event.target.value as (typeof delegation.effects)[typeof effect],
                              },
                            })
                          }
                        >
                          {allowedModes(effect, work.permissions).map(mode => (
                            <option key={mode} value={mode}>
                              {MODE_LABELS[mode]}
                            </option>
                          ))}
                        </Select>
                      </label>
                    ))}
                  </div>
                </details>
                <p className={styles.hint}>{delegationSummary(delegation)}</p>
              </>
            ) : null}
          </fieldset>
        );
      })}
    </fieldset>
  );
}

/** What is about to be saved, shown by title before the owner or an additional user confirms it. */
export function DelegationReview({ delegations, titleOf }: { delegations: ProjectDelegations; titleOf: (projectId: string) => string }) {
  return (
    <>
      <ul>
        {Object.entries(delegations).map(([projectId, delegation]) => (
          <li key={projectId}>
            {titleOf(projectId)}（{delegationSummary(delegation)}）
          </li>
        ))}
      </ul>
      {Object.values(delegations).some(delegation => Object.values(delegation.effects).includes('apply')) && (
        <p className={styles.confirmText}>直接反映を許可した操作は、外部AIが個別承認なしで変更できます。</p>
      )}
    </>
  );
}
