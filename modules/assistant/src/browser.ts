import {
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  type BrowserPanelFormPart,
  protectedResourceMetadataUrl,
} from '@codexia/contracts';
import { DEFAULT_LOCAL_INFERENCE_PORT, LocalInferenceClient, type LocalModel } from './local-inference.js';
import { StationInferenceBridge } from './station-inference.js';

type Cleanup = Array<() => void>;
type RecordValue = Record<string, unknown>;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text: string): HTMLButtonElement {
  const node = element('button', text);
  node.type = 'button';
  return node;
}

function input(placeholder: string): HTMLInputElement {
  const node = element('input');
  node.placeholder = placeholder;
  return node;
}

function field(label: string, control: HTMLElement): HTMLLabelElement {
  const node = element('label');
  node.style.display = 'grid';
  node.style.gap = '0.35rem';
  node.append(element('span', label), control);
  return node;
}

function section(title: string): HTMLElement {
  const node = element('section');
  node.style.display = 'grid';
  node.style.gap = '0.5rem';
  node.style.marginBlock = '0.75rem';
  node.append(element('h4', title));
  return node;
}

function bind(node: HTMLElement, handler: () => void, cleanup: Cleanup): void {
  node.addEventListener('click', handler);
  cleanup.push(() => node.removeEventListener('click', handler));
}

function status(): HTMLOutputElement {
  const node = element('output');
  node.setAttribute('aria-live', 'polite');
  node.style.display = 'block';
  return node;
}

async function runAction(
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
    result.append(element('pre', JSON.stringify(data, null, 2)));
    outcome.textContent = '完了しました。';
    onSuccess?.(data);
  } catch (error) {
    if (!context.signal.aborted) outcome.textContent = error instanceof Error ? error.message : '処理できませんでした。';
  } finally {
    if (!context.signal.aborted) trigger.disabled = false;
  }
}

