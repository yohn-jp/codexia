import {
  ASSISTANT_QUESTION_MAX_LENGTH,
  type BrowserEditorDocument,
  type BrowserModuleContext,
  type BrowserSelectionRevisionRequest,
  codePointLimitMessage,
  snapshotKey,
} from '@codexia/contracts';
import type { PanelForm } from '@codexia/contracts/panel-form';
import {
  AI_TASKS,
  type AiTask,
  externalRequestText,
  gapLabel,
  isWritingPurpose,
  type NarrativeScope,
  partLabel,
  promptBudget,
  QUESTION_PURPOSES,
  SCOPE_LABELS,
  type SharedPromptPurpose,
} from './ai-tasks.js';
import type { InferenceConnection } from './connection.js';

type Cleanup = Array<() => void>;
type RecordValue = Record<string, unknown>;
type Method = 'external' | 'local' | 'copy';

const OPEN_SCENE_FIRST = '原稿で場面を開いてから実行してください。';
const METHODS: ReadonlyArray<[Method, string]> = [
  ['external', '外部AI（MCP）'],
  ['local', 'ローカルAI'],
  ['copy', 'プロンプトをコピー'],
];

const record = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
const list = (value: unknown): RecordValue[] => (Array.isArray(value) ? value.map(record) : []);

export interface RequestSurface {
  elements: HTMLElement[];
  /** Read the editor again, so results and the target line never describe another scene or Revision. */
  refresh(): void;
  reviseSelection(request: BrowserSelectionRevisionRequest): void;
}

