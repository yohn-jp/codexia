import { type ManuscriptMarkupNode, parseManuscriptMarkup } from '@codexia/contracts/manuscript';

/*
 * ルビ・傍点を挿入・編集する範囲と文字列を決める。位置は1行の中のUTF-16位置。
 * 何がルビ・傍点になるかは共有パーサだけが決めるため、結果の行を解釈し直して確かめる。
 */

export interface MarkupEdit {
  from: number;
  to: number;
  insert: string;
}

export interface RubyDraft {
  from: number;
  to: number;
  base: string;
  reading: string;
}

type RubyNode = Extract<ManuscriptMarkupNode, { kind: 'ruby' }>;

function flatten(nodes: ManuscriptMarkupNode[]): ManuscriptMarkupNode[] {
  return nodes.flatMap(node => (node.kind === 'bouten' ? [node, ...flatten(node.children)] : [node]));
}

/** 途中で切ると記法が壊れるため、範囲がかかるルビは全体を含める。 */
function coverRuby(line: string, from: number, to: number) {
  const touched = flatten(parseManuscriptMarkup(line)).filter(
    (node): node is RubyNode => node.kind === 'ruby' && node.start < to && node.end > from,
  );
  return {
    from: Math.min(from, ...touched.map(node => node.start)),
    to: Math.max(to, ...touched.map(node => node.end)),
    touched,
  };
}

/** ルビは傍点の外か、傍点の記号の内側に収まる範囲にだけ指定できる。 */
function crossesBouten(line: string, from: number, to: number): boolean {
  return parseManuscriptMarkup(line).some(
    node => node.kind === 'bouten' && node.start < to && node.end > from && (from < node.start + 2 || to > node.end - 2),
  );
}

function producesNode(line: string, edit: MarkupEdit, kind: 'ruby' | 'bouten'): boolean {
  const next = line.slice(0, edit.from) + edit.insert + line.slice(edit.to);
  return flatten(parseManuscriptMarkup(next)).some(
    node => node.kind === kind && node.start === edit.from && node.end === edit.from + edit.insert.length,
  );
}

/** 選択範囲からルビの入力欄の初期値を作る。ルビを含む長い範囲には重ねて振れないため null。 */
export function rubyDraft(line: string, from: number, to: number): RubyDraft | null {
  const range = coverRuby(line, from, to);
  if (crossesBouten(line, range.from, range.to)) return null;
  const [ruby] = range.touched;
  if (!ruby) return { from, to, base: line.slice(from, to), reading: '' };
  if (ruby.start !== range.from || ruby.end !== range.to) return null;
  return { from: range.from, to: range.to, base: ruby.base, reading: ruby.reading };
}

export function planRuby(line: string, draft: RubyDraft, base: string, reading: string): MarkupEdit | null {
  if (/[《》|｜]/.test(base + reading)) return null;
  const edit = { from: draft.from, to: draft.to, insert: `｜${base}《${reading}》` };
  return producesNode(line, edit, 'ruby') ? edit : null;
}

export function planBouten(line: string, from: number, to: number): MarkupEdit | null {
  if (from === to) return null;
  const range = coverRuby(line, from, to);
  // 傍点は入れ子にできない。
  const overlapsBouten = parseManuscriptMarkup(line).some(node => node.kind === 'bouten' && node.start < range.to && node.end > range.from);
  if (overlapsBouten) return null;
  const inner = line.slice(range.from, range.to);
  const outsideRuby = parseManuscriptMarkup(inner).some(node => node.kind === 'text' && /[《》]/.test(node.value));
  if (outsideRuby) return null;
  const edit = { from: range.from, to: range.to, insert: `《《${inner}》》` };
  return producesNode(line, edit, 'bouten') ? edit : null;
}
