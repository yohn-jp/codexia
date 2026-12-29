import {
  ASSISTANT_QUESTION_MAX_LENGTH,
  type BrowserEditorDocument,
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  codePointLimitMessage,
  mcpResourceUrl,
  protectedResourceMetadataUrl,
  snapshotKey,
} from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import { DEFAULT_LOCAL_INFERENCE_PORT, LocalInferenceClient, type LocalModel } from './local-inference.js';
import { StationInferenceBridge } from './station-inference.js';

type Cleanup = Array<() => void>;
type RecordValue = Record<string, unknown>;
type Choice = { id: string; name: string };

const OPEN_SCENE_FIRST = '原稿で場面を開いてから実行してください。';

function bind(node: HTMLElement, handler: () => void, cleanup: Cleanup): void {
  node.addEventListener('click', handler);
  cleanup.push(() => node.removeEventListener('click', handler));
}

function currentSceneId(context: BrowserModuleContext): string {
  return context.readCurrentEditor?.()?.sceneId ?? '';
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
            propose.dataset.requires = 'propose';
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
  const { section, field, status } = form;
  const actionRow = form.actions;
  const element = form.el;
  const formLayout = form.stack();
  root.append(formLayout);
  const question = form.el('input');
  question.placeholder = '質問や用途';
  const characterChoice = form.el('select');
  const scope = element('select');
  for (const [value, label] of [
    ['author', '作者'],
    ['character', '登場人物'],
    ['reader', '読者'],
  ]) {
    const option = element('option', label);
    option.value = value;
    scope.append(option);
  }
  const purpose = element('select');
  for (const [value, label] of [
    ['setting-qa', '設定についての質問'],
    ['continuation-options', '続きの案'],
    ['first-read-reaction', '初読の反応'],
  ]) {
    const option = element('option', label);
    option.value = value;
    purpose.append(option);
  }
  const client = new LocalInferenceClient();
  const apiKey = element('input');
  apiKey.placeholder = '任意。この画面の中だけで保持';
  apiKey.type = 'password';
  // This is a transient local-service token, not an account password or submitted form.
  apiKey.autocomplete = 'off';
  apiKey.autocapitalize = 'off';
  apiKey.spellcheck = false;
  const port = element('input');
  port.type = 'number';
  port.autocomplete = 'off';
  port.min = '1';
  port.max = '65535';
  port.step = '1';
  port.value = String(DEFAULT_LOCAL_INFERENCE_PORT);
  port.inputMode = 'numeric';
  const localAddress = element('output', `接続先: http://127.0.0.1:${DEFAULT_LOCAL_INFERENCE_PORT}/v1`, 'endpoint');
  const diagnose = form.button('接続を診断してモデルを取得', 'primary');
  const diagnosisStatus = status();
  const model = element('select');
  model.disabled = true;
  const modelPlaceholder = element('option', '接続診断後に選択できます');
  modelPlaceholder.value = '';
  modelPlaceholder.disabled = true;
  model.append(modelPlaceholder);
  const endpoint = element('code', undefined, 'endpoint');
  const check = form.button('MCPの接続先を確認');
  const copy = form.button('URLをコピー');
  const notice = status();
  copy.hidden = true;
  const remote = section(
    '外部AIをこの作品につなぐ',
    form.help(
      '接続先を外部AIのリモートMCP設定に追加し、Codexiaでログインしてアクセス範囲に同意します。作品への割り当ては管理者が行います。',
    ),
    actionRow(check, copy),
    endpoint,
    notice,
  );
  bind(
    check,
    async () => {
      check.disabled = true;
      copy.hidden = true;
      endpoint.textContent = '';
      notice.textContent = '接続先を確認しています…';
      try {
        // An anonymous challenge confirms this is an MCP route, not a preview or login page.
        const url = new URL(mcpResourceUrl(window.location.href));
        const expected = protectedResourceMetadataUrl(url.href);
        const reply = await fetch(url, {
          credentials: 'omit',
          redirect: 'error',
          signal: context.signal,
          headers: { Accept: 'application/json, text/event-stream' },
        });
        await reply.body?.cancel();
        if (context.signal.aborted) return;
        const challenge = reply.headers.get('www-authenticate') ?? '';
        if (
          reply.status !== 401 ||
          !/^Bearer /iu.test(challenge) ||
          !challenge.split(/,?\s+/u).includes(`resource_metadata="${expected}"`)
        ) {
          throw new Error();
        }
        url.searchParams.set('projectId', context.projectId);
        endpoint.textContent = url.href;
        copy.hidden = false;
        notice.textContent = '接続先を確認しました。クライアントの登録・作品への割り当ては未確認です。';
      } catch {
        if (!context.signal.aborted)
          notice.textContent = 'この画面では公開MCPの接続先を確認できません。管理者に公開設定と接続先を確認してください。';
      } finally {
        check.disabled = false;
      }
    },
    cleanup,
  );
  bind(
    copy,
    async () => {
      try {
        await navigator.clipboard.writeText(endpoint.textContent ?? '');
        notice.textContent = '接続先をコピーしました。';
      } catch {
        notice.textContent = 'コピーできませんでした。表示されたURLを選択してコピーしてください。';
      }
    },
    cleanup,
  );
  const portField = field('ポート番号（127.0.0.1に固定）', port);
  const portWrap = element('span', undefined, 'compact');
  portWrap.append(port);
  portField.append(portWrap);
  const settings = section(
    'このPCのモデルを使う',
    form.help(
      'OpenAI 互換サーバーをこの端末で起動してください。ブラウザーから確認が出たら、このサイトのローカルネットワーク接続を許可してください。設定はパネルを閉じると消去されます。',
    ),
    portField,
    localAddress,
    field('任意のAPIキー（この画面を閉じると破棄）', apiKey),
    actionRow(diagnose),
    diagnosisStatus,
    field('モデル', model),
  );
  const externalAllowed = element('input');
  externalAllowed.type = 'checkbox';
  externalAllowed.checked = false;
  externalAllowed.disabled = true;
  const externalStatus = status();
  externalStatus.textContent = '外部MCPへの利用許可はオフです。';
  const externalSection = section(
    '外部MCPからの推論',
    form.consent('接続中だけ推論を許可する', externalAllowed),
    form.help(
      'この作品へのアクセス権がある外部クライアントが、選択したモデルを使い、回答を受け取れます。同じ作品では、別パネルのタブでも推論できます。許可をオフにするか、このパネルを閉じると停止します。',
    ),
    externalStatus,
  );
  let diagnosing = false;
  let availableModels: string[] = [];
  let directRequest: { controller: AbortController; streaming: boolean } | null = null;
  let bridgeInferenceActive = false;
  const bridge = new StationInferenceBridge({
    projectId: context.projectId,
    client,
    getInferenceOptions: () => ({ model: model.value, apiKey: apiKey.value }),
    onPolicyClose: resetSettings => {
      externalAllowed.checked = false;
      if (resetSettings) {
        apiKey.value = '';
        installModels([]);
        diagnosisStatus.textContent = '接続設定を消去しました。再度診断してください。';
      }
    },
    onStatus: value => {
      if (!context.signal.aborted) externalStatus.textContent = value;
    },
    onActivity: active => {
      bridgeInferenceActive = active;
      if (!context.signal.aborted) updateInferenceControls();
    },
    signal: context.signal,
  });
  cleanup.push(() => bridge.dispose());

  const updateInferenceControls = () => {
    const hasModel = availableModels.includes(model.value);
    const requestActive = directRequest !== null || bridgeInferenceActive;
    const settingsLocked = diagnosing || requestActive;
    port.disabled = settingsLocked;
    apiKey.disabled = settingsLocked;
    diagnose.disabled = settingsLocked;
    diagnose.setAttribute('aria-busy', String(diagnosing));
    model.disabled = settingsLocked || availableModels.length === 0;
    generate.disabled = !hasModel || settingsLocked || !promptInputReady();
    cancel.disabled = directRequest === null;
    externalAllowed.disabled = !hasModel || diagnosing || directRequest !== null || (bridgeInferenceActive && !externalAllowed.checked);
  };
  const installModels = (models: LocalModel[]) => {
    const previous = model.value;
    availableModels = models.map(({ id }) => id);
    model.replaceChildren(modelPlaceholder);
    for (const id of availableModels) {
      const option = element('option', id);
      option.value = id;
      model.append(option);
    }
    model.value = availableModels.includes(previous) ? previous : (availableModels[0] ?? '');
    updateInferenceControls();
  };
  const dismissExternalPermission = () => {
    if (!externalAllowed.checked) return;
    externalAllowed.checked = false;
    bridge.setEnabled(false);
  };
  let previousPortValue = port.value;
  const refreshEndpoint = () => {
    localAddress.textContent = `接続先: http://127.0.0.1:${port.value || '…'}/v1`;
    if (port.value !== previousPortValue) {
      previousPortValue = port.value;
      apiKey.value = '';
      installModels([]);
      dismissExternalPermission();
      diagnosisStatus.textContent = 'ポートを変更しました。APIキーを消去しました。再度診断してください。';
    }
  };
  port.addEventListener('input', refreshEndpoint);
  cleanup.push(() => port.removeEventListener('input', refreshEndpoint));
  const handleModelChange = () => {
    if (externalAllowed.checked) {
      dismissExternalPermission();
      externalStatus.textContent = 'モデルを変更したため、外部MCPへの利用許可を解除しました。';
    }
    updateInferenceControls();
  };
  model.addEventListener('change', handleModelChange);
  cleanup.push(() => model.removeEventListener('change', handleModelChange));
  const handleApiKeyInput = () => {
    dismissExternalPermission();
    installModels([]);
    diagnosisStatus.textContent = 'APIキーを変更しました。再度診断してください。';
  };
  apiKey.addEventListener('input', handleApiKeyInput);
  cleanup.push(() => apiKey.removeEventListener('input', handleApiKeyInput));
  const handleExternalPermission = () => {
    if (externalAllowed.checked && !availableModels.includes(model.value)) {
      externalAllowed.checked = false;
      externalStatus.textContent = '許可する前にローカル接続を診断し、モデルを選択してください。';
      return;
    }
    bridge.setEnabled(externalAllowed.checked);
  };
  externalAllowed.addEventListener('change', handleExternalPermission);
  cleanup.push(() => externalAllowed.removeEventListener('change', handleExternalPermission));

  const handleDiagnose = () => {
    if (diagnosing) return;
    diagnosing = true;
    updateInferenceControls();
    diagnosisStatus.textContent = 'ローカルモデルへ接続しています…';
    void (async () => {
      try {
        const entered = Number(port.value);
        client.setPort(entered);
        localAddress.textContent = `接続先: http://127.0.0.1:${client.getPort()}/v1`;
        installModels([]);
        dismissExternalPermission();
        const models = await client.listModels(apiKey.value, context.signal);
        if (context.signal.aborted) return;
        installModels(models);
        diagnosisStatus.textContent = models.length
          ? `モデルを${models.length}件取得しました。`
          : '接続できましたが、モデル一覧は空でした。';
      } catch (error) {
        if (!context.signal.aborted) {
          installModels([]);
          diagnosisStatus.textContent = error instanceof Error ? error.message : 'ローカルモデルへ接続できませんでした。';
        }
      } finally {
        diagnosing = false;
        if (!context.signal.aborted) updateInferenceControls();
      }
    })();
  };
  diagnose.addEventListener('click', handleDiagnose);
  cleanup.push(() => diagnose.removeEventListener('click', handleDiagnose));

  const view = form.button('コンテキストを表示');
  const prompt = form.button('プロンプトを表示');
  const outcome = status(),
    promptStatus = status();
  const result = element('div'),
    promptResult = element('div');
  const generate = form.button('ローカル生成', 'primary');
  const cancel = form.button('生成をキャンセル');
  cancel.disabled = true;
  const inferenceStatus = status();
  const inferenceResult = element('pre', undefined, 'result');
  inferenceResult.setAttribute('aria-live', 'polite');
  const inferenceSection = section(
    'ブラウザーから直接生成',
    form.help('ローカル生成には、原稿で開いている場面と質問が必要です。登場人物の視点では、登場人物も選んでください。'),
    actionRow(generate, cancel),
    inferenceStatus,
    inferenceResult,
  );
  const promptInputReady = () =>
    Boolean(currentSceneId(context) && question.value.trim() && (scope.value !== 'character' || characterChoice.value));
  updateInferenceControls();
  const request = (sceneId: string) => ({
    sceneId,
    scope: scope.value,
    ...(scope.value === 'character' ? { characterId: characterChoice.value } : {}),
  });
  const promptInput = (sceneId: string) => ({
    ...request(sceneId),
    purpose: purpose.value,
    question: question.value.trim(),
    maxTokens: 4096,
  });
  const questionExcess = () => {
    const excess = codePointLimitMessage(question.value.trim(), ASSISTANT_QUESTION_MAX_LENGTH);
    return excess && `質問は${excess}`;
  };
  const editorKey = (editor: BrowserEditorDocument | null | undefined) =>
    editor ? JSON.stringify([editor.sceneId, editor.documentRevision, editor.sceneRevision, snapshotKey(editor.snapshot)]) : null;
  let editorIdentity = editorKey(context.readCurrentEditor?.());
  let promptGeneration = 0;
  const abortDirectRequest = (reason: string) => {
    if (!directRequest) return;
    directRequest.controller.abort(new DOMException(reason, 'AbortError'));
    // Release the UI immediately while a detached preview is pending, but wait for the local stream to stop.
    if (!directRequest.streaming) directRequest = null;
  };
  const invalidatePromptWork = (message = '') => {
    promptGeneration++;
    abortDirectRequest('Prompt source changed.');
    for (const [output, content] of [
      [outcome, result],
      [promptStatus, promptResult],
      [inferenceStatus, inferenceResult],
    ] as const) {
      output.textContent = output.textContent ? message : '';
      content.replaceChildren();
    }
    updateInferenceControls();
  };
  const readTarget = () => {
    const editor = context.readCurrentEditor?.();
    const key = editorKey(editor);
    if (key !== editorIdentity) {
      editorIdentity = key;
      invalidatePromptWork('場面または保存済みの版が変わりました。必要ならもう一度実行してください。');
    }
    return editor;
  };
  const guardTarget = () => {
    const generation = promptGeneration;
    return () => {
      if (context.signal.aborted || generation !== promptGeneration) return false;
      readTarget();
      return generation === promptGeneration;
    };
  };
  const unsubscribeEditor = context.subscribeCurrentEditor?.(readTarget);
  if (unsubscribeEditor) cleanup.push(unsubscribeEditor);
  const preview =
    (
      action: 'assistant.context.preview' | 'assistant.context.prompt.preview',
      trigger: HTMLButtonElement,
      output: HTMLOutputElement,
      content: HTMLElement,
    ) =>
    () => {
      const editor = readTarget();
      if (!editor) {
        output.textContent = OPEN_SCENE_FIRST;
        return;
      }
      const excess = action === 'assistant.context.prompt.preview' ? questionExcess() : '';
      if (excess) {
        output.textContent = excess;
        return;
      }
      const input = action === 'assistant.context.preview' ? { ...request(editor.sceneId), budget: 12000 } : promptInput(editor.sceneId);
      void runAction(form, context, action, input, trigger, output, content, undefined, guardTarget());
    };
  bind(view, preview('assistant.context.preview', view, outcome, result), cleanup);
  bind(prompt, preview('assistant.context.prompt.preview', prompt, promptStatus, promptResult), cleanup);
  const handlePromptInput = () => invalidatePromptWork();
  for (const node of [question, characterChoice, scope, purpose]) {
    node.addEventListener('input', handlePromptInput);
    node.addEventListener('change', handlePromptInput);
    cleanup.push(
      () => node.removeEventListener('input', handlePromptInput),
      () => node.removeEventListener('change', handlePromptInput),
    );
  }
  const handleGenerate = async () => {
    const editor = readTarget();
    if (!editor || directRequest || !availableModels.includes(model.value) || !promptInputReady()) return;
    const excess = questionExcess();
    if (excess) {
      inferenceStatus.textContent = excess;
      return;
    }
    const stillCurrent = guardTarget();
    const input = promptInput(editor.sceneId);
    const controller = new AbortController();
    const attempt = { controller, streaming: false };
    directRequest = attempt;
    const selection = { model: model.value, apiKey: apiKey.value };
    inferenceStatus.textContent = '共有プロンプトを作成しています…';
    inferenceResult.textContent = '';
    updateInferenceControls();
    const canPublish = () => !controller.signal.aborted && directRequest === attempt && stillCurrent();
    try {
      const response = await context.invoke('assistant.context.prompt.preview', input);
      if (!canPublish()) return;
      if (!response.ok) throw new Error(response.error.message);
      const data = response.data !== null && typeof response.data === 'object' ? (response.data as RecordValue) : {};
      if (typeof data.system !== 'string' || typeof data.prompt !== 'string') {
        throw new Error('共有コンテキストからsystem/promptを取得できませんでした。');
      }
      attempt.streaming = true;
      inferenceStatus.textContent = 'ローカルモデルで生成しています…';
      const text = await client.infer(
        data.system,
        data.prompt,
        selection,
        controller.signal,
        characters => {
          if (canPublish()) inferenceStatus.textContent = `${characters}文字を受信しました…`;
        },
        currentText => {
          if (canPublish()) inferenceResult.textContent = currentText;
        },
      );
      if (canPublish()) {
        inferenceResult.textContent = text;
        inferenceStatus.textContent = '生成が完了しました。';
      }
    } catch (error) {
      if (canPublish()) {
        inferenceStatus.textContent = error instanceof Error ? error.message : 'ローカル推論を実行できませんでした。';
      }
    } finally {
      if (directRequest === attempt) directRequest = null;
      if (!context.signal.aborted) updateInferenceControls();
    }
  };
  bind(generate, () => void handleGenerate(), cleanup);
  const cancelInference = () => {
    if (!directRequest) return;
    abortDirectRequest('Cancelled by the user.');
    updateInferenceControls();
    inferenceStatus.textContent = '生成をキャンセルしました。';
  };
  cancel.addEventListener('click', cancelInference);
  cleanup.push(() => cancel.removeEventListener('click', cancelInference));
  cleanup.push(() => {
    abortDirectRequest('Assistant panel closed.');
    apiKey.value = '';
  });
  const scopeField = field('範囲', scope);
  const charactersStatus = status();
  const characterFields = form.stack(field('登場人物（登場人物の視点のみ）', characterChoice), charactersStatus);
  const retryCharacters = form.button('人物の一覧を再読み込み');
  const retryRow = actionRow(retryCharacters);
  let readingCharacters = false;
  const refreshCharacters = async () => {
    if (readingCharacters) return;
    readingCharacters = true;
    const previous = characterChoice.value;
    characterChoice.replaceChildren();
    characterChoice.disabled = true;
    retryRow.remove();
    charactersStatus.textContent = '人物の一覧を読み込んでいます…';
    updateInferenceControls();
    try {
      const choices = await loadChoices(context, 'character');
      if (context.signal.aborted) return;
      fillChoices(form, characterChoice, '人物を選択', choices);
      if (choices.some(choice => choice.id === previous)) characterChoice.value = previous;
      characterChoice.disabled = choices.length === 0;
      charactersStatus.textContent = choices.length ? '' : '登場人物がまだ登録されていません。';
      if (!choices.length) characterFields.append(retryRow);
    } catch {
      if (context.signal.aborted) return;
      charactersStatus.textContent = '人物の一覧を読み込めませんでした。';
      characterFields.append(retryRow);
    } finally {
      readingCharacters = false;
      if (!context.signal.aborted) updateInferenceControls();
    }
  };
  const changeScope = () => {
    if (scope.value === 'character') {
      scopeField.after(characterFields);
      void refreshCharacters();
    } else characterFields.remove();
  };
  scope.addEventListener('change', changeScope);
  cleanup.push(() => scope.removeEventListener('change', changeScope));
  bind(retryCharacters, () => void refreshCharacters(), cleanup);
  const promptSection = section(
    'プロンプトと参照範囲',
    form.help('原稿で開いている場面を対象にします。'),
    scopeField,
    field('用途', purpose),
    field('質問', question),
    actionRow(view, prompt),
    outcome,
    result,
    promptStatus,
    promptResult,
  );
  formLayout.append(remote, settings, externalSection, promptSection, inferenceSection);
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
