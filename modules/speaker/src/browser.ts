import type { BrowserModuleContext, BrowserModuleDefinition } from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';

type Data = Record<string, unknown>;
type Attribution = {
  sentenceIndex: number;
  text: string;
  speakerEntityId: string | null;
  speakerGroupId: string | null;
  reason: string;
  confidence: 'high' | 'low' | 'none';
};
type ReviewContext = { speakerName?: string | null; otherResolvableCount?: number };
type Choice = { id: string; name: string };
type Cleanups = Array<() => void>;

function ensureData(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('話者機能から不正な結果が返されました。');
  return value as Data;
}

async function invoke<T = Data>(context: BrowserModuleContext, actionId: string, input: unknown): Promise<T> {
  const result = await context.invoke(actionId, input);
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  if (!result.data || typeof result.data !== 'object') throw new Error('話者機能から不正な結果が返されました。');
  return result.data as T;
}

function appendWarning(status: HTMLOutputElement, error: unknown): void {
  status.textContent = error instanceof Error ? error.message : String(error);
}

function select(form: PanelForm, ...options: Array<[string, string]>): HTMLSelectElement {
  const node = form.el('select');
  for (const [label, value] of options) node.append(new Option(label, value));
  return node;
}

function reasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    'attribution-verb': '話者動詞',
    'attribution-verb-subject': '主語付き話者動詞',
    'strong-hint': '強い候補ヒント',
    'pov-reply': '視点人物への返答',
    mob: 'モブ確定',
    'preceding-narration': '直前の地の文',
    'vocative-other': '呼びかけ相手以外',
    'addressed-by-next': '次の台詞の呼びかけ',
    'alternating-turn': '交互会話',
    rerank: '採用モデル',
    'manual-override': '手動確定',
    none: '未確定',
  };
  return labels[reason] ?? reason;
}

function confidenceLabel(confidence: unknown): string {
  return confidence === 'high' ? '高' : confidence === 'low' ? '低' : '未確定';
}

function toChoices(rows: unknown[]): Choice[] {
  return rows.map(row => {
    const item = ensureData(row);
    return { id: String(item.id), name: String(item.name ?? '名前未設定') };
  });
}

async function loadScenes(context: BrowserModuleContext): Promise<Choice[]> {
  const data = await invoke(context, 'speaker.scenes.list', {});
  if (!Array.isArray(data.scenes)) throw new Error('シーン一覧を読み込めませんでした。');
  return toChoices(data.scenes);
}

async function loadCharacters(context: BrowserModuleContext): Promise<Choice[]> {
  const result = await readAllStoryEntities(input => context.invoke('story.entities.list', input), { type: 'character' });
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return toChoices(result.data);
}

function attributionRow(
  form: PanelForm,
  attribution: Attribution,
  candidates: Choice[],
  sceneId: string,
  context: BrowserModuleContext,
  status: HTMLOutputElement,
  review: ReviewContext = {},
): HTMLElement {
  const row = form.el('article', undefined, 'item');
  const speakerName =
    review.speakerName ??
    (attribution.speakerEntityId
      ? (candidates.find(candidate => candidate.id === attribution.speakerEntityId)?.name ?? '名前未設定のキャラクター')
      : attribution.speakerGroupId
        ? '未解決クラスタ'
        : '不明');
  const line = form.el(
    'div',
    `${speakerName} · ${attribution.sentenceIndex}文目 · 信頼度 ${confidenceLabel(attribution.confidence)} · ${reasonLabel(attribution.reason)} · ${attribution.text}`,
  );
  const picker = select(form, ['不明 / モブ', ''], ...candidates.map((candidate): [string, string] => [candidate.name, candidate.id]));
  if (attribution.speakerEntityId) picker.value = attribution.speakerEntityId;
  const confirm = form.button('この話者をレビュー案として確定', 'primary');
  const onConfirm = async () => {
    confirm.disabled = true;
    try {
      const result = await invoke(context, 'speaker.override', {
        sceneId,
        sentenceIndex: attribution.sentenceIndex,
        dialogueText: attribution.text,
        speakerEntityId: picker.value || null,
      });
      status.textContent = result.changeSet
        ? '確定案をレビューキューに作成しました。承認後に正本へ反映されます。'
        : '確定案を作成できませんでした。';
    } catch (error) {
      appendWarning(status, error);
    } finally {
      confirm.disabled = false;
    }
  };
  confirm.addEventListener('click', onConfirm);
  row.append(line);
  if (review.otherResolvableCount !== undefined)
    row.append(
      form.help(review.otherResolvableCount > 0 ? `この確定で他 ${review.otherResolvableCount} 行が解決` : '単独行（クラスタ波及なし）'),
    );
  const proposal = form.stack(form.field('話者', picker), form.actions(confirm));
  proposal.dataset.action = 'speaker.override';
  row.append(proposal);
  (row as HTMLElement & { dispose?: () => void }).dispose = () => confirm.removeEventListener('click', onConfirm);
  return row;
}

