import { useEffect, useEffectEvent } from 'react';

/** Ctrl/Meta+Shift+key for a workspace command entry. Composition, repeats and an open dialog keep the key. */
export function useCommandShortcut(key: string, source: { composing(): boolean }, open: boolean, run: () => void): void {
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      source.composing() ||
      event.repeat ||
      open ||
      !(event.ctrlKey || event.metaKey) ||
      !event.shiftKey ||
      event.altKey ||
      event.key.toLowerCase() !== key ||
      document.querySelector('dialog[open]')
    )
      return;
    event.preventDefault();
    run();
  });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);
}
