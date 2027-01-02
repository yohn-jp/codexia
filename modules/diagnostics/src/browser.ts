import {
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  codePointLimitMessage,
  isHierarchyKind,
  type SnapshotId,
} from '@codexia/contracts';
import { type PanelForm, panelForm } from '@codexia/contracts/panel-form';
import { type AnalysisTarget, manuscriptTarget, revealButton } from '@codexia/contracts/panel-manuscript';

import type { DiagnosticIssue } from './analysis.js';
import { MAX_TEXT_LENGTH } from './limits.js';
import type { LintWarning } from './linter/types.js';
import type { ContinuityWarning, ValidationIssue } from './projectDiagnostics.js';

type Data = Record<string, unknown>;
type Cleanup = Array<() => void>;

const SEVERITIES: Record<string, string> = { critical: '重大', high: '高', medium: '中', low: '低', info: '参考' };
const KINDS: Record<string, string> = {
  rhythm: '文末のリズム',
  lint: '組版ルール',
  'habitual-phrase': '口癖',
  tone: 'トーン',
  plot: 'プロット',
  voice: '話者の声',
  'style-deviation': '文体のずれ',
  stylometric: '文体の統計',
  'term-variant': '表記ゆれ',
  'prose-balance': '地の文の配分',
  synonym: '言い換え',
};

async function invoke(context: BrowserModuleContext, id: string, input: unknown): Promise<Data> {
  const result = await context.invoke(id, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.data as Data;
}

function isSnapshot(value: unknown, expected: SnapshotId): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectId' in value &&
    'projectVersion' in value &&
    value.projectId === expected.projectId &&
    value.projectVersion === expected.projectVersion
  );
}

async function invokeForSnapshot(context: BrowserModuleContext, id: string, snapshot: SnapshotId): Promise<Data> {
  const result = await context.invoke(id, {});
  if (!result.ok) throw new Error(result.error.message);
  if (!isSnapshot(result.snapshot, snapshot)) throw new Error('作品またはSnapshotが切り替わりました。もう一度取得してください。');
  return result.data as Data;
}

type WritingScene = { sceneId: string; charCount: number; pages400: number };
type WritingChapter = { chapterId: string; charCount: number; pages400: number; scenes: WritingScene[] };
type WritingVolume = { volumeId: string; charCount: number; pages400: number; chapters: WritingChapter[] };
type WritingStats = {
  totalCharCount: number;
  totalPages400: number;
  volumes: WritingVolume[];
  sceneById: Record<string, WritingScene>;
};
type TreeScene = { id: string; title: string };
type TreeChapter = { id: string; title: string; scenes: TreeScene[] };
type TreeVolume = { id: string; title: string; chapters: TreeChapter[] };
type WritingTree = { snapshot: SnapshotId; tree: { title: string; volumes: TreeVolume[] } };

function renderWritingStats(form: PanelForm, stats: WritingStats, tree: WritingTree['tree']): HTMLElement {
  const amount = (charCount: number, pages400: number) =>
    `${charCount.toLocaleString('ja-JP')}文字 · 400字換算${pages400.toLocaleString('ja-JP')}頁`;
  const volumes = form.el('ol', undefined, 'list');
  for (const [volumeIndex, volume] of stats.volumes.entries()) {
    const treeVolume = tree.volumes[volumeIndex];
    const volumeTitle = treeVolume?.id === volume.volumeId ? treeVolume.title : `題名を確認できない文書 (${volume.volumeId})`;
    const volumeItem = form.el('li', undefined, 'item');
    volumeItem.append(form.el('strong', `${volumeTitle} · ${amount(volume.charCount, volume.pages400)}`));
    const chapters = form.el('ol', undefined, 'list');
    for (const [chapterIndex, chapter] of volume.chapters.entries()) {
      const treeChapter = treeVolume?.chapters[chapterIndex];
      const chapterTitle = treeChapter?.id === chapter.chapterId ? treeChapter.title : `題名を確認できない文書 (${chapter.chapterId})`;
      const chapterItem = form.el('li', undefined, 'item');
      chapterItem.append(form.el('strong', `${chapterTitle} · ${amount(chapter.charCount, chapter.pages400)}`));
      const scenes = form.el('ol', undefined, 'list');
      for (const [sceneIndex, scene] of chapter.scenes.entries()) {
        const treeScene = treeChapter?.scenes[sceneIndex];
        const sceneTitle = treeScene?.id === scene.sceneId ? treeScene.title : `題名を確認できない文書 (${scene.sceneId})`;
        const sceneItem = form.el('li', undefined, 'item');
        sceneItem.append(form.el('span', `${sceneTitle} · ${amount(scene.charCount, scene.pages400)}`));
        scenes.append(sceneItem);
      }
      chapterItem.append(scenes);
      chapters.append(chapterItem);
    }
    volumeItem.append(chapters);
    volumes.append(volumeItem);
  }
  return form.stack(
    form.help(`作品「${tree.title}」 · ${amount(stats.totalCharCount, stats.totalPages400)}`),
    form.help('内訳は巻・章内のシーンです。作品直下のシーンは総計に含まれますが、巻・章内訳には含まれません。'),
    ...(stats.volumes.length > 0 ? [volumes] : []),
  );
}

