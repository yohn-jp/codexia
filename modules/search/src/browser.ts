import type { ActionResult, BrowserModuleContext, BrowserModuleDefinition, SnapshotId } from '@codexia/contracts';

type Data = Record<string, unknown>;
const DOCUMENT_NAVIGATION_UNAVAILABLE = 'この表示からは文書へ移動できません。';

type SearchBrowserContext = BrowserModuleContext & { navigateDocument?(path: string): Promise<void> };

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string): HTMLButtonElement {
  const node = element('button', label);
  node.type = 'button';
  return node;
}

function output(): HTMLOutputElement {
  const node = element('output');
  node.setAttribute('aria-live', 'polite');
  return node;
}

function field(labelText: string, input: HTMLElement): HTMLLabelElement {
  const label = element('label');
  label.append(element('span', labelText), input);
  label.style.display = 'grid';
  label.style.gap = '0.35rem';
  return label;
}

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

function searchPanel(root: HTMLElement, context: SearchBrowserContext, cleanup: Array<() => void>): void {
  const query = element('input');
  query.type = 'search';
  query.maxLength = 512;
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
  const scope = element('input');
  scope.type = 'text';
  scope.maxLength = 1024;
  scope.placeholder = 'manuscript/vol-1/ch-1';
  const useNlp = element('input');
  useNlp.type = 'checkbox';
  const includeSemantic = element('input');
  includeSemantic.type = 'checkbox';
  const run = button('検索');
  run.disabled = context.signal.aborted;
  run.className = context.formClass?.('primary') ?? '';
  const status = output();
  status.className = context.formClass?.('status') ?? '';
  const prompt = '検索語を入力してください。';
  status.textContent = prompt;
  const results = element('ol');
  let generation = 0;
  let hasSearched = false;
  let conditionsInvalidated = false;
  const onConditionsChange = () => {
    if (!hasSearched || context.signal.aborted) return;
    generation += 1;
    results.replaceChildren();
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
    hasSearched = true;
    conditionsInvalidated = false;
    const current = ++generation;
    const submitted = {
      query: query.value,
      mode: mode.value,
      scope: scope.value,
      limit: 50,
      useNlp: useNlp.checked,
      includeSemantic: includeSemantic.checked,
    };
    results.replaceChildren();
    // Keep keyboard focus on the action so the same button can retry after a failure.
    run.ariaDisabled = 'true';
    run.textContent = '検索中';
    status.textContent = '検索しています…';
    try {
      const result = await invokeResult(context, 'search.query', submitted);
      const data = result.data as Data;
      if (context.signal.aborted || current !== generation) return;
      const hits = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
      for (const hit of hits) {
        const item = element('li');
        const path = typeof hit.path === 'string' ? hit.path : '';
        const targetTitle = context.readDocumentTitle?.(path);
        const sourceTitle = typeof hit.title === 'string' ? hit.title : path;
        const term = hit.kind === 'term';
        const title = term || targetTitle === undefined ? sourceTitle : (targetTitle ?? '題名を確認できない文書');
        item.append(element('strong', title));
        if (typeof hit.snippet === 'string' && hit.snippet) item.append(element('p', hit.snippet));
        const kind = term ? '用語' : '文書';
        item.append(element('small', targetTitle === undefined && path ? `${kind} · ${path}` : kind));
        const open = button(`この文書を開く: ${targetTitle ?? title}`);
        open.dataset.testid = 'search-result-open';
        const onOpen = async () => {
          if (!context.navigateDocument) {
            status.textContent = DOCUMENT_NAVIGATION_UNAVAILABLE;
            return;
          }
          try {
            await context.navigateDocument(path);
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error);
          }
        };
        open.addEventListener('click', onOpen);
        cleanup.push(() => open.removeEventListener('click', onOpen));
        item.append(open);
        results.append(item);
      }
      const warnings = Array.isArray(data.warnings) ? data.warnings.filter((value): value is string => typeof value === 'string') : [];
      const semantic = Array.isArray(data.semanticResults) ? data.semanticResults : [];
      const modes: Record<string, string> = { fulltext: '全文', exact: '完全一致', prefix: '前方一致' };
      const summary = [
        `「${submitted.query.trim()}」：${submitted.includeSemantic ? '語句 ' : ''}${hits.length} 件`,
        modes[submitted.mode] ?? submitted.mode,
        submitted.scope.trim() || '全範囲',
        `${String(data.indexedDocuments ?? 0)} 文書を索引`,
      ];
      if (submitted.includeSemantic && !warnings.some(code => code.startsWith('semantic_unavailable:')))
        summary.push(`意味検索 ${semantic.length} 件`);
      run.textContent = '検索';
      const notes = [...new Set(warnings.map(searchWarning))];
      if (indexDiffers(result.snapshot, data.indexSnapshot))
        notes.unshift('最新の変更が検索結果に反映されていない可能性があります。再検索してください。');
      if (!hits.length) {
        notes.push(
          submitted.includeSemantic && semantic.length > 0
            ? '語句の一致はありませんが、意味検索では候補が見つかりました。'
            : '検索した範囲に一致する語句がありません。別の検索語で試してください。',
        );
      }
      status.textContent = summary.join(' · ') + (notes.length ? `。${notes.join(' ')}` : '');
    } catch (error) {
      if (context.signal.aborted || current !== generation) return;
      if (error instanceof Error && 'code' in error && error.code === 'invalid_input') {
        run.textContent = '検索';
        status.textContent = '検索条件を確認してください。範囲を指定する場合は、作品内のパスを入力します。';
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
  scope.addEventListener('input', onConditionsChange);
  mode.addEventListener('change', onConditionsChange);
  useNlp.addEventListener('change', onConditionsChange);
  includeSemantic.addEventListener('change', onConditionsChange);
  cleanup.push(
    () => run.removeEventListener('click', onSearch),
    () => query.removeEventListener('keydown', onKeyDown),
    () => query.removeEventListener('input', onConditionsChange),
    () => scope.removeEventListener('input', onConditionsChange),
    () => mode.removeEventListener('change', onConditionsChange),
    () => useNlp.removeEventListener('change', onConditionsChange),
    () => includeSemantic.removeEventListener('change', onConditionsChange),
  );
  const onAbort = () => {
    generation += 1;
    run.disabled = true;
    status.textContent = '';
    results.replaceChildren();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  cleanup.push(() => context.signal.removeEventListener('abort', onAbort));
  root.append(
    field('検索語', query),
    field('検索対象', mode),
    field('範囲パス', scope),
    field('NLPで日本語分かち書き', useNlp),
    field('意味検索を含める', includeSemantic),
    run,
    status,
    results,
  );
}

function termsPanel(root: HTMLElement, context: SearchBrowserContext, cleanup: Array<() => void>): void {
  const status = output();
  const list = element('ul');
  const canonical = element('input');
  canonical.maxLength = 256;
  const aliases = element('input');
  aliases.maxLength = 2048;
  const targetPath = element('input');
  targetPath.maxLength = 1024;
  const save = button('用語の提案を作成');
  const editor = context.readCurrentEditor?.();
  if (editor) targetPath.value = editor.documentPath;
  const draw = async () => {
    if (context.signal.aborted) return;
    list.replaceChildren();
    try {
      const data = await invoke(context, 'search.terms.list', {});
      if (context.signal.aborted) return;
      const terms = Array.isArray(data.terms) ? (data.terms as Array<Record<string, unknown>>) : [];
      for (const term of terms) {
        const item = element('li');
        const name = typeof term.canonical === 'string' ? term.canonical : '用語';
        const path = typeof term.targetPath === 'string' ? term.targetPath : '';
        const available = term.targetAvailable === true;
        item.append(element('strong', name), element('p', `別名: ${Array.isArray(term.aliases) ? term.aliases.join('、') : 'なし'}`));
        item.append(element('small', `${path} · ${available ? '参照可能' : '参照先がありません'}`));
        if (available && context.navigateDocument) {
          const open = button(`用語「${name}」の参照先を開く`);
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
          item.append(element('small', 'Knowledge正本からの投影 · 別名はKnowledge側で管理'));
          if (Array.isArray(term.ambiguousAliases) && term.ambiguousAliases.length)
            item.append(element('p', `曖昧・スコープ付き別名: ${term.ambiguousAliases.join('、')}`));
          const link = button(`Knowledge「${name}」の参照先を提案`);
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
              if (!context.signal.aborted) status.textContent = 'Knowledge参照先の変更案を作成しました。承認後に反映されます。';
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
          const remove = button(
            typeof term.knowledgeId === 'string' ? `Knowledge「${name}」の参照先解除案を作成` : `用語「${name}」の削除案を作成`,
          );
          const onRemove = async () => {
            if (context.signal.aborted) return;
            remove.disabled = true;
            try {
              const result = await invoke(context, 'search.terms.remove', { id: term.id });
              if (!context.signal.aborted)
                status.textContent = `削除案 ${(result.proposal as { id?: string } | undefined)?.id ?? ''} を作成しました。承認後に反映されます。`;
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
      if (typeof data.warning === 'string') status.textContent = '用語辞典を読み込めませんでした。原本を保護しています。';
      else status.textContent = `${terms.length} 件 · 変更は承認用の提案として作成されます。`;
    } catch (error) {
      if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    }
  };
  const onSave = async () => {
    if (context.signal.aborted) return;
    const draft = context.readCurrentEditor?.();
    const target = targetPath.value.trim() || draft?.documentPath || '';
    save.disabled = true;
    try {
      const result = await invoke(context, 'search.terms.propose', {
        canonical: canonical.value,
        aliases: aliases.value
          .split(/[、,]/u)
          .map(value => value.trim())
          .filter(Boolean),
        targetPath: target,
      });
      if (!context.signal.aborted)
        status.textContent = `提案 ${(result.proposal as { id?: string } | undefined)?.id ?? ''} を作成しました。承認後に用語辞典へ反映されます。`;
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
  root.append(
    element('h3', '登録済みの用語'),
    list,
    element('h3', '用語を提案'),
    field('用語', canonical),
    field('別名（読点またはカンマ区切り）', aliases),
    field('参照先パス', targetPath),
    save,
    status,
  );
  void draw();
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, root, rawContext) {
    const context = rawContext as SearchBrowserContext;
    const cleanup: Array<() => void> = [];
    if (contributionId === 'search.panel') {
      root.append(element('h2', '全文検索'));
      searchPanel(root, context, cleanup);
    } else if (contributionId === 'search.terms') {
      root.append(element('h2', '用語辞典'));
      termsPanel(root, context, cleanup);
    }
    return () => {
      for (const dispose of cleanup.splice(0).reverse()) dispose();
      root.replaceChildren();
    };
  },
};
