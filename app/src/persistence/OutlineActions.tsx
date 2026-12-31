import { DOCUMENT_TITLE_MAX_LENGTH } from '@codexia/contracts';
import type { Document } from '@codexia/persistence-contracts';
import { useId, useState } from 'react';
import { Button } from '../ui/Button';
import { Select, TextInput } from '../ui/Field';
import { Modal, useShownModal } from '../ui/Modal';
import { documentMoveTargets, documentPlaceNames } from './outline-projection';
import * as library from './PersistenceLibrary.css';
import type { DocumentStructureUpdate } from './useDocumentStructure';

interface Props {
  documents: readonly Document[];
  target: Document;
  busy: boolean;
  canCreate: boolean;
  onCreate: () => void;
  onDelete: () => void;
  onClose: () => void;
  onApply: (update: DocumentStructureUpdate) => void;
}

export function OutlineActions({ documents, target, busy, canCreate, onCreate, onDelete, onClose, onApply }: Props) {
  const dialog = useShownModal();
  const id = useId();
  const [original] = useState(target);
  const [shown] = useState(documents);
  const [title, setTitle] = useState(original.title);
  const [parent, setParent] = useState(original.parentId ?? '');
  const parentId = parent || null;
  const destinations = documentMoveTargets(shown, original);
  const siblings = shown.filter(item => item.projectId === target.projectId && item.parentId === parentId);
  const current = siblings.findIndex(item => item.id === target.id);
  const [before, setBefore] = useState<string>(() => siblings[current + 1]?.id ?? '');
  const others = siblings.filter(item => item.id !== target.id);
  const position = before ? others.findIndex(item => item.id === before) + 1 : others.length + 1;
  const moved = parentId !== original.parentId || position !== current + 1;
  const renamed = title.trim() !== original.title;
  const stale =
    (shown !== documents &&
      (shown.length !== documents.length ||
        shown.some((item, index) => {
          const latest = documents[index];
          return item.id !== latest?.id || item.title !== latest.title || item.parentId !== latest.parentId;
        }))) ||
    original.title !== target.title ||
    original.parentId !== target.parentId ||
    (parent !== '' && !destinations.some(item => item.id === parent)) ||
    position === 0;
  const disabled = busy || stale || !title.trim() || (!renamed && !moved);
  // Full names resolved from IDs. The shortened option labels are never parsed back.
  const names = documentPlaceNames(shown);
  const gap = others[position - 1];
  const movement =
    moved && !stale
      ? `「${names.get(original.id)}」を「${parentId ? names.get(parentId) : '作品の直下'}」の${
          gap ? `${position}番目（「${gap.title}」の前）` : '末尾'
        }に移動します。`
      : '';

  return (
    <Modal
      ref={dialog}
      title="文書の名前と位置"
      description={names.get(original.id)}
      onClose={onClose}
      footer={
        <>
          <Button type="button" tone="outline" onClick={() => dialog.current?.close()}>
            キャンセル
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={disabled}>
            変更を適用
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className={library.form}
        data-ux-control="OUT-01.D"
        onSubmit={event => {
          event.preventDefault();
          if (disabled) return;
          dialog.current?.close();
          onApply({ ...(renamed ? { title: title.trim() } : {}), ...(moved ? { parentId, position } : {}) });
        }}
      >
        <label className={library.label} htmlFor={`${id}-title`}>
          文書名
        </label>
        <TextInput
          id={`${id}-title`}
          value={title}
          required
          maxCodePoints={DOCUMENT_TITLE_MAX_LENGTH}
          onChange={event => setTitle(event.target.value)}
        />
        <label className={library.label} htmlFor={`${id}-parent`}>
          移動先
        </label>
        <Select
          id={`${id}-parent`}
          className={library.select}
          value={parent}
          onChange={event => {
            setParent(event.target.value);
            setBefore('');
          }}
        >
          <option value="">作品の直下</option>
          {destinations.map(item => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </Select>
        <label className={library.label} htmlFor={`${id}-before`}>
          挿入位置
        </label>
        <Select id={`${id}-before`} className={library.select} value={before} onChange={event => setBefore(event.target.value)}>
          {others.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1}.「{item.title}」の前
            </option>
          ))}
          <option value="">末尾</option>
        </Select>
        {/* Announced when the destination changes; typing a title leaves it unchanged. */}
        <p className={library.confirmation} aria-live="polite">
          {movement}
        </p>
        {stale ? <p role="alert">構成が変わりました。閉じて対象を選び直してください。</p> : null}
      </form>
      <div className={library.form}>
        <Button
          type="button"
          tone="outline"
          size="control"
          disabled={busy || stale || !canCreate}
          onClick={() => {
            dialog.current?.close();
            onCreate();
          }}
        >
          {target.kind === 'volume' || target.kind === 'chapter' ? '配下に追加' : '同じ階層に追加'}
        </Button>
        <Button
          type="button"
          tone="dangerOutline"
          size="control"
          disabled={busy || stale}
          onClick={() => {
            dialog.current?.close();
            onDelete();
          }}
        >
          文書を削除
        </Button>
      </div>
    </Modal>
  );
}