function collectDisposers(rows: HTMLElement[], cleanups: Cleanups): void {
  cleanups.push(() => {
    for (const row of rows) (row as HTMLElement & { dispose?: () => void }).dispose?.();
  });
}

function mountAttribution(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanups: Cleanups): void {
  const status = form.status();
  const results = form.section(null);
  const scenes = select(form, ['シーンを選択', '']);
  const run = form.button('話者を推定', 'primary');
  const voice = form.button('口調・文体を診断');
  const count = form.el('input');
  count.type = 'number';
  count.min = '1';
  count.max = '1000';
  const updateCount = form.button('話者数のレビュー案を作成');
  const needScene = () => {
    if (scenes.value) return false;
    status.textContent = '先にシーンを選択してください。';
    return true;
  };
  const onRun = async () => {
    if (needScene()) return;
    // The rows confirm against the scene that was analysed, so the selection is pinned before the request.
    const sceneId = scenes.value;
    const selectionChanged = () => {
      if (scenes.value === sceneId) return false;
      status.textContent = 'シーンの選択が変わりました。もう一度推定してください。';
      return true;
    };
    run.disabled = true;
    status.textContent = '話者を推定しています…';
    results.replaceChildren();
    try {
      const data = await invoke(context, 'speaker.attribute', { sceneId });
      if (selectionChanged()) return;
      const attrs = Array.isArray(data.attributions) ? (data.attributions as Attribution[]) : [];
      const candidates = Array.isArray(data.candidates) ? toChoices(data.candidates) : [];
      const list = form.el('div', undefined, 'list');
      const rows = attrs.map(attribution => attributionRow(form, attribution, candidates, sceneId, context, status));
      list.append(...rows);
      collectDisposers(rows, cleanups);
      const details = form.el('details');
      details.append(
        form.el('summary', '解析の詳細'),
        form.help(`話者モデル: ${String(data.model)}@${String(data.modelVersion)}`),
        form.help(`共有トークナイザー: ${String(data.tokenizerModel)}@${String(data.tokenizerModelVersion)}`),
      );
      results.append(
        form.el('h4', '話者の推定結果', 'heading'),
        form.help(
          `${attrs.filter(row => row.speakerGroupId !== null).length}/${attrs.length} 件を話者ごとにまとめました。推定した話者数は ${String(data.estimatedN)} 人${data.fromManual ? '（手動指定あり）' : ''}です。`,
        ),
        attrs.length === 0 ? form.help('このシーンには台詞がありません。') : list,
        details,
      );
      const estimated = Number(data.estimatedN);
      if (Number.isSafeInteger(estimated) && estimated > 0) count.value = String(estimated);
      status.textContent = `${attrs.length} 件の台詞を推定しました。`;
    } catch (error) {
      if (!selectionChanged()) appendWarning(status, error);
    } finally {
      run.disabled = false;
    }
  };
  const onVoice = async () => {
    if (needScene()) return;
    voice.disabled = true;
    results.replaceChildren();
    status.textContent = '作品全体の高信頼な台詞から文体を調べています…';
    try {
      const data = await invoke(context, 'speaker.voice.check', { sceneId: scenes.value });
      const issues = Array.isArray(data.issues) ? data.issues.map(ensureData) : [];
      const list = form.el('ol', undefined, 'list');
      for (const issue of issues) {
        const item = form.el('li', undefined, 'item');
        item.textContent = `${String(issue.sentenceIndex)}文目 · ${String(issue.issueLabel)} · ${String(issue.source)} · ${String(issue.text)}${typeof issue.found === 'string' && issue.found ? `（検出: ${issue.found}）` : ''}`;
        list.append(item);
      }
      results.append(
        form.el('h4', '口調・文体の警告', 'heading'),
        issues.length === 0 ? form.help('口調・文体の警告はありません。') : list,
      );
      status.textContent = `${issues.length} 件の口調・文体警告`;
    } catch (error) {
      appendWarning(status, error);
    } finally {
      voice.disabled = false;
    }
  };
  const onCount = async () => {
    if (needScene()) return;
    const value = Number(count.value);
    if (!Number.isSafeInteger(value) || value < 1) {
      status.textContent = '正の整数を入力してください。';
      return;
    }
    updateCount.disabled = true;
    try {
      const result = await invoke(context, 'speaker.count.update', { sceneId: scenes.value, speakerCount: value });
      status.textContent = result.proposed ? '話者数の変更案をレビューキューに作成しました。' : '話者数の変更案を作成できませんでした。';
    } catch (error) {
      appendWarning(status, error);
    } finally {
      updateCount.disabled = false;
    }
  };
  for (const [node, handler] of [
    [run, onRun],
    [voice, onVoice],
    [updateCount, onCount],
  ] as const) {
    node.addEventListener('click', handler);
    cleanups.push(() => node.removeEventListener('click', handler));
  }
  const proposal = form.section(null, form.field('話者数', count), form.actions(updateCount));
  proposal.dataset.action = 'speaker.count.update';
  root.append(form.stack(form.section(null, form.field('シーン', scenes), form.actions(run, voice)), proposal, status, results));
  void loadScenes(context)
    .then(items => {
      for (const scene of items) scenes.append(new Option(scene.name, scene.id));
    })
    .catch(error => appendWarning(status, error));
}

