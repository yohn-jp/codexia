import { createHash } from 'node:crypto';
import type { TextChange } from '@codexia/persistence-contracts';
import { diff3Merge } from 'node-diff3';

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Text of an external Markdown file as a manuscript body, or undefined when it is not well-formed UTF-8. A byte order
 * mark and CRLF line endings are editor artefacts and are not part of the manuscript.
 */
export function decodeMarkdown(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/gu, '\n');
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** One replacement covering everything between the common prefix and suffix, never splitting a surrogate pair. */
export function replacementChanges(base: string, next: string): TextChange[] {
  if (base === next) return [];
  const limit = Math.min(base.length, next.length);
  let start = 0;
  while (start < limit && base[start] === next[start]) start++;
  if (start > 0 && isHighSurrogate(base.charCodeAt(start - 1))) start--;
  let end = 0;
  while (end < limit - start && base[base.length - 1 - end] === next[next.length - 1 - end]) end++;
  if (end > 0 && isHighSurrogate(base.charCodeAt(base.length - end - 1))) end--;
  return [{ fromUtf16: start, toUtf16: base.length - end, insert: next.slice(start, next.length - end) }];
}

/** Line-based three-way merge. Undefined when both sides changed the same lines. */
export function mergeMarkdown(base: string, current: string, external: string): string | undefined {
  const lines = (text: string) => text.split('\n');
  const merged: string[] = [];
  for (const block of diff3Merge(lines(current), lines(base), lines(external), { excludeFalseConflicts: true })) {
    if (!block.ok) return undefined;
    merged.push(...block.ok);
  }
  return merged.join('\n');
}

/** A readable Drive file name. Uniqueness comes from the document ID suffix, identity from the stored file ID. */
export function markdownFileName(title: string, documentId: string): string {
  const safe = [...title.replace(/[\\/\p{Cc}]+/gu, ' ').trim()].slice(0, 80).join('').trim();
  return `${safe || '無題'} (${documentId.slice(0, 8)}).md`;
}

/** The document title carried by a Drive file name: the extension and the ID suffix Codexia adds are not part of it. */
export function titleForFileName(name: string): string {
  return (
    name
      .replace(/\.(md|markdown)$/iu, '')
      .replace(/ \([0-9a-f]{8}\)$/u, '')
      .trim() || '無題'
  );
}
