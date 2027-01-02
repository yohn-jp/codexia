import { type BrowserModuleContext, type BrowserModuleDefinition, codePointLimitMessage } from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { manuscriptTarget } from '@codexia/contracts/panel-manuscript';
import { MAX_TEXT_LENGTH } from './limits.js';

type ActionData = Record<string, unknown>;
type Cleanup = Array<() => void>;

async function invoke(context: BrowserModuleContext, action: string, input: unknown): Promise<ActionData> {
  const result = await context.invoke(action, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.data as ActionData;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mountAnalyzer(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const text = form.el('textarea', undefined, 'text');
  text.rows = 6;
  text.placeholder = '解析する日本語の本文を入力';
  const source = manuscriptTarget(context, form, text, cleanup);
  const run = form.button('形態素解析', 'primary');
  const status = form.status();
  const result = form.el('ol', undefined, 'list');
  const onClick = async () => {
    const analyzed = source.read();
    if (typeof analyzed === 'string') {
      status.textContent = analyzed;
      return;
    }
    const excess = codePointLimitMessage(analyzed.text, MAX_TEXT_LENGTH);
    if (excess) {
      status.textContent = `本文は${excess}`;
      return;
    }
    run.disabled = true;
    status.textContent = `${analyzed.label}を解析しています…`;
    result.replaceChildren();
    try {
      const data = await invoke(context, 'nlp.analyze', { text: analyzed.text });
      const analysis = data.analysis as {
        tokens?: Array<{ surface: string; reading?: string; pos: string; start: number; end: number }>;
        sentences?: unknown[];
      };
      const tokens = analysis.tokens ?? [];
      for (const token of tokens) {
        const item = form.el('li', undefined, 'item');
        item.append(form.el('strong', token.surface));
        item.append(form.el('span', `${token.reading ? `読み ${token.reading} · ` : ''}${token.pos} · 位置 ${token.start}–${token.end}`));
        result.append(item);
      }
      status.textContent =
        tokens.length === 0
          ? '解析できる語がありませんでした。本文を入力して再度お試しください。'
          : `${analyzed.label}：${tokens.length} 語、${analysis.sentences?.length ?? 0} 文を解析しました。位置はUTF-16単位で、先頭を0とし、終了位置は含みません。`;
    } catch (error) {
      status.textContent = `解析できませんでした。${message(error)}`;
    } finally {
      run.disabled = false;
    }
  };
  run.addEventListener('click', onClick);
  cleanup.push(() => run.removeEventListener('click', onClick));
  root.append(form.stack(source.element, form.actions(run), status, result));
}

function mountCandidates(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const run = form.button('候補を調べる', 'primary');
  const status = form.status();
  const list = form.el('ul', undefined, 'list');
  const onClick = async () => {
    run.disabled = true;
    status.textContent = '現在の本文を解析しています…';
    list.replaceChildren();
    try {
      const data = await invoke(context, 'nlp.discoverCandidates', {});
      const candidates = data.candidates as Array<{ term: string; reading: string | null; occurrenceCount: number }>;
      for (const candidate of candidates) {
        const item = form.el('li', undefined, 'item');
        item.append(
          form.el('strong', `${candidate.term}${candidate.reading ? `（${candidate.reading}）` : ''}`),
          form.el('span', `${candidate.occurrenceCount} 回`),
        );
        const ignore = form.button('候補から外す');
        ignore.dataset.action = 'nlp.ignoreCandidates';
        const onIgnore = async () => {
          ignore.disabled = true;
          try {
            await invoke(context, 'nlp.ignoreCandidates', { terms: [candidate.term] });
            item.remove();
            status.textContent = `「${candidate.term}」を候補から外す変更案を作成しました。`;
          } catch (error) {
            ignore.disabled = false;
            status.textContent = `候補から外せませんでした。${message(error)}`;
          }
        };
        ignore.addEventListener('click', onIgnore);
        cleanup.push(() => ignore.removeEventListener('click', onIgnore));
        item.append(form.actions(ignore));
        list.append(item);
      }
      status.textContent =
        candidates.length === 0
          ? '新しい語句の候補は見つかりませんでした。'
          : `${String(data.sourceCount)} 件の本文から ${candidates.length} 件の候補が見つかりました。変更案は承認後に保存されます。`;
    } catch (error) {
      status.textContent = `候補を調べられませんでした。${message(error)} もう一度お試しください。`;
    } finally {
      run.disabled = false;
    }
  };
  run.addEventListener('click', onClick);
  cleanup.push(() => run.removeEventListener('click', onClick));
  root.append(form.stack(form.actions(run), status, list));
}

function mountDictionary(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const words = form.el('input');
  words.type = 'text';
  words.placeholder = '語句を「、」区切りで入力';
  const tone = form.el('select');
  for (const [value, label] of [
    ['', '文脈を指定しない'],
    ['negative', '緊迫した文脈'],
    ['positive', '高揚した文脈'],
  ]) {
    const option = form.el('option', label);
    option.value = value;
    tone.append(option);
  }
  const save = form.button('同義語グループを提案', 'primary');
  const status = form.status();
  const onClick = async () => {
    const group = words.value
      .split(/[、,]/u)
      .map(word => word.trim())
      .filter(Boolean);
    if (group.length < 2) {
      status.textContent = '関連する語句を2語以上入力してください。';
      return;
    }
    save.disabled = true;
    try {
      await invoke(context, 'nlp.saveSynonymGroup', { words: group, ...(tone.value ? { context: tone.value } : {}) });
      status.textContent = '辞書の変更案を保存しました。承認後に反映されます。';
      words.value = '';
    } catch (error) {
      status.textContent = `提案できませんでした。${message(error)}`;
    } finally {
      save.disabled = false;
    }
  };
  save.addEventListener('click', onClick);
  cleanup.push(() => save.removeEventListener('click', onClick));
  const proposal = form.stack(form.field('関連する語句（2語以上）', words), form.field('文脈', tone), form.actions(save), status);
  proposal.dataset.action = 'nlp.saveSynonymGroup';
  root.append(proposal);
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, root, context) {
    const cleanup: Cleanup = [];
    const form = panelForm(context);
    root.replaceChildren();
    if (contributionId === 'nlp.analyzer') mountAnalyzer(root, context, form, cleanup);
    else if (contributionId === 'nlp.candidates') mountCandidates(root, context, form, cleanup);
    else if (contributionId === 'nlp.dictionary') mountDictionary(root, context, form, cleanup);
    else throw new Error(`未対応のNLPパネルです: ${contributionId}`);
    const abort = () => {
      for (const dispose of cleanup.splice(0)) dispose();
      root.replaceChildren();
    };
    context.signal.addEventListener('abort', abort, { once: true });
    return () => {
      context.signal.removeEventListener('abort', abort);
      abort();
    };
  },
};