function mountReviewQueue(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanups: Cleanups): void {
  const status = form.status();
  const results = form.section('未確定・低信頼の話者帰属');
  const reload = form.button('確認キューを更新');
  let disposers: HTMLElement[] = [];
  const onReload = async () => {
    reload.disabled = true;
    status.textContent = '全シーンを走査しています…';
    results.replaceChildren(form.el('h4', '未確定・低信頼の話者帰属', 'heading'));
    try {
      const data = await invoke(context, 'speaker.review.queue', {});
      const rows = Array.isArray(data.rows) ? data.rows.map(ensureData) : [];
      const list = form.el('div', undefined, 'list');
      disposers = [];
      for (const row of rows) {
        const candidates = Array.isArray(row.candidates) ? toChoices(row.candidates) : [];
        const rendered = attributionRow(
          form,
          ensureData(row.attribution) as unknown as Attribution,
          candidates,
          String(row.sceneId),
          context,
          status,
          {
            speakerName: typeof row.speakerName === 'string' ? row.speakerName : null,
            otherResolvableCount: Number(row.otherResolvableCount ?? 0),
          },
        );
        rendered.prepend(form.el('strong', String(row.sceneName)));
        disposers.push(rendered);
        list.append(rendered);
      }
      results.append(rows.length === 0 ? form.help('確認が必要な話者帰属はありません。') : list);
      status.textContent =
        rows.length === 0
          ? '未確定・低信頼の話者帰属はありません。'
          : `${rows.length} 件。未確定を優先し、続いて低信頼を表示しています。確認はレビュー提案として作成されます。`;
    } catch (error) {
      appendWarning(status, error);
      results.append(form.help('確認キューを読み込めませんでした。「確認キューを更新」で再試行できます。'));
    } finally {
      reload.disabled = false;
    }
  };
  reload.addEventListener('click', onReload);
  cleanups.push(() => reload.removeEventListener('click', onReload));
  cleanups.push(() => {
    for (const row of disposers) (row as HTMLElement & { dispose?: () => void }).dispose?.();
  });
  root.append(form.stack(form.actions(reload), status, results));
  void onReload();
}

