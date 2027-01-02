import type { BrowserModuleContext, BrowserModuleDefinition } from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import { mountConnection } from './connection.js';
import { mountRequest } from './request.js';

type Cleanup = Array<() => void>;
type RecordValue = Record<string, unknown>;
type Choice = { id: string; name: string };

const OPEN_SCENE_FIRST = '原稿で場面を開いてから実行してください。';

function bind(node: HTMLElement, handler: () => void, cleanup: Cleanup): void {
  node.addEventListener('click', handler);
  cleanup.push(() => node.removeEventListener('click', handler));
}

/** Lists story entities of one type as readable choices, so authors never type an internal ID. */
async function loadChoices(context: BrowserModuleContext, type: 'chapter' | 'character'): Promise<Choice[]> {
  const response = await readAllStoryEntities(input => context.invoke('story.entities.list', input), { type });
  if (!response.ok) throw new Error(response.error.message);
  return response.data.flatMap(entity => {
    const value = entity as RecordValue;
    if (typeof value.id !== 'string') return [];
    return [
      {
        id: value.id,
        name: typeof value.name === 'string' && value.name ? value.name : type === 'chapter' ? '無題の章' : '名前のない人物',
      },
    ];
  });
}

function fillChoices(form: PanelForm, select: HTMLSelectElement, placeholder: string, choices: Choice[]): void {
  select.replaceChildren();
  const empty = form.el('option', choices.length ? placeholder : '選べる項目がありません');
  empty.value = '';
  select.append(empty);
  for (const choice of choices) {
    const option = form.el('option', choice.name);
    option.value = choice.id;
    select.append(option);
  }
}

async function runAction(
  form: PanelForm,
  context: BrowserModuleContext,
  name: string,
  args: RecordValue,
  trigger: HTMLButtonElement,
  outcome: HTMLOutputElement,
  result: HTMLElement,
  onSuccess?: (data: RecordValue) => void,
  stillCurrent?: () => boolean,
): Promise<void> {
  trigger.disabled = true;
  outcome.textContent = '処理しています…';
  result.replaceChildren();
  try {
    const response = await context.invoke(name, args);
    if (context.signal.aborted || (stillCurrent && !stillCurrent())) return;
    if (!response.ok) throw new Error(response.error.message);
    const data =
      response.data !== null && typeof response.data === 'object' && !Array.isArray(response.data) ? (response.data as RecordValue) : {};
    result.append(form.el('pre', JSON.stringify(data, null, 2), 'result'));
    outcome.textContent = '完了しました。';
    onSuccess?.(data);
  } catch (error) {
    if (!context.signal.aborted && (!stillCurrent || stillCurrent()))
      outcome.textContent = `${error instanceof Error ? error.message : '処理できませんでした。'} 条件を確認して、もう一度お試しください。`;
  } finally {
    if (!context.signal.aborted) trigger.disabled = false;
  }
}

function mountRewrite(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const selected = form.el('textarea');
  selected.rows = 3;
  selected.placeholder = '未入力なら、開いている場面の先頭の文を使います';
  const run = form.button('ローカル候補を表示', 'primary');
  const message = form.status();
  const result = form.el('div');
  const proposals = form.section('候補から選ぶ');
  let generation = 0;
  const invalidate = () => {
    generation++;
    proposals.remove();
    proposals.replaceChildren(form.el('h4', '候補から選ぶ', 'heading'));
    result.replaceChildren();
    message.textContent = '';
  };
  selected.addEventListener('input', invalidate);
  cleanup.push(() => selected.removeEventListener('input', invalidate));
  bind(
    run,
    () => {
      const editor = context.readCurrentEditor?.();
      invalidate();
      if (!editor?.sceneId) {
        message.textContent = OPEN_SCENE_FIRST;
        return;
      }
      const { sceneId, documentRevision } = editor;
      const request = generation;
      const selection = selected.value;
      const stillCurrent = () => {
        if (generation !== request) return false;
        const active = context.readCurrentEditor?.();
        if (active?.sceneId === sceneId && active.documentRevision === documentRevision && selected.value === selection) return true;
        invalidate();
        message.textContent = '対象が変わりました。開いている場面で候補を表示し直してください。';
        return false;
      };
      void runAction(
        form,
        context,
        'assistant.rewrite',
        { sceneId, ...(selection ? { selectedText: selection } : { sentenceIndex: 0 }) },
        run,
        message,
        result,
        value => {
          result.after(proposals);
          const suggestions = Array.isArray(value.suggestions) ? value.suggestions : [];
          if (suggestions.length === 0)
            proposals.append(form.help('候補は見つかりませんでした。対象の文を入力して、もう一度お試しください。'));
          for (const candidate of suggestions) {
            if (!candidate || typeof candidate !== 'object') continue;
            const rewrite = (candidate as RecordValue).text;
            if (typeof rewrite !== 'string' || !rewrite) continue;
            const propose = form.button('この候補をレビューへ送る');
            propose.dataset.action = 'assistant.rewrite.propose';
            const proposeStatus = form.status();
            const proposeResult = form.el('div');
            bind(
              propose,
              () => {
                if (!stillCurrent()) return;
                void runAction(
                  form,
                  context,
                  'assistant.rewrite.propose',
                  {
                    sceneId,
                    selectedText: String(value.text ?? ''),
                    replacementText: rewrite,
                    ...(typeof value.sentenceIndex === 'number' ? { sentenceIndex: value.sentenceIndex } : {}),
                  },
                  propose,
                  proposeStatus,
                  proposeResult,
                );
              },
              cleanup,
            );
            proposals.append(form.el('p', rewrite), form.actions(propose), proposeStatus, proposeResult);
          }
        },
        stillCurrent,
      );
    },
    cleanup,
  );
  root.append(
    form.stack(
      form.el('h4', '一文の言い換え案を比べる', 'heading'),
      form.help('ローカルのヒューリスティックで、開いている場面の文章候補を作ります。外部の生成AIへ原稿を送信しません。'),
      form.field('対象の文（任意）', selected),
      form.actions(run),
      message,
      result,
    ),
  );
}

