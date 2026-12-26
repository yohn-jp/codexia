import { type ManuscriptMarkupNode, parseManuscriptMarkup } from '@codexia/contracts/manuscript';
import type { ReactNode } from 'react';
import * as styles from './ruby.css';
import type { EditorTermSpan } from './terms';

function renderNodes(
  nodes: ManuscriptMarkupNode[],
  termSpans?: readonly EditorTermSpan[],
  onTermNavigate?: (targetPath: string, termId: string) => void,
): ReactNode[] {
  return nodes.map(node => {
    if (node.kind === 'text') return <span key={node.start}>{renderTermText(node.value, node.start, termSpans, onTermNavigate)}</span>;
    if (node.kind === 'ruby') {
      return (
        <ruby className={styles.ruby} key={node.start}>
          {/* 親文字は区切りの「|」1文字の直後から始まる。 */}
          {renderTermText(node.base, node.start + 1, termSpans, onTermNavigate)}
          <rt className={styles.reading}>{node.reading}</rt>
        </ruby>
      );
    }
    return (
      <span className={styles.bouten} key={node.start}>
        {renderNodes(node.children, termSpans, onTermNavigate)}
      </span>
    );
  });
}

export function RubyText({
  text,
  className,
  termSpansByLine,
  onTermNavigate,
}: {
  text: string;
  className?: string;
  termSpansByLine?: ReadonlyMap<number, readonly EditorTermSpan[]>;
  onTermNavigate?: (targetPath: string, termId: string) => void;
}) {
  let sourceOffset = 0;
  return (
    <div className={className}>
      {text.split('\n').map(line => {
        const lineOffset = sourceOffset;
        sourceOffset += line.length + 1;
        return (
          <p
            className={`ruby-line ${styles.line}`}
            key={lineOffset}
            data-source-start={lineOffset}
            data-source-end={lineOffset + line.length}
          >
            {line ? renderNodes(parseManuscriptMarkup(line, lineOffset), termSpansByLine?.get(lineOffset), onTermNavigate) : '\u00a0'}
          </p>
        );
      })}
    </div>
  );
}

function renderTermText(
  value: string,
  sourceOffset: number,
  termSpans: readonly EditorTermSpan[] | undefined,
  onTermNavigate?: (targetPath: string, termId: string) => void,
): ReactNode[] {
  if (!onTermNavigate || !termSpans?.length) return [value];
  const sourceEnd = sourceOffset + value.length;
  const matches = termSpans
    .filter(span => span.start >= sourceOffset && span.end <= sourceEnd && span.end > span.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  if (matches.length === 0) return [value];

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const span of matches) {
    const start = span.start - sourceOffset;
    const end = span.end - sourceOffset;
    if (start < cursor) continue;
    if (start > cursor) nodes.push(<span key={`text-${cursor}`}>{value.slice(cursor, start)}</span>);
    const label = value.slice(start, end);
    nodes.push(
      <button
        type="button"
        className="term-navigation"
        key={`term-${span.start}-${span.termId}`}
        aria-label={`${label}、用語を開く`}
        data-term-id={span.termId}
        onClick={() => onTermNavigate(span.targetPath, span.termId)}
      >
        {label}
      </button>,
    );
    cursor = end;
  }
  if (cursor < value.length) nodes.push(<span key={`text-${cursor}`}>{value.slice(cursor)}</span>);
  return nodes.length > 0 ? nodes : [value];
}

export function documentBody(content: string): { prefix: string; body: string } {
  const lines = content.split(/(?<=\n)/u);
  const first = (lines[0] ?? '').replace(/^\uFEFF/u, '').replace(/\r?\n$/u, '');
  if (first !== '---') return { prefix: '', body: content };
  let offset = lines[0]?.length ?? 0;
  for (let index = 1; index < lines.length; index++) {
    const line = (lines[index] ?? '').replace(/\r?\n$/u, '');
    offset += lines[index]?.length ?? 0;
    if (line === '---' || line === '...') {
      if (index + 1 < lines.length && /^\r?\n$/u.test(lines[index + 1] ?? '')) offset += lines[index + 1]?.length ?? 0;
      const prefix = content.slice(0, offset);
      return { prefix, body: content.slice(offset) };
    }
  }
  return { prefix: '', body: content };
}

export function replaceDocumentBody(content: string, nextBody: string): string {
  const { prefix } = documentBody(content);
  return `${prefix}${nextBody}`;
}