function mountCharacterDialogue(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanups: Cleanups): void {
  const status = form.status();
  const character = select(form, ['キャラクターを選択', '']);
  const scene = select(form, ['すべてのシーン', '']);
  const confidence = select(form, ['高・低信頼', 'low'], ['高信頼のみ', 'high']);
  const reload = form.button('再読込');
  const results = form.section('セリフ一覧');
  const onReload = async () => {
    if (!character.value) {
      status.textContent = '先にキャラクターを選択してください。';
      return;
    }
    reload.disabled = true;
    status.textContent = 'キャラクターのセリフを走査しています…';
    results.replaceChildren(form.el('h4', 'セリフ一覧', 'heading'));
    try {
      const data = await invoke(context, 'speaker.dialogue.list', {
        characterId: character.value,
        ...(scene.value ? { sceneId: scene.value } : {}),
        limit: 80,
        minConfidence: confidence.value,
      });
      const lines = Array.isArray(data.lines) ? data.lines.map(ensureData) : [];
      const byScene = new Map<string, { name: string; lines: Data[] }>();
      for (const line of lines) {
        const sceneId = String(line.sceneId ?? '');
        const group = byScene.get(sceneId) ?? { name: String(line.sceneName ?? 'シーン名なし'), lines: [] };
        group.lines.push(line);
        byScene.set(sceneId, group);
      }
      if (lines.length === 0) results.append(form.help('このキャラクターに帰属したセリフはまだありません。'));
      for (const group of byScene.values()) {
        const groupSection = form.section(group.name);
        const list = form.el('ul', undefined, 'list');
        for (const line of group.lines) {
          const item = form.el('li', undefined, 'item');
          item.append(
            form.el('span', String(line.text ?? '—')),
            form.help(
              `${String(line.sentenceIndex)}文目 · 信頼度 ${confidenceLabel(line.confidence)} · ${reasonLabel(String(line.reason ?? 'none'))}`,
            ),
          );
          list.append(item);
        }
        groupSection.append(list);
        results.append(groupSection);
      }
      status.textContent = `${String(data.count ?? lines.length)} 件のセリフ · ${confidence.value === 'high' ? '高信頼のみ' : '高・低信頼'} · 直近最大 80 件`;
    } catch (error) {
      appendWarning(status, error);
    } finally {
      reload.disabled = false;
    }
  };
  const onFilterChange = () => {
    if (character.value) void onReload();
  };
  reload.addEventListener('click', onReload);
  for (const node of [character, scene, confidence]) {
    node.addEventListener('change', onFilterChange);
    cleanups.push(() => node.removeEventListener('change', onFilterChange));
  }
  cleanups.push(() => reload.removeEventListener('click', onReload));
  root.append(
    form.stack(
      form.field('キャラクター', character),
      form.field('シーン', scene),
      form.field('最低信頼度', confidence),
      form.actions(reload),
      status,
      results,
    ),
  );
  void Promise.all([loadCharacters(context), loadScenes(context)])
    .then(([characters, scenes]) => {
      for (const item of characters) character.append(new Option(item.name, item.id));
      for (const item of scenes) scene.append(new Option(item.name, item.id));
    })
    .catch(error => appendWarning(status, error));
}

function distributionEntries(raw: unknown): Array<[string, number]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
    .sort((a, b) => b[1] - a[1]);
}

function distributionList(form: PanelForm, title: string, raw: unknown): HTMLElement {
  const node = form.section(title);
  const entries = distributionEntries(raw).slice(0, 8);
  if (!entries.length) {
    node.append(form.help('データなし'));
    return node;
  }
  const list = form.el('ul', undefined, 'list');
  for (const [label, value] of entries) list.append(form.el('li', `${label.replaceAll('|', '')} ${(value * 100).toFixed(0)}%`, 'item'));
  node.append(list);
  return node;
}

function metricList(form: PanelForm, rows: Array<[string, unknown, boolean?]>): HTMLElement {
  const list = form.el('ul', undefined, 'list');
  for (const [label, value, percentage] of rows) {
    const numeric = typeof value === 'number' && Number.isFinite(value) ? value : null;
    const shown = numeric === null ? '—' : percentage ? `${(numeric * 100).toFixed(1)}%` : numeric.toFixed(numeric >= 10 ? 1 : 2);
    list.append(form.el('li', `${label}: ${shown}`, 'item'));
  }
  return list;
}

