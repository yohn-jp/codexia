// Manuscript markup shared by the publishing export formats.
export const RUBY_RE = /[|｜]([^《|\n｜]+?)《([^》]+)》/g;
/** 傍点の中身はルビを含められるため、ルビの閉じ括弧は傍点の終端にしない。 */
export const BOUTEN_RE = /《《((?:[|｜][^《|\n｜]+?《[^》]+》|[^》])+)》》/g;

export function exportFilenameStem(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return `arcadia-${cleaned.slice(0, 80) || 'export'}`;
}