function mountRewrite(root: HTMLElement, context: BrowserModuleContext, cleanup: Cleanup): void {
  root.append(element('p', 'ローカルのヒューリスティックで文章候補を作ります。外部の生成AIへ原稿を送信しません。'));
  const scene = input('scene ID');
  const selected = element('textarea');
  selected.rows = 3;
  selected.placeholder = '対象文（任意。未指定なら文番号0）';
  const run = button('ローカル候補を表示');
  const message = status();
  const result = element('div');
  const proposals = section('変更案として提案');
  proposals.hidden = true;
  let generation = 0;
  const invalidate = () => {
    generation++;
    proposals.hidden = true;
    proposals.replaceChildren();
    result.replaceChildren();
    message.textContent = '';
  };
  scene.addEventListener('input', invalidate);
  selected.addEventListener('input', invalidate);
  cleanup.push(
    () => scene.removeEventListener('input', invalidate),
    () => selected.removeEventListener('input', invalidate),
  );
  bind(
    run,
    () => {
      const request = ++generation;
      const sceneId = scene.value.trim();
      const selection = selected.value;
      proposals.hidden = true;
      proposals.replaceChildren();
      void runAction(
        context,
        'assistant.rewrite',
        {
          sceneId,
          ...(selection ? { selectedText: selection } : {}),
        },
        run,
        message,
        result,
        value => {
          proposals.replaceChildren(element('h4', '候補から選ぶ'));
          proposals.hidden = false;
          const suggestions = Array.isArray(value.suggestions) ? value.suggestions : [];
          for (const candidate of suggestions) {
            if (!candidate || typeof candidate !== 'object') continue;
            const rewrite = (candidate as RecordValue).text;
            if (typeof rewrite !== 'string' || !rewrite) continue;
            const propose = button('この候補をレビューへ送る');
            const proposeStatus = status();
            const proposeResult = element('div');
            bind(
              propose,
              () => {
                void runAction(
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
            proposals.append(element('p', rewrite), propose, proposeStatus, proposeResult);
          }
        },
        () => generation === request && scene.value.trim() === sceneId && selected.value === selection,
      );
    },
    cleanup,
  );
  root.append(field('シーンID', scene), field('対象文', selected), run, message, result, proposals);
}

function mountAspect(root: HTMLElement, context: BrowserModuleContext, cleanup: Cleanup): void {
  root.append(element('p', '決定的なローカル解析で章のテンポ、視点移動、説明の重なりを確認します。'));
  const chapter = input('chapter ID');
  const labels = [
    ['tempo', 'テンポ'],
    ['pov-shift', '視点移動'],
    ['over-explain', '説明過多'],
  ] as const;
  const checkboxes = labels.map(([value, label]) => {
    const node = element('input');
    node.type = 'checkbox';
    node.value = value;
    node.checked = true;
    return { node, label: field(label, node) };
  });
  const selected = () => checkboxes.filter(({ node }) => node.checked).map(({ node }) => node.value);
  const analyze = button('章をレビュー');
  const preview = button('プロンプトを表示');
  const outcome = status(),
    previewStatus = status();
  const result = element('div'),
    prompt = element('div');
  bind(
    analyze,
    () =>
      void runAction(
        context,
        'assistant.aspect.review',
        {
          chapterId: chapter.value.trim(),
          aspects: selected(),
        },
        analyze,
        outcome,
        result,
      ),
    cleanup,
  );
  bind(
    preview,
    () =>
      void runAction(
        context,
        'assistant.aspect.review.preview',
        {
          chapterId: chapter.value.trim(),
          aspects: selected(),
        },
        preview,
        previewStatus,
        prompt,
      ),
    cleanup,
  );
  const options = section('観点');
  for (const item of checkboxes) options.append(item.label);
  root.append(field('章ID', chapter), options, analyze, outcome, result, preview, previewStatus, prompt);
}

function mountContext(root: HTMLElement, context: BrowserModuleContext, cleanup: Cleanup): void {
  const paint = <T extends HTMLElement>(node: T, part: BrowserPanelFormPart): T => {
    const className = context.formClass?.(part);
    if (className) node.className = className;
    return node;
  };
  const section = (title: string) => {
    const panel = paint(element('section'), 'section');
    panel.append(paint(element('h4', title), 'heading'));
    return panel;
  };
  const field = (label: string, control: HTMLElement) => {
    const node = paint(element('label'), 'field');
    paint(control, control instanceof HTMLSelectElement ? 'select' : 'text');
    const wrapper = control === port ? paint(element('span'), 'compact') : undefined;
    wrapper?.append(control);
    node.append(element('span', label), wrapper ?? control);
    return node;
  };
  const actionRow = (...actions: HTMLButtonElement[]) => {
    const row = paint(element('div'), 'actions');
    row.append(...actions);
    return row;
  };
  const status = () => {
    const node = paint(element('output'), 'status');
    node.setAttribute('aria-live', 'polite');
    return node;
  };
  const formLayout = paint(element('div'), 'stack');
  root.append(formLayout);
  const scene = input('scene ID'),
    question = input('質問・用途'),
    character = input('character ID');
  scene.value = context.readCurrentEditor?.()?.sceneId ?? '';
  question.maxLength = 4000;
  const scope = element('select');
  for (const value of ['author', 'character', 'reader']) {
    const option = element('option', value);
    option.value = value;
    scope.append(option);
  }
  const purpose = element('select');
  for (const value of ['setting-qa', 'continuation-options', 'first-read-reaction']) {
    const option = element('option', value);
    option.value = value;
    purpose.append(option);
  }
  const client = new LocalInferenceClient();
  const apiKey = input('任意。メモリ内のみ');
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
  const localAddress = paint(element('output', `接続先: http://127.0.0.1:${DEFAULT_LOCAL_INFERENCE_PORT}/v1`), 'endpoint');
  const diagnose = paint(button('接続を診断'), 'primary');
  diagnose.setAttribute('aria-label', '接続を診断してモデルを取得');
  const diagnosisStatus = status();
  const model = element('select');
  model.disabled = true;
  const modelPlaceholder = element('option', '接続診断後に選択できます');
  modelPlaceholder.value = '';
  modelPlaceholder.disabled = true;
  model.append(modelPlaceholder);
  const remote = section('外部AIをこの作品につなぐ');
  const endpoint = paint(element('code'), 'endpoint');
  const check = paint(button('MCPの接続先を確認'), 'secondary');
  const copy = paint(button('URLをコピー'), 'secondary');
  const notice = status();
  copy.hidden = true;
  remote.append(
    paint(
      element(
        'p',
        '接続先を外部AIのリモートMCP設定に追加し、Codexiaでログインしてアクセス範囲に同意します。作品への割り当ては管理者が行います。',
      ),
      'help',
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
        const url = new URL('/mcp', window.location.href);
        const expected = protectedResourceMetadataUrl(new URL('/api', url).href);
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
  const settings = section('このPCのモデルを使う');
  settings.append(
    element(
      'p',
      'OpenAI 互換サーバーをこの端末で起動してください。ブラウザーから確認が出たら、このサイトのローカルネットワーク接続を許可してください。設定はパネルを閉じると消去されます。',
    ),
    field('ポート番号（127.0.0.1に固定）', port),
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
  const externalSection = section('外部MCPからの推論（WebSocket）');
  const consentLabel = paint(element('label'), 'consent');
  consentLabel.append(paint(externalAllowed, 'check'), element('span', '接続中だけ推論を許可する'));
  externalSection.append(
    consentLabel,
    element(
      'p',
      'この作品へのアクセス権がある外部クライアントが、選択したモデルを使い、回答を受け取れます。同じ作品では、別パネルのタブでも推論できます。許可をオフにするか、このパネルを閉じると停止します。',
    ),
    externalStatus,
  );
  let diagnosing = false;
  let availableModels: string[] = [];
  let directController: AbortController | null = null;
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

  let directGeneration = 0;
  const updateInferenceControls = () => {
    const hasModel = availableModels.includes(model.value);
    const requestActive = directController !== null || bridgeInferenceActive;
    const settingsLocked = diagnosing || requestActive;
    port.disabled = settingsLocked;
    apiKey.disabled = settingsLocked;
    diagnose.disabled = settingsLocked;
    diagnose.setAttribute('aria-busy', String(diagnosing));
    model.disabled = settingsLocked || availableModels.length === 0;
    generate.disabled = !hasModel || settingsLocked || !promptInputReady();
    cancel.disabled = directController === null;
    externalAllowed.disabled = !hasModel || diagnosing || directController !== null || (bridgeInferenceActive && !externalAllowed.checked);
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
        if (!scene.value.trim()) scene.value = context.readCurrentEditor?.()?.sceneId ?? '';
        installModels(models);
        diagnosisStatus.textContent = models.length
          ? `${models.length}件のモデルを確認しました。モデルを選択してください。`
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

  const view = paint(button('コンテキストを表示'), 'secondary');
  const prompt = paint(button('プロンプトを表示'), 'secondary');
  const outcome = status(),
    promptStatus = status();
  const result = paint(element('div'), 'result'),
    promptResult = paint(element('div'), 'result');
  const generate = button('ローカル生成');
  const cancel = button('生成をキャンセル');
  cancel.disabled = true;
  const inferenceStatus = status();
  const promptRequirement = element(
    'p',
    'ローカル生成には保存済みシーンのIDと質問が必要です。キャラクター視点ではキャラクターIDも入力してください。',
  );
  const inferenceResult = element('pre');
  inferenceResult.style.whiteSpace = 'pre-wrap';
  inferenceResult.setAttribute('aria-live', 'polite');
  const inferenceSection = section('ブラウザーから直接生成');
  inferenceSection.append(promptRequirement, generate, cancel, inferenceStatus, inferenceResult);
  const promptInputReady = () =>
    Boolean(scene.value.trim() && question.value.trim() && (scope.value !== 'character' || character.value.trim()));
  updateInferenceControls();
  const request = () => ({
    sceneId: scene.value.trim(),
    scope: scope.value,
    ...(scope.value === 'character' ? { characterId: character.value.trim() } : {}),
  });
  const promptInput = () => ({ ...request(), purpose: purpose.value, question: question.value.trim(), maxTokens: 4096 });
  bind(
    view,
    () =>
      void runAction(
        context,
        'assistant.context.preview',
        {
          ...request(),
          budget: 12000,
        },
        view,
        outcome,
        result,
      ),
    cleanup,
  );
  const invalidateDirectRequest = () => {
    directGeneration++;
    if (directController) {
      directController.abort(new DOMException('Prompt inputs changed.', 'AbortError'));
      directController = null;
    }
    inferenceResult.textContent = '';
    inferenceStatus.textContent = '';
    updateInferenceControls();
  };
  for (const node of [scene, question, character, scope, purpose]) {
    node.addEventListener('input', invalidateDirectRequest);
    node.addEventListener('change', invalidateDirectRequest);
    cleanup.push(
      () => node.removeEventListener('input', invalidateDirectRequest),
      () => node.removeEventListener('change', invalidateDirectRequest),
    );
  }
  const handleGenerate = async () => {
    if (directController || !availableModels.includes(model.value) || !promptInputReady()) return;
    const generation = ++directGeneration;
    const controller = new AbortController();
    directController = controller;
    const selection = { model: model.value, apiKey: apiKey.value };
    inferenceStatus.textContent = '共有プロンプトを作成しています…';
    inferenceResult.textContent = '';
    updateInferenceControls();
    try {
      const response = await context.invoke('assistant.context.prompt.preview', promptInput());
      if (context.signal.aborted || controller.signal.aborted || generation !== directGeneration) return;
      if (!response.ok) throw new Error(response.error.message);
      const data = response.data !== null && typeof response.data === 'object' ? (response.data as RecordValue) : {};
      if (typeof data.system !== 'string' || typeof data.prompt !== 'string') {
        throw new Error('共有コンテキストからsystem/promptを取得できませんでした。');
      }
      inferenceStatus.textContent = 'ローカルモデルで生成しています…';
      const text = await client.infer(
        data.system,
        data.prompt,
        selection,
        controller.signal,
        characters => {
          if (!context.signal.aborted && generation === directGeneration) {
            inferenceStatus.textContent = `${characters}文字を受信しました…`;
          }
        },
        currentText => {
          if (!context.signal.aborted && generation === directGeneration) inferenceResult.textContent = currentText;
        },
      );
      if (!context.signal.aborted && !controller.signal.aborted && generation === directGeneration) {
        inferenceResult.textContent = text;
        inferenceStatus.textContent = '生成が完了しました。';
      }
    } catch (error) {
      if (!context.signal.aborted && generation === directGeneration) {
        inferenceStatus.textContent = controller.signal.aborted
          ? '生成をキャンセルしました。'
          : error instanceof Error
            ? error.message
            : 'ローカル推論を実行できませんでした。';
      }
    } finally {
      if (directController === controller) directController = null;
      if (!context.signal.aborted) updateInferenceControls();
    }
  };
  bind(generate, () => void handleGenerate(), cleanup);
  const cancelInference = () => {
    if (!directController) return;
    directController.abort(new DOMException('Cancelled by the user.', 'AbortError'));
    inferenceStatus.textContent = '生成をキャンセルしました。';
  };
  cancel.addEventListener('click', cancelInference);
  cleanup.push(() => cancel.removeEventListener('click', cancelInference));
  cleanup.push(() => {
    directController?.abort(new DOMException('Assistant panel closed.', 'AbortError'));
    apiKey.value = '';
  });
  bind(
    prompt,
    () => void runAction(context, 'assistant.context.prompt.preview', promptInput(), prompt, promptStatus, promptResult),
    cleanup,
  );
  const promptSection = section('プロンプトと参照範囲');
  promptSection.append(
    field('シーンID', scene),
    field('範囲', scope),
    field('キャラクターID（characterのみ）', character),
    field('用途', purpose),
    field('質問', question),
    actionRow(view, prompt),
    outcome,
    result,
    promptStatus,
    promptResult,
  );
  const generationActions = actionRow(paint(generate, 'primary'), paint(cancel, 'secondary'));
  inferenceSection.insertBefore(generationActions, inferenceStatus);
  paint(inferenceResult, 'result');
  for (const note of [...settings.children, ...externalSection.children, ...inferenceSection.children]) {
    if (note instanceof HTMLParagraphElement) paint(note, 'help');
  }
  formLayout.append(remote, settings, externalSection, promptSection, inferenceSection);
}

const contributions: Record<
  string,
  { title: string; mount: (root: HTMLElement, context: BrowserModuleContext, cleanup: Cleanup) => void }
> = {
  'assistant.rewrite': { title: 'ローカル言い換え', mount: mountRewrite },
  'assistant.aspect-review': { title: '章のローカルレビュー', mount: mountAspect },
  'assistant.context': { title: 'AI連携', mount: mountContext },
};

export const browserModule: BrowserModuleDefinition = {
  async mount(id, root, context) {
    const contribution = contributions[id];
    if (!contribution) throw new Error(`Unknown assistant contribution: ${id}`);
    const cleanup: Cleanup = [];
    // The workspace contribution card already supplies the AI panel heading.
    if (id === 'assistant.context') root.replaceChildren();
    else root.replaceChildren(element('h3', contribution.title));
    contribution.mount(root, context, cleanup);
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