function renderStylometric(form: PanelForm, profile: Data): HTMLElement {
  const mean = profile.mean && typeof profile.mean === 'object' ? ensureData(profile.mean) : {};
  const stdDev = profile.stdDev && typeof profile.stdDev === 'object' ? ensureData(profile.stdDev) : {};
  const node = form.section('量的スタイル');
  node.append(
    form.help(`対象セリフ ${String(profile.dialogueCount ?? 0)} 件`),
    metricList(form, [
      ['語彙の豊富さ', mean.typeTokenRatio, true],
      ['平均形態素数', mean.morphemeCount],
      ['読点頻度', mean.commaFrequency, true],
      ['形容詞の比率', mean.adjectiveRatio, true],
      ['動詞の比率', mean.verbRatio, true],
    ]),
  );
  const details = form.el('details');
  details.append(
    form.el('summary', '分布の広がり（標準偏差）'),
    metricList(form, [
      ['語彙の豊富さ', stdDev.typeTokenRatio],
      ['形態素数', stdDev.morphemeCount],
      ['読点頻度', stdDev.commaFrequency],
      ['形容詞の比率', stdDev.adjectiveRatio],
      ['動詞の比率', stdDev.verbRatio],
    ]),
  );
  node.append(details);
  return node;
}

function renderVoiceProfile(
  form: PanelForm,
  root: HTMLElement,
  profileData: Data,
  characterId: string,
  characters: Choice[],
  onSelect: (id: string) => void,
): void {
  root.replaceChildren(form.el('h4', '声紋サマリー', 'heading'));
  const fingerprints = Array.isArray(profileData.fingerprints) ? profileData.fingerprints.map(ensureData) : [];
  const stylometrics = Array.isArray(profileData.stylometricProfiles) ? profileData.stylometricProfiles.map(ensureData) : [];
  const matrix = Array.isArray(profileData.matrix) ? profileData.matrix.map(ensureData) : [];
  const fingerprint = fingerprints.find(item => item.entityId === characterId);
  const stylometric = stylometrics.find(item => item.entityId === characterId);
  if (!fingerprint) {
    root.append(form.help('学習に必要なセリフがまだ不足しています。'));
    if (stylometric) root.append(renderStylometric(form, stylometric));
    return;
  }
  const dialogueCount = Number(fingerprint.dialogueCount ?? 0);
  const coverage = dialogueCount >= 10 ? '診断可能' : dialogueCount >= 3 ? '学習中' : '不足';
  root.append(form.help(`${coverage} · 高信頼セリフ ${dialogueCount} 件（声紋の作成は3件以上、逸脱の判定は10件以上）`));
  const first = distributionEntries(fingerprint.firstPersonDist)[0];
  const ending = distributionEntries(fingerprint.endingBigramDist)[0];
  if (first || ending)
    root.append(
      form.el(
        'p',
        `代表口調:${first ? ` 一人称「${first[0]}」${(first[1] * 100).toFixed(0)}%` : ''}${first && ending ? ' ·' : ''}${ending ? ` 語尾「${ending[0].replaceAll('|', '')}」${(ending[1] * 100).toFixed(0)}%` : ''}`,
      ),
    );
  root.append(
    metricList(form, [
      ['感嘆符率', fingerprint.exclamationRate, true],
      ['疑問符率', fingerprint.questionRate, true],
      ['丁寧語比率', fingerprint.politeRatio, true],
      ['カタカナ率', fingerprint.katakanaRate, true],
      ['平均セリフ長', fingerprint.avgDialogueLength],
      ['セリフ長の分散', fingerprint.dialogueLengthVariance],
    ]),
    distributionList(form, '一人称分布', fingerprint.firstPersonDist),
    distributionList(form, '語尾の分布', fingerprint.endingBigramDist),
    distributionList(form, '助詞分布', fingerprint.particleDist),
  );
  const similar = matrix
    .filter(pair => pair.entityIdA === characterId || pair.entityIdB === characterId)
    .sort((a, b) => Number(b.similarity) - Number(a.similarity));
  const otherOf = (pair: Data) => String(pair.entityIdA === characterId ? pair.entityIdB : pair.entityIdA);
  const peerButton = (pair: Data) => {
    const otherId = otherOf(pair);
    const choose = form.button(characters.find(item => item.id === otherId)?.name ?? '名前未設定のキャラクター');
    choose.addEventListener('click', () => onSelect(otherId));
    return choose;
  };
  const tooSimilar = similar.filter(pair => pair.tooSimilar === true);
  if (tooSimilar.length) {
    const list = form.el('ul', undefined, 'list');
    for (const pair of tooSimilar) {
      const row = form.el('li', undefined, 'item');
      row.append(form.actions(peerButton(pair), form.el('span', `類似度 ${Number(pair.similarity).toFixed(2)}`)));
      list.append(row);
    }
    root.append(form.section('声が似すぎているキャラ', list));
  }
  const peers = similar.slice(0, 2);
  if (peers.length) {
    const list = form.el('ul', undefined, 'list');
    const metrics = [
      ['丁寧語', 'politeRatio', true],
      ['感嘆符', 'exclamationRate', true],
      ['平均長', 'avgDialogueLength', false],
    ] as const;
    const show = (profile: Data, key: string, percent: boolean) =>
      typeof profile[key] === 'number' ? (percent ? `${(Number(profile[key]) * 100).toFixed(0)}%` : Number(profile[key]).toFixed(1)) : '—';
    const rows: Array<[string, Data | undefined]> = [['このキャラ', fingerprint]];
    for (const peer of peers) {
      const otherId = otherOf(peer);
      rows.push([
        characters.find(item => item.id === otherId)?.name ?? '名前未設定のキャラクター',
        fingerprints.find(item => item.entityId === otherId),
      ]);
    }
    for (const [name, profile] of rows)
      list.append(
        form.el(
          'li',
          `${name}: ${profile ? metrics.map(([label, key, percent]) => `${label} ${show(profile, key, percent)}`).join(' · ') : '—'}`,
          'item',
        ),
      );
    root.append(form.section('類似キャラとの比較', list, form.actions(...peers.map(peerButton))));
  }
  root.append(stylometric ? renderStylometric(form, stylometric) : form.help('量的スタイル: 学習に必要なセリフがまだ不足しています。'));
}

