export interface TypographySettings {
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  maxWidth: number;
  fontFamily: 'mincho' | 'gothic';
}

export type TypographyPresetId = 'bunko' | 'web-novel' | 'genko';

export const TYPOGRAPHY_PRESETS: Record<
  TypographyPresetId,
  { label: string; values: Pick<TypographySettings, 'lineHeight' | 'letterSpacing' | 'maxWidth' | 'fontFamily'> }
> = {
  bunko: { label: '文庫風', values: { fontFamily: 'mincho', lineHeight: 1.7, maxWidth: 560, letterSpacing: 0.02 } },
  'web-novel': { label: 'Web小説風', values: { fontFamily: 'gothic', lineHeight: 2, maxWidth: 720, letterSpacing: 0 } },
  genko: { label: '原稿用紙風', values: { fontFamily: 'mincho', lineHeight: 2.2, maxWidth: 480, letterSpacing: 0.04 } },
};

export const FONT_SIZE_RANGE = { min: 14, max: 24 } as const;

const STORAGE_KEY = 'scriptorium:editor-typography';

const DEFAULTS: TypographySettings = {
  fontSize: 16,
  lineHeight: 1.8,
  letterSpacing: 0,
  maxWidth: 960,
  fontFamily: 'gothic',
};

function bounded(value: unknown, minimum: number, maximum: number, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

export function normalizeTypographySettings(value: unknown): TypographySettings {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    fontSize: bounded(record.fontSize, FONT_SIZE_RANGE.min, FONT_SIZE_RANGE.max, DEFAULTS.fontSize),
    lineHeight: bounded(record.lineHeight, 1.4, 2.4, DEFAULTS.lineHeight),
    letterSpacing: bounded(record.letterSpacing, 0, 0.2, DEFAULTS.letterSpacing),
    maxWidth: bounded(record.maxWidth, 480, 960, DEFAULTS.maxWidth),
    fontFamily: record.fontFamily === 'mincho' || record.fontFamily === 'gothic' ? record.fontFamily : DEFAULTS.fontFamily,
  };
}

/** An input draft is a font size only once it is a whole number in the supported range; anything else stays a draft. */
export function parseFontSizeInput(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return size >= FONT_SIZE_RANGE.min && size <= FONT_SIZE_RANGE.max ? size : null;
}

export function typographyPresetValues(
  id: TypographyPresetId,
): Pick<TypographySettings, 'lineHeight' | 'letterSpacing' | 'maxWidth' | 'fontFamily'> {
  return { ...TYPOGRAPHY_PRESETS[id].values };
}

export function loadTypographySettings(): TypographySettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? normalizeTypographySettings(JSON.parse(raw)) : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

export function storeTypographySettings(settings: TypographySettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Display preferences are best-effort and never block writing.
  }
}

/** 作者が名前を付けて保存した組版。原稿の文字は持たない。 */
export interface NamedTypographyPreset {
  name: string;
  values: TypographySettings;
}

const PRESETS_STORAGE_KEY = 'scriptorium:editor-typography-presets';

export function normalizeTypographyPresets(value: unknown): NamedTypographyPreset[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(preset => {
    const record = preset as Partial<NamedTypographyPreset> | null;
    return typeof record?.name === 'string' && record.name
      ? [{ name: record.name, values: normalizeTypographySettings(record.values) }]
      : [];
  });
}

/** 同じ名前への保存は置き換える。 */
export function withTypographyPreset(
  presets: readonly NamedTypographyPreset[],
  name: string,
  values: TypographySettings,
): NamedTypographyPreset[] {
  return [...presets.filter(preset => preset.name !== name), { name, values: { ...values } }];
}

export function loadTypographyPresets(): NamedTypographyPreset[] {
  try {
    return normalizeTypographyPresets(JSON.parse(window.localStorage.getItem(PRESETS_STORAGE_KEY) ?? 'null'));
  } catch {
    return [];
  }
}

export function storeTypographyPresets(presets: readonly NamedTypographyPreset[]): void {
  try {
    window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // Display preferences are best-effort and never block writing.
  }
}