function mountWritingBalance(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const target = form.help('対象: この作品の保存済みの構成');
  const read = form.button('集計を取得', 'secondary');
  read.disabled = context.signal.aborted;
  const status = form.status();
  status.textContent = '未取得です。必要なときに集計を取得できます。';
  const results = form.el('div', undefined, 'stack');
  let generation = 0;
  const onRead = async () => {
    if (context.signal.aborted) return;
    const current = ++generation;
    results.replaceChildren();
    read.textContent = '再取得';
    status.textContent = '保存済みの版の集計を取得しています…';
    try {
      const readSnapshot = { ...context.snapshot };
      const [statsData, treeData] = await Promise.all([
        invokeForSnapshot(context, 'core.writing-stats', readSnapshot),
        invokeForSnapshot(context, 'core.tree', readSnapshot),
      ]);
      if (context.signal.aborted || current !== generation) return;
      const stats = statsData as unknown as WritingStats;
      const { snapshot: treeSnapshot, tree } = treeData as unknown as WritingTree;
      if (!isSnapshot(treeSnapshot, readSnapshot)) throw new Error('作品またはSnapshotが切り替わりました。もう一度取得してください。');
      let hasStructure = stats.volumes.length > 0 || Object.keys(stats.sceneById).length > 0;
      if (stats.totalCharCount === 0 && !hasStructure) {
        // The logical tree omits chapters directly under the project; Core owns the complete document inventory.
        const documentsData = await invokeForSnapshot(context, 'core.documents', readSnapshot);
        if (context.signal.aborted || current !== generation) return;
        if (!isSnapshot(documentsData.snapshot, readSnapshot) || !Array.isArray(documentsData.documents))
          throw new Error('作品またはSnapshotが切り替わりました。もう一度取得してください。');
        hasStructure = documentsData.documents.some(document => isHierarchyKind(document?.kind));
      }
      results.append(renderWritingStats(form, stats, tree));
      status.textContent = stats.totalCharCount === 0 && !hasStructure ? '空作品です（文字数は0です）。' : '集計を表示しています。';
    } catch (error) {
      if (context.signal.aborted || current !== generation) return;
      results.replaceChildren();
      status.textContent = failure(error, '作品を確認して、もう一度取得してください。');
    }
  };
  listen(read, 'click', onRead, cleanup);
  root.append(form.section('作品構成の文字数', target, form.actions(read), status, results));
}

function failure(error: unknown, retry: string): string {
  return `${error instanceof Error ? error.message : String(error)} ${retry}`;
}

function listen(node: HTMLElement, type: 'click' | 'change', handler: () => unknown, cleanup: Cleanup): void {
  node.addEventListener(type, handler);
  cleanup.push(() => node.removeEventListener(type, handler));
}

function issueList(form: PanelForm, issues: DiagnosticIssue[], analyzed: AnalysisTarget, status: HTMLElement): HTMLElement {
  const list = form.el('ol', undefined, 'list');
  for (const issue of issues) {
    const item = form.el('li', undefined, 'item');
    const position = [...(issue.sentenceIndex !== undefined ? [`${issue.sentenceIndex}文目`] : [])];
    item.append(
      form.el('strong', [SEVERITIES[issue.severity] ?? issue.severity, KINDS[issue.kind] ?? '指摘', ...position].join(' · ')),
      form.el('span', issue.message),
    );
    const reveal = issue.range && revealButton(form, analyzed, issue.range, status);
    if (reveal) item.append(reveal);
    list.append(item);
  }
  return list;
}

