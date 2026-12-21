import { type ActionResult, type BrowserModuleContext, type BrowserModuleDefinition, type PanelForm, panelForm } from '@codexia/contracts';

type Data = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DOCUMENT_NAVIGATION_UNAVAILABLE = 'この表示からは文書へ移動できません。';

type SearchBrowserContext = BrowserModuleContext & { navigateDocument?(path: string): Promise<void> };

async function invokeResult(context: BrowserModuleContext, id: string, input: unknown): Promise<Extract<ActionResult, { ok: true }>> {
  const result = await context.invoke(id, input);
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return result;
}

async function invoke(context: BrowserModuleContext, id: string, input: unknown): Promise<Data> {
  const result = await invokeResult(context, id, input);
  return result.data as Data;
}

function searchPanel(root: HTMLElement, context: SearchBrowserContext, form: PanelForm, cleanup: Array<() => void>): void {
  const { el: element } = form;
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
  const useNlp = element('input');
  useNlp.type = 'checkbox';
  const includeSemantic = element('input');
  includeSemantic.type = 'checkbox';
  const run = form.button('検索', 'primary');
  run.disabled = context.signal.aborted;
  const status = form.status();
  const results = element('ol', undefined, 'list');
  let generation = 0;
  let hasSearched = false;
  let conditionsInvalidated = false;
  const onConditionsChange = () => {
    if (!hasSearched || context.signal.aborted) return;
    generation += 1;
    results.replaceChildren();
    if (!conditionsInvalidated) status.textContent = '検索条件が変更されました。再検索してください。';
    conditionsInvalidated = true;
  };
  const onSearch = async () => {
    if (context.signal.aborted) return;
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
    status.textContent = '検索しています…';
    try {
      const data = await invoke(context, 'search.query', submitted);
      if (context.signal.aborted || current !== generation) return;
      const hits = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
      for (const hit of hits) {
        const item = element('li', undefined, 'item');
        const named = typeof hit.title === 'string' && hit.title !== '' && !UUID.test(hit.title);
        const title = named ? String(hit.title) : hit.kind === 'term' ? '用語' : '文書';
        const path = typeof hit.path === 'string' ? hit.path : '';
        item.append(element('strong', title));
        if (typeof hit.snippet === 'string' && hit.snippet) item.append(element('p', hit.snippet));
        if (named) item.append(element('small', hit.kind === 'term' ? '用語' : '文書', 'help'));
        const open = form.button(named ? `「${title}」を開く` : 'この文書を開く');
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
      const scopeLabel = submitted.scope.trim() ? ` · 範囲 ${submitted.scope.trim()}` : '';
      const semanticLabel = submitted.includeSemantic ? ` · 意味検索 ${semantic.length} 件` : '';
      const base =
        hits.length === 0
          ? `「${submitted.query.trim()}」に該当する文書は見つかりませんでした · ${modes[submitted.mode] ?? submitted.mode}`
          : `${hits.length} 件 · 「${submitted.query.trim()}」 · ${modes[submitted.mode] ?? submitted.mode}`;
      status.textContent = `${base}${scopeLabel}${semanticLabel}${warnings.length ? ` · ${warnings.join(' · ')}` : ''}`;
    } catch (error) {
      if (!context.signal.aborted && current === generation)
        status.textContent = `${error instanceof Error ? error.message : String(error)} 検索条件を確認して、もう一度検索してください。`;
    }
  };
  run.addEventListener('click', onSearch);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') void onSearch();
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
    form.stack(
      form.field('検索語', query),
      form.field('検索方法', mode),
      form.field('範囲（任意）', scope),
      form.consent('日本語の語として分けて探す', useNlp),
      form.consent('意味の近さも使う', includeSemantic),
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
  canonical.maxLength = 256;
  const aliases = element('input');
  aliases.maxLength = 2048;
  const targetPath = element('input');
  targetPath.maxLength = 1024;
  const save = form.button('用語の提案を作成', 'primary');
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
      if (typeof data.warning === 'string') status.textContent = '用語辞典を読み込めませんでした。原本を保護しています。';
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
    save.disabled = true;
    try {
      await invoke(context, 'search.terms.propose', {
        canonical: canonical.value,
        aliases: aliases.value
          .split(/[、,]/u)
          .map(value => value.trim())
          .filter(Boolean),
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
  root.append(
    form.stack(
      form.section('登録済みの用語', list),
      form.section(
        '用語を提案',
        form.field('用語', canonical),
        form.field('別名（読点またはカンマ区切り）', aliases),
        form.field('参照先の文書', targetPath),
        form.actions(save),
      ),
      status,
    ),
  );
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
