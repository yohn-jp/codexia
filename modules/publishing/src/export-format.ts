// Manuscript markup shared by the publishing export formats.
export const RUBY_RE = /[|｜]([^《|\n｜]+?)《([^》]+)》/g;
/**
 * 傍点の中身はルビを含められるため、読みの《…》は一まとまりとして扱う。
 * 二つの選択肢は先頭の文字が重ならず、閉じていない入力でも後戻りが増えない。
 */
export const BOUTEN_RE = /《《((?:[^《》]|《[^《》]+》)+)》》/g;

export function exportFilenameStem(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return `arcadia-${cleaned.slice(0, 80) || 'export'}`;
}