function mountAnalysis(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const text = form.el('textarea');
  text.rows = 9;
  const tone = form.el('input');
  tone.type = 'text';
  tone.placeholder = '例: 緊迫';
  const goal = form.el('textarea');
  goal.rows = 3;
  const source = manuscriptTarget(context, form, text, cleanup);
  const run = form.button('文章を診断', 'primary');
  const status = form.status();
  const results = form.el('div', undefined, 'stack');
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
    status.textContent = `${analyzed.label}の形態素解析と診断を実行しています…`;
    results.replaceChildren();
    try {
      const data = await invoke(context, 'diagnostics.analyze', {
        text: analyzed.text,
        ...(analyzed.sceneId ? { sceneId: analyzed.sceneId } : {}),
        ...(tone.value ? { intendedTone: tone.value } : {}),
        ...(goal.value ? { goalConflictText: goal.value } : {}),
      });
      const analysis = data.analysis as {
        charCount: number;
        sentenceCount: number;
        frequentNouns: Array<{ term: string; count: number }>;
        sentimentArc: { mean: number };
      };
      const prose = data.proseBalance as { dialogueRatio: number };
      const issues = data.issues as DiagnosticIssue[];
      results.append(
        form.help(
          `${analysis.charCount}文字・${analysis.sentenceCount}文 · セリフ ${(prose.dialogueRatio * 100).toFixed(0)}% · 感情の平均 ${analysis.sentimentArc.mean.toFixed(2)}`,
        ),
        form.help(`頻出名詞: ${analysis.frequentNouns.map(term => `${term.term} (${term.count})`).join('、') || 'なし'}`),
        issueList(form, issues, analyzed, status),
      );
      status.textContent = `${analyzed.label}：${issues.length === 0 ? '指摘はありませんでした。' : `${issues.length} 件の指摘があります。`}`;
    } catch (error) {
      status.textContent = failure(error, '本文を確認して、もう一度診断してください。');
    } finally {
      run.disabled = false;
    }
  };
  listen(run, 'click', onClick, cleanup);
  root.append(
    form.stack(
      source.element,
      form.field('意図したトーン（任意）', tone),
      form.field('場面の目的と対立（任意）', goal),
      form.actions(run),
      status,
      results,
    ),
  );
  mountWritingBalance(root, context, form, cleanup);
}

function mountSceneDiagnostics(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const text = form.el('textarea');
  text.rows = 9;
  const source = manuscriptTarget(context, form, text, cleanup);
  const run = form.button('開いている場面を総合診断', 'primary');
  const status = form.status();
  const results = form.el('div', undefined, 'stack');
  const onClick = async () => {
    const analyzed = source.read();
    if (typeof analyzed === 'string') {
      status.textContent = analyzed;
      return;
    }
    // Pasted text is diagnosed as a draft of the open scene, so speakers and declared voices still apply.
    const sceneId = analyzed.sceneId ?? context.readManuscript?.()?.sceneId;
    if (!sceneId) {
      status.textContent = '原稿で診断する場面を開いてから実行してください。';
      return;
    }
    const excess = codePointLimitMessage(analyzed.text, MAX_TEXT_LENGTH);
    if (excess) {
      status.textContent = `本文は${excess}`;
      return;
    }
    run.disabled = true;
    status.textContent = `${analyzed.label}の本文・話者・文体・プロットを診断しています…`;
    results.replaceChildren();
    try {
      const data = await invoke(context, 'diagnostics.scene', { sceneId, text: analyzed.text });
      const analysis = data.analysis as { charCount: number; sentenceCount: number; sentimentArc: { mean: number } };
      const issues = data.issues as DiagnosticIssue[];
      const attributions = Array.isArray(data.speakerAttributions) ? data.speakerAttributions : [];
      const assigned = attributions.filter(row => typeof row?.speakerEntityId === 'string').length;
      results.append(
        form.help(
          `${analysis.charCount}文字・${analysis.sentenceCount}文 · 感情の平均 ${analysis.sentimentArc.mean.toFixed(2)} · 話者候補のある台詞 ${assigned} / ${attributions.length} 件`,
        ),
        issueList(form, issues, analyzed, status),
      );
      status.textContent = `${analyzed.label}：${issues.length === 0 ? '指摘はありませんでした。' : `${issues.length} 件の指摘があります。`}`;
    } catch (error) {
      status.textContent = failure(error, '場面を開き直して、もう一度診断してください。');
    } finally {
      run.disabled = false;
    }
  };
  listen(run, 'click', onClick, cleanup);
  root.append(form.stack(source.element, form.actions(run), status, results));
}

