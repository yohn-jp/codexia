import { type RefObject, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ManuscriptInputHandle } from '../editor/ManuscriptInput';

export function useManuscriptPrint(
  editorRef: RefObject<ManuscriptInputHandle | null>,
  documentId: string | undefined,
  setPageError: (message: string) => void,
) {
  // The text of a print request. The print document exists only from the request until the print dialog closes.
  const [printSnapshot, setPrintSnapshot] = useState<{ documentId: string; markdown: string } | null>(null);
  // The print document is removed when the print dialog closes.
  useEffect(() => {
    if (!printSnapshot) return;
    const clear = () => setPrintSnapshot(null);
    window.addEventListener('afterprint', clear);
    return () => window.removeEventListener('afterprint', clear);
  }, [printSnapshot]);

  /** A print request carries the text of the editor as it is now; an unconfirmed conversion refuses it. */
  const requestPrint = (): void => {
    if (!editorRef.current || !documentId) return;
    try {
      const markdown = editorRef.current.readForNavigation();
      flushSync(() => setPrintSnapshot({ documentId, markdown }));
      window.print();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '変換を確定してください。');
    }
  };
  return { printSnapshot, requestPrint };
}
