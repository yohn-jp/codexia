/*
 * 執筆パレット。記号、定型文、選択文字列を囲む書式を同じ形で扱う。
 * 登録内容はこのブラウザーの表示設定と同じ扱いで保存し、原稿には挿入した文字だけが残る。
 */

export interface PaletteEntry {
  id: string;
  label: string;
  /** 挿入する文字列。`after` があれば選択文字列の前に置く。 */
  before: string;
  /** 選択文字列の後に置く。これがある項目は選択を置き換えずに囲む。 */
  after?: string;
}

export interface PaletteSettings {
  custom: PaletteEntry[];
  favorites: string[];
  /** 項目のidごとのショートカット。 */
  shortcuts: Record<string, string>;
}

export const BUILTIN_PALETTE: readonly (PaletteEntry & { ariaLabel: string })[] = [
  { id: 'quotes', label: '「」', ariaLabel: '鉤括弧を挿入', before: '「', after: '」' },
  { id: 'double-quotes', label: '『』', ariaLabel: '二重鉤括弧を挿入', before: '『', after: '』' },
  { id: 'parentheses', label: '（）', ariaLabel: '丸括弧を挿入', before: '（', after: '）' },
  { id: 'brackets', label: '【】', ariaLabel: '隅付き括弧を挿入', before: '【', after: '】' },
  { id: 'ellipsis', label: '……', ariaLabel: '三点リーダーを挿入', before: '……' },
  { id: 'emdash', label: '――', ariaLabel: 'ダッシュを挿入', before: '――' },
  { id: 'space', label: '字下げ', ariaLabel: '全角空白を挿入', before: '　' },
  { id: 'paragraph', label: '改段落', ariaLabel: '改段落を挿入', before: '\n\n' },
  { id: 'scene-break', label: '◇', ariaLabel: '場面の区切りを挿入', before: '\n\n　　　◇\n\n' },
];

/** 名前を省いた項目の表示名。文字の途中で切らないようにコードポイントで数える。 */
export function defaultEntryLabel(before: string, after: string): string {
  return Array.from(before + after)
    .slice(0, 8)
    .join('');
}

export interface InsertPlan {
  from: number;
  to: number;
  insert: string;
  cursor: number;
}

export function planPaletteInsert(value: string, from: number, to: number, entry: PaletteEntry): InsertPlan {
  const start = Math.max(0, Math.min(from, to, value.length));
  const end = Math.max(0, Math.min(Math.max(from, to), value.length));
  if (entry.after === undefined) return { from: start, to: end, insert: entry.before, cursor: start + entry.before.length };
  const selected = value.slice(start, end);
  // 閉じる記号の手前にカーソルを残し、そのまま書き足せるようにする。
  return { from: start, to: end, insert: entry.before + selected + entry.after, cursor: start + entry.before.length + selected.length };
}

/** WindowsのChromiumがメニュー、アドレス欄、ツールバーの操作に使う組み合わせ。 */
const BROWSER_SHORTCUTS = new Set(['Alt+D', 'Alt+E', 'Alt+F', 'Alt+Shift+A', 'Alt+Shift+B', 'Alt+Shift+I', 'Alt+Shift+T']);

/**
 * 登録、読込、実行が共用する判定。AltかAlt+Shiftと英数字だけを使う。Ctrl+AltはAltGrと区別できないため使わない。
 */
export function isUsableShortcut(shortcut: string): boolean {
  return /^Alt\+(?:Shift\+)?[A-Z0-9]$/.test(shortcut) && !BROWSER_SHORTCUTS.has(shortcut);
}

export function shortcutFromEvent(event: {
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  getModifierState(key: 'AltGraph'): boolean;
}): string | null {
  const key = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code);
  if (!key || !event.altKey || event.ctrlKey || event.metaKey || event.getModifierState('AltGraph')) return null;
  const shortcut = `Alt+${event.shiftKey ? 'Shift+' : ''}${key[1] ?? key[2]}`;
  return isUsableShortcut(shortcut) ? shortcut : null;
}

const STORAGE_KEY = 'scriptorium:writing-palette';

function isEntry(value: unknown): value is PaletteEntry {
  const entry = value as Partial<PaletteEntry> | null;
  return (
    typeof entry?.id === 'string' &&
    typeof entry.label === 'string' &&
    typeof entry.before === 'string' &&
    (entry.after === undefined || typeof entry.after === 'string')
  );
}

export function normalizePaletteSettings(value: unknown): PaletteSettings {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const shortcuts = record.shortcuts && typeof record.shortcuts === 'object' ? Object.entries(record.shortcuts) : [];
  return {
    custom: Array.isArray(record.custom) ? record.custom.filter(isEntry) : [],
    favorites: Array.isArray(record.favorites) ? record.favorites.filter(id => typeof id === 'string') : [],
    shortcuts: Object.fromEntries(
      shortcuts.filter((pair): pair is [string, string] => typeof pair[1] === 'string' && isUsableShortcut(pair[1])),
    ),
  };
}

/*
 * パレットの表示とショートカットの実行は、この1つの値を読む。ブラウザーへの保存に失敗しても、
 * 画面に表示した登録内容とキーの動作は食い違わない。
 */
let shared: PaletteSettings | undefined;
const listeners = new Set<() => void>();

export function paletteSettings(): PaletteSettings {
  if (!shared) {
    try {
      shared = normalizePaletteSettings(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'));
    } catch {
      shared = normalizePaletteSettings(null);
    }
  }
  return shared;
}

export function storePaletteSettings(settings: PaletteSettings): void {
  shared = settings;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Writing preferences are best-effort and never block writing.
  }
  for (const listener of listeners) listener();
}

export function subscribePaletteSettings(listener: () => void): () => void {
  // Another tab of this browser saved the settings.
  const reload = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    shared = undefined;
    listener();
  };
  listeners.add(listener);
  window.addEventListener('storage', reload);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', reload);
  };
}

export function paletteEntries(settings: PaletteSettings): PaletteEntry[] {
  return [...BUILTIN_PALETTE, ...settings.custom];
}

export function entryForShortcut(settings: PaletteSettings, shortcut: string): PaletteEntry | undefined {
  return paletteEntries(settings).find(entry => settings.shortcuts[entry.id] === shortcut);
}

/** 1つのショートカットは1つの項目だけに割り当てる。null は解除。 */
export function assignShortcut(settings: PaletteSettings, id: string, shortcut: string | null): PaletteSettings {
  const others = Object.entries(settings.shortcuts).filter(([entryId, value]) => entryId !== id && value !== shortcut);
  return { ...settings, shortcuts: Object.fromEntries(shortcut ? [...others, [id, shortcut]] : others) };
}