function mountVoiceProfiles(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanups: Cleanups): void {
  const status = form.status();
  const character = select(form, ['キャラクターを選択', '']);
  const content = form.section(null);
  const reload = form.button('声紋を再計算');
  let characters: Choice[] = [];
  let profiles: Data | null = null;
  const draw = () => {
    if (!profiles || !character.value) {
      content.replaceChildren(form.el('h4', '声紋サマリー', 'heading'), form.help('キャラクターを選択してください。'));
      return;
    }
    renderVoiceProfile(form, content, profiles, character.value, characters, id => {
      character.value = id;
      draw();
    });
  };
  const onReload = async () => {
    reload.disabled = true;
    status.textContent = '高信頼セリフから声紋と量的スタイルを再計算しています…';
    try {
      profiles = await invoke(context, 'speaker.voice.profiles', {});
      draw();
      status.textContent = '声紋を更新しました。';
    } catch (error) {
      appendWarning(status, error);
    } finally {
      reload.disabled = false;
    }
  };
  character.addEventListener('change', draw);
  reload.addEventListener('click', onReload);
  cleanups.push(
    () => character.removeEventListener('change', draw),
    () => reload.removeEventListener('click', onReload),
  );
  root.append(form.stack(form.field('キャラクター', character), form.actions(reload), status, content));
  void loadCharacters(context)
    .then(items => {
      characters = items;
      for (const item of items) character.append(new Option(item.name, item.id));
      if (items[0]) character.value = items[0].id;
      draw();
      return onReload();
    })
    .catch(error => appendWarning(status, error));
}

