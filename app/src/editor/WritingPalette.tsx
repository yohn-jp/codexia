import { type FormEvent, type KeyboardEvent, useState, useSyncExternalStore } from 'react';
import { TextArea, TextInput } from '../ui/Field';
import {
  assignShortcut,
  BUILTIN_PALETTE,
  defaultEntryLabel,
  type PaletteEntry,
  paletteEntries,
  paletteSettings,
  shortcutFromEvent,
  storePaletteSettings,
  subscribePaletteSettings,
} from './palette';
import * as styles from './WritingPalette.css';

const builtinLabels = new Map(BUILTIN_PALETTE.map(entry => [entry.id, entry.ariaLabel]));

/** 記号・定型文・囲み書式を選んで挿入し、お気に入り、自作の項目、ショートカットを登録する。 */
export function WritingPalette({
  disabled,
  buttonClassName,
  query,
  onQueryChange,
  onInsert,
  onFormat,
}: {
  disabled: boolean;
  buttonClassName: string;
  query: string;
  onQueryChange: (query: string) => void;
  onInsert: (entry: PaletteEntry) => void;
  onFormat: (kind: 'ruby' | 'bouten') => void;
}) {
  const settings = useSyncExternalStore(subscribePaletteSettings, paletteSettings);
  const [editing, setEditing] = useState(false);
  const entries = paletteEntries(settings);
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
  const needle = normalize(query.trim());
  const matches = (...values: (string | undefined)[]) => values.some(value => value !== undefined && normalize(value).includes(needle));
  const results = needle ? entries.filter(entry => matches(entry.label, builtinLabels.get(entry.id), settings.shortcuts[entry.id])) : [];
  const rubyMatches = matches('ルビ', 'ふりがな', 'フリガナ', '振り仮名', '読み仮名');
  const boutenMatches = matches('傍点', 'ぼうてん', 'ボウテン');
  const chip = (entry: PaletteEntry) => (
    <button
      className={buttonClassName}
      key={entry.id}
      type="button"
      aria-label={builtinLabels.get(entry.id) ?? `${entry.label}を挿入`}
      aria-keyshortcuts={settings.shortcuts[entry.id]}
      title={settings.shortcuts[entry.id]}
      disabled={disabled}
      onClick={() => onInsert(entry)}
    >
      {entry.label}
    </button>
  );
  const groups = needle
    ? [{ title: '検索結果', items: results }]
    : [
        { title: 'お気に入り', items: entries.filter(entry => settings.favorites.includes(entry.id)) },
        { title: '記号', items: BUILTIN_PALETTE.filter(entry => entry.after === undefined) },
        { title: '囲む', items: BUILTIN_PALETTE.filter(entry => entry.after !== undefined) },
        { title: '自作', items: settings.custom },
      ];

  const toggleFavorite = (id: string) =>
    storePaletteSettings({
      ...settings,
      favorites: settings.favorites.includes(id) ? settings.favorites.filter(other => other !== id) : [...settings.favorites, id],
    });
  const recordShortcut = (id: string, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      storePaletteSettings(assignShortcut(settings, id, null));
      return;
    }
    const shortcut = shortcutFromEvent(event.nativeEvent);
    if (!shortcut) return;
    event.preventDefault();
    storePaletteSettings(assignShortcut(settings, id, shortcut));
  };
  const remove = (id: string) =>
    storePaletteSettings(
      assignShortcut(
        {
          ...settings,
          custom: settings.custom.filter(entry => entry.id !== id),
          favorites: settings.favorites.filter(other => other !== id),
        },
        id,
        null,
      ),
    );
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const before = String(data.get('before'));
    const after = String(data.get('after'));
    const label = String(data.get('label')).trim() || defaultEntryLabel(before, after);
    if (!before && !after) return;
    storePaletteSettings({
      ...settings,
      custom: [...settings.custom, { id: crypto.randomUUID(), label, before, ...(after && { after }) }],
    });
    event.currentTarget.reset();
  };

  return (
    <>
      <TextInput
        type="search"
        aria-label="操作を検索"
        placeholder="操作を検索（例：ふりがな）"
        value={query}
        onChange={event => onQueryChange(event.target.value)}
      />
      {groups.map(({ title, items }) =>
        items.length === 0 ? null : (
          <fieldset className={`${styles.group} pg-palette-group`} key={title} aria-label={title}>
            <p className={styles.groupTitle}>{title}</p>
            <div className={styles.chips}>{items.map(chip)}</div>
          </fieldset>
        ),
      )}
      {needle && results.length === 0 && !rubyMatches && !boutenMatches ? <p role="status">該当する操作がありません。</p> : null}
      <div className={styles.chips}>
        {rubyMatches && (
          <button className={buttonClassName} type="button" disabled={disabled} onClick={() => onFormat('ruby')}>
            ルビ
          </button>
        )}
        {boutenMatches && (
          <button className={buttonClassName} type="button" disabled={disabled} onClick={() => onFormat('bouten')}>
            傍点
          </button>
        )}
        <button className={buttonClassName} type="button" aria-pressed={editing} onClick={() => setEditing(!editing)}>
          登録と設定
        </button>
      </div>
      {editing ? (
        <>
          {entries.map(entry => (
            <div className={styles.row} key={entry.id}>
              <span className={styles.name}>{entry.label}</span>
              <button
                className={buttonClassName}
                type="button"
                aria-label={`${entry.label}をお気に入りにする`}
                aria-pressed={settings.favorites.includes(entry.id)}
                onClick={() => toggleFavorite(entry.id)}
              >
                ★
              </button>
              <TextInput
                aria-label={`${entry.label}のショートカット`}
                placeholder="Alt+英数字"
                readOnly
                value={settings.shortcuts[entry.id] ?? ''}
                onKeyDown={event => recordShortcut(entry.id, event)}
              />
              {builtinLabels.has(entry.id) ? (
                <span />
              ) : (
                <button className={buttonClassName} type="button" aria-label={`${entry.label}を削除`} onClick={() => remove(entry.id)}>
                  削除
                </button>
              )}
            </div>
          ))}
          <form className={styles.form} onSubmit={add}>
            <label className={styles.field}>
              名前
              <TextInput name="label" />
            </label>
            <label className={styles.field}>
              挿入する文字（囲む場合は前側）
              <TextArea name="before" rows={2} />
            </label>
            <label className={styles.field}>
              後側（囲む場合のみ）
              <TextInput name="after" />
            </label>
            <button className={buttonClassName} type="submit">
              登録
            </button>
          </form>
        </>
      ) : null}
    </>
  );
}
