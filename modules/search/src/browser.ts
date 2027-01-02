import {
  type ActionResult,
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  codePointLength,
  codePointLimitMessage,
  type ManuscriptReferenceRange,
  MODULE_SEARCH_QUERY_MAX_LENGTH,
  type SnapshotId,
} from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { MAX_TERM_LENGTH } from './limits.js';
import { readingsSection } from './readings-panel.js';

type Data = Record<string, unknown>;
const DOCUMENT_NAVIGATION_UNAVAILABLE = 'この表示からは文書へ移動できません。';

type SearchBrowserContext = BrowserModuleContext;

async function invokeResult(context: BrowserModuleContext, id: string, input: unknown): Promise<Extract<ActionResult, { ok: true }>> {
  const result = await context.invoke(id, input);
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return result;
}

async function invoke(context: BrowserModuleContext, id: string, input: unknown): Promise<Data> {
  const result = await invokeResult(context, id, input);
  return result.data as Data;
}

function indexDiffers(snapshot: SnapshotId, value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('projectId' in value) || !('projectVersion' in value)) return false;
  return value.projectId !== snapshot.projectId || value.projectVersion !== snapshot.projectVersion;
}

function searchWarning(code: string): string {
  const [kind, count] = code.split(':');
  switch (kind) {
    case 'nlp_tokenizer_unavailable':
      return '日本語の分かち書きを使わずに検索しました。';
    case 'term_registry_unavailable':
    case 'knowledge_terminology_unavailable':
      return '一部の用語を検索できませんでした。';
    case 'knowledge_inventory_truncated':
      return '用語が多いため、検索対象は一部に限られます。';
    case 'search_documents_skipped_oversized':
      return `サイズの大きい文書${count ? ` ${count} 件` : ''}は検索対象外です。`;
    case 'semantic_unavailable':
      return '意味検索の結果は取得できませんでした。';
    default:
      return '検索対象の一部を確認できませんでした。';
  }
}