function renderEvaluation(
  form: PanelForm,
  root: HTMLElement,
  data: Data,
  names: { scenes: Map<string, string>; characters: Map<string, string> },
): void {
  const report = data.report && typeof data.report === 'object' ? ensureData(data.report) : null;
  if (!report) {
    root.append(form.help('このスナップショットには評価レポートがありません。'));
    return;
  }
  const metrics = ensureData(report.metrics);
  root.append(
    form.help(`生成 ${String(report.generatedAt)} · ${Array.isArray(report.scenes) ? report.scenes.length : 0} シーン`),
    metricList(form, [
      ['高信頼精度', metrics.highPrecision, true],
      ['帰属精度', metrics.attributionAccuracy, true],
      ['カバレッジ', metrics.coverage, true],
      ['話者まとめの一致度（F1）', metrics.clusteringPairwiseF1, true],
      ['話者数の平均誤差', metrics.nMae],
      ['±1人以内の率', metrics.nWithin1Rate, true],
    ]),
  );
  const reasons = ensureData(report.byReason);
  const reasonList = form.el('ul', undefined, 'list');
  for (const reason of Object.keys(reasons).sort()) {
    const row = ensureData(reasons[reason]);
    const accuracy =
      typeof row.fired === 'number' && row.fired > 0 ? `${((Number(row.correct) / Number(row.fired)) * 100).toFixed(1)}%` : '—';
    reasonList.append(
      form.el('li', `${reasonLabel(reason)}: 発火 ${String(row.fired)} · 正解 ${String(row.correct)} · 精度 ${accuracy}`, 'item'),
    );
  }
  root.append(form.section('規則別の精度', reasonList));

  const scenes = Array.isArray(report.scenes) ? report.scenes.map(ensureData) : [];
  const mismatchOnly = form.el('input');
  mismatchOnly.type = 'checkbox';
  const sceneList = form.el('div', undefined, 'list');
  let expandedSceneId: string | null = null;
  const personName = (id: unknown) => (typeof id === 'string' ? (names.characters.get(id) ?? '名前未設定のキャラクター') : '—');
  const renderScenes = () => {
    sceneList.replaceChildren();
    for (const scene of scenes) {
      const sceneId = String(scene.sceneId ?? '');
      const sceneName = names.scenes.get(sceneId) ?? 'シーン名なし';
      const lines = Array.isArray(scene.lines) ? scene.lines.map(ensureData) : [];
      const matched = Number(scene.textHashMatchedCount ?? lines.length);
      const hashMismatch = Number(scene.textHashMismatchCount ?? 0);
      const mismatches = lines.filter(line => line.gold !== line.predicted);
      const toggle = form.button(`${sceneName} · 照合 ${matched} · 本文不一致 ${hashMismatch} · 行 ${lines.length}`);
      toggle.setAttribute('aria-expanded', String(expandedSceneId === sceneId));
      toggle.addEventListener('click', () => {
        expandedSceneId = expandedSceneId === sceneId ? null : sceneId;
        renderScenes();
      });
      const row = form.el('article', undefined, 'item');
      row.append(form.actions(toggle));
      if (expandedSceneId === sceneId) {
        row.append(
          form.help(
            `評価行 ${lines.length} · 話者一致 ${lines.length - mismatches.length} · 不一致 ${mismatches.length}${hashMismatch > 0 ? ` · 本文不一致で除外 ${hashMismatch}` : ''}`,
          ),
        );
        const visible = mismatchOnly.checked ? mismatches : lines;
        if (visible.length === 0) {
          row.append(form.help(mismatchOnly.checked ? '不一致行はありません。' : '評価行がありません。'));
        } else {
          const detail = form.el('ol', undefined, 'list');
          for (const line of visible)
            detail.append(
              form.el(
                'li',
                `${lines.indexOf(line) + 1}行目 · 正解 ${personName(line.gold)} · 推定 ${personName(line.predicted)} · ${reasonLabel(String(line.reason ?? 'none'))} · 信頼度 ${confidenceLabel(line.confidence)}`,
                'item',
              ),
            );
          row.append(detail);
        }
      }
      sceneList.append(row);
    }
  };
  mismatchOnly.addEventListener('change', renderScenes);
  renderScenes();
  root.append(form.section('シーン別', form.consent('不一致行のみ表示', mismatchOnly), sceneList));
}

