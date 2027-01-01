import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';
import { Button } from './Button';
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
      <TextInput aria-label="操作を検索" value={query} onChange={event => setQuery(event.currentTarget.value)} />
      <ul>
        {candidates.map(candidate => {
          const admission = candidate.admission();
          return (
            <li key={commandKey(candidate.invocation)}>
              <Button
                type="button"
                data-command-id={candidate.invocation.id}
                disabled={admission.kind !== 'available'}
                onClick={() => {
                  // Close before dispatch so native dialog focus restoration cannot override the owner's focus target.
                  const current = source.candidates().find(item => commandKey(item.invocation) === commandKey(candidate.invocation));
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
              {admission.kind !== 'available' && <small>{admission.reason}</small>}
            </li>
          );
        })}
      </ul>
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
