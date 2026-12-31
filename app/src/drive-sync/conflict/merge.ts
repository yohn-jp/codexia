import { diffIndices } from 'node-diff3';

/** 共通祖先からの変化の出どころ。`conflict` だけが利用者の選択を必要とする。 */
export type ChangeKind = 'current' | 'external' | 'both' | 'conflict';

export interface Change {
  type: 'change';
  /** 本文の内容から作る識別子。再取得後も同じ差分なら選択を引き継げる。 */
  key: string;
  kind: ChangeKind;
  /** 共通祖先がない場合は undefined。 */
  base: string[] | undefined;
  current: string[];
  external: string[];
}

export type Segment = { type: 'same'; lines: string[] } | Change;

export type Choice = { side: 'current' | 'external' | 'both' } | { side: 'manual'; text: string };

export type Choices = Readonly<Record<string, Choice | undefined>>;

type Side = 'current' | 'external';
interface Hunk {
  side: Side;
  start: number;
  length: number;
  lines: string[];
}

const equal = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((line, index) => line === b[index]);

const hunks = (side: Side, from: string[], to: string[]): Hunk[] =>
  diffIndices(from, to).map(({ buffer1, buffer2Content }) => ({ side, start: buffer1[0], length: buffer1[1], lines: buffer2Content }));

function applied(from: string[], start: number, end: number, changes: Hunk[]): string[] {
  const lines: string[] = [];
  let offset = start;
  for (const change of changes) {
    lines.push(...from.slice(offset, change.start), ...change.lines);
    offset = change.start + change.length;
  }
  lines.push(...from.slice(offset, end));
  return lines;
}

function classify(base: string[], current: string[], external: string[]): ChangeKind {
  if (equal(current, external)) return 'both';
  if (equal(current, base)) return 'external';
  if (equal(external, base)) return 'current';
  return 'conflict';
}

/**
 * 行（段落）単位の三方向比較。node-diff3 の `diff3MergeRegions` は片側だけの削除を区間として返さないため、
 * 同じ LCS 差分を重なりごとにまとめて、三者の本文を常に保持する。
 */
export function threeWaySegments(base: string | undefined, current: string, external: string): Segment[] {
  const currentLines = current.split('\n');
  const externalLines = external.split('\n');
  // 共通祖先がなければ Codexia を基準にし、相違はすべて利用者が選ぶ。
  const from = base === undefined ? currentLines : base.split('\n');
  const all = [...(base === undefined ? [] : hunks('current', from, currentLines)), ...hunks('external', from, externalLines)].sort(
    (a, b) => a.start - b.start,
  );
  const segments: Segment[] = [];
  const seen = new Map<string, number>();
  let offset = 0;
  let index = 0;
  while (index < all.length) {
    const group = [all[index++] as Hunk];
    const start = (group[0] as Hunk).start;
    let end = start + (group[0] as Hunk).length;
    for (let next = all[index]; next && next.start <= end; next = all[++index]) {
      group.push(next);
      end = Math.max(end, next.start + next.length);
    }
    if (start > offset) segments.push({ type: 'same', lines: from.slice(offset, start) });
    const original = from.slice(start, end);
    const side = (name: Side) =>
      applied(
        from,
        start,
        end,
        group.filter(hunk => hunk.side === name),
      );
    const currentSide = side('current');
    const externalSide = side('external');
    const content = JSON.stringify([original, currentSide, externalSide]);
    const occurrence = seen.get(content) ?? 0;
    seen.set(content, occurrence + 1);
    segments.push({
      type: 'change',
      key: `${occurrence}:${content}`,
      kind: base === undefined ? 'conflict' : classify(original, currentSide, externalSide),
      base: base === undefined ? undefined : original,
      current: currentSide,
      external: externalSide,
    });
    offset = end;
  }
  if (offset < from.length) segments.push({ type: 'same', lines: from.slice(offset) });
  return segments;
}

/** 選択がなければ、競合しない差分は変更した側を採る。競合は未解決（undefined）のままにする。 */
export function chosen(change: Change, choices: Choices): Choice | undefined {
  const choice = choices[change.key];
  if (choice) return choice;
  if (change.kind === 'conflict') return undefined;
  return { side: change.kind === 'external' ? 'external' : 'current' };
}

/** 差分に採用する行。未解決の競合は Codexia の行を仮に置く。 */
export function chosenLines(change: Change, choice: Choice | undefined): string[] {
  switch (choice?.side) {
    case 'external':
      return change.external;
    case 'both':
      return [...change.current, ...change.external];
    case 'manual':
      return choice.text === '' ? [] : choice.text.split('\n');
    default:
      return change.current;
  }
}

export function compose(segments: readonly Segment[], choices: Choices): { markdown: string; unresolved: number } {
  const lines: string[] = [];
  let unresolved = 0;
  for (const segment of segments) {
    if (segment.type === 'same') {
      lines.push(...segment.lines);
      continue;
    }
    const choice = chosen(segment, choices);
    if (!choice) unresolved += 1;
    lines.push(...chosenLines(segment, choice));
  }
  return { markdown: lines.join('\n'), unresolved };
}