function mountLint(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const text = form.el('textarea');
  text.rows = 7;
  const source = manuscriptTarget(context, form, text, cleanup);
  const run = form.button('ルールを確認', 'primary');
  const propose = form.button('開いている場面の整形案を作成');
  propose.dataset.action = 'diagnostics.proposeLintFix';
  const status = form.status();
  const results = form.el('ol', undefined, 'list');
  const onRun = async () => {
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
    status.textContent = `${analyzed.label}のルールを確認しています…`;
    results.replaceChildren();
    try {
      const data = await invoke(context, 'diagnostics.lint', { text: analyzed.text });
      const warnings = data.warnings as LintWarning[];
      for (const warning of warnings) {
        const item = form.el('li', undefined, 'item');
        item.append(form.el('span', warning.message));
        const reveal = revealButton(form, analyzed, { start: warning.offset, end: warning.offset + warning.length }, status);
        if (reveal) item.append(reveal);
        else if (warning.excerpt) item.append(form.el('span', warning.excerpt));
        results.append(item);
      }
      status.textContent =
        warnings.length === 0 && !data.fixed
          ? '宣言したルールに合っています。'
          : data.fixed
            ? '整形すると本文が変わります。'
            : `${warnings.length} 件の指摘があります。`;
    } catch (error) {
      status.textContent = failure(error, '本文を確認して、もう一度実行してください。');
    } finally {
      run.disabled = false;
    }
  };
  const onPropose = async () => {
    const path = context.readCurrentEditor?.()?.documentPath;
    if (!path) {
      status.textContent = '原稿で整形する場面を開いてから実行してください。';
      return;
    }
    propose.disabled = true;
    status.textContent = '開いている場面を読み、整形案を作成しています…';
    try {
      const data = await invoke(context, 'diagnostics.proposeLintFix', { path });
      status.textContent = data.changeSet ? '整形案をレビューに送りました。承認後に反映されます。' : '本文に変更はありません。';
      text.value = String(data.body ?? text.value);
    } catch (error) {
      status.textContent = failure(error, '場面を開き直して、もう一度実行してください。');
    } finally {
      propose.disabled = false;
    }
  };
  listen(run, 'click', onRun, cleanup);
  listen(propose, 'click', onPropose, cleanup);
  root.append(form.stack(source.element, form.actions(run, propose), status, results));
}

const CONSISTENCY_KINDS: Record<string, string> = {
  DUPLICATE_ID: '設定項目の識別子が重複しています',
  MISSING_ID: '設定項目に識別子がありません',
  MISSING_MANUSCRIPT: '参照する本文が見つかりません',
  MISSING_LINK_SOURCE: '参照元が見つかりません',
  MISSING_LINK_TARGET: '参照先が見つかりません',
  THREAD_NO_PLANT: '伏線に仕込みの場面がありません',
  THREAD_NO_PAYOFF: '伏線に回収の場面がありません',
};

const CONTINUITY_REASONS: Record<ContinuityWarning['reason'], string> = {
  'non-adjacent-location': '場所の隣接関係が登録されていません',
  'item-owner-mismatch': '持ち物の所有者が一致しません',
  'unrecorded-teleport': '移動が記録されていません',
  'timeline-reversal': '場面の時系列が逆転しています',
  'timeline-gap': '場面の間に時間の空白があります',
  'travel-impossible': '移動に必要な時間が足りません',
  'travel-severe': '移動の日程が厳しくなっています',
  'travel-tight': '移動の日程に余裕がありません',
};

function projectDocumentTitle(context: BrowserModuleContext, id?: string): string | null | undefined {
  return id ? context.readDocumentTitle?.(`documents/${id}.md`) : undefined;
}

function consistencyRow(form: PanelForm, context: BrowserModuleContext, issue: ValidationIssue): HTMLElement {
  const item = form.el('li', undefined, 'item');
  const severity = issue.severity === 'error' ? '要修正' : '注意';
  const title = issue.filePath ? context.readDocumentTitle?.(issue.filePath) : projectDocumentTitle(context, issue.entityId);
  const source = title === undefined ? issue.filePath : title;
  item.append(form.el('strong', `${severity} · ${CONSISTENCY_KINDS[issue.code] ?? '設定の指摘'}`), form.el('span', issue.message));
  if (source) item.append(form.el('span', `出典: ${source}`));
  return item;
}

