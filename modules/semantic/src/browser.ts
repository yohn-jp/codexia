import {
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  codePointLimitMessage,
  type ManuscriptReferenceRange,
} from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import type { ContradictionCandidate, ContradictionEvidence } from './contradictions.js';
import { MAX_QUERY_LENGTH } from './limits.js';

type CandidateEvidence = ContradictionEvidence & { sourceTitle?: string };
type Data = Record<string, unknown>;
const CONTRADICTION_KINDS: Record<string, string> = {
  embedding_midband: '意味が近い文',
  rule_ownership: '持ち主の食い違い',
  rule_location: '場所の食い違い',
};

async function invoke(context: BrowserModuleContext, id: string, input: unknown): Promise<Data> {
  const result = await context.invoke(id, input);
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return result.data as Data;
}

function startProgress(context: BrowserModuleContext, taskId: string, status: HTMLOutputElement, cleanup: Array<() => void>): () => void {
  let timer: number | undefined;
  let stopped = false;
  let inFlight = false;
  let cleanupEntry: (() => void) | undefined;
  let abortListenerAttached = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    if (abortListenerAttached) {
      context.signal.removeEventListener('abort', onAbort);
      abortListenerAttached = false;
    }
    if (cleanupEntry) {
      const index = cleanup.indexOf(cleanupEntry);
      if (index !== -1) cleanup.splice(index, 1);
      cleanupEntry = undefined;
    }
  };
  const poll = async () => {
    timer = undefined;
    if (stopped || context.signal.aborted || inFlight) return;
    inFlight = true;
    try {
      const data = await invoke(context, 'semantic.task.status', {});
      if (stopped || context.signal.aborted) return;
      const active = (data.activeTasks as Array<{ taskId: string; phase: string; completed: number; total: number }>).find(
        task => task.taskId === taskId,
      );
      if (active) status.textContent = `${active.phase}${active.total ? ` · ${active.completed}/${active.total}` : ''}`;
      else {
        stop();
        return;
      }
    } catch {
      stop();
      return;
    } finally {
      inFlight = false;
      if (!stopped && !context.signal.aborted)
        timer = window.setTimeout(() => {
          void poll();
        }, 600);
    }
  };
  const onAbort = () => stop();
  if (context.signal.aborted) {
    stop();
    return stop;
  }
  context.signal.addEventListener('abort', onAbort, { once: true });
  abortListenerAttached = true;
  cleanupEntry = () => stop();
  cleanup.push(cleanupEntry);
  timer = window.setTimeout(() => {
    void poll();
  }, 600);
  return stop;
}

