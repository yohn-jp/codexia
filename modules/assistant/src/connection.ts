import { type BrowserModuleContext, mcpResourceUrl, protectedResourceMetadataUrl } from '@codexia/contracts';
import type { PanelForm } from '@codexia/contracts/panel-form';
import { DEFAULT_LOCAL_INFERENCE_PORT, LocalInferenceClient, type LocalModel } from './local-inference.js';
import { StationInferenceBridge } from './station-inference.js';

type Cleanup = Array<() => void>;

/** Connection settings live as long as the panel, so closing it still revokes the permission and drops the key. */
export interface InferenceConnection {
  element: HTMLDetailsElement;
  client: LocalInferenceClient;
  /** The chosen model and key, or null while no model can start a request. */
  selection(): { model: string; apiKey: string } | null;
  /** Locks the settings while the request panel is generating. */
  setRequestActive(active: boolean): void;
  subscribe(listener: () => void): void;
  open(): void;
}

function bind(node: HTMLElement, handler: () => void, cleanup: Cleanup): void {
  node.addEventListener('click', handler);
  cleanup.push(() => node.removeEventListener('click', handler));
}

export function mountConnection(context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): InferenceConnection {
  const { section, field, status } = form;
  const actionRow = form.actions;
  const element = form.el;
  const listeners: Array<() => void> = [];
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
  let directRequestActive = false;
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
    const requestActive = directRequestActive || bridgeInferenceActive;
    const settingsLocked = diagnosing || requestActive;
    port.disabled = settingsLocked;
    apiKey.disabled = settingsLocked;
    diagnose.disabled = settingsLocked;
    diagnose.setAttribute('aria-busy', String(diagnosing));
    model.disabled = settingsLocked || availableModels.length === 0;
    externalAllowed.disabled = !hasModel || diagnosing || directRequestActive || (bridgeInferenceActive && !externalAllowed.checked);
    for (const listener of listeners) listener();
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

  cleanup.push(() => {
    apiKey.value = '';
  });
  updateInferenceControls();
  const details = element('details');
  const summary = element('summary', '接続設定（外部AI・このPCのモデル）');
  details.append(summary, form.stack(remote, settings, externalSection));
  return {
    element: details,
    client,
    selection: () =>
      !diagnosing && !directRequestActive && !bridgeInferenceActive && availableModels.includes(model.value)
        ? { model: model.value, apiKey: apiKey.value }
        : null,
    setRequestActive(active) {
      directRequestActive = active;
      updateInferenceControls();
    },
    subscribe: listener => {
      listeners.push(listener);
    },
    open() {
      details.open = true;
      summary.focus();
    },
  };
}
