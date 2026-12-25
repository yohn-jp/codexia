import { type ManuscriptMarkupNode, parseManuscriptMarkup } from '@codexia/contracts/manuscript';
import type { ReactNode } from 'react';

// 傍点は EPUB と同じ text-emphasis で表す。
const EMPHASIS = { WebkitTextEmphasis: 'filled sesame', textEmphasis: 'filled sesame' } as const;

function renderNodes(nodes: ManuscriptMarkupNode[]): ReactNode[] {
  return nodes.map(node => {
    if (node.kind === 'text') return node.value;
    if (node.kind === 'ruby') {
      return (
        <ruby key={node.start}>
          {node.base}
          <rt>{node.reading}</rt>
        </ruby>
      );
    }
    return (
      <span key={node.start} style={EMPHASIS}>
        {renderNodes(node.children)}
      </span>
    );
  });
}

/** 画面用の本文描画。React の要素にするため、原稿の文字はHTMLとして解釈されない。 */
export function ManuscriptText({ text }: { text: string }) {
  return <>{renderNodes(parseManuscriptMarkup(text))}</>;
}