function bindCancel(context: BrowserModuleContext, cleanup: Array<() => void>, onCancel: () => unknown): void {
  if (context.signal.aborted) {
    void onCancel();
    return;
  }
  const onAbort = () => {
    void onCancel();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  cleanup.push(() => context.signal.removeEventListener('abort', onAbort));
}

function listen(node: HTMLElement, handler: () => unknown, cleanup: Array<() => void>): void {
  node.addEventListener('click', handler);
  cleanup.push(() => node.removeEventListener('click', handler));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mountSearch(
  root: HTMLElement,
  context: BrowserModuleContext,
  form: PanelForm,
  cleanup: Array<() => void>,
  expressionOnly = false,
): void {
  const query = form.paint(form.el('input'), 'text');
  query.type = 'search';
  query.placeholder = '検索する文章や語句';
  const mode = form.el('select');
  for (const [value, label] of [
    ['scene', '場面'],
    ['sentence', '文'],
    ['expression', '表現'],
  ]) {
    const option = form.el('option', label);
    option.value = value;
    mode.append(option);
  }
  mode.value = expressionOnly ? 'expression' : 'scene';
  const rerank = form.el('input');
  rerank.type = 'checkbox';
  const run = form.button('検索', 'primary');
  const cancel = form.button('中止');
  cancel.disabled = true;
  const status = form.status();
  const results = form.el('ol', undefined, 'list');
  let runningTask: string | null = null;
  const onCancel = async () => {
    if (!runningTask) return;
    try {
      await invoke(context, 'semantic.task.cancel', { taskId: runningTask });
      status.textContent = '中止を要求しました。';
    } catch (error) {
      status.textContent = message(error);
    }
  };
  const onSearch = async () => {
    const excess = codePointLimitMessage(query.value, MAX_QUERY_LENGTH);
    if (excess) {
      status.textContent = `検索する文章は${excess}`;
      return;
    }
    const taskId = crypto.randomUUID();
    runningTask = taskId;
    run.disabled = true;
    cancel.disabled = false;
    results.replaceChildren();
    status.textContent = '検索しています…';
    const stopProgress = startProgress(context, taskId, status, cleanup);
    try {
      const searchMode = expressionOnly ? 'expression' : mode.value;
      const result = await context.invoke(expressionOnly ? 'semantic.expressions.search' : 'semantic.search', {
        query: query.value,
        mode: searchMode,
        limit: 20,
        ...(!expressionOnly ? { rerank: rerank.checked } : {}),
        taskId,
      });
      if (!result.ok) throw new Error(result.error.message);
      if (context.signal.aborted) return;
      const data = result.data as Data;
      const hits = data.results as Array<{
        sceneId: string;
        sentenceIndex?: number;
        snippet?: string;
        score: number;
        name?: string;
        type?: string;
        filePath?: string;
        manuscriptRange?: ManuscriptReferenceRange;
        documentId?: string;
      }>;
      for (const hit of hits) {
        const item = form.el('li', undefined, 'item');
        item.append(
          form.el('strong', `${hit.name ?? '名称のない場面'}${hit.sentenceIndex === undefined ? '' : ` · ${hit.sentenceIndex + 1}文目`}`),
        );
        if (hit.snippet) item.append(form.el('p', hit.snippet));
        item.append(form.el('small', `関連度 ${hit.score.toFixed(3)}`, 'help'));
        const path = hit.filePath;
        if (path && context.navigateDocument) {
          const open = form.button(
            `${hit.manuscriptRange ? '該当箇所を開く' : 'この文書を開く（位置未確認）'}: ${hit.name ?? '名称のない場面'}`,
          );
          const onOpen = async () => {
            try {
              await context.navigateDocument?.(path, {
                range: hit.manuscriptRange ?? null,
                keepReference: true,
                documentId: hit.documentId,
                snapshot: result.snapshot,
              });
            } catch (error) {
              status.textContent = message(error);
            }
          };
          listen(open, onOpen, cleanup);
          item.append(form.actions(open));
        }
        results.append(item);
      }
      const vectorUnavailable = data.warning === 'semantic_index_missing_or_model_unavailable';
      const summary = hits.length ? `${hits.length} 件` : '該当する箇所は見つかりませんでした。';
      const messages = [summary];
      if (vectorUnavailable) {
        if (searchMode === 'expression') messages[0] = '意味で検索できなかったため、表現を探せませんでした。';
        else messages.push('意味で検索できなかったため、語句の一致だけで検索しました。');
        messages.push(
          '「意味インデックスとプライバシー」で索引の状態を確認してください。索引がなければ再構築し、ある場合は時間をおいて再試行してください。',
        );
      } else if (data.warning) {
        messages.push('検索処理の一部を完了できませんでした。もう一度検索してください。');
      }
      if (data.rerankWarning) messages.push('並べ替え用モデルを利用できなかったため、通常の順序で表示しています。');
      status.textContent = messages.join(' ');
    } catch (error) {
      status.textContent = `${message(error)} もう一度検索してください。`;
    } finally {
      stopProgress();
      runningTask = null;
      run.disabled = false;
      cancel.disabled = true;
    }
  };
  listen(run, onSearch, cleanup);
  listen(cancel, onCancel, cleanup);
  bindCancel(context, cleanup, onCancel);
  if (!expressionOnly) {
    void invoke(context, 'semantic.settings.read', {})
      .then(data => {
        if (!context.signal.aborted) rerank.checked = Boolean((data.settings as { rerankerEnabled?: boolean }).rerankerEnabled);
      })
      .catch(() => undefined);
  }
  root.append(
    form.stack(
      form.field('検索語', query),
      ...(!expressionOnly ? [form.field('検索の単位', mode), form.consent('上位30件をCPUで並べ替える', rerank)] : []),
      form.actions(run, cancel),
      status,
      results,
    ),
  );
}

function mountContradictions(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Array<() => void>): void {
  const refresh = form.button('候補を更新', 'primary');
  const cancel = form.button('中止');
  cancel.disabled = true;
  const status = form.status();
  const results = form.el('ol', undefined, 'list');
  let runningTask: string | null = null;
  const onCancel = async () => {
    if (!runningTask) return;
    try {
      await invoke(context, 'semantic.task.cancel', { taskId: runningTask });
      status.textContent = '中止を要求しました。';
    } catch (error) {
      status.textContent = message(error);
    }
  };
  const onRefresh = async () => {
    const taskId = crypto.randomUUID();
    runningTask = taskId;
    refresh.disabled = true;
    cancel.disabled = false;
    status.textContent = '現在の原稿を確認しています…';
    results.replaceChildren();
    const stopProgress = startProgress(context, taskId, status, cleanup);
    try {
      const data = await invoke(context, 'semantic.contradictions.rebuild', { taskId });
      const candidates = data.candidates as Array<ContradictionCandidate & { evidenceA: CandidateEvidence; evidenceB: CandidateEvidence }>;
      const sourceLabel = (evidence: CandidateEvidence) =>
        `${evidence.sourceTitle ?? '場面名なし'}${evidence.sentenceIndex == null ? '' : ` · ${evidence.sentenceIndex + 1}文目`}`;
      for (const candidate of candidates) {
        const item = form.el('li', undefined, 'item');
        item.append(form.el('strong', CONTRADICTION_KINDS[candidate.kind] ?? '矛盾の疑い'), form.el('p', candidate.suspicion));
        const evidence = [candidate.evidenceA, candidate.evidenceB];
        for (const source of evidence) item.append(form.help(sourceLabel(source)), form.el('blockquote', source.quote, 'help'));
        const references = form.el('details');
        references.append(
          form.el('summary', '出典の参照情報'),
          ...evidence.map(source => form.help(`${sourceLabel(source)}: ${source.sceneId}`)),
        );
        item.append(references);
        const dismiss = form.button('棄却案を作成');
        dismiss.dataset.action = 'semantic.contradictions.dismiss';
        const onDismiss = async () => {
          dismiss.disabled = true;
          try {
            await invoke(context, 'semantic.contradictions.dismiss', { candidateId: candidate.id });
            status.textContent = '棄却案をレビューに送りました。';
          } catch (error) {
            status.textContent = message(error);
            dismiss.disabled = false;
          }
        };
        listen(dismiss, onDismiss, cleanup);
        item.append(form.actions(dismiss));
        results.append(item);
      }
      const summary = candidates.length ? `${candidates.length} 件` : '矛盾の候補は見つかりませんでした。';
      status.textContent = data.indexAvailable
        ? `${summary} 意味の近さも確認しました。`
        : `${summary} 意味インデックスがないため、規則だけで確認しました。`;
    } catch (error) {
      status.textContent = `${message(error)} 更新を押して再試行してください。`;
    } finally {
      stopProgress();
      runningTask = null;
      refresh.disabled = false;
      cancel.disabled = true;
    }
  };
  listen(refresh, onRefresh, cleanup);
  listen(cancel, onCancel, cleanup);
  bindCancel(context, cleanup, onCancel);
  root.append(form.stack(form.actions(refresh, cancel), status, results));
  void onRefresh();
}

function mountIndex(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Array<() => void>): void {
  const status = form.status();
  const refresh = form.button('状態を更新');
  const rebuild = form.button('インデックスを再構築', 'primary');
  const cancel = form.button('中止');
  cancel.disabled = true;
  const rerankState = form.help('並べ替えの現在設定を確認しています。');
  const rerank = form.el('input');
  rerank.type = 'checkbox';
  const save = form.button('設定案を作成');
  const privacy = form.help(
    '文の埋め込みと検索結果の並べ替えはStationのCPUで処理し、作品の内容を外部サービスへ送りません。モデルファイルがない場合だけダウンロードします。モデルと検索用の索引はStationのキャッシュに保存します。',
  );
  let runningTask: string | null = null;
  const onRefresh = async () => {
    rerankState.textContent = '並べ替えの現在設定を確認しています。';
    try {
      const [index, settings] = await Promise.all([
        invoke(context, 'semantic.index.status', {}),
        invoke(context, 'semantic.settings.read', {}),
      ]);
      status.textContent = `${index.indexAvailable ? `${String(index.passageCount)} 文を索引済み` : '現在の原稿の意味インデックスはまだありません'} · 並べ替え用モデル ${index.rerankerLoaded ? '読み込み済み' : '未読み込み'}`;
      const enabled = (settings.settings as { rerankerEnabled?: unknown } | undefined)?.rerankerEnabled;
      if (typeof enabled === 'boolean') {
        rerank.checked = enabled;
        rerankState.textContent = `並べ替えの現在設定: ${enabled ? '有効' : '無効'}`;
      } else rerankState.textContent = '並べ替えの現在設定を確認できません。';
    } catch (error) {
      rerankState.textContent = '並べ替えの現在設定を確認できません。';
      status.textContent = `${message(error)} 状態を更新して再試行してください。`;
    }
  };
  const onRebuild = async () => {
    const taskId = crypto.randomUUID();
    runningTask = taskId;
    rebuild.disabled = true;
    cancel.disabled = false;
    status.textContent = 'インデックスを再構築しています…';
    const stopProgress = startProgress(context, taskId, status, cleanup);
    try {
      const data = await invoke(context, 'semantic.index.rebuild', { taskId });
      status.textContent = `${String(data.scanned)} 文を確認しました · 新規 ${String(data.embedded)} · 再利用 ${String(data.reused)} · 削除 ${String(data.removed)}`;
    } catch (error) {
      status.textContent = `${message(error)} 再構築を押して再試行してください。`;
    } finally {
      stopProgress();
      runningTask = null;
      rebuild.disabled = false;
      cancel.disabled = true;
    }
  };
  const onCancel = () =>
    runningTask ? invoke(context, 'semantic.task.cancel', { taskId: runningTask }).catch(() => undefined) : undefined;
  const onSave = async () => {
    save.disabled = true;
    try {
      await invoke(context, 'semantic.settings.update', { rerankerEnabled: rerank.checked });
      status.textContent = '設定案をレビューに送りました。';
    } catch (error) {
      status.textContent = message(error);
    } finally {
      save.disabled = false;
    }
  };
  listen(refresh, onRefresh, cleanup);
  listen(rebuild, onRebuild, cleanup);
  listen(cancel, onCancel, cleanup);
  listen(save, onSave, cleanup);
  bindCancel(context, cleanup, onCancel);
  const proposal = form.section('並べ替え', form.consent('検索でCPUによる並べ替えを標準で使う', rerank), form.actions(save));
  proposal.dataset.action = 'semantic.settings.update';
  const statusSection = form.section(null, status, rerankState, form.actions(refresh, rebuild, cancel));
  root.append(form.stack(statusSection, proposal, form.section('プライバシー', privacy)));
  void onRefresh();
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, root, context) {
    const cleanup: Array<() => void> = [];
    const form = panelForm(context);
    if (contributionId === 'semantic.contradictions') mountContradictions(root, context, form, cleanup);
    else if (contributionId === 'semantic.index') mountIndex(root, context, form, cleanup);
    else mountSearch(root, context, form, cleanup, contributionId === 'semantic.expressions');
    return () => {
      for (const dispose of cleanup.splice(0).reverse()) dispose();
      root.replaceChildren();
    };
  },
};
