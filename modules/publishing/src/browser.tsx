import {
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  type BrowserPanelFormPart,
  codePointLimitMessage,
  type PublicShareReaderIndex,
  type PublicShareReaderScene,
  type PublicShareReaderSceneLink,
  type PublicShareReaderSource,
  type PublicViewHost,
} from '@codexia/contracts';
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { SHARE_LABEL_MAX_LENGTH } from './limits.js';
import { ManuscriptText } from './markup.js';
import { publicReaderOrigin, publicReaderUrl } from './share-url.js';

interface SceneItem {
  id: string;
  title: string;
}
interface ChapterItem {
  id: string;
  title: string;
  scenes: SceneItem[];
}
interface VolumeItem {
  id: string;
  title: string;
  chapters: ChapterItem[];
}
interface ProjectTree {
  title: string;
  volumes: VolumeItem[];
  rootScenes?: SceneItem[];
  rootSceneCount?: number;
}
interface Episode extends Record<string, unknown> {
  id: string;
  number: number;
  title: string;
  scope: 'volume' | 'chapter';
  scopeId: string;
  publishedAt?: string | null;
  sceneIds?: string[] | null;
}
interface ShareInfo {
  id: string;
  scope: { kind: 'project' | 'volume' | 'chapter' | 'scene'; id: string } | string;
  label: string;
  tokenPrefix?: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  active: boolean;
}

type RevealedShare = { url: string; proposalId: string; target: string };
const REVEALED_SHARE = 'publishing.share-links.revealed';

const DEFAULT_COVER = 'meta/scriptorium/modules/publishing/assets/cover.jpg';

/** Presentation comes only from the host's `BrowserPanelFormPart` classes; the module owns no color, size or border. */
const PartClass = createContext<(part: BrowserPanelFormPart) => string>(() => '');
const usePart = () => useContext(PartClass);

function Section({ title, children }: { title?: string; children: ReactNode }) {
  const part = usePart();
  return (
    <section className={part('section')}>
      {title ? <h4 className={part('heading')}>{title}</h4> : null}
      {children}
    </section>
  );
}

function Help({ children }: { children: ReactNode }) {
  return <p className={usePart()('help')}>{children}</p>;
}

const FieldId = createContext<string | undefined>(undefined);

function Field({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className={usePart()('field')}>
      <label htmlFor={id}>{label}</label>
      <FieldId.Provider value={id}>{children}</FieldId.Provider>
    </div>
  );
}

function TextInput(props: ComponentProps<'input'>) {
  return <input id={useContext(FieldId)} {...props} className={usePart()('text')} />;
}

function SelectInput(props: ComponentProps<'select'>) {
  return <select id={useContext(FieldId)} {...props} className={usePart()('select')} />;
}

function Choice({ label, type, ...props }: { label: string; type: 'checkbox' | 'radio' } & Omit<ComponentProps<'input'>, 'type'>) {
  const part = usePart();
  return (
    <label className={part('consent')}>
      <input {...props} type={type} className={part(type === 'radio' ? 'radio' : 'check')} />
      <span>{label}</span>
    </label>
  );
}

function Button({
  tone = 'secondary',
  ...props
}: { tone?: 'primary' | 'secondary' } & Omit<ComponentProps<'button'>, 'type' | 'className'>) {
  return <button {...props} type="button" className={usePart()(tone)} />;
}

function Actions({ children }: { children: ReactNode }) {
  return <div className={usePart()('actions')}>{children}</div>;
}