function searchPanel(root: HTMLElement, context: SearchBrowserContext, form: PanelForm, cleanup: Array<() => void>): void {
  const { el: element } = form;
  const query = element('input');
  query.type = 'search';
  query.setAttribute('aria-label', '検索語');
  const mode = element('select');
  for (const [value, title] of [
    ['fulltext', '全文'],
    ['exact', '完全一致'],
    ['prefix', '前方一致'],
  ]) {
    const option = element('option', title);
    option.value = value;
    mode.append(option);
  }
  const scope = element('select');
  let scopeSignature: string | undefined;
  const drawScopes = () => {
    const documents = context.listDocuments?.() ?? [];
    const signature = JSON.stringify(documents);
    if (signature === scopeSignature) return;
    scopeSignature = signature;
    const selected = scope.value;
    const options = [{ id: '', label: '作品全体' }, ...documents].map(({ id, label }) => {
      const option = element('option', label);
      option.value = id;
      return option;
    });
    scope.replaceChildren(...options);
    scope.value = documents.some(document => document.id === selected) ? selected : '';
    if (selected && !scope.value) onConditionsChange();
  };
  const useNlp = element('input');
  useNlp.type = 'checkbox';
  const purpose = element('select');
  for (const [value, label] of [
    ['text', '文字・語句'],
    ['meaning', '文字と意味の近さ'],
    ['knowledge', '人物・設定'],
  ]) {
    const option = element('option', label);
    option.value = value;
    purpose.append(option);
  }
  purpose.value = 'text';
  const run = form.button('検索', 'primary');
  run.disabled = context.signal.aborted;
  const status = form.status();
  const prompt = '検索語を入力してください。';
  status.textContent = prompt;
  const results = element('ol', undefined, 'list');
  let generation = 0;
  const resultCleanups: Array<() => void> = [];
  const clearResults = () => {
    for (const dispose of resultCleanups.splice(0)) dispose();
    results.replaceChildren();
  };
  cleanup.push(() => {
    generation += 1;
    clearResults();
  });
  let hasSearched = false;
  let conditionsInvalidated = false;
  const onConditionsChange = () => {
    if (!hasSearched || context.signal.aborted) return;
    generation += 1;
    clearResults();
    run.ariaDisabled = null;
    run.textContent = '検索';
    if (!conditionsInvalidated) status.textContent = '検索条件が変更されました。再検索してください。';
    conditionsInvalidated = true;
  };
  const onSearch = async () => {
    if (run.ariaDisabled === 'true' || context.signal.aborted) return;
    if (!query.value.trim()) {
      status.textContent = prompt;
      return;
    }
    const excess = codePointLimitMessage(query.value, MODULE_SEARCH_QUERY_MAX_LENGTH);
    if (excess) {
      status.textContent = `検索語は${excess}`;
      return;
    }
    if (purpose.value === 'knowledge') {
      if (!context.openKnowledgeSearch) {
        status.textContent = '人物・設定の検索はこの表示では利用できません。';
        return;
      }
      context.openKnowledgeSearch(query.value.trim());
      return;
    }
    hasSearched = true;
    conditionsInvalidated = false;
    const current = ++generation;
    const documentId = scope.value;
    const scopeLabel = context.listDocuments?.().find(document => document.id === documentId)?.label ?? '作品全体';
    const conditions = {
      query: query.value,
      mode: mode.value,
      limit: 50,
      useNlp: useNlp.checked,
      includeSemantic: purpose.value === 'meaning',
    };
    clearResults();
    // Keep keyboard focus on the action so the same button can retry after a failure.
    run.ariaDisabled = 'true';
    run.textContent = '検索中';
    status.textContent = '検索しています…';
    try {
      const path = documentId ? await context.resolveDocumentPath?.(documentId) : '';
      if (context.signal.aborted || current !== generation) return;
      if (path === undefined) throw new Error('A document scope cannot be resolved');
      // Without a body there is nothing to search; an empty scope would search the whole work instead.
      if (path === null) {
        run.textContent = '検索';
        status.textContent = `「${scopeLabel}」には、まだ本文がありません。`;
        return;
      }
      const submitted = { ...conditions, scope: path };
      const result = await invokeResult(context, 'search.query', submitted);
      const data = result.data as Data;
      if (context.signal.aborted || current !== generation) return;
      const hits = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
      const warnings = Array.isArray(data.warnings) ? data.warnings.filter((value): value is string => typeof value === 'string') : [];
      const staleIndex = indexDiffers(result.snapshot, data.indexSnapshot);
      const semanticAvailable = submitted.includeSemantic && !warnings.some(code => code.startsWith('semantic_unavailable:'));
      const documentRows = new Map<string, HTMLElement>();
      const renderHit = (
        path: string,
        sourceTitle: string,
        snippet: unknown,
        kind: string,
        range?: ManuscriptReferenceRange,
        documentId?: string,
      ) => {
        const item = element('li', undefined, 'item');
        const targetTitle = path ? context.readDocumentTitle?.(documentId ? `documents/${documentId}.md` : path) : undefined;
        const title = kind === '用語' || targetTitle === undefined ? sourceTitle : (targetTitle ?? '題名を確認できない文書');
        item.append(element('strong', title));
        if (typeof snippet === 'string' && snippet) item.append(element('p', snippet));
        const label = element('small', kind !== '意味検索' && targetTitle === undefined && path ? `${kind} · ${path}` : kind, 'help');
        item.append(label);
        if (path) {
          const open = form.button(`${range ? '該当箇所を開く' : 'この文書を開く（位置未確認）'}: ${targetTitle ?? title}`);
          open.dataset.testid = 'search-result-open';
          const onOpen = async () => {
            if (context.signal.aborted || current !== generation) return;
            if (staleIndex && kind !== '意味検索') {
              status.textContent = '検索した版を確認できません。再検索してください。';
              return;
            }
            if (!context.navigateDocument) {
              status.textContent = DOCUMENT_NAVIGATION_UNAVAILABLE;
              return;
            }
            try {
              await context.navigateDocument(path, { range: range ?? null, keepReference: true, documentId, snapshot: result.snapshot });
            } catch (error) {
              if (!context.signal.aborted && current === generation)
                status.textContent = error instanceof Error ? error.message : String(error);
            }
          };
          open.addEventListener('click', onOpen);
          resultCleanups.push(() => open.removeEventListener('click', onOpen));
          item.append(open);
        }
        results.append(item);
        return label;
      };
      for (const hit of hits) {
        const path = typeof hit.path === 'string' ? hit.path : '';
        const sourceTitle = typeof hit.title === 'string' ? hit.title : path;
        const term = hit.kind === 'term';
        const range =
          !term &&
          typeof hit.revision === 'string' &&
          typeof hit.quote === 'string' &&
          hit.range &&
          typeof hit.range === 'object' &&
          'start' in hit.range &&
          typeof hit.range.start === 'number' &&
          'end' in hit.range &&
          typeof hit.range.end === 'number'
            ? { revision: { kind: 'hash' as const, value: hit.revision }, start: hit.range.start, end: hit.range.end, quote: hit.quote }
            : undefined;
        const label = renderHit(
          path,
          sourceTitle,
          hit.snippet,
          term ? '用語' : '文書',
          range,
          typeof hit.documentId === 'string' ? hit.documentId : undefined,
        );
        if (path && !term && !documentRows.has(path)) documentRows.set(path, label);
      }
      const semanticPaths = new Set<string>();
      let semanticCount = 0;
      if (semanticAvailable && Array.isArray(data.semanticResults)) {
        for (const hit of data.semanticResults) {
          if (!hit || typeof hit !== 'object') continue;
          const path = typeof hit.filePath === 'string' ? hit.filePath : '';
          if (path && semanticPaths.has(path)) continue;
          if (path) semanticPaths.add(path);
          semanticCount += 1;
          const existing = documentRows.get(path);
          if (existing) existing.textContent += ' · 意味検索';
          else {
            const name = typeof hit.name === 'string' && hit.name.trim() ? hit.name : '題名を確認できない候補';
            renderHit(
              path,
              name,
              hit.snippet ?? hit.text,
              '意味検索',
              hit.manuscriptRange as ManuscriptReferenceRange | undefined,
              typeof hit.documentId === 'string' ? hit.documentId : undefined,
            );
          }
        }
      }
      const modes: Record<string, string> = { fulltext: '全文', exact: '完全一致', prefix: '前方一致' };
      const summary = [
        `「${submitted.query.trim()}」：${submitted.includeSemantic ? '語句 ' : ''}${hits.length} 件`,
        modes[submitted.mode] ?? submitted.mode,
        scopeLabel,
        `${String(data.indexedDocuments ?? 0)} 文書を索引`,
      ];
      if (semanticAvailable) summary.push(`意味検索 ${semanticCount} 件`);
      run.textContent = '検索';
      const notes = [...new Set(warnings.map(searchWarning))];
      if (staleIndex) notes.unshift('最新の変更が検索結果に反映されていない可能性があります。再検索してください。');
      if (!hits.length) {
        notes.push(
          semanticCount > 0
            ? '語句の一致はありませんが、意味検索では候補が見つかりました。'
            : '検索した範囲に一致する語句がありません。別の検索語で試してください。',
        );
      }
      status.textContent = summary.join(' · ') + (notes.length ? `。${notes.join(' ')}` : '');
    } catch (error) {
      if (context.signal.aborted || current !== generation) return;
      if (error instanceof Error && 'code' in error && error.code === 'invalid_input') {
        run.textContent = '検索';
        status.textContent = '検索条件を確認してください。';
      } else {
        status.textContent = '検索できませんでした。同じ条件で再試行できます。';
        run.textContent = '再試行';
      }
    } finally {
      if (!context.signal.aborted && current === generation) run.ariaDisabled = null;
    }
  };
  run.addEventListener('click', onSearch);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.isComposing) void onSearch();
  };
  query.addEventListener('keydown', onKeyDown);
  query.addEventListener('input', onConditionsChange);
  scope.addEventListener('change', onConditionsChange);
  // The document list can arrive or be renamed while the panel stays open.
  scope.addEventListener('focus', drawScopes);
  drawScopes();
  mode.addEventListener('change', onConditionsChange);
  useNlp.addEventListener('change', onConditionsChange);
  purpose.addEventListener('change', onConditionsChange);
  cleanup.push(
    () => run.removeEventListener('click', onSearch),
    () => query.removeEventListener('keydown', onKeyDown),
    () => query.removeEventListener('input', onConditionsChange),
    () => scope.removeEventListener('change', onConditionsChange),
    () => scope.removeEventListener('focus', drawScopes),
    () => mode.removeEventListener('change', onConditionsChange),
    () => useNlp.removeEventListener('change', onConditionsChange),
    () => purpose.removeEventListener('change', onConditionsChange),
  );
  const onAbort = () => {
    generation += 1;
    run.disabled = true;
    status.textContent = '';
    clearResults();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  cleanup.push(() => context.signal.removeEventListener('abort', onAbort));
  root.append(
    form.stack(
      form.field('検索語', query),
      form.field('探す対象', purpose),
      form.field('検索方法', mode),
      form.field('範囲', scope),
      form.consent('日本語の語として分けて探す', useNlp),
      form.actions(run),
      status,
      results,
    ),
  );
}