export function mountRequest(
  context: BrowserModuleContext,
  form: PanelForm,
  cleanup: Cleanup,
  connection: InferenceConnection,
  loadCharacters: () => Promise<Array<{ id: string; name: string }>>,
): RequestSurface {
  const { el, field, status, section, actions } = form;
  const listen = (node: HTMLElement, type: string, handler: () => void) => {
    node.addEventListener(type, handler);
    cleanup.push(() => node.removeEventListener(type, handler));
  };
  const option = (select: HTMLSelectElement, value: string, label: string) => {
    const node = el('option', label);
    node.value = value;
    select.append(node);
  };
  const toggles = <T extends string>(choices: ReadonlyArray<readonly [T, string]>, choose: (value: T) => void) => {
    const buttons = choices.map(([value, label]) => {
      const button = form.button(label);
      button.dataset.value = value;
      listen(button, 'click', () => choose(value));
      return button;
    });
    const show = (selected: T) => {
      for (const button of buttons) {
        const pressed = button.dataset.value === selected;
        button.setAttribute('aria-pressed', String(pressed));
        form.paint(button, pressed ? 'primary' : 'secondary');
      }
    };
    return { row: actions(...buttons), buttons, show };
  };

  let task: AiTask = AI_TASKS[0] as AiTask;
  let method: Method = 'external';
  let target: 'scene' | 'selection' = 'scene';
  let selectedText = '';
  let generation = 0;
  /** The whole text of the last generation that finished. A partial one is neither copied nor proposed. */
  let generated = '';
  let direct: { controller: AbortController; streaming: boolean } | null = null;

  // Target
  const targetLine = el('p', '', 'help');
  const targetChoice = toggles(
    [
      ['scene', '現在の場面'],
      ['selection', '選択範囲'],
    ] as const,
    value => {
      target = value;
      if (value === 'selection') captureSelection();
      changed();
    },
  );
  const recapture = form.button('選択範囲を取り込み直す');
  const selectionLine = el('p', '', 'help');
  const unsavedNotice = el(
    'p',
    '保存前の変更があります。依頼に使うのは保存済みの版です。最新の本文を使うには、原稿を保存してから実行してください。',
    'help',
  );
  const useSaved = el('input');
  useSaved.type = 'checkbox';
  const useSavedRow = form.consent('保存済みの版で依頼する', useSaved);
  const targetSection = section('依頼対象', targetLine, targetChoice.row, recapture, selectionLine, unsavedNotice, useSavedRow);

  // Purpose and instruction
  const taskChoice = toggles(
    AI_TASKS.map(item => [item.id, item.label] as const),
    id => selectTask(AI_TASKS.find(item => item.id === id) as AiTask),
  );
  const description = form.help('');
  const purpose = el('select');
  for (const item of QUESTION_PURPOSES) option(purpose, item.id, item.label);
  const purposeField = field('用途', purpose);
  const scope = el('select');
  const scopeField = field('範囲', scope);
  const character = el('select');
  const characterField = field('登場人物（登場人物の視点のみ）', character);
  const charactersStatus = status();
  const retryCharacters = form.button('人物の一覧を再読み込み');
  const instruction = el('textarea');
  instruction.rows = 4;
  const restore = form.button('目的の初期文に戻す');
  const taskSection = section(
    '目的',
    taskChoice.row,
    description,
    purposeField,
    scopeField,
    characterField,
    charactersStatus,
    retryCharacters,
    field('依頼内容', instruction),
    actions(restore),
  );

  // Context preview
  const view = form.button('文脈を確認');
  const viewStatus = status();
  const viewResult = el('div');
  const contextSection = section('渡す文脈', actions(view), viewStatus, viewResult);

  // Methods
  const methodChoice = toggles(METHODS, value => {
    method = value;
    render();
  });

  const includeSelection = el('input');
  includeSelection.type = 'checkbox';
  const includeSelectionRow = form.consent('依頼文に選択範囲の本文を含める', includeSelection);
  const compose = form.button('依頼文を作成', 'primary');
  const copyRequest = form.button('依頼文をコピー');
  const openSettings = form.button('接続設定を開く');
  const externalStatus = status();
  const externalText = el('pre', undefined, 'result');
  const externalPane = section(
    null,
    form.help(
      'Codexiaから外部AIへは送信しません。依頼文を作成してコピーし、接続済みの外部AIに貼り付けてください。接続の登録がまだの場合は接続設定を確認してください。',
    ),
    includeSelectionRow,
    actions(compose, copyRequest, openSettings),
    externalStatus,
    externalText,
  );

  const localHelp = form.help('');
  const localSettings = form.button('接続設定を開く');
  const generate = form.button('ローカル生成', 'primary');
  const cancel = form.button('生成をキャンセル');
  const inferenceStatus = status();
  const inferenceResult = el('pre', undefined, 'result');
  inferenceResult.setAttribute('aria-live', 'polite');
  const copyResult = form.button('結果をコピー');
  const replacement = el('textarea');
  replacement.rows = 4;
  const send = form.button('置換案をレビューへ送る');
  const sendStatus = status();
  const proposal = form.stack(field('提案する文章（必要な部分だけに直してください）', replacement), actions(send), sendStatus);
  proposal.dataset.action = 'assistant.rewrite.propose';
  const localPane = section(
    null,
    localHelp,
    actions(generate, cancel, copyResult, localSettings),
    inferenceStatus,
    inferenceResult,
    proposal,
  );

  const build = form.button('プロンプトを作成', 'primary');
  const copyPrompt = form.button('プロンプトをコピー');
  const promptStatus = status();
  const promptIncludes = el('p', '', 'help');
  const promptText = el('pre', undefined, 'result');
  const copyPane = section(null, actions(build, copyPrompt), promptStatus, promptIncludes, promptText);

  const methodSection = section('依頼方法', methodChoice.row, externalPane, localPane, copyPane);

  const effectivePurpose = (): SharedPromptPurpose => task.purpose ?? (purpose.value as SharedPromptPurpose);
  const effectiveScope = () => scope.value as NarrativeScope;
  const readEditor = () => context.readCurrentEditor?.() ?? null;
  const editorKey = (editor: BrowserEditorDocument | null) =>
    editor ? JSON.stringify([editor.sceneId, editor.documentRevision, editor.sceneRevision, snapshotKey(editor.snapshot)]) : null;
  let identity = editorKey(readEditor());

  /** Why nothing can be requested now, or null. */
  const blocked = (editor: BrowserEditorDocument | null): string | null => {
    if (!editor) return OPEN_SCENE_FIRST;
    if (editor.unsaved && !useSaved.checked)
      return '保存前の変更があります。原稿を保存するか、保存済みの版で依頼することを選んでください。';
    if (target === 'selection' && !selectedText) return '原稿で範囲を選んでから、選択範囲を取り込んでください。';
    if (effectiveScope() === 'character' && !character.value) return '登場人物を選んでください。';
    const question = instruction.value.trim();
    if (!question) return '依頼内容を入力してください。';
    const excess = codePointLimitMessage(question, ASSISTANT_QUESTION_MAX_LENGTH);
    return excess ? `依頼内容は${excess}` : null;
  };

  function captureSelection() {
    // The saved body has no surrounding blank lines, so a select-all must still match it.
    selectedText = (readEditor()?.selectedText ?? '').trim();
  }

  const abortDirect = (reason: string) => {
    if (!direct) return;
    direct.controller.abort(new DOMException(reason, 'AbortError'));
    // Release the UI immediately while a detached preview is pending, but wait for the local stream to stop.
    if (!direct.streaming) direct = null;
    if (!direct) connection.setRequestActive(false);
  };

  /** Drops every result that belongs to the previous target or request. */
  const invalidate = (message = '') => {
    generation++;
    abortDirect('Request source changed.');
    for (const [output, content] of [
      [viewStatus, viewResult],
      [externalStatus, externalText],
      [inferenceStatus, inferenceResult],
      [promptStatus, promptText],
    ] as const) {
      output.textContent = output.textContent ? message : '';
      content.replaceChildren();
    }
    promptIncludes.textContent = '';
    generated = '';
    replacement.value = '';
    sendStatus.textContent = '';
  };

  const readTarget = () => {
    const editor = readEditor();
    const key = editorKey(editor);
    if (key !== identity) {
      identity = key;
      selectedText = '';
      useSaved.checked = false;
      invalidate('場面または保存済みの版が変わりました。必要ならもう一度実行してください。');
    }
    return editor;
  };

  const render = () => {
    const editor = readEditor();
    taskChoice.show(task.id);
    methodChoice.show(method);
    targetChoice.show(target);
    description.textContent = task.description;
    if (editor) {
      const title = context.readDocumentTitle?.(editor.documentPath) || '開いている場面';
      targetLine.textContent = `${title}（保存済みの版 ${(editor.documentRevision ?? '').slice(0, 8)}）`;
    } else targetLine.textContent = OPEN_SCENE_FIRST;
    targetChoice.row.hidden = !task.selection;
    recapture.hidden = target !== 'selection';
    selectionLine.hidden = target !== 'selection';
    selectionLine.textContent = selectedText
      ? `選択中の${Array.from(selectedText).length}文字: ${Array.from(selectedText).slice(0, 80).join('')}${Array.from(selectedText).length > 80 ? '…' : ''}`
      : '原稿で範囲を選んでから、取り込み直してください。';
    unsavedNotice.hidden = !editor?.unsaved;
    useSavedRow.hidden = !editor?.unsaved;
    purposeField.hidden = task.purpose !== null;
    scopeField.hidden = task.scopes.length < 2;
    const needsCharacter = effectiveScope() === 'character';
    characterField.hidden = !needsCharacter;
    charactersStatus.hidden = !needsCharacter;
    if (!needsCharacter) retryCharacters.hidden = true;
    externalPane.hidden = method !== 'external';
    localPane.hidden = method !== 'local';
    copyPane.hidden = method !== 'copy';
    includeSelectionRow.hidden = target !== 'selection';
    copyRequest.disabled = !externalText.textContent;
    copyPrompt.disabled = !promptText.textContent;
    const ready = connection.selection() !== null;
    localHelp.textContent = ready
      ? '選択中のローカルモデルで、この画面から生成します。結果は自動で反映されません。'
      : 'ローカルモデルが未接続または未選択です。接続設定で診断してモデルを選んでください。';
    localSettings.hidden = ready;
    generate.disabled = !ready || direct !== null || blocked(editor) !== null;
    cancel.disabled = direct === null;
    copyResult.hidden = !generated;
    proposal.hidden = !generated || target !== 'selection' || effectivePurpose() !== 'revision';
  };

  const changed = () => {
    invalidate();
    render();
  };

  const selectTask = (next: AiTask) => {
    // An instruction the author changed is never replaced without being asked.
    const untouched = !instruction.value.trim() || instruction.value === task.instruction;
    task = next;
    if (untouched) instruction.value = next.instruction;
    if (!next.selection) target = 'scene';
    const previous = scope.value as NarrativeScope;
    scope.replaceChildren();
    for (const value of next.scopes) option(scope, value, SCOPE_LABELS[value]);
    if (next.scopes.includes(previous)) scope.value = previous;
    changed();
    if (effectiveScope() === 'character') void refreshCharacters();
  };

  let readingCharacters = false;
  const refreshCharacters = async () => {
    if (readingCharacters) return;
    readingCharacters = true;
    const previous = character.value;
    character.replaceChildren();
    character.disabled = true;
    retryCharacters.hidden = true;
    charactersStatus.textContent = '人物の一覧を読み込んでいます…';
    try {
      const choices = await loadCharacters();
      if (context.signal.aborted) return;
      option(character, '', choices.length ? '人物を選択' : '選べる項目がありません');
      for (const item of choices) option(character, item.id, item.name);
      if (choices.some(item => item.id === previous)) character.value = previous;
      character.disabled = choices.length === 0;
      charactersStatus.textContent = choices.length ? '' : '登場人物がまだ登録されていません。';
      retryCharacters.hidden = choices.length > 0;
    } catch {
      if (context.signal.aborted) return;
      charactersStatus.textContent = '人物の一覧を読み込めませんでした。';
      retryCharacters.hidden = false;
    } finally {
      readingCharacters = false;
      if (!context.signal.aborted) render();
    }
  };

  const contextInput = (sceneId: string) => ({
    sceneId,
    scope: effectiveScope(),
    ...(effectiveScope() === 'character' ? { characterId: character.value } : {}),
    // Every action compares the passage with the saved manuscript.
    ...(target === 'selection' ? { selectedText } : {}),
  });
  /** The read of the current target that both the preview and the external request are bound to. */
  const previewInput = (sceneId: string) => {
    const current = effectivePurpose();
    return {
      ...contextInput(sceneId),
      budget: promptBudget(current).budget,
      ...(isWritingPurpose(current) ? { purpose: current } : {}),
    };
  };
  const promptInput = (sceneId: string) => ({
    ...contextInput(sceneId),
    purpose: effectivePurpose(),
    question: instruction.value.trim(),
    maxTokens: promptBudget(effectivePurpose()).maxTokens,
  });

  /** Runs one read of the current target; a response for an earlier target or input is discarded. */
  const request = async (
    trigger: HTMLButtonElement,
    output: HTMLOutputElement,
    action: string,
    input: (sceneId: string) => RecordValue,
    publish: (data: RecordValue) => void,
  ) => {
    const editor = readTarget();
    const reason = blocked(editor);
    if (reason || !editor) {
      output.textContent = reason ?? OPEN_SCENE_FIRST;
      return;
    }
    const started = generation;
    const current = () => {
      if (context.signal.aborted || started !== generation) return false;
      readTarget();
      return started === generation;
    };
    trigger.disabled = true;
    output.textContent = '処理しています…';
    try {
      const response = await context.invoke(action, input(editor.sceneId));
      if (!current()) return;
      if (!response.ok)
        throw new Error(
          response.error.code === 'assistant_selection_stale'
            ? '選択範囲が保存済みの本文にありません。原稿を保存してから取り込み直してください。'
            : response.error.message,
        );
      output.textContent = '完了しました。';
      publish(record(response.data));
    } catch (error) {
      if (current())
        output.textContent = `${error instanceof Error ? error.message : '処理できませんでした。'} 条件を確認して、もう一度お試しください。`;
    } finally {
      if (!context.signal.aborted) {
        trigger.disabled = false;
        render();
      }
    }
  };

  const disclosure = (label: string, body: string) => {
    const node = el('details');
    node.append(el('summary', label), el('pre', body, 'result'));
    return node;
  };
  const showContext = (data: RecordValue) => {
    const groups = new Map<string, unknown[]>();
    for (const part of list(data.parts)) {
      if (Array.isArray(part.value) && part.value.length === 0) continue;
      const kind = String(part.kind);
      groups.set(kind, [...(groups.get(kind) ?? []), part.value]);
    }
    viewResult.replaceChildren(
      el('p', `${SCOPE_LABELS[effectiveScope()]}の視点・${String(data.used)} / ${String(data.budget)}バイト`, 'help'),
      ...[...groups].map(([kind, values]) => disclosure(`${partLabel(kind)}（${values.length}件）`, JSON.stringify(values, null, 2))),
    );
    if (!groups.size) viewResult.append(el('p', 'この視点で渡せる情報はありません。', 'help'));
    const missing = [
      ...list(data.gaps).map(gap => gapLabel(String(gap.code))),
      ...list(data.omissions).map(item => `省略: ${partLabel(String(item.kind))}`),
      ...list(data.truncations).map(item => `一部のみ: ${partLabel(String(item.kind))}`),
      ...(effectiveScope() === 'author' ? [] : ['この視点では、作者だけの本文・メモ・未確定の知識を含めません']),
    ];
    if (missing.length) {
      const items = el('ul', undefined, 'list');
      items.append(...[...new Set(missing)].map(text => el('li', text, 'help')));
      viewResult.append(el('p', '欠けている情報と省略', 'help'), items);
    }
  };
  listen(view, 'click', () => void request(view, viewStatus, 'assistant.context.preview', previewInput, showContext));

  listen(compose, 'click', () => {
    externalText.textContent = '';
    if (target === 'selection' && !includeSelection.checked) {
      externalStatus.textContent = '選択範囲を指定するには、依頼文に本文を含める必要があります。';
      render();
      return;
    }
    // The external client reads the saved version, so the request is written only after that read accepts the target.
    void request(compose, externalStatus, 'assistant.context.preview', previewInput, () => {
      const editor = readEditor();
      if (!editor) return;
      externalStatus.textContent = '依頼文を作成しました。まだどこにも送信していません。';
      externalText.textContent = externalRequestText({
        taskLabel: task.label,
        projectId: context.projectId,
        sceneId: editor.sceneId,
        purpose: effectivePurpose(),
        scope: effectiveScope(),
        ...(effectiveScope() === 'character' ? { characterId: character.value } : {}),
        instruction: instruction.value.trim(),
        ...(target === 'selection' ? { selection: selectedText } : {}),
      });
    });
  });
  const copyText = async (text: string, output: HTMLOutputElement) => {
    try {
      await navigator.clipboard.writeText(text);
      output.textContent = 'コピーしました。';
    } catch {
      output.textContent = 'コピーできませんでした。表示された文章を選択してコピーしてください。';
    }
  };
  listen(copyRequest, 'click', () => void copyText(externalText.textContent ?? '', externalStatus));

  listen(build, 'click', () => {
    void request(build, promptStatus, 'assistant.context.prompt.preview', promptInput, data => {
      const body = JSON.parse(String(data.prompt)) as RecordValue;
      const kinds = [...new Set(list(body.context).map(part => partLabel(String(part.kind))))];
      promptIncludes.textContent = `コピーされる内容: 依頼内容${body.selection ? '、選択範囲の本文' : ''}${kinds.length ? `、${kinds.join('、')}` : ''}`;
      promptText.textContent = `${String(data.system)}\n\n${String(data.prompt)}`;
    });
  });
  listen(copyPrompt, 'click', () => void copyText(promptText.textContent ?? '', promptStatus));

  const runLocal = async () => {
    const editor = readTarget();
    const selection = connection.selection();
    if (!editor || direct || !selection || blocked(editor)) return;
    const input = promptInput(editor.sceneId);
    inferenceResult.textContent = '';
    generated = '';
    replacement.value = '';
    sendStatus.textContent = '';
    const controller = new AbortController();
    const attempt = { controller, streaming: false };
    direct = attempt;
    const started = generation;
    connection.setRequestActive(true);
    inferenceStatus.textContent = '共有プロンプトを作成しています…';
    render();
    const current = () => {
      if (controller.signal.aborted || direct !== attempt || context.signal.aborted) return false;
      readTarget();
      return started === generation;
    };
    try {
      const response = await context.invoke('assistant.context.prompt.preview', input);
      if (!current()) return;
      if (!response.ok) throw new Error(response.error.message);
      const data = record(response.data);
      if (typeof data.system !== 'string' || typeof data.prompt !== 'string')
        throw new Error('共有コンテキストからsystem/promptを取得できませんでした。');
      attempt.streaming = true;
      inferenceStatus.textContent = 'ローカルモデルで生成しています…';
      const text = await connection.client.infer(
        data.system,
        data.prompt,
        selection,
        controller.signal,
        characters => {
          if (current()) inferenceStatus.textContent = `${characters}文字を受信しました…`;
        },
        partial => {
          if (current()) inferenceResult.textContent = partial;
        },
      );
      if (current()) {
        inferenceResult.textContent = text;
        generated = text;
        replacement.value = text;
        inferenceStatus.textContent = '生成が完了しました。';
      }
    } catch (error) {
      if (current()) {
        inferenceResult.textContent = '';
        inferenceStatus.textContent = error instanceof Error ? error.message : 'ローカル推論を実行できませんでした。';
      }
    } finally {
      if (direct === attempt) direct = null;
      if (!context.signal.aborted) {
        connection.setRequestActive(direct !== null);
        render();
      }
    }
  };
  listen(generate, 'click', () => void runLocal());
  listen(cancel, 'click', () => {
    if (!direct) return;
    abortDirect('Cancelled by the user.');
    // A cut-off answer is not a result to copy or propose.
    inferenceResult.textContent = '';
    inferenceStatus.textContent = '生成をキャンセルしました。';
    render();
  });
  listen(copyResult, 'click', () => void copyText(generated, inferenceStatus));
  listen(send, 'click', () => {
    if (!replacement.value.trim()) {
      sendStatus.textContent = '提案する文章を入力してください。';
      return;
    }
    void request(
      send,
      sendStatus,
      'assistant.rewrite.propose',
      sceneId => ({ sceneId, selectedText, replacementText: replacement.value }),
      () => {
        sendStatus.textContent = 'レビューに提案を送りました。原稿は承認するまで変わりません。';
      },
    );
  });

  listen(openSettings, 'click', () => connection.open());
  listen(localSettings, 'click', () => connection.open());
  listen(recapture, 'click', () => {
    captureSelection();
    changed();
  });
  // Withdrawing either consent also discards a response still on its way.
  listen(useSaved, 'change', changed);
  listen(includeSelection, 'change', changed);
  listen(restore, 'click', () => {
    instruction.value = task.instruction;
    changed();
  });
  listen(instruction, 'input', changed);
  listen(purpose, 'change', changed);
  listen(character, 'change', changed);
  listen(scope, 'change', () => {
    changed();
    if (effectiveScope() === 'character') void refreshCharacters();
  });
  listen(retryCharacters, 'click', () => void refreshCharacters());
  connection.subscribe(render);
  cleanup.push(() => abortDirect('Assistant panel closed.'));

  retryCharacters.hidden = true;
  selectTask(task);

  return {
    elements: [targetSection, taskSection, contextSection, methodSection],
    reviseSelection(request: BrowserSelectionRevisionRequest) {
      const editor = readTarget();
      const revision = AI_TASKS.find(task => task.id === 'revise');
      if (!revision) return;
      selectTask(revision);
      target = 'selection';
      // A delayed UI handoff must never silently select another document or passage.
      selectedText =
        editor?.sceneId === request.sceneId &&
        editor.documentRevision === request.documentRevision &&
        editor.selectedText === request.selectedText
          ? request.selectedText.trim()
          : '';
      useSaved.checked = false;
      includeSelection.checked = false;
      changed();
    },
    refresh() {
      readTarget();
      render();
    },
  };
}