function usePublishingContext(context: BrowserModuleContext) {
  const [tree, setTree] = useState<ProjectTree | null>(null);
  const [treeError, setTreeError] = useState('');
  useEffect(() => {
    let alive = true;
    void invoke(context, 'publishing.project.tree', {})
      .then(value => {
        if (alive) setTree(value as unknown as ProjectTree);
      })
      .catch(error => {
        if (alive) setTreeError(messageOf(error));
      });
    return () => {
      alive = false;
    };
  }, [context]);
  return { tree, treeError };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function invoke(context: BrowserModuleContext, actionId: string, input: unknown): Promise<Record<string, unknown>> {
  const result = await context.invoke(actionId, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.data as Record<string, unknown>;
}

function scopeCount(tree: ProjectTree | null, scope: 'all' | 'volume' | 'chapter', id?: string): number {
  if (!tree) return 0;
  if (scope === 'all')
    return tree.volumes.reduce(
      (sum, volume) => sum + volume.chapters.reduce((n, chapter) => n + chapter.scenes.length, 0),
      tree.rootSceneCount ?? 0,
    );
  if (scope === 'volume')
    return tree.volumes.find(item => item.id === id)?.chapters.reduce((n, chapter) => n + chapter.scenes.length, 0) ?? 0;
  return tree.volumes.flatMap(volume => volume.chapters).find(item => item.id === id)?.scenes.length ?? 0;
}

function scopeLabel(tree: ProjectTree | null, scope: 'all' | 'volume' | 'chapter', volumeId: string, chapterId: string): string {
  if (!tree) return '作品を確認中';
  if (scope === 'all') return `${tree.title}／全文`;
  const volume = tree.volumes.find(item => item.id === volumeId);
  if (scope === 'volume') return `${tree.title}／${volume?.title ?? '巻未選択'}`;
  const chapter = volume?.chapters.find(item => item.id === chapterId);
  return `${tree.title}／${volume?.title ?? '巻未選択'}／${chapter?.title ?? '章未選択'}`;
}

function ScopeFields({
  tree,
  scope,
  setScope,
  volumeId,
  setVolumeId,
  chapterId,
  setChapterId,
  disabled,
  radioName,
}: {
  tree: ProjectTree | null;
  scope: 'all' | 'volume' | 'chapter';
  setScope: (value: 'all' | 'volume' | 'chapter') => void;
  volumeId: string;
  setVolumeId: (value: string) => void;
  chapterId: string;
  setChapterId: (value: string) => void;
  disabled: boolean;
  radioName: string;
}) {
  const volume = tree?.volumes.find(item => item.id === volumeId);
  const chapters = volume?.chapters ?? [];
  const part = usePart();
  const volumeSelect = (
    <Field label="巻">
      <SelectInput value={volumeId} onChange={event => setVolumeId(event.target.value)} disabled={disabled || !tree?.volumes.length}>
        {(tree?.volumes ?? []).map(item => (
          <option key={item.id} value={item.id}>
            {item.title}
          </option>
        ))}
      </SelectInput>
    </Field>
  );
  return (
    <div className={part('stack')}>
      {tree !== null ? <Help>作品：{tree.title}</Help> : null}
      <div role="radiogroup" aria-label="範囲" className={part('actions')}>
        {(['all', 'volume', 'chapter'] as const).map(value => (
          <Choice
            key={value}
            type="radio"
            name={radioName}
            checked={scope === value}
            onChange={() => setScope(value)}
            disabled={disabled}
            label={value === 'all' ? '全文' : value === 'volume' ? '巻' : '章'}
          />
        ))}
      </div>
      {scope !== 'all' && volumeSelect}
      {scope === 'chapter' && (
        <Field label="章">
          <SelectInput value={chapterId} onChange={event => setChapterId(event.target.value)} disabled={disabled || !chapters.length}>
            {chapters.map(item => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </SelectInput>
        </Field>
      )}
      <output className={part('status')}>
        書き出す範囲：{scopeLabel(tree, scope, volumeId, chapterId)}。生成時点で保存済みの本文が対象です。未保存の入力と
        {scope === 'all' ? '作者用ノート' : '選択範囲外の章・作者用ノート'}は含まれません。
      </output>
    </div>
  );
}

function useScopeIds(tree: ProjectTree | null) {
  const [volumeId, setVolumeId] = useState('');
  const [chapterId, setChapterId] = useState('');
  useEffect(() => {
    const firstVolume = tree?.volumes[0];
    if (!tree || !firstVolume) return;
    setVolumeId(prior => (tree.volumes.some(item => item.id === prior) ? prior : firstVolume.id));
  }, [tree]);
  const volume = tree?.volumes.find(item => item.id === volumeId);
  useEffect(() => {
    const chapters = volume?.chapters ?? [];
    setChapterId(prior => (chapters.some(item => item.id === prior) ? prior : (chapters[0]?.id ?? '')));
  }, [volume]);
  return { volumeId, setVolumeId, chapterId, setChapterId };
}

function previewLayout(preset: string): CSSProperties {
  return {
    writingMode: 'vertical-rl',
    whiteSpace: 'pre-wrap',
    overflowX: 'auto',
    maxHeight: '70vh',
    padding: 16,
    fontFamily: 'serif',
    fontSize: '14px',
    lineHeight: preset === 'bunko' ? 2 : 1.8,
  };
}

function downloadBase64(filename: string, contentBase64: string, mediaType: string) {
  const bytes = Uint8Array.from(atob(contentBase64), character => character.charCodeAt(0));
  const blob = new Blob([bytes], { type: mediaType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function ExportPanels({
  contributionId,
  context,
  tree,
  treeError,
}: {
  contributionId: string;
  context: BrowserModuleContext;
  tree: ProjectTree | null;
  treeError: string;
}) {
  const scopeState = useScopeIds(tree);
  const [scope, setScope] = useState<'all' | 'volume' | 'chapter'>('all');
  const verticalScopeState = useScopeIds(tree);
  const [verticalScope, setVerticalScope] = useState<'all' | 'volume' | 'chapter'>('all');
  const [preset, setPreset] = useState('bunko');
  const [preview, setPreview] = useState<string | null>(null);
  const [mode, setMode] = useState<'raw' | 'plain' | 'kakuyomu' | 'narou'>('raw');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const exportInput = useMemo(
    () => ({
      scope,
      ...(scope === 'volume' ? { id: scopeState.volumeId } : scope === 'chapter' ? { id: scopeState.chapterId } : {}),
    }),
    [scope, scopeState.volumeId, scopeState.chapterId],
  );
  const empty = !scopeCount(tree, scope, scope === 'volume' ? scopeState.volumeId : scopeState.chapterId);
  const verticalInput = {
    scope: verticalScope,
    ...(verticalScope === 'volume'
      ? { id: verticalScopeState.volumeId }
      : verticalScope === 'chapter'
        ? { id: verticalScopeState.chapterId }
        : {}),
  };
  const verticalEmpty = !scopeCount(
    tree,
    verticalScope,
    verticalScope === 'volume' ? verticalScopeState.volumeId : verticalScopeState.chapterId,
  );
  async function exportFile(actionId: string, input: Record<string, unknown>, confirmMessage: string) {
    if (!window.confirm(confirmMessage)) return;
    setBusy(actionId);
    setError('');
    setStatus('');
    try {
      const data = await invoke(context, actionId, input);
      downloadBase64(String(data.filename), String(data.contentBase64), String(data.mediaType));
      setStatus('ダウンロードを開始しました');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  const sharedScope = (radioName: string) => (
    <ScopeFields tree={tree} scope={scope} setScope={setScope} {...scopeState} disabled={Boolean(busy)} radioName={radioName} />
  );

  return (
    <>
      {contributionId === 'publishing.export.plaintext' && (
        <Section>
          <Help>選択した範囲の保存済み本文をテキストファイルに書き出します。読者への受け渡しはファイルを取得した後に行います。</Help>
          {sharedScope('publishing-plaintext-scope')}
          <Section title="原稿記法">
            {(
              [
                ['raw', 'そのまま'],
                ['plain', '除去（ルビ・傍点）'],
                ['kakuyomu', 'カクヨム向け'],
                ['narou', 'なろう向け'],
              ] as const
            ).map(([value, label]) => (
              <Choice
                key={value}
                type="radio"
                name="publishing-plaintext-markup"
                checked={mode === value}
                onChange={() => setMode(value)}
                label={label}
              />
            ))}
          </Section>
          <Actions>
            <Button
              tone="primary"
              disabled={Boolean(busy) || empty}
              onClick={() =>
                void exportFile(
                  'publishing.export.plaintext',
                  {
                    ...exportInput,
                    stripMarkup: mode === 'plain',
                    ...(mode === 'kakuyomu' || mode === 'narou' ? { dialect: mode } : {}),
                  },
                  '選択した範囲を書き出します。本文をダウンロードしてよいですか？',
                )
              }
            >
              {busy ? '書き出し中…' : 'テキストをダウンロード'}
            </Button>
          </Actions>
          {empty && tree !== null ? <Help>選択した範囲に本文がありません。範囲を変えてください。</Help> : null}
          <Status error={error || treeError} status={status} />
        </Section>
      )}

      {contributionId === 'publishing.export.epub' && <EpubPanel context={context} tree={tree} treeError={treeError} />}

      {contributionId === 'publishing.export.vertical-print' && (
        <Section title="印刷範囲と組版">
          <Help>選択した範囲の保存済み本文を縦書きで確認できます。PDF ファイルの作成はブラウザーの印刷画面で行います。</Help>
          <ScopeFields
            tree={tree}
            scope={verticalScope}
            setScope={setVerticalScope}
            {...verticalScopeState}
            disabled={Boolean(busy)}
            radioName="publishing-vertical-scope"
          />
          <Field label="組版">
            <SelectInput value={preset} onChange={event => setPreset(event.target.value)}>
              {(['bunko', 'standard', 'wide'] as const).map(item => (
                <option key={item} value={item}>
                  {item === 'bunko' ? '文庫判' : item === 'standard' ? '標準' : 'ゆったり'}
                </option>
              ))}
            </SelectInput>
          </Field>
          <Actions>
            <Button disabled={Boolean(busy) || verticalEmpty} onClick={() => void makePreview(false)}>
              プレビュー
            </Button>
            <Button tone="primary" disabled={Boolean(busy) || verticalEmpty} onClick={() => void makePreview(true)}>
              印刷 / PDF
            </Button>
          </Actions>
          {verticalEmpty && tree !== null ? <Help>選択した範囲に本文がありません。範囲を変えてください。</Help> : null}
          {preview !== null && (
            // The vertical layout is the function of this preview (a measured print format), not a theme color or size.
            <article aria-label="縦書き印刷プレビュー" style={previewLayout(preset)}>
              {preview ? <ManuscriptText text={preview} /> : '対象範囲に本文がありません'}
            </article>
          )}
          <Status error={error || treeError} status={status} />
        </Section>
      )}
    </>
  );

  async function makePreview(print: boolean) {
    setBusy('publishing.export.vertical-print');
    setError('');
    setStatus('');
    try {
      if (print && !window.confirm('選択した範囲を印刷します。印刷ダイアログを開きますか？')) return;
      const data = await invoke(context, 'publishing.export.vertical-print', verticalInput);
      const text = String(data.text ?? '');
      setPreview(text);
      setStatus(text ? (print ? '印刷ダイアログを開きます' : 'プレビューを表示しました') : '対象範囲に本文がありません');
      if (print && text) {
        requestAnimationFrame(() => {
          const printStyle = document.createElement('style');
          printStyle.dataset.publishingPrint = 'true';
          printStyle.textContent =
            "@media print { body * { visibility: hidden !important; } [aria-label='縦書き印刷プレビュー'], [aria-label='縦書き印刷プレビュー'] * { visibility: visible !important; } [aria-label='縦書き印刷プレビュー'] { position: absolute; inset: 0; max-height: none !important; overflow: visible !important; } }";
          document.head.append(printStyle);
          document.body.classList.add('publishing-vertical-printing');
          const cleanup = () => {
            document.body.classList.remove('publishing-vertical-printing');
            printStyle.remove();
            window.removeEventListener('afterprint', cleanup);
          };
          window.addEventListener('afterprint', cleanup);
          window.print();
          window.setTimeout(cleanup, 1000);
        });
      }
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }
}

function EpubPanel({ context, tree, treeError }: { context: BrowserModuleContext; tree: ProjectTree | null; treeError: string }) {
  const { volumeId, setVolumeId, chapterId, setChapterId } = useScopeIds(tree);
  const [scope, setScope] = useState<'all' | 'volume' | 'chapter'>('all');
  const [cover, setCover] = useState(false);
  const [coverPath, setCoverPath] = useState(DEFAULT_COVER);
  const [appendix, setAppendix] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const id = scope === 'volume' ? volumeId : scope === 'chapter' ? chapterId : undefined;
  const empty = !scopeCount(tree, scope, id);
  async function download() {
    if (!window.confirm('選択した範囲から EPUB3 ファイルを作成してダウンロードします。続けますか？')) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const data = await invoke(context, 'publishing.export.epub', {
        scope,
        ...(id ? { id } : {}),
        ...(cover ? { coverPath: coverPath.trim() || DEFAULT_COVER } : {}),
        includeBibleAppendix: appendix,
      });
      downloadBase64(String(data.filename), String(data.contentBase64), String(data.mediaType));
      setStatus('ダウンロードを開始しました');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="本文の範囲・表紙・付録">
      <Help>
        選択した範囲の保存済み本文を、目次・ルビ・傍点を含む EPUB3
        ファイルに書き出します。読者への受け渡しはファイルを取得した後に行います。
      </Help>
      <ScopeFields
        tree={tree}
        scope={scope}
        setScope={setScope}
        volumeId={volumeId}
        setVolumeId={setVolumeId}
        chapterId={chapterId}
        setChapterId={setChapterId}
        disabled={busy}
        radioName="publishing-epub-scope"
      />
      <Choice type="checkbox" checked={cover} onChange={event => setCover(event.target.checked)} label="表紙を含める" />
      {cover ? (
        <Field label="表紙ファイルの場所">
          <TextInput value={coverPath} onChange={event => setCoverPath(event.target.value)} spellCheck={false} />
          <Help>作品の保存場所からの相対パスです。ファイルが無ければ表紙なしで出力します。</Help>
        </Field>
      ) : null}
      <Choice
        type="checkbox"
        checked={appendix}
        onChange={event => setAppendix(event.target.checked)}
        label="図鑑付録（登場人物・設定・場所）を含める"
      />
      {appendix ? <Help>図鑑付録を含める設定です。本文とは別に付録の内容も確認してから渡してください。</Help> : null}
      <Actions>
        <Button tone="primary" disabled={busy || empty} onClick={() => void download()}>
          {busy ? '書き出し中…' : 'EPUB をダウンロード'}
        </Button>
      </Actions>
      {empty && tree !== null ? <Help>選択した範囲に本文がありません。範囲を変えてください。</Help> : null}
      <Status error={error || treeError} status={status} />
    </Section>
  );
}

function EpisodeMapPanel({ context, tree }: { context: BrowserModuleContext; tree: ProjectTree | null }) {
  const part = usePart();
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const selectedEpisode = episodes.find(episode => episode.id === selected) ?? null;
  useEffect(() => {
    if (readState !== 'loading') return;
    let alive = true;
    void invoke(context, 'publishing.episodes.read', {})
      .then(data => {
        if (!alive) return;
        if (!Array.isArray(data.episodes)) throw new Error('公開回を読み込めませんでした。');
        const loaded = data.episodes as Episode[];
        setEpisodes(loaded);
        setSelected(loaded[0]?.id ?? '');
        setReadState('ready');
      })
      .catch(cause => {
        if (alive) {
          setError(messageOf(cause));
          setReadState('error');
        }
      });
    return () => {
      alive = false;
    };
  }, [context, readState]);

  function patchSelected(patch: Partial<Episode>) {
    setEpisodes(items => items.map(item => (item.id === selected ? { ...item, ...patch } : item)));
    setStatus('');
  }
  function addEpisode() {
    const defaultChapter = tree?.volumes[0]?.chapters[0];
    if (readState !== 'ready' || !defaultChapter) return;
    const episode = {
      id: `pe-${crypto.randomUUID().slice(0, 8)}`,
      number: Math.max(0, ...episodes.map(item => item.number)) + 1,
      title: '',
      scope: 'chapter' as const,
      scopeId: defaultChapter.id,
    };
    setEpisodes(items => [...items, episode]);
    setSelected(episode.id);
  }
  async function save() {
    if (readState !== 'ready' || busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const data = await invoke(context, 'publishing.episodes.propose', { episodes });
      if (Array.isArray(data.episodes)) setEpisodes(data.episodes as Episode[]);
      setStatus('変更をレビューに追加しました。作者が承認して適用すると反映されます。');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  const availableVolumes = tree?.volumes ?? [];
  const selectedVolume =
    selectedEpisode?.scope === 'volume'
      ? selectedEpisode.scopeId
      : (availableVolumes.find(volume => volume.chapters.some(chapter => chapter.id === selectedEpisode?.scopeId))?.id ?? '');
  const selectedChapters = availableVolumes.find(volume => volume.id === selectedVolume)?.chapters ?? [];
  const sceneChoices = selectedChapters.find(chapter => chapter.id === selectedEpisode?.scopeId)?.scenes ?? [];
  return (
    <Section title="話数と巻・章の対応">
      <Help>投稿サイトの話数と巻・章の対応を保存します。公開日は原稿メタデータとして保持されます。</Help>
      <Section title="公開回">
        {readState !== 'ready' ? (
          readState === 'loading' ? (
            <Help>公開回を読み込んでいます。</Help>
          ) : (
            <Actions>
              <Button
                onClick={() => {
                  setError('');
                  setReadState('loading');
                }}
              >
                再試行
              </Button>
            </Actions>
          )
        ) : episodes.length ? (
          <ul className={part('list')}>
            {episodes.map(episode => (
              <li key={episode.id} className={part('item')}>
                <Button aria-pressed={episode.id === selected} onClick={() => setSelected(episode.id)}>
                  第{episode.number}話{episode.title ? ` · ${episode.title}` : ''}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <Help>公開回はまだありません。「追加」から作成できます。</Help>
        )}
        <Actions>
          <Button disabled={readState !== 'ready' || busy || !tree?.volumes.some(volume => volume.chapters.length)} onClick={addEpisode}>
            追加
          </Button>
          <Button
            disabled={readState !== 'ready' || busy || !selected}
            onClick={() => {
              const next = episodes.filter(episode => episode.id !== selected);
              setEpisodes(next);
              setSelected(next[0]?.id ?? '');
            }}
          >
            選択した公開回を削除
          </Button>
        </Actions>
        {tree !== null && !tree.volumes.some(volume => volume.chapters.length) ? <Help>章がないため追加できません。</Help> : null}
      </Section>
      {readState === 'ready' && selectedEpisode !== null ? (
        <Section title="選択中の公開回">
          <Field label="話数">
            <TextInput
              type="number"
              min={1}
              value={selectedEpisode.number}
              onChange={event => patchSelected({ number: Math.max(1, Number(event.target.value) || 1) })}
            />
          </Field>
          <Field label="タイトル">
            <TextInput value={selectedEpisode.title} onChange={event => patchSelected({ title: event.target.value })} />
          </Field>
          <Field label="公開日">
            <TextInput
              type="date"
              value={selectedEpisode.publishedAt?.slice(0, 10) ?? ''}
              onChange={event => patchSelected({ publishedAt: event.target.value || null })}
            />
          </Field>
          <Field label="範囲">
            <SelectInput
              value={selectedEpisode.scope}
              onChange={event => {
                const nextScope = event.target.value as 'volume' | 'chapter';
                const nextVolume = availableVolumes[0];
                patchSelected({
                  scope: nextScope,
                  scopeId: nextScope === 'volume' ? (nextVolume?.id ?? '') : (nextVolume?.chapters[0]?.id ?? ''),
                  sceneIds: null,
                });
              }}
            >
              <option value="volume">巻</option>
              <option value="chapter">章</option>
            </SelectInput>
          </Field>
          {selectedEpisode.scope === 'volume' ? (
            <Field label="巻">
              <SelectInput
                value={selectedEpisode.scopeId}
                onChange={event => patchSelected({ scopeId: event.target.value, sceneIds: null })}
              >
                {availableVolumes.map(volume => (
                  <option key={volume.id} value={volume.id}>
                    {volume.title}
                  </option>
                ))}
              </SelectInput>
            </Field>
          ) : (
            <>
              <Field label="巻">
                <SelectInput
                  value={selectedVolume}
                  onChange={event => {
                    const volume = availableVolumes.find(item => item.id === event.target.value);
                    patchSelected({ scopeId: volume?.chapters[0]?.id ?? '', sceneIds: null });
                  }}
                >
                  {availableVolumes.map(volume => (
                    <option key={volume.id} value={volume.id}>
                      {volume.title}
                    </option>
                  ))}
                </SelectInput>
              </Field>
              <Field label="章">
                <SelectInput
                  value={selectedEpisode.scopeId}
                  onChange={event => patchSelected({ scopeId: event.target.value, sceneIds: null })}
                >
                  {selectedChapters.map(chapter => (
                    <option key={chapter.id} value={chapter.id}>
                      {chapter.title}
                    </option>
                  ))}
                </SelectInput>
              </Field>
              {sceneChoices.length > 0 ? (
                <Section title="シーン注釈">
                  {sceneChoices.map(scene => {
                    const current = selectedEpisode.sceneIds ?? [];
                    return (
                      <Choice
                        key={scene.id}
                        type="checkbox"
                        checked={current.includes(scene.id)}
                        onChange={() => {
                          const next = current.includes(scene.id) ? current.filter(id => id !== scene.id) : [...current, scene.id];
                          patchSelected({ sceneIds: next.length ? next : null });
                        }}
                        label={scene.title}
                      />
                    );
                  })}
                </Section>
              ) : null}
            </>
          )}
        </Section>
      ) : null}
      <Actions>
        <Button
          data-action="publishing.episodes.propose"
          tone="primary"
          disabled={readState !== 'ready' || busy}
          onClick={() => void save()}
        >
          {busy ? '保存中…' : 'レビューに保存'}
        </Button>
      </Actions>
      <Status error={error} status={status} />
    </Section>
  );
}

function ShareLinksPanel({ context, tree }: { context: BrowserModuleContext; tree: ProjectTree | null }) {
  const part = usePart();
  const [shares, setShares] = useState<ShareInfo[]>([]);
  const [kind, setKind] = useState<'volume' | 'chapter' | 'scene'>('chapter');
  const [scopeId, setScopeId] = useState('');
  const [label, setLabel] = useState('');
  const [hours, setHours] = useState('24');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  // The URL is shown once, so it outlives this panel's mount in the host's memory for this work (never persisted).
  const [revealed, setRevealedState] = useState(() => (context.memory?.get(REVEALED_SHARE) as RevealedShare | undefined) ?? null);
  const setRevealed = (value: RevealedShare | null) => {
    if (value) context.memory?.set(REVEALED_SHARE, value);
    else context.memory?.delete(REVEALED_SHARE);
    setRevealedState(value);
  };
  const readerOrigin = publicReaderOrigin({ currentOrigin: window.location.origin });
  const targets = useMemo(() => {
    const volumes = tree?.volumes ?? [];
    return {
      volume: volumes.map(({ id, title }) => ({ id, title })),
      chapter: volumes.flatMap(volume =>
        volume.chapters.map(chapter => ({
          id: chapter.id,
          title: `${volume.title} / ${chapter.title}`,
        })),
      ),
      scene: [
        ...(tree?.rootScenes ?? []).map(scene => ({ id: scene.id, title: `作品直下 / ${scene.title}` })),
        ...volumes.flatMap(volume =>
          volume.chapters.flatMap(chapter =>
            chapter.scenes.map(scene => ({
              id: scene.id,
              title: `${volume.title} / ${chapter.title} / ${scene.title}`,
            })),
          ),
        ),
      ],
    };
  }, [tree]);
  const options = targets[kind];

  const reload = useCallback(async () => {
    const data = await invoke(context, 'publishing.shares.list', {});
    setShares(Array.isArray(data.shares) ? (data.shares as ShareInfo[]) : []);
  }, [context]);
  useEffect(() => {
    void reload().catch(cause => setError(messageOf(cause)));
  }, [reload]);
  useEffect(() => {
    if (options.some(item => item.id === scopeId)) return;
    setScopeId(options[0]?.id ?? '');
  }, [options, scopeId]);

  async function create() {
    const target = options.find(item => item.id === scopeId);
    if (!target) {
      setError('共有範囲を選択してください');
      return;
    }
    if (!readerOrigin) {
      setError('公開読者サイトのHTTPS URLが未設定のため、配布用リンクを作成できません。');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    setRevealed(null);
    try {
      // A returned failure is a known outcome; only a lost response leaves the result unknown.
      const result = await context.invoke('publishing.shares.create', { kind, id: scopeId, label, expiresInHours: Number(hours) });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      const data = result.data as Record<string, unknown>;
      const token = String(data.token);
      const url = publicReaderUrl(readerOrigin, context.snapshot.projectId, token);
      setRevealed({ url, proposalId: String(data.proposalId), target: target.title });
      setStatus('リンク発行の提案を作成しました。');
      setLabel('');
      await reload().catch(cause => setError(messageOf(cause)));
    } catch (cause) {
      setError(`リンク発行の結果を確認できません。レビューと共有リンク一覧で対象を確認してください。 ${messageOf(cause)}`);
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    if (!window.confirm('この共有リンクを失効する変更をレビューに追加しますか？')) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await invoke(context, 'publishing.shares.revoke', { id });
      setStatus('リンク失効の提案を作成しました。承認して適用すると、以後のリンク経由の閲覧が止まります。');
      await reload();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="リンクの発行・失効を提案">
      <Help>
        読者は有効期限まで、選択した範囲の保存済み本文を閲覧できます。公開中に原稿を保存すると、読者がアクセスしたときの本文も変わります。
      </Help>
      <Help>リンクが失効すると、以後のリンク経由の閲覧が止まります。読者がすでに保存したコピーは手元に残ります。</Help>
      {!readerOrigin && <Status error="公開読者サイトのHTTPS URLが未設定のため、配布用リンクを作成できません。" status="" />}
      {revealed !== null ? (
        <Section title={`発行提案中：${revealed.target}`}>
          <Help>
            提案作成時点では読者はまだ開けません。「レビュー」作業面で今回の提案を承認・適用し、共有リンク一覧が「公開済み」になったことを確認してから渡してください。
          </Help>
          <Help>URLは今回だけ表示されます。閉じる前に控えてください。</Help>
          <code className={part('endpoint')}>{revealed.url}</code>
          <Actions>
            <Button onClick={() => setRevealed(null)}>閉じる</Button>
          </Actions>
        </Section>
      ) : null}
      <form
        className={part('stack')}
        onSubmit={event => {
          event.preventDefault();
          void create();
        }}
      >
        {tree !== null ? <Help>作品：{tree.title}</Help> : null}
        <Field label="範囲">
          <SelectInput value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
            <option value="volume">巻</option>
            <option value="chapter">章</option>
            <option value="scene">節</option>
          </SelectInput>
        </Field>
        <Field label="対象">
          <SelectInput value={scopeId} onChange={event => setScopeId(event.target.value)} disabled={!options.length}>
            {options.map(item => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </SelectInput>
        </Field>
        {tree !== null && !options.length ? <Help>この範囲に対象がありません。別の範囲を選んでください。</Help> : null}
        <Field label="表示名">
          <TextInput
            ref={control => control?.setCustomValidity(codePointLimitMessage(label.trim(), SHARE_LABEL_MAX_LENGTH))}
            value={label}
            onChange={event => setLabel(event.target.value)}
          />
        </Field>
        <Field label="提案作成からの有効時間（時間）">
          <TextInput type="number" required min={1} max={87600} value={hours} onChange={event => setHours(event.target.value)} />
        </Field>
        <Help>
          発行予定：{tree?.title ?? '作品を確認中'}／{options.find(item => item.id === scopeId)?.title ?? '範囲未選択'}
          。有効時間は提案作成時点から{hours || '未設定'}
          時間です。承認・適用するまで読者は開けません。公開後は作品に保存した本文の更新が閲覧に反映されます。作者用ノートと選択範囲外の本文は公開されません。
        </Help>
        <Actions>
          <button
            data-action="publishing.shares.create"
            type="submit"
            className={part('primary')}
            disabled={busy || !readerOrigin || !options.some(item => item.id === scopeId)}
          >
            {busy ? '準備中…' : 'リンク発行の提案を作成'}
          </button>
        </Actions>
      </form>
      <Section title="発行済みのリンク">
        {shares.length ? (
          <ul className={part('list')}>
            {shares.map(share => {
              const scope = share.scope;
              const title =
                typeof scope === 'string'
                  ? (Object.values(targets)
                      .flat()
                      .find(item => item.id === scope)?.title ?? '対象を確認できません')
                  : scope.kind === 'project'
                    ? (tree?.title ?? '作品全体')
                    : (targets[scope.kind].find(item => item.id === scope.id)?.title ?? '対象を確認できません');
              const state = share.revokedAt ? '失効済み' : share.active ? '公開済み' : '期限切れ';
              return (
                <li key={share.id} className={part('item')}>
                  <strong>{share.label || title}</strong>
                  <span>{title}</span>
                  <span>
                    {state} · 期限 {new Date(share.expiresAt).toLocaleString('ja-JP')}
                  </span>
                  {!share.revokedAt && (
                    <Actions>
                      <Button data-action="publishing.shares.revoke" disabled={busy} onClick={() => void revoke(share.id)}>
                        失効の提案を作成
                      </Button>
                    </Actions>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <Help>発行済みのリンクはまだありません。</Help>
        )}
      </Section>
      <Status error={error} status={status} />
    </Section>
  );
}

function Status({ error, status }: { error: string; status: string }) {
  const part = usePart();
  return (
    <>
      {error !== '' ? (
        <output role="alert" className={part('status')}>
          {error}
        </output>
      ) : null}
      {status !== '' ? <output className={part('status')}>{status}</output> : null}
    </>
  );
}

function SettingsView({ contributionId, context }: { contributionId: string; context: BrowserModuleContext }) {
  const { tree, treeError } = usePublishingContext(context);
  const part = useCallback((name: BrowserPanelFormPart) => context.formClass?.(name) ?? '', [context]);
  return (
    <PartClass.Provider value={part}>
      <div className={part('stack')}>
        {contributionId.startsWith('publishing.export.') && (
          <ExportPanels contributionId={contributionId} context={context} tree={tree} treeError={treeError} />
        )}
        {!contributionId.startsWith('publishing.export.') && treeError !== '' ? <Status error={treeError} status="" /> : null}
        {contributionId === 'publishing.episode-map' && <EpisodeMapPanel context={context} tree={tree} />}
        {contributionId === 'publishing.share-links' && <ShareLinksPanel context={context} tree={tree} />}
      </div>
    </PartClass.Provider>
  );
}

/** Only a missing share or scene says so; any other failure is a read that did not complete. */
const isUnavailable = (cause: unknown) => (cause as { status?: unknown } | null)?.status === 404;

function ShareReaderView({ source, host }: { source: PublicShareReaderSource; host: PublicViewHost }) {
  const part = (name: BrowserPanelFormPart) => host.formClass(name);
  const command = (id: string, args: Record<string, string>, label: string, request: () => unknown, blocked: string | null = null) =>
    host.command({ id, args, label, blocked, request });
  const [metadata, setMetadata] = useState<PublicShareReaderIndex | null>(null);
  const [scene, setScene] = useState<PublicShareReaderScene | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sceneId, setSceneId] = useState('');
  const alive = useRef(true);
  // The entry last tried takes focus on failure; the entry of the scene on screen is where its reader returns.
  const attempted = useRef<HTMLButtonElement | null>(null);
  const shown = useRef<HTMLButtonElement | null>(null);
  // Commands are bound during render, so the entries they act on live in one map rather than per-render refs.
  const entries = useRef(new Map<string, HTMLButtonElement>());
  const sceneHeading = useRef<HTMLHeadingElement>(null);
  // Opening a scene moves the reader to its text; a failed one returns to the entry that was chosen.
  useEffect(() => {
    if (scene) sceneHeading.current?.focus();
  }, [scene]);
  useEffect(() => {
    if (!busy && error) attempted.current?.focus();
  }, [busy, error]);
  useEffect(() => {
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, nofollow';
    document.head.appendChild(robots);
    const referrer = document.createElement('meta');
    referrer.name = 'referrer';
    referrer.content = 'no-referrer';
    document.head.appendChild(referrer);
    return () => {
      robots.remove();
      referrer.remove();
    };
  }, []);
  useEffect(() => {
    let alive = true;
    void source
      .loadIndex()
      .then(data => {
        if (alive) setMetadata(data);
      })
      .catch((cause: unknown) => {
        if (alive)
          setError(
            isUnavailable(cause) ? '共有リンクは無効か、期限切れです。' : '共有内容を読み込めませんでした。通信状態を確認してください。',
          );
      });
    return () => {
      alive = false;
    };
  }, [source]);
  async function openScene(id: string, trigger: HTMLButtonElement) {
    attempted.current = trigger;
    setBusy(true);
    setError('');
    try {
      const next = await source.loadScene(id);
      shown.current = trigger;
      setSceneId(id);
      setScene(next);
    } catch (cause) {
      if (alive.current)
        setError(
          isUnavailable(cause) ? 'このシーンは共有範囲にありません。' : 'シーンを読み込めませんでした。通信状態を確認してください。',
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const tree = metadata?.tree ?? [];
  const rootScenes = metadata?.rootScenes ?? [];
  const sceneLinks = (items: readonly PublicShareReaderSceneLink[]) => (
    <ul className={part('list')}>
      {items.map(item => {
        const open = command(
          'PUB-01.A',
          { sceneId: item.id },
          item.title,
          () => {
            const trigger = entries.current.get(item.id);
            return trigger ? openScene(item.id, trigger) : undefined;
          },
          busy ? 'シーンを読み込んでいます。' : null,
        );
        return (
          <li key={item.id} className={part('item')}>
            <button
              ref={element => {
                if (element) entries.current.set(item.id, element);
              }}
              type="button"
              className={part('secondary')}
              aria-current={item.id === sceneId ? 'true' : undefined}
              disabled={busy}
              onClick={open}
            >
              {item.title}
            </button>
          </li>
        );
      })}
    </ul>
  );
  const reload = command('PUB-01.A', { action: 'reload' }, '再読み込み', () => window.location.reload());
  const backToContents = command('PUB-01.A', { action: 'back-to-contents' }, '目次へ戻る', () => shown.current?.focus());
  return (
    <main style={{ maxWidth: 760, margin: '2rem auto', padding: '0 1rem', lineHeight: 1.8, overflowWrap: 'anywhere' }}>
      <h1>{String(metadata?.label ?? '共有された原稿')}</h1>
      {metadata ? (
        <p>読み取り専用の共有です。期限: {new Date(String(metadata.expiresAt)).toLocaleString('ja-JP')}</p>
      ) : error === '' ? (
        <p role="status">共有内容を確認しています…</p>
      ) : (
        <>
          <p role="alert">{error}</p>
          <p>通信を確認して再読み込みするか、共有した方に新しいリンクを依頼してください。</p>
          <button type="button" className={part('secondary')} onClick={reload}>
            再読み込み
          </button>
        </>
      )}
      {rootScenes.length > 0 && (
        <section aria-label="作品直下のシーン">
          <h2>作品直下</h2>
          {sceneLinks(rootScenes)}
        </section>
      )}
      {tree.map(volume => (
        <section key={volume.volume.title}>
          <h2>{volume.volume.title}</h2>
          {volume.chapters.map(chapter => (
            <div key={chapter.chapter.title}>
              <h3>{chapter.chapter.title}</h3>
              {sceneLinks(chapter.scenes)}
            </div>
          ))}
        </section>
      ))}
      {Boolean(busy) && <p role="status">シーンを読み込んでいます…</p>}
      {metadata && error !== '' ? <p role="alert">{error}</p> : null}
      {scene !== null ? (
        <article style={{ whiteSpace: 'pre-wrap' }}>
          <h2 ref={sceneHeading} tabIndex={-1}>
            {scene.title}
          </h2>
          <ManuscriptText text={scene.body} />
          <button type="button" className={part('secondary')} onClick={backToContents}>
            目次へ戻る
          </button>
        </article>
      ) : null}
    </main>
  );
}

function MountView({ contributionId, context }: { contributionId: string; context: BrowserModuleContext }) {
  return <SettingsView contributionId={contributionId} context={context} />;
}

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId: string, element: HTMLElement, context: BrowserModuleContext): Promise<() => void> {
    const root = createRoot(element);
    root.render(createElement(MountView, { contributionId, context }));
    return () => root.unmount();
  },
  async mountPublic(
    viewId: string,
    element: HTMLElement,
    _request: Request,
    source?: PublicShareReaderSource,
    host?: PublicViewHost,
  ): Promise<() => void> {
    if (viewId !== 'share') throw new Error('Unknown public publishing view');
    if (!source || !host) throw new Error('Invalid publication share route');
    const root = createRoot(element);
    root.render(createElement(ShareReaderView, { source, host }));
    return () => root.unmount();
  },
};