function mountEvaluation(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanups: Cleanups): void {
  const status = form.status();
  const updateGates = form.el('input');
  updateGates.type = 'checkbox';
  const run = form.button('全シーンを評価', 'primary');
  const refresh = form.button('保存済みレポートを再読込');
  const train = form.button('訂正データからモデルを再学習');
  train.dataset.action = 'speaker.retraining.run';
  const report = form.section('評価レポート');
  const gatesView = form.section('規則ゲート');
  const names = { scenes: new Map<string, string>(), characters: new Map<string, string>() };
  const loadNames = Promise.all([loadScenes(context), loadCharacters(context)])
    .then(([scenes, characters]) => {
      for (const item of scenes) names.scenes.set(item.id, item.name);
      for (const item of characters) names.characters.set(item.id, item.name);
    })
    .catch(() => undefined);
  const onRefresh = async () => {
    refresh.disabled = true;
    try {
      const [latest, gates] = await Promise.all([
        invoke(context, 'speaker.evaluation.latest', {}),
        invoke(context, 'speaker.ruleGates', {}),
        loadNames,
      ]);
      report.replaceChildren(form.el('h4', '評価レポート', 'heading'));
      renderEvaluation(form, report, latest, names);
      gatesView.replaceChildren(form.el('h4', '規則ゲート', 'heading'));
      const list = form.el('ul', undefined, 'list');
      const gateData = gates.gates && typeof gates.gates === 'object' ? ensureData(gates.gates) : { gates: {} };
      const entries = gateData.gates && typeof gateData.gates === 'object' ? ensureData(gateData.gates) : {};
      for (const [reason, value] of Object.entries(entries)) {
        const gate = ensureData(value);
        list.append(
          form.el(
            'li',
            `${reasonLabel(reason)}: ${String(gate.action)}（標本 ${String(gate.sampleSize)}、実測精度 ${typeof gate.measuredPrecision === 'number' ? `${(gate.measuredPrecision * 100).toFixed(1)}%` : '—'}）`,
            'item',
          ),
        );
      }
      if (Object.keys(entries).length === 0) list.append(form.el('li', 'ゲートなし（冷スタート）', 'item'));
      gatesView.append(list);
      status.textContent = `評価レポート ${latest.exists ? 'あり' : 'なし'} · 規則ゲート ${gates.exists ? 'あり' : 'なし'}`;
    } catch (error) {
      appendWarning(status, error);
    } finally {
      refresh.disabled = false;
    }
  };
  const onRun = async () => {
    run.disabled = true;
    status.textContent = '確定済みシーンを再評価しています…';
    try {
      const result = await invoke(context, 'speaker.evaluation.run', { writeGates: updateGates.checked });
      await loadNames;
      report.replaceChildren(form.el('h4', '今回の評価結果', 'heading'));
      renderEvaluation(
        form,
        report,
        result.report && typeof result.report === 'object' ? { report: result.report } : { report: result },
        names,
      );
      await onRefresh();
      status.textContent = updateGates.checked
        ? '評価と規則ゲートをこのスナップショットの再構築キャッシュに保存しました。'
        : '評価レポートをこのスナップショットの再構築キャッシュに保存しました。';
    } catch (error) {
      appendWarning(status, error);
    } finally {
      run.disabled = false;
    }
  };
  const onTrain = async () => {
    train.disabled = true;
    status.textContent = '訂正ログと確定済みの台詞からモデルを学習し、比較しています…';
    try {
      const result = await invoke(context, 'speaker.retraining.run', {});
      status.textContent = `学習例 ${String(result.trainExampleCount)} · 検証精度 ${(Number(result.accuracyWithoutModel) * 100).toFixed(1)}% → ${(Number(result.accuracyWithModel) * 100).toFixed(1)}%（${Number(result.deltaPt).toFixed(1)} pt） · ${result.adopted ? '採用条件を通過' : '採用条件未達。既存モデルを保持'}${result.adoptionChangeSet ? '。モデル採用案をレビューキューへ送りました。' : ''}`;
    } catch (error) {
      appendWarning(status, error);
    } finally {
      train.disabled = false;
    }
  };
  for (const [node, handler] of [
    [run, onRun],
    [refresh, onRefresh],
    [train, onTrain],
  ] as const) {
    node.addEventListener('click', handler);
    cleanups.push(() => node.removeEventListener('click', handler));
  }
  root.append(
    form.stack(form.consent('評価後に規則ゲートを更新', updateGates), form.actions(run, refresh, train), status, report, gatesView),
  );
  void onRefresh();
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, root, context) {
    const cleanups: Cleanups = [];
    const known = ['speaker.attribution', 'speaker.review', 'speaker.dialogue', 'speaker.voice.profiles', 'speaker.evaluation'];
    if (!known.includes(contributionId)) throw new Error(`未対応の話者パネルです: ${contributionId}`);
    const form = panelForm(context);
    root.replaceChildren();
    if (contributionId === 'speaker.attribution') mountAttribution(root, context, form, cleanups);
    else if (contributionId === 'speaker.review') mountReviewQueue(root, context, form, cleanups);
    else if (contributionId === 'speaker.dialogue') mountCharacterDialogue(root, context, form, cleanups);
    else if (contributionId === 'speaker.voice.profiles') mountVoiceProfiles(root, context, form, cleanups);
    else mountEvaluation(root, context, form, cleanups);
    const dispose = () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
      root.replaceChildren();
    };
    context.signal.addEventListener('abort', dispose, { once: true });
    return () => {
      context.signal.removeEventListener('abort', dispose);
      dispose();
    };
  },
};
