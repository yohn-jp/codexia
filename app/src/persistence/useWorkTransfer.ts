import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ApiError } from '../api-error';
import type { WorkspaceAuthoringCoordinator } from './authoring-composition';
import type { Library } from './useProjectLibrary';

/**
 * Work transfer: the ZIP of the open work, the JSON snapshot of the selected work, and the import of a portable work
 * (exchange JSON, or the manuscript and outline of a departure ZIP).
 * It owns the transfer's busy flag, its status line and the abort of the ZIP download. It reads the editor and the save
 * projection through the Coordinator and never decides a save or a transition itself: the import asks the workspace to
 * protect the manuscript (`protectTransition`) and applies the selection through the callbacks it is given.
 */
export interface WorkTransferScope {
  readonly projectId: string;
  readonly documentId: string;
  readonly project: { readonly id: string; readonly title: string } | null;
}

export interface WorkTransferCommands {
  readonly protectTransition: (isCurrent?: () => boolean, intent?: number) => Promise<boolean>;
  readonly setPageError: (message: string) => void;
  readonly upsertProject: Library['upsert'];
  readonly closeActiveDocument: () => void;
  readonly commitSelection: (next: { projectId: string; documentId: string }, replaceRoute: boolean) => void;
  readonly setDocumentId: (documentId: string) => void;
  readonly setProjectId: (projectId: string) => void;
}

export interface WorkTransfer {
  readonly busy: boolean;
  readonly status: string;
  /** Whether a ZIP download is in flight and can be aborted. */
  readonly exportAbortable: boolean;
  /** Aborts the ZIP download when the transfer disclosure is removed. */
  readonly attachDisclosure: (element: HTMLDetailsElement | null) => void;
  readonly abortExport: () => void;
  readonly exportOpenWork: () => Promise<void>;
  readonly exportCurrentWork: () => Promise<void>;
  readonly importPortableWork: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
}

function saveWorkBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function useWorkTransfer(
  coordinator: WorkspaceAuthoringCoordinator,
  { projectId, documentId, project }: WorkTransferScope,
  commands: WorkTransferCommands,
): WorkTransfer {
  const { protectTransition, setPageError, upsertProject, closeActiveDocument, commitSelection, setDocumentId, setProjectId } = commands;
  const [workTransferBusy, setWorkTransferBusy] = useState(false);
  const [workTransferStatus, setWorkTransferStatus] = useState('');
  const openWorkExportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => openWorkExportAbort.current?.abort(), [projectId]);
  const attachWorkTransfer = useCallback((element: HTMLDetailsElement | null) => {
    if (element === null) openWorkExportAbort.current?.abort();
  }, []);
  const abortExport = useCallback(() => openWorkExportAbort.current?.abort(), []);

  async function exportOpenWork(): Promise<void> {
    if (!project || workTransferBusy || openWorkExportAbort.current) return;
    const id = project.id;
    const controller = new AbortController();
    openWorkExportAbort.current = controller;
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const blob = await api.downloadOpenWorkExport(id, controller.signal);
      controller.signal.throwIfAborted();
      saveWorkBlob(blob, `codexia-work-${id}.zip`);
      setWorkTransferStatus('ZIP の受信完了');
    } catch (error) {
      if (controller.signal.aborted) {
        setWorkTransferStatus('ZIP の受信を中止しました。');
      } else {
        switch (error instanceof ApiError ? error.status : null) {
          case 401:
          case 403:
            setPageError('認証を確認できませんでした。再認証後に離脱用 ZIP の取得をお試しください。');
            break;
          case 404:
            setPageError('この作品の離脱用 ZIP を取得できません。');
            break;
          case 413:
            setPageError('上限を超えたため、離脱用 ZIP を作成できませんでした。');
            break;
          default:
            setPageError('離脱用 ZIP の受信を完了できませんでした。もう一度お試しください。');
        }
      }
    } finally {
      openWorkExportAbort.current = null;
      setWorkTransferBusy(false);
    }
  }

  async function exportCurrentWork(): Promise<void> {
    if (!project || workTransferBusy) return;
    const current = coordinator.readSession();
    const exportView = coordinator.readProjection();
    if (
      current?.document.projectId === project.id &&
      (exportView.dirty || exportView.save === 'saving' || exportView.conflictRevisionId !== undefined)
    ) {
      setPageError('現在の原稿にPostgreSQL未保存の変更があります。保存または競合解決後にエクスポートしてください。');
      return;
    }
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const archive = await api.exportWorkArchive(project.id);
      const blob = new Blob([`${JSON.stringify(archive)}\n`], { type: 'application/json;charset=utf-8' });
      saveWorkBlob(blob, `codexia-${project.title.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 64) || 'work'}.json`);
      setWorkTransferStatus(
        '作品のJSONスナップショットを生成しました。過去のRevisionとブラウザーDraftは含まれません。' +
          (archive.omittedRecords.length ? ` セキュリティ保護のため除外された項目が ${archive.omittedRecords.length} 項目あります。` : '') +
          (archive.evidence.unresolved.anchors.length
            ? ` 未解決の旧Evidenceが ${archive.evidence.unresolved.anchors.length} 件含まれています。`
            : ''),
      );
    } catch (error) {
      setPageError(error instanceof Error ? error.message : '作品をエクスポートできませんでした。');
    } finally {
      setWorkTransferBusy(false);
    }
  }

  async function importPortableWork(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || workTransferBusy) return;
    const selectionIntent = coordinator.currentSelectionIntent();
    const isSelectionCurrent = () => coordinator.isSelectionCurrent(selectionIntent);
    if (!(await protectTransition(isSelectionCurrent, selectionIntent)) || !isSelectionCurrent()) return;
    const importSelection = { ...(coordinator.selection() ?? { projectId, documentId }) };
    const importEditor = coordinator.readSession();
    const importEditorIdentity = importEditor
      ? {
          projectId: importEditor.document.projectId,
          documentId: importEditor.document.id,
          generation: importEditor.generation,
          markdown: importEditor.markdown,
        }
      : null;
    const isZip = /\.zip$/iu.test(file.name);
    const source = isZip ? '離脱用ZIP' : 'JSON';
    const sourceFile = isZip ? source : '作品JSON';
    if (!isZip && file.size > 12 * 1024 * 1024) {
      setPageError('JSONファイルが12 MiBの受信上限を超えています。');
      return;
    }
    setWorkTransferBusy(true);
    setWorkTransferStatus('');
    setPageError('');
    try {
      const raw: unknown = isZip ? await (await import('./open-work-import')).readOpenWorkZip(file) : JSON.parse(await file.text());
      const imported = await api.importWorkArchive(raw);
      upsertProject(imported.project);
      const replayNotice = imported.replayed ? `この${source}は既に取り込み済みです。` : null;
      const keptNotice = replayNotice ?? `${sourceFile}は取り込み済みです。`;
      // Every outcome below follows a committed import, so each one reports what the import could not carry over.
      const carriedNotice =
        (isZip ? ' 取り込んだのは作品名・目次・現在の原稿だけです。履歴、削除済み文書、作品設定、知識、根拠などは含まれません。' : '') +
        (imported.unresolvedAnchors
          ? ` 旧Revisionの根拠 ${imported.unresolvedAnchors} 件は記録を保持し、現在の文書には自動リンクしていません。`
          : '') +
        (imported.omittedRecords ? ` 元データで機密設定など ${imported.omittedRecords} 項目は除外済みです。` : '');
      // The import is already committed. Only protect a transition that still owns the user's selection intent.
      const protectedSelection = isSelectionCurrent() && (await protectTransition(isSelectionCurrent, selectionIntent));
      const latestSelection = coordinator.selection() ?? { projectId, documentId };
      const latestEditor = coordinator.readSession();
      const sameSelection =
        latestSelection.projectId === importSelection.projectId && latestSelection.documentId === importSelection.documentId;
      const sameEditor =
        importEditorIdentity === null
          ? latestEditor === null
          : latestEditor?.document.projectId === importEditorIdentity.projectId &&
            latestEditor.document.id === importEditorIdentity.documentId;
      if (!isSelectionCurrent() || !sameSelection || !sameEditor) {
        setWorkTransferStatus(`${keptNotice}現在の選択を保持しました。取り込み済みの作品は一覧から開けます。${carriedNotice}`);
        return;
      }
      if (!protectedSelection || !coordinator.confirmTransition()) {
        setWorkTransferStatus(`${keptNotice}元の原稿を保持しました。取り込み済みの作品は一覧から開けます。${carriedNotice}`);
        return;
      }
      const protectedInterveningInput = Boolean(
        importEditorIdentity &&
          latestEditor &&
          (latestEditor.generation !== importEditorIdentity.generation || latestEditor.markdown !== importEditorIdentity.markdown),
      );
      closeActiveDocument();
      commitSelection({ projectId: imported.project.id, documentId: '' }, false);
      setDocumentId('');
      setProjectId(imported.project.id);
      setWorkTransferStatus(
        (replayNotice ?? `新しい作品として${source}を取り込みました。`) +
          (protectedInterveningInput ? ' 待機中の原稿は回復下書きに保護しました。' : '') +
          carriedNotice,
      );
    } catch (error) {
      setPageError(error instanceof Error ? error.message : `${sourceFile}を取り込めませんでした。`);
    } finally {
      setWorkTransferBusy(false);
    }
  }

  return {
    busy: workTransferBusy,
    status: workTransferStatus,
    exportAbortable: Boolean(openWorkExportAbort.current),
    attachDisclosure: attachWorkTransfer,
    abortExport,
    exportOpenWork,
    exportCurrentWork,
    importPortableWork,
  };
}
