import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from './Button';
import * as styles from './CommandSearch.css';
import { type CommandCandidate, type CommandResult, commandKey, executeCommand } from './command-contract';
import { TextInput } from './Field';
import { Modal, useShownModal } from './Modal';
import { StatusMessage } from './StatusMessage';

export interface CommandSource {
  candidates(): readonly CommandCandidate[];
  subscribe(listener: () => void): () => void;
  snapshot(): unknown;
  composing(): boolean;
}

function CommandDialog({ source, onClose, onResult }: { source: CommandSource; onClose(): void; onResult(result: CommandResult): void }) {
  const dialog = useShownModal();
  useSyncExternalStore(source.subscribe, source.snapshot);
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const candidates = source.candidates().filter(item => item.label.toLowerCase().includes(query.trim().toLowerCase()));
  const groupOf = (item: CommandCandidate) => item.group ?? '操作';
  const results = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  // A long list makes the dialog body scrollable and therefore the browser's first focus target, not the search box.
  useEffect(() => search.current?.focus(), []);
  /** The search box keeps typing; arrows move between the results and Enter runs the first one of a narrowed list. */
  const move = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const buttons = Array.from(results.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const inSearch = event.target instanceof HTMLInputElement;
    if (event.key === 'Enter' && inSearch) {
      event.preventDefault();
      if (query.trim()) buttons[0]?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = inSearch ? (event.key === 'ArrowDown' ? 0 : -1) : index + (event.key === 'ArrowDown' ? 1 : -1);
      if (!inSearch && next < 0) search.current?.focus();
      else buttons.at(next % buttons.length)?.focus();
    }
  };
  return (
    <Modal
      ref={dialog}
      title="操作を検索"
      size="form"
      onClose={onClose}
      footer={
        <Button type="button" onClick={() => dialog.current?.close()}>
          閉じる
        </Button>
      }
    >
      {notice ? (
        <StatusMessage role="alert" tone="error">
          {notice}
        </StatusMessage>
      ) : null}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Only moves focus between the native controls inside it. */}
      <div onKeyDown={move}>
        <TextInput
          ref={search}
          className={styles.search}
          aria-label="操作を検索"
          value={query}
          onChange={event => setQuery(event.currentTarget.value)}
        />
        <div ref={results}>
          {[...new Set(candidates.map(groupOf))].map(group => (
            <section key={group} aria-label={group}>
              <h3 className={styles.heading}>{group}</h3>
              <ul className={styles.list}>
                {candidates
                  .filter(item => groupOf(item) === group)
                  .map(candidate => {
                    const admission = candidate.admission();
                    return (
                      <li key={commandKey(candidate.invocation)}>
                        <Button
                          type="button"
                          tone="ghost"
                          size="control"
                          className={styles.command}
                          data-command-id={candidate.invocation.id}
                          disabled={admission.kind !== 'available'}
                          onClick={() => {
                            // Close before dispatch so native dialog focus restoration cannot override the owner's focus target.
                            const current = source
                              .candidates()
                              .find(item => commandKey(item.invocation) === commandKey(candidate.invocation));
                            const actual = current?.admission();
                            if (actual?.kind !== 'available') {
                              setNotice(actual?.reason ?? '対象が変わりました。操作を選び直してください。');
                              return;
                            }
                            dialog.current?.close();
                            void executeCommand(source.candidates(), candidate.invocation).then(onResult);
                          }}
                        >
                          {candidate.label}
                        </Button>
                        {admission.kind !== 'available' && <small className={styles.reason}>{admission.reason}</small>}
                      </li>
                    );
                  })}
              </ul>
            </section>
          ))}
        </div>
      </div>
      {candidates.length === 0 && <p>該当する操作はありません。</p>}
    </Modal>
  );
}

export function CommandSearch({ source }: { source: CommandSource }) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState('');
  const show = () => {
    if (source.composing()) return;
    setFailure('');
    setOpen(true);
  };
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
      event.key.toLowerCase() !== 'p' ||
      document.querySelector('dialog[open]')
    )
      return;
    event.preventDefault();
    show();
  });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);
  return (
    <>
      <Button type="button" tone="toolbar" size="toolbar" aria-keyshortcuts="Control+Shift+P Meta+Shift+P" onClick={show}>
        操作を検索
      </Button>
      {failure ? (
        <StatusMessage role="alert" tone="error">
          {failure}
        </StatusMessage>
      ) : null}
      {open ? (
        <CommandDialog
          source={source}
          onClose={() => setOpen(false)}
          onResult={result => {
            if (result.kind !== 'requested' && result.kind !== 'cancelled')
              setFailure('reason' in result ? result.reason : '操作は実行されませんでした。対象と状態を確認してください。');
          }}
        />
      ) : null}
    </>
  );
}
