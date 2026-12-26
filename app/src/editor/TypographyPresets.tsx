import { useState } from 'react';
import { Select, TextInput } from '../ui/Field';
import {
  loadTypographyPresets,
  type NamedTypographyPreset,
  storeTypographyPresets,
  TYPOGRAPHY_PRESETS,
  type TypographyPresetId,
  type TypographySettings,
  typographyPresetValues,
  withTypographyPreset,
} from './typography';

const OWN = 'own:';

/** 組版の選択と、現在の組版への名前付け。表示だけを変え、原稿は変えない。 */
export function TypographyPresets({
  typography,
  buttonClassName,
  settingClassName,
  onApply,
}: {
  typography: TypographySettings;
  buttonClassName: string;
  settingClassName: string;
  onApply: (values: Partial<TypographySettings>) => void;
}) {
  const [presets, setPresets] = useState(loadTypographyPresets);
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const own = selected.startsWith(OWN) ? selected.slice(OWN.length) : null;
  const update = (next: NamedTypographyPreset[]) => {
    setPresets(next);
    storeTypographyPresets(next);
  };
  const apply = (value: string) => {
    setSelected(value);
    const values = value.startsWith(OWN)
      ? presets.find(preset => preset.name === value.slice(OWN.length))?.values
      : typographyPresetValues(value as TypographyPresetId);
    if (values) onApply(values);
  };
  return (
    <>
      <label className={settingClassName}>
        組版
        <Select data-ux-control="WRT-01.D" aria-label="組版プリセット" value={selected} onChange={event => apply(event.target.value)}>
          <option value="" disabled>
            表示設定
          </option>
          {Object.entries(TYPOGRAPHY_PRESETS).map(([id, preset]) => (
            <option key={id} value={id}>
              {preset.label}
            </option>
          ))}
          {presets.map(preset => (
            <option key={preset.name} value={OWN + preset.name}>
              {preset.name}
            </option>
          ))}
        </Select>
      </label>
      <label className={settingClassName}>
        名前
        <TextInput aria-label="組版の名前" maxLength={20} value={name} onChange={event => setName(event.target.value)} />
      </label>
      <button
        className={buttonClassName}
        type="button"
        disabled={!name.trim()}
        onClick={() => {
          update(withTypographyPreset(presets, name.trim(), typography));
          setSelected(OWN + name.trim());
          setName('');
        }}
      >
        現在の組版を保存
      </button>
      {own !== null && (
        <button
          className={buttonClassName}
          type="button"
          onClick={() => {
            update(presets.filter(preset => preset.name !== own));
            setSelected('');
          }}
        >
          「{own}」を削除
        </button>
      )}
    </>
  );
}