function continuityRow(form: PanelForm, context: BrowserModuleContext, warning: ContinuityWarning): HTMLElement {
  const item = form.el('li', undefined, 'item');
  item.append(form.el('strong', CONTINUITY_REASONS[warning.reason]));
  const previous = projectDocumentTitle(context, warning.previousSceneId);
  const current = projectDocumentTitle(context, warning.sceneId);
  if (previous) item.append(form.el('span', `前の場面: ${previous}`));
  if (current) item.append(form.el('span', `指摘先の場面: ${current}`));
  if (warning.detail && warning.requiredTravelDays !== undefined) item.append(form.el('span', warning.detail));
  else {
    const evidence =
      warning.detail ??
      `場面: ${warning.previousSceneId} → ${warning.sceneId}、人物 ${warning.characterEntityId}: ${warning.fromLocationId} → ${warning.toLocationId}`;
    const details = form.el('details');
    details.append(form.el('summary', '診断の根拠'), form.el('span', evidence));
    item.append(details);
  }
  return item;
}

function mountProjectCheck(
  action: 'diagnostics.checkConsistency' | 'diagnostics.checkContinuity',
  label: string,
  root: HTMLElement,
  context: BrowserModuleContext,
  form: PanelForm,
  cleanup: Cleanup,
): void {
  const run = form.button(label, 'primary');
  const status = form.status();
  const results = form.el('ol', undefined, 'list');
  const onClick = async () => {
    run.disabled = true;
    status.textContent = '作品の資料を確認しています…';
    results.replaceChildren();
    try {
      const data = await invoke(context, action, {});
      const rows =
        action === 'diagnostics.checkConsistency'
          ? (data.issues as ValidationIssue[]).map(issue => consistencyRow(form, context, issue))
          : (data.warnings as ContinuityWarning[]).map(warning => continuityRow(form, context, warning));
      for (const row of rows) results.append(row);
      status.textContent = rows.length === 0 ? '指摘はありませんでした。' : `${rows.length} 件の指摘があります。`;
    } catch (error) {
      status.textContent = failure(error, `${label}を押して再試行してください。`);
    } finally {
      run.disabled = false;
    }
  };
  listen(run, 'click', onClick, cleanup);
  root.append(form.stack(form.actions(run), status, results));
}

function mountVoice(root: HTMLElement, context: BrowserModuleContext, form: PanelForm, cleanup: Cleanup): void {
  const dialogues = form.el('textarea');
  dialogues.rows = 8;
  dialogues.placeholder = '{"話者名":["「台詞」", "「別の台詞」", "…"]}';
  const run = form.button('文体プロファイルを計算', 'primary');
  const status = form.status();
  const result = form.el('pre', undefined, 'result');
  const onClick = async () => {
    run.disabled = true;
    status.textContent = '台詞を解析しています…';
    try {
      const data = await invoke(context, 'diagnostics.voiceProfiles', { dialoguesByCharacter: JSON.parse(dialogues.value) });
      result.textContent = JSON.stringify(
        { fingerprints: data.fingerprints, voiceSeparation: data.matrix, stylometricProfiles: data.stylometricProfiles },
        null,
        2,
      );
      status.textContent = `${Array.isArray(data.fingerprints) ? data.fingerprints.length : 0} 人分の文体プロファイルを作成しました。`;
    } catch (error) {
      status.textContent = failure(
        error instanceof SyntaxError ? new Error('台詞の入力形式が正しくありません。') : error,
        '入力を直して、もう一度計算してください。',
      );
    } finally {
      run.disabled = false;
    }
  };
  listen(run, 'click', onClick, cleanup);
  root.append(form.stack(form.field('話者ごとの台詞（JSON。各話者3発話以上）', dialogues), form.actions(run), status, result));
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, elementRoot, context) {
    const cleanup: Cleanup = [];
    const form = panelForm(context);
    const config: Record<string, (root: HTMLElement) => void> = {
      'diagnostics.analysis': root => mountAnalysis(root, context, form, cleanup),
      'diagnostics.scene': root => mountSceneDiagnostics(root, context, form, cleanup),
      'diagnostics.lint': root => mountLint(root, context, form, cleanup),
      'diagnostics.voice': root => mountVoice(root, context, form, cleanup),
      'diagnostics.consistency': root => mountProjectCheck('diagnostics.checkConsistency', '整合性を確認', root, context, form, cleanup),
      'diagnostics.continuity': root => mountProjectCheck('diagnostics.checkContinuity', '連続性を確認', root, context, form, cleanup),
    };
    const mount = config[contributionId];
    if (!mount) throw new Error(`Unknown diagnostics contribution: ${contributionId}`);
    elementRoot.replaceChildren();
    mount(elementRoot);
    const abort = () => {
      for (const dispose of cleanup.splice(0)) dispose();
      elementRoot.replaceChildren();
    };
    context.signal.addEventListener('abort', abort, { once: true });
    return () => {
      context.signal.removeEventListener('abort', abort);
      abort();
    };
  },
};