function termsPanel(root: HTMLElement, context: SearchBrowserContext, form: PanelForm, cleanup: Array<() => void>): void {
  const { el: element } = form;
  const status = form.status();
  const list = element('ul', undefined, 'list');
  const canonical = element('input');
  const aliases = element('input');
  const targetPath = element('input');
  targetPath.maxLength = 1024;
  const save = form.button('用語の提案を作成', 'primary');
  const draw = async () => {
    if (context.signal.aborted) return;
    list.replaceChildren();
    try {
      const data = await invoke(context, 'search.terms.list', {});
      if (context.signal.aborted) return;
      const terms = Array.isArray(data.terms) ? (data.terms as Array<Record<string, unknown>>) : [];
      for (const term of terms) {
        const item = element('li', undefined, 'item');
        const name = typeof term.canonical === 'string' ? term.canonical : '用語';
        const path = typeof term.targetPath === 'string' ? term.targetPath : '';
        const available = term.targetAvailable === true;
        item.append(element('strong', name), element('p', `別名: ${Array.isArray(term.aliases) ? term.aliases.join('、') : 'なし'}`));
        item.append(element('small', available ? '参照先あり' : '参照先がありません', 'help'));
        if (available && context.navigateDocument) {
          const open = form.button(`用語「${name}」の参照先を開く`);
          const onOpen = () => {
            if (context.signal.aborted) return;
            const navigateDocument = context.navigateDocument;
            if (!navigateDocument) {
              status.textContent = DOCUMENT_NAVIGATION_UNAVAILABLE;
              return;
            }
            void navigateDocument.call(context, path).catch(error => {
              if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
            });
          };
          open.addEventListener('click', onOpen);
          cleanup.push(() => open.removeEventListener('click', onOpen));
          item.append(open);
        }
        if (typeof term.knowledgeId === 'string') {
          item.append(element('small', '知識から取り込んだ用語です。別名は知識側で管理します。', 'help'));
          if (Array.isArray(term.ambiguousAliases) && term.ambiguousAliases.length)
            item.append(element('p', `曖昧・スコープ付き別名: ${term.ambiguousAliases.join('、')}`));
          const link = form.button(`知識「${name}」の参照先を提案`);
          link.dataset.action = 'search.terms.linkKnowledge';
          const onLink = async () => {
            if (context.signal.aborted) return;
            const target = targetPath.value.trim() || context.readCurrentEditor?.()?.documentPath || '';
            if (!target) {
              status.textContent = '参照先パスを指定してください。';
              return;
            }
            link.disabled = true;
            try {
              await invoke(context, 'search.terms.linkKnowledge', { knowledgeId: term.knowledgeId, targetPath: target });
              if (!context.signal.aborted) status.textContent = '知識の参照先について変更案を作成しました。承認後に反映されます。';
            } catch (error) {
              if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
            } finally {
              if (!context.signal.aborted) link.disabled = false;
            }
          };
          link.addEventListener('click', onLink);
          cleanup.push(() => link.removeEventListener('click', onLink));
          item.append(link);
        }
        if (typeof term.id === 'string' && (typeof term.knowledgeId !== 'string' || path)) {
          const remove = form.button(
            typeof term.knowledgeId === 'string' ? `知識「${name}」の参照先解除案を作成` : `用語「${name}」の削除案を作成`,
          );
          remove.dataset.action = 'search.terms.remove';
          const onRemove = async () => {
            if (context.signal.aborted) return;
            remove.disabled = true;
            try {
              await invoke(context, 'search.terms.remove', { id: term.id });
              if (!context.signal.aborted) status.textContent = '削除案を作成しました。承認後に反映されます。';
            } catch (error) {
              if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
            } finally {
              if (!context.signal.aborted) remove.disabled = false;
            }
          };
          remove.addEventListener('click', onRemove);
          cleanup.push(() => remove.removeEventListener('click', onRemove));
          item.append(remove);
        }
        list.append(item);
      }
      if (data.warning === 'term_registry_oversized')
        status.textContent = '用語辞典が上限の1 MiBを超えています。用語を削除して縮小してください。';
      else if (typeof data.warning === 'string') status.textContent = '用語辞典を読み込めませんでした。原本を保護しています。';
      else
        status.textContent =
          terms.length === 0
            ? '登録済みの用語はまだありません。下の欄から提案できます。'
            : `${terms.length} 件 · 変更は承認用の提案として作成されます。`;
    } catch (error) {
      if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    }
  };
  const onSave = async () => {
    if (context.signal.aborted) return;
    const draft = context.readCurrentEditor?.();
    const target = targetPath.value.trim() || draft?.documentPath || '';
    const names = aliases.value
      .split(/[、,]/u)
      .map(value => value.trim())
      .filter(Boolean);
    if ([canonical.value, ...names].some(value => codePointLength(value) > MAX_TERM_LENGTH)) {
      status.textContent = `用語と各別名は${MAX_TERM_LENGTH}文字以内で入力してください。`;
      return;
    }
    save.disabled = true;
    try {
      await invoke(context, 'search.terms.propose', {
        canonical: canonical.value,
        aliases: names,
        targetPath: target,
      });
      if (!context.signal.aborted) status.textContent = '提案を作成しました。承認後に用語辞典へ反映されます。';
    } catch (error) {
      if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (!context.signal.aborted) save.disabled = false;
    }
  };
  save.addEventListener('click', onSave);
  cleanup.push(() => save.removeEventListener('click', onSave));
  const onAbort = () => {
    save.disabled = true;
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  cleanup.push(() => context.signal.removeEventListener('abort', onAbort));
  const proposal = form.section(
    '用語を提案',
    form.field('用語', canonical),
    form.field('別名（読点またはカンマ区切り）', aliases),
    form.field('参照先の文書パス（未入力なら開いている文書）', targetPath),
    form.actions(save),
  );
  proposal.dataset.action = 'search.terms.propose';
  root.append(form.stack(form.section('登録済みの用語', list), proposal, status, readingsSection(context, form, cleanup)));
  void draw();
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, root, rawContext) {
    const context = rawContext as SearchBrowserContext;
    const cleanup: Array<() => void> = [];
    const form = panelForm(context);
    if (contributionId === 'search.panel') searchPanel(root, context, form, cleanup);
    else if (contributionId === 'search.terms') termsPanel(root, context, form, cleanup);
    return () => {
      for (const dispose of cleanup.splice(0).reverse()) dispose();
      root.replaceChildren();
    };
  },
};
