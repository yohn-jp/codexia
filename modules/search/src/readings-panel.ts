import type { BrowserModuleContext } from '@codexia/contracts';
import type { PanelForm } from '@codexia/contracts/panel-form';
import type { ReadingEntry } from './readings.js';

const APPROVAL = '承認後に作品補完へ反映されます。';

/** 用語辞典パネル内の「作品の読み」。登録と削除は提案を作り、作者が承認する。 */
export function readingsSection(context: BrowserModuleContext, form: PanelForm, cleanup: Array<() => void>): HTMLElement {
  const { el: element } = form;
  const status = form.status();
  const list = element('ul', undefined, 'list');
  const surface = element('input');
  const readings = element('input');
  const kind = element('input');
  const save = form.button('読みの提案を作成');

  const call = async (id: string, input: unknown) => {
    const result = await context.invoke(id, input);
    if (!result.ok) throw new Error(result.error.message);
    return result.data as Record<string, unknown>;
  };
  const failed = (error: unknown) => {
    if (!context.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
  };
  const listen = (button: HTMLButtonElement, id: string, input: () => unknown, done: string) => {
    const run = async () => {
      if (context.signal.aborted) return;
      button.disabled = true;
      try {
        await call(id, input());
        if (!context.signal.aborted) status.textContent = `${done}${APPROVAL}`;
      } catch (error) {
        failed(error);
      } finally {
        if (!context.signal.aborted) button.disabled = false;
      }
    };
    button.addEventListener('click', run);
    cleanup.push(() => button.removeEventListener('click', run));
  };
  const draw = async () => {
    if (context.signal.aborted) return;
    list.replaceChildren();
    try {
      const data = await call('search.readings.list', {});
      if (context.signal.aborted) return;
      const entries = Array.isArray(data.entries) ? (data.entries as ReadingEntry[]) : [];
      for (const entry of entries) {
        const item = element('li', undefined, 'item');
        item.append(element('strong', entry.surface), element('p', `読み: ${entry.readings.join('、')}`));
        if (entry.kind) item.append(element('small', entry.kind, 'help'));
        const remove = form.button(`読み「${entry.surface}」の削除案を作成`);
        remove.dataset.action = 'search.readings.remove';
        listen(remove, 'search.readings.remove', () => ({ id: entry.id }), '削除案を作成しました。');
        item.append(remove);
        list.append(item);
      }
      if (data.warning === 'reading_dictionary_oversized')
        status.textContent = '作品の読みが上限の1 MiBを超えています。削除して縮小してください。';
      else if (typeof data.warning === 'string') status.textContent = '作品の読みを読み込めませんでした。原本を保護しています。';
      else if (entries.length === 0) status.textContent = '登録した読みはまだありません。';
      else status.textContent = `${entries.length} 件`;
    } catch (error) {
      failed(error);
    }
  };
  listen(
    save,
    'search.readings.propose',
    () => ({
      surface: surface.value,
      readings: readings.value
        .split(/[、,]/u)
        .map(value => value.trim())
        .filter(Boolean),
      ...(kind.value.trim() ? { kind: kind.value } : {}),
    }),
    '提案を作成しました。',
  );
  const onAbort = () => {
    save.disabled = true;
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  cleanup.push(() => context.signal.removeEventListener('abort', onAbort));
  void draw();
  const proposal = form.stack(
    form.field('表記', surface),
    form.field('読み（読点またはカンマ区切り）', readings),
    form.field('種別（任意）', kind),
    form.actions(save),
  );
  proposal.dataset.action = 'search.readings.propose';
  return form.section('作品の読み', list, proposal, status);
}