function mountAspect(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const chapter = form.el('select');
  fillChoices(form, chapter, '章を選択', []);
  chapter.disabled = true;
  const outcome = form.status();
  void loadChoices(context, 'chapter')
    .then(choices => {
      if (context.signal.aborted) return;
      fillChoices(form, chapter, '章を選択', choices);
      chapter.disabled = choices.length === 0;
      if (choices.length === 0) outcome.textContent = '章がまだありません。原稿に章を追加してください。';
    })
    .catch(() => {
      if (!context.signal.aborted) outcome.textContent = '章の一覧を読み込めませんでした。パネルを開き直してください。';
    });
  const labels = [
    ['tempo', 'テンポ'],
    ['pov-shift', '視点移動'],
    ['over-explain', '説明過多'],
  ] as const;
  const checkboxes = labels.map(([value, label]) => {
    const node = form.el('input');
    node.type = 'checkbox';
    node.value = value;
    node.checked = true;
    return { node, label: form.consent(label, node) };
  });
  const selected = () => checkboxes.filter(({ node }) => node.checked).map(({ node }) => node.value);
  const analyze = form.button('章をレビュー', 'primary');
  const preview = form.button('プロンプトを表示');
  const previewStatus = form.status();
  const result = form.el('div');
  const prompt = form.el('div');
  const run = (action: string, trigger: HTMLButtonElement, status: HTMLOutputElement, output: HTMLElement) => () => {
    if (!chapter.value) {
      status.textContent = '確認する章を選んでください。';
      return;
    }
    void runAction(form, context, action, { chapterId: chapter.value, aspects: selected() }, trigger, status, output);
  };
  bind(analyze, run('assistant.aspect.review', analyze, outcome, result), cleanup);
  bind(preview, run('assistant.aspect.review.preview', preview, previewStatus, prompt), cleanup);
  root.append(
    form.stack(
      form.help('決定的なローカル解析で、章のテンポ、視点移動、説明の重なりを確認します。'),
      form.field('章', chapter),
      form.section('観点', ...checkboxes.map(item => item.label)),
      form.actions(analyze, preview),
      outcome,
      result,
      previewStatus,
      prompt,
    ),
  );
}

function mountContext(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const connection = mountConnection(context, form, cleanup);
  const request = mountRequest(context, form, cleanup, connection, () => loadChoices(context, 'character'));
  const unsubscribe = context.subscribeCurrentEditor?.(request.refresh);
  if (unsubscribe) cleanup.push(unsubscribe);
  const unsubscribeRevision = context.subscribeSelectionRevision?.(request.reviseSelection);
  if (unsubscribeRevision) cleanup.push(unsubscribeRevision);
  root.append(form.stack(...request.elements, connection.element));
}

const contributions: Record<string, (root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup) => void> = {
  'assistant.rewrite': mountRewrite,
  'assistant.aspect-review': mountAspect,
  'assistant.context': mountContext,
};

export const browserModule: BrowserModuleDefinition = {
  async mount(id, root, context) {
    const mount = contributions[id];
    if (!mount) throw new Error(`Unknown assistant contribution: ${id}`);
    const cleanup: Cleanup = [];
    root.replaceChildren();
    mount(root, context, panelForm(context), cleanup);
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
