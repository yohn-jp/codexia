import type { ActionResult, BrowserModuleContext, BrowserModuleDefinition, SnapshotId } from '@codexia/contracts';
import type { NotesBlock, NotesSection, StructuredNotes } from '@codexia/contracts/story-notes';
import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readStoryNotes } from './notes.js';

type Entity = {
  id: string;
  type: string;
  name?: string;
  status?: string;
  aliases?: string[];
  tags?: string[];
  raw: Record<string, unknown>;
  revision?: string;
  filePath?: string;
};
type SeriesOverlay = {
  entities: Entity[];
  workEntities: Entity[];
  bibleEntities: Entity[];
  workSnapshot: SnapshotId;
  bibleSnapshot: SnapshotId;
};
type SceneContext = {
  scene: Entity;
  sceneRevision?: string;
  appears: Entity[];
  mentions: Entity[];
  items: Entity[];
  threadsPlanted: Entity[];
  threadsAdvanced: Entity[];
  manuscriptBody?: string;
};
type VolumeTree = Array<{ volume: Entity; chapters: Array<{ chapter: Entity; scenes: Entity[] }> }>;
type ReorderTarget = { kind: 'chapter'; volumeId: string } | { kind: 'scene'; volumeId: string; chapterId: string };
type ThreadLifecycleResult = {
  snapshots: Array<{
    threadId: string;
    state: 'unset' | 'planted' | 'recalled' | 'resolved';
    mentions: Array<{ sceneId: string; matchedKeywords: string[]; via: 'keyword' | 'embedding' }>;
    plantedSceneId?: string;
    recalledSceneIds: string[];
    resolvedSceneId?: string;
    scenesSinceLastMention: number;
  }>;
  warnings: Array<{ threadId: string; code: string; message: string; severity: 'warning'; filePath?: string }>;
};
type ReaderKnowledgeModel = {
  chapterId: string;
  disclosures: Array<{ sceneId: string; order: number; entityId: string; disclosureKind: string; evidence: string; source: string }>;
  knowledgeGaps: Array<{
    kind: string;
    characterId: string;
    entityId: string;
    characterKnewAtSceneId: string | null;
    readerDisclosedAtSceneId: string | null;
  }>;
  forgetRisks: Array<{
    threadId: string;
    plantedSceneId?: string;
    resolvedSceneId?: string;
    sceneDistance: number;
    disclosureCountBetween: number;
    forgetRisk: number;
  }>;
  firstReadReaction: null;
};
type StoryMap = { nodes: Array<{ id: string; name: string }>; edges: Array<{ from: string; to: string; kind: string; days?: number }> };
type StoryTimelineEntry = {
  sceneId: string;
  order: number;
  title: string;
  cumulativeDayOffset: number | null;
  deltaFromPrevious: number | null;
  relation: string;
  confidence: string;
  expressionSurfaces: string[];
  locationName?: string;
  chapterName?: string;
  characters?: Array<{ id: string; name: string }>;
};
type WorldStateWorkbench = {
  scenes: Entity[];
  events: Array<{
    sceneId: string;
    order: number;
    kind: string;
    subject: string;
    object?: string | null;
    payload?: Record<string, unknown>;
  }>;
  proposals: Array<{ id: string; status: string; event: Record<string, unknown>; history?: Array<Record<string, unknown>> }>;
};
type ZukanSuggestion = {
  id: string;
  entityId: string;
  entityName?: string;
  entityRevision?: string;
  blockPath: string;
  proposedText: string;
  evidence: Array<{ quote: string; sceneId?: string }>;
  source: string;
  kind: string | null;
  createdAt: string;
};

const panelStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '0.75rem',
  minInlineSize: 0,
  padding: '0.9rem',
  overflowWrap: 'anywhere',
};
const boundedControl: React.CSSProperties = { maxInlineSize: '100%', minInlineSize: 0 };
function fieldProps(context: BrowserModuleContext, part: 'field' | 'text' | 'select') {
  return { className: context.formClass?.(part), style: boundedControl };
}
const rowStyle: React.CSSProperties = { display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' };
const mutedStyle: React.CSSProperties = { opacity: 0.72, fontSize: '0.9em' };
const buttonStyle: React.CSSProperties = { minHeight: '2.25rem', padding: '0.35rem 0.65rem' };

const storyTerms: Record<string, string> = {
  character: '人物',
  location: '場所',
  item: '小道具',
  faction: '組織・集団',
  event: '出来事',
  thread: '伏線',
  scene: 'シーン',
  chapter: '章',
  volume: '巻',
  arc: '物語の筋',
  lore: '世界設定',
  dialogue_sketch: '会話の下書き',
  manuscript: '原稿',
  note: 'メモ',
  reader: '読者',
  author: '作者',
  related: '関連',
  affiliated: '所属',
  plants: '伏線を張る',
  advances: '伏線を進める',
  payoff: '伏線の回収',
  planted: '提示済み',
  unset: '未設定',
  resolved: '回収済み',
  recalled: '再登場',
  estimated: '推定',
  confirmed: '確定',
  unknown: '不明',
  appears: '登場',
  mentions: '言及',
  keyword: 'キーワード',
  embedding: '意味の類似',
  acquaintance: '面識',
  ownership: '所有',
  knowledge: '知識',
  attribute: '属性',
  rank: '地位',
  affiliation: '所属',
  life: '生死',
  sandbox: '試作',
  habit: '習慣',
  proposed: '提案中',
  approved: '承認済み',
  rejected: '却下',
  stale: '要再確認',
  superseded: '更新済み',
  held: '保留',
  exception: '例外扱い',
  open: '未確認',
  warning: '注意',
  error: 'エラー',
  rule: '規則に基づく判定',
  candidate: '候補',
  approve: '承認',
  reject: '却下',
  update: '変更',
  create: '作成',
};
function storyTerm(value: string): string {
  return (Object.hasOwn(storyTerms, value) ? storyTerms[value] : undefined) ?? value;
}

type EditableField = { key: string; label: string; kind?: 'text' | 'textarea' | 'list' | 'number' };
type RelationChoice = { kind: string; targetType?: string };
function relationChoicesFor(entityType: string): RelationChoice[] {
  if (entityType === 'scene')
    return [
      { kind: 'plants', targetType: 'thread' },
      { kind: 'advances', targetType: 'thread' },
      { kind: 'payoff', targetType: 'thread' },
      { kind: 'related' },
    ];
  if (entityType === 'thread')
    return [{ kind: 'planted', targetType: 'scene' }, { kind: 'payoff', targetType: 'scene' }, { kind: 'related' }];
  if (entityType === 'character' || entityType === 'faction') return [{ kind: 'related' }, { kind: 'affiliated' }];
  return [{ kind: 'related' }];
}
const EDITABLE_FIELDS: Record<string, EditableField[]> = {
  character: [
    { key: 'aliases', label: '別名', kind: 'list' },
    { key: 'status', label: '状態' },
    { key: 'folder', label: 'フォルダー' },
  ],
  location: [
    { key: 'region', label: '地域' },
    { key: 'description', label: '説明', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  item: [
    { key: 'category', label: '分類' },
    { key: 'owner', label: '所有者のID' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  faction: [
    { key: 'leader', label: '代表者のID' },
    { key: 'members', label: '所属人物のID', kind: 'list' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  event: [
    { key: 'date', label: '作中の日付' },
    { key: 'location', label: '場所のID' },
    { key: 'summary', label: 'あらすじ', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  thread: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '回収するシーンのID' },
    { key: 'keywords', label: 'キーワード', kind: 'list' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  scene: [
    { key: 'title', label: 'タイトル' },
    { key: 'goal', label: 'シーンの目的', kind: 'textarea' },
    { key: 'conflict', label: '葛藤', kind: 'textarea' },
    { key: 'date', label: '作中の日付' },
    { key: 'pov', label: '視点人物のID' },
    { key: 'location', label: '場所のID' },
    { key: 'appears', label: '登場する設定項目のID', kind: 'list' },
    { key: 'mentions', label: '言及する設定項目のID', kind: 'list' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  chapter: [
    { key: 'title', label: 'タイトル' },
    { key: 'summary', label: 'あらすじ', kind: 'textarea' },
    { key: 'order', label: '並び順', kind: 'number' },
  ],
  volume: [
    { key: 'title', label: 'タイトル' },
    { key: 'summary', label: 'あらすじ', kind: 'textarea' },
    { key: 'order', label: '並び順', kind: 'number' },
  ],
  arc: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '結末' },
    { key: 'threads', label: '伏線のID', kind: 'list' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  lore: [
    { key: 'aliases', label: '別名', kind: 'list' },
    { key: 'summary', label: 'あらすじ', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  dialogue_sketch: [
    { key: 'title', label: 'タイトル' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
};

function patchSectionTree(sections: NotesSection[], path: number[], update: (section: NotesSection) => NotesSection): NotesSection[] {
  const [head, ...rest] = path;
  if (head === undefined) return sections;
  return sections.map((section, index) =>
    index !== head ? section : rest.length ? { ...section, children: patchSectionTree(section.children, rest, update) } : update(section),
  );
}

function StructuredNotesEditor({ value, onChange }: { value: StructuredNotes; onChange: (next: StructuredNotes) => void }) {
  const updateLead = (index: number, update: (block: NotesBlock) => NotesBlock) =>
    onChange({
      ...value,
      lead: value.lead.map((block, blockIndex) => (blockIndex === index ? update(block) : block)),
    });
  const updateSectionBlock = (path: number[], index: number, update: (block: NotesBlock) => NotesBlock) =>
    onChange({
      ...value,
      sections: patchSectionTree(value.sections, path, section => ({
        ...section,
        body: section.body.map((block, blockIndex) => (blockIndex === index ? update(block) : block)),
      })),
    });
  const renderBlocks = (blocks: NotesBlock[], update: (index: number, change: (block: NotesBlock) => NotesBlock) => void, prefix: string) =>
    blocks.map((block, index) =>
      block.type === 'paragraph' ? (
        <label key={`${prefix}-${index}`} style={{ display: 'grid', gap: '0.2rem' }}>
          段落{' '}
          <textarea
            style={boundedControl}
            value={block.text}
            onChange={event => update(index, prior => (prior.type === 'paragraph' ? { ...prior, text: event.target.value } : prior))}
          />
        </label>
      ) : (
        <fieldset style={boundedControl} key={`${prefix}-${index}`}>
          <legend>{block.type === 'steps' ? '手順' : '用語と説明'}</legend>
          {block.items.map((item, itemIndex) => (
            <div key={itemIndex} style={rowStyle}>
              <input
                style={boundedControl}
                aria-label="用語"
                placeholder="用語"
                value={item.term}
                onChange={event =>
                  update(index, prior =>
                    prior.type === 'paragraph'
                      ? prior
                      : {
                          ...prior,
                          items: prior.items.map((value, i) => (i === itemIndex ? { ...value, term: event.target.value } : value)),
                        },
                  )
                }
              />
              <input
                style={boundedControl}
                aria-label="説明"
                placeholder="説明"
                value={item.description}
                onChange={event =>
                  update(index, prior =>
                    prior.type === 'paragraph'
                      ? prior
                      : {
                          ...prior,
                          items: prior.items.map((value, i) => (i === itemIndex ? { ...value, description: event.target.value } : value)),
                        },
                  )
                }
              />
            </div>
          ))}
        </fieldset>
      ),
    );
  const renderSection = (section: NotesSection, path: number[]) => (
    <fieldset key={path.join('.')} style={{ ...boundedControl, marginLeft: `${Math.min(path.length, 3) * 0.45}rem` }}>
      <legend>メモの節</legend>
      <input
        style={boundedControl}
        aria-label="節の見出し"
        value={section.heading}
        onChange={event =>
          onChange({ ...value, sections: patchSectionTree(value.sections, path, prior => ({ ...prior, heading: event.target.value })) })
        }
      />
      {renderBlocks(section.body, (index, change) => updateSectionBlock(path, index, change), `section-${path.join('-')}`)}
      <div style={rowStyle}>
        <button
          type="button"
          style={buttonStyle}
          onClick={() =>
            onChange({
              ...value,
              sections: patchSectionTree(value.sections, path, prior => ({
                ...prior,
                body: [...prior.body, { type: 'paragraph', text: '' }],
              })),
            })
          }
        >
          段落を追加
        </button>
        <button
          type="button"
          style={buttonStyle}
          onClick={() =>
            onChange({
              ...value,
              sections: patchSectionTree(value.sections, path, prior => ({
                ...prior,
                children: [...prior.children, { heading: '', body: [], children: [] }],
              })),
            })
          }
        >
          小見出しを追加
        </button>
        <button
          type="button"
          style={buttonStyle}
          onClick={() =>
            onChange({
              ...value,
              sections:
                path.length === 1
                  ? value.sections.filter((_, i) => i !== path[0])
                  : patchSectionTree(value.sections, path.slice(0, -1), parent => ({
                      ...parent,
                      children: parent.children.filter((_, i) => i !== path[path.length - 1]),
                    })),
            })
          }
        >
          この節を削除
        </button>
      </div>
      {section.children.map((child, index) => renderSection(child, [...path, index]))}
    </fieldset>
  );
  return (
    <section aria-label="設定メモの編集">
      <h4>設定メモ</h4>
      {renderBlocks(value.lead, (index, change) => updateLead(index, change), 'lead')}
      <button
        type="button"
        style={buttonStyle}
        onClick={() => onChange({ ...value, lead: [...value.lead, { type: 'paragraph', text: '' }] })}
      >
        冒頭に段落を追加
      </button>
      {value.sections.map((section, index) => renderSection(section, [index]))}
      <button
        type="button"
        style={buttonStyle}
        onClick={() => onChange({ ...value, sections: [...value.sections, { heading: '', body: [], children: [] }] })}
      >
        見出しを追加
      </button>
    </section>
  );
}

function resultData<T>(result: ActionResult): T {
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return result.data as T;
}

function operationId(): string {
  return `story-ui-${globalThis.crypto.randomUUID()}`;
}

function matchesEntitySearch(entity: Entity, query: string): boolean {
  const aliases = Array.isArray(entity.raw.aliases) ? entity.raw.aliases.filter((value): value is string => typeof value === 'string') : [];
  const tags = Array.isArray(entity.raw.tags) ? entity.raw.tags.filter((value): value is string => typeof value === 'string') : [];
  const haystack = [entity.id, entity.type, entity.name, ...aliases, ...tags].join(' ').toLocaleLowerCase();
  return haystack.includes(query.trim().toLocaleLowerCase());
}

function ReadOnlyNotes({ value }: { value: StructuredNotes | null }) {
  if (!value) return <p style={mutedStyle}>この設定にメモはまだありません。</p>;
  const renderBlocks = (blocks: NotesBlock[]) => (
    <ul>
      {blocks.map((block, index) => (
        <li key={index}>
          {block.type === 'paragraph' ? (
            block.text
          ) : (
            <ul>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  {item.term ? (
                    <>
                      <strong>{item.term}: </strong>
                      {item.description}
                    </>
                  ) : (
                    item.description
                  )}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
  const renderSections = (sections: NotesSection[]) =>
    sections.map((section, index) => (
      <section key={`${section.heading}-${index}`}>
        {section.heading ? <h5>{section.heading}</h5> : null}
        {renderBlocks(section.body)}
        {renderSections(section.children)}
      </section>
    ));
  return (
    <section aria-label="シリーズ設定集のメモ">
      {renderBlocks(value.lead)}
      {renderSections(value.sections)}
    </section>
  );
}

function useAction(context: BrowserModuleContext) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const invoke = async <T,>(id: string, input: unknown): Promise<T> => {
    setBusy(true);
    setMessage('');
    try {
      const result = await context.invoke(id, input);
      return resultData<T>(result);
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string' ? ` (${String((error as { code: string }).code)})` : '';
      setMessage(`${error instanceof Error ? error.message : String(error)}${code}`);
      throw error;
    } finally {
      setBusy(false);
    }
  };
  const status = message ? <p role="alert">{message}</p> : busy ? <p role="status">読み込み中…</p> : null;
  return { invoke, busy, setMessage, status };
}

function StoryNavigator({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [tree, setTree] = useState<VolumeTree>([]);
  const [sceneId, setSceneId] = useState('');
  const [scene, setScene] = useState<SceneContext | null>(null);
  const [metadata, setMetadata] = useState<Record<string, string>>({});
  const pendingReorder = useRef<{ intent: string; idempotencyKey: string } | null>(null);
  const refresh = async () => {
    const result = await invoke<{ tree: VolumeTree }>('story.volumes.tree', {});
    setTree(result.tree);
  };
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const selectScene = async (id: string) => {
    setSceneId(id);
    try {
      const selected = await invoke<SceneContext | null>('story.scene.context', { sceneId: id });
      setScene(selected);
      if (selected)
        setMetadata({
          title: String(selected.scene.raw.title ?? selected.scene.name ?? ''),
          goal: String(selected.scene.raw.goal ?? ''),
          conflict: String(selected.scene.raw.conflict ?? ''),
          date: String(selected.scene.raw.date ?? ''),
          pov: String(selected.scene.raw.pov ?? ''),
          location: String(selected.scene.raw.location ?? ''),
          appears: Array.isArray(selected.scene.raw.appears) ? selected.scene.raw.appears.join(', ') : '',
          mentions: Array.isArray(selected.scene.raw.mentions) ? selected.scene.raw.mentions.join(', ') : '',
        });
    } catch {
      setScene(null);
    }
  };
  const saveMetadata = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!scene) return;
    const patch: Record<string, unknown> = {};
    for (const key of ['title', 'goal', 'conflict', 'date', 'pov', 'location'] as const) patch[key] = metadata[key]?.trim() || null;
    for (const key of ['appears', 'mentions'] as const)
      patch[key] = (metadata[key] ?? '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
    try {
      await invoke('story.scene.metadata.update', {
        sceneId: scene.scene.id,
        patch,
        base_revision: scene.sceneRevision,
        operation_id: operationId(),
      });
      setMessage(`「${scene.scene.name ?? scene.scene.id}」の設定変更を提案しました。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const moveSibling = async (target: ReorderTarget, siblings: Entity[], index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= siblings.length) return;
    const orderedIds = siblings.map(item => item.id);
    const current = orderedIds[index];
    const next = orderedIds[nextIndex];
    if (current === undefined || next === undefined) return;
    orderedIds[index] = next;
    orderedIds[nextIndex] = current;
    const input = { ...target, orderedIds };
    const intent = JSON.stringify(input);
    if (pendingReorder.current?.intent !== intent) {
      pendingReorder.current = { intent, idempotencyKey: globalThis.crypto.randomUUID() };
    }
    const submission = pendingReorder.current;
    try {
      // The host remounts this panel when the snapshot changes and pins both actions to its snapshot.
      await invoke('core.hierarchy.reorder', { ...input, idempotencyKey: submission.idempotencyKey });
      if (pendingReorder.current === submission) pendingReorder.current = null;
      setMessage(
        `${target.kind === 'chapter' ? '章' : 'シーン'}の並べ替えを提案しました。「提案レビュー」で適用すると、構成に反映されます。`,
      );
    } catch {
      /* The panel displays the machine error. */
    }
  };
  return (
    <section style={panelStyle} aria-label="物語の構成">
      <h2>巻・章・シーンをたどる</h2>
      <button type="button" style={buttonStyle} onClick={() => void refresh().catch(() => undefined)}>
        構成を再読み込み
      </button>
      {tree.length === 0 ? (
        <p style={mutedStyle}>まだ巻がありません。「作品と構成」で巻を追加すると、章やシーンをここでたどれます。</p>
      ) : (
        tree.map(({ volume, chapters }) => (
          <section key={volume.id}>
            <h3>{volume.name ?? String(volume.raw.title ?? volume.id)}</h3>
            {chapters.map(({ chapter, scenes }, chapterIndex) => (
              <div key={chapter.id}>
                <div style={rowStyle}>
                  <h4>{chapter.name ?? String(chapter.raw.title ?? chapter.id)}</h4>
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={busy || chapterIndex === 0}
                    aria-label={`章「${chapter.name ?? chapter.id}」を一つ上へ`}
                    onClick={() =>
                      void moveSibling(
                        { kind: 'chapter', volumeId: volume.id },
                        chapters.map(item => item.chapter),
                        chapterIndex,
                        -1,
                      )
                    }
                  >
                    一つ上へ
                  </button>
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={busy || chapterIndex === chapters.length - 1}
                    aria-label={`章「${chapter.name ?? chapter.id}」を一つ下へ`}
                    onClick={() =>
                      void moveSibling(
                        { kind: 'chapter', volumeId: volume.id },
                        chapters.map(item => item.chapter),
                        chapterIndex,
                        1,
                      )
                    }
                  >
                    一つ下へ
                  </button>
                </div>
                <ol>
                  {scenes.map((item, sceneIndex) => (
                    <li key={item.id}>
                      <button type="button" aria-pressed={sceneId === item.id} onClick={() => void selectScene(item.id)}>
                        {item.name ?? String(item.raw.title ?? item.id)}
                      </button>
                      <button
                        type="button"
                        style={buttonStyle}
                        disabled={busy || sceneIndex === 0}
                        aria-label={`シーン「${item.name ?? item.id}」を一つ上へ`}
                        onClick={() =>
                          void moveSibling({ kind: 'scene', volumeId: volume.id, chapterId: chapter.id }, scenes, sceneIndex, -1)
                        }
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        style={buttonStyle}
                        disabled={busy || sceneIndex === scenes.length - 1}
                        aria-label={`シーン「${item.name ?? item.id}」を一つ下へ`}
                        onClick={() =>
                          void moveSibling({ kind: 'scene', volumeId: volume.id, chapterId: chapter.id }, scenes, sceneIndex, 1)
                        }
                      >
                        ↓
                      </button>
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </section>
        ))
      )}
      {scene ? (
        <article aria-live="polite">
          <h3>{scene.scene.name ?? String(scene.scene.raw.title ?? scene.scene.id)}</h3>
          <p style={mutedStyle}>このシーンに登場する人物や場所、伏線を確認できます。</p>
          <p>登場： {scene.appears.map(entity => entity.name ?? entity.id).join(', ') || 'なし'}</p>
          <p>言及： {scene.mentions.map(entity => entity.name ?? entity.id).join(', ') || 'なし'}</p>
          <p>小道具： {scene.items.map(entity => entity.name ?? entity.id).join(', ') || 'なし'}</p>
          <p>張った伏線： {scene.threadsPlanted.map(entity => entity.name ?? entity.id).join(', ') || 'なし'}</p>
          <p>展開した伏線： {scene.threadsAdvanced.map(entity => entity.name ?? entity.id).join(', ') || 'なし'}</p>
          {scene.manuscriptBody ? (
            <details>
              <summary>シーンの本文を読む</summary>
              <pre style={{ whiteSpace: 'pre-wrap' }}>{scene.manuscriptBody}</pre>
            </details>
          ) : null}
          <form style={panelStyle} onSubmit={event => void saveMetadata(event)}>
            <h4>シーンの設定</h4>
            {['title', 'date', 'pov', 'location'].map(key => (
              <label {...fieldProps(context, 'field')} key={key}>
                {EDITABLE_FIELDS.scene?.find(field => field.key === key)?.label}{' '}
                <input
                  {...fieldProps(context, 'text')}
                  value={metadata[key] ?? ''}
                  onChange={event => setMetadata(value => ({ ...value, [key]: event.target.value }))}
                />
              </label>
            ))}
            {['goal', 'conflict'].map(key => (
              <label {...fieldProps(context, 'field')} key={key}>
                {EDITABLE_FIELDS.scene?.find(field => field.key === key)?.label}{' '}
                <textarea
                  style={boundedControl}
                  value={metadata[key] ?? ''}
                  onChange={event => setMetadata(value => ({ ...value, [key]: event.target.value }))}
                />
              </label>
            ))}
            {['appears', 'mentions'].map(key => (
              <label {...fieldProps(context, 'field')} key={key}>
                {EDITABLE_FIELDS.scene?.find(field => field.key === key)?.label}{' '}
                <input
                  {...fieldProps(context, 'text')}
                  value={metadata[key] ?? ''}
                  placeholder="複数のIDは半角カンマで区切ります"
                  onChange={event => setMetadata(value => ({ ...value, [key]: event.target.value }))}
                />
              </label>
            ))}
            <button type="submit" style={buttonStyle} disabled={busy}>
              シーン設定の変更を提案
            </button>
          </form>
        </article>
      ) : null}
      {status}
    </section>
  );
}

function StoryInspector({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [id, setId] = useState('');
  const [entity, setEntity] = useState<Entity | null>(null);
  const [name, setName] = useState('');
  const [tags, setTags] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<StructuredNotes | null>(null);
  const [notesDirty, setNotesDirty] = useState(false);
  const [relations, setRelations] = useState<Array<Record<string, unknown>>>([]);
  const [relationTarget, setRelationTarget] = useState('');
  const [relationKind, setRelationKind] = useState('related');
  const [availableEntities, setAvailableEntities] = useState<Entity[]>([]);
  const [seriesOverlay, setSeriesOverlay] = useState<SeriesOverlay | null>(null);
  const [selectedBibleEntityId, setSelectedBibleEntityId] = useState('');
  const [workSearch, setWorkSearch] = useState('');
  const [workTypeFilter, setWorkTypeFilter] = useState('');
  const [bibleSearch, setBibleSearch] = useState('');
  const [bibleTypeFilter, setBibleTypeFilter] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [createType, setCreateType] = useState('character');
  const [createId, setCreateId] = useState('');
  const [createName, setCreateName] = useState('');
  const [createTags, setCreateTags] = useState('');
  const [createFields, setCreateFields] = useState<Record<string, string>>({});
  const [createNotes, setCreateNotes] = useState<StructuredNotes>({ lead: [], sections: [] });
  const [createVolume, setCreateVolume] = useState('');
  const [createChapter, setCreateChapter] = useState('');
  const [createCharacters, setCreateCharacters] = useState<string[]>([]);
  const [backlinks, setBacklinks] = useState<Array<{ entity: Entity; link: { kind: string } }>>([]);
  const [appearances, setAppearances] = useState<Array<{ scene: Entity; kinds: string[] }>>([]);
  useEffect(() => {
    void invoke<Entity[]>('story.entities.list', {})
      .then(setAvailableEntities)
      .catch(() => setAvailableEntities([]));
    void invoke<SeriesOverlay | null>('story.series.overlay', {})
      .then(setSeriesOverlay)
      .catch(() => setSeriesOverlay(null));
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const openEntity = async (entityId: string) => {
    const found = await invoke<Entity | null>('story.entities.get', { id: entityId.trim() });
    setEntity(found);
    if (!found) {
      setBacklinks([]);
      setAppearances([]);
      setNotes(null);
      return;
    }
    setName(found?.name ?? String(found?.raw.title ?? ''));
    setTags((found?.tags ?? []).join(', '));
    setFields(
      Object.fromEntries(
        (EDITABLE_FIELDS[found.type] ?? []).map(({ key }) => {
          const value = found.raw[key];
          return [
            key,
            Array.isArray(value)
              ? value.filter((item): item is string => typeof item === 'string').join(', ')
              : value == null
                ? ''
                : String(value),
          ];
        }),
      ),
    );
    setNotes(readStoryNotes(found.raw.notes));
    setNotesDirty(false);
    setRelations(
      Array.isArray(found.raw.relations)
        ? found.raw.relations
            .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
            .map(item => ({ ...item }))
        : [],
    );
    setRelationKind(relationChoicesFor(found.type)[0]?.kind ?? 'related');
    const [links, scenes] = await Promise.all([
      invoke<typeof backlinks>('story.entities.backlinks', { id: found.id }),
      invoke<typeof appearances>('story.entities.appearances', { id: found.id }),
    ]);
    setBacklinks(links);
    setAppearances(scenes);
  };
  const open = async (event?: React.FormEvent) => {
    event?.preventDefault();
    await openEntity(id);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!entity) return;
    const patch: Record<string, unknown> = {};
    if (entity.name !== undefined || entity.raw.title === undefined) patch.name = name;
    else patch.title = name;
    patch.tags = tags
      .split(',')
      .map(tag => tag.trim())
      .filter(Boolean);
    for (const field of EDITABLE_FIELDS[entity.type] ?? []) {
      if (field.key === 'tags') continue;
      const value = fields[field.key] ?? '';
      if (field.kind === 'list')
        patch[field.key] = value
          .split(',')
          .map(item => item.trim())
          .filter(Boolean);
      else if (field.kind === 'number') patch[field.key] = value.trim() ? Number(value) : null;
      else patch[field.key] = value.trim() ? value : null;
    }
    if (notesDirty && notes) patch.notes = notes;
    patch.relations = relations;
    try {
      const updated = await invoke<Entity>('story.entities.update', {
        id: entity.id,
        patch,
        base_revision: entity.revision,
        operation_id: operationId(),
      });
      setEntity(updated);
      setMessage(`「${entity.name ?? entity.id}」の変更を提案しました。「提案レビュー」で確認できます。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    const payload: Record<string, unknown> = {
      type: createType,
      ...(createId.trim() ? { id: createId.trim() } : {}),
      ...(createType === 'scene'
        ? { title: createName.trim(), volume: createVolume, chapter: createChapter, characters: createCharacters }
        : { name: createName.trim() }),
      tags: createTags
        .split(',')
        .map(tag => tag.trim())
        .filter(Boolean),
      operation_id: operationId(),
    };
    for (const field of EDITABLE_FIELDS[createType] ?? []) {
      if (['tags', 'title'].includes(field.key)) continue;
      const value = createFields[field.key] ?? '';
      if (field.kind === 'list')
        payload[field.key] = value
          .split(',')
          .map(item => item.trim())
          .filter(Boolean);
      else if (field.kind === 'number') payload[field.key] = value.trim() ? Number(value) : undefined;
      else if (value.trim()) payload[field.key] = value;
    }
    if (createNotes.lead.length || createNotes.sections.length) payload.notes = createNotes;
    if (createType === 'chapter') payload.volume = createVolume;
    try {
      const created = await invoke<{ id: string; type: string }>('story.entities.create', payload);
      setId(created.id);
      setCreateName('');
      setCreateId('');
      setCreateTags('');
      setCreateFields({});
      setCreateNotes({ lead: [], sections: [] });
      setShowCreate(false);
      setMessage(`${storyTerm(created.type)}の追加を提案しました。「提案レビュー」で確認できます。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const createFieldsForType = EDITABLE_FIELDS[createType] ?? [];
  const volumes = availableEntities.filter(item => item.type === 'volume');
  const chapters = availableEntities.filter(item => item.type === 'chapter' && item.raw.volume === createVolume);
  const relationChoices = entity ? relationChoicesFor(entity.type) : [];
  const selectedRelation = relationChoices.find(choice => choice.kind === relationKind) ?? relationChoices[0];
  const relationTargets = availableEntities.filter(
    item => item.id !== entity?.id && (!selectedRelation?.targetType || item.type === selectedRelation.targetType),
  );
  const bibleEntities = seriesOverlay?.bibleEntities ?? [];
  const workTypes = [...new Set(availableEntities.map(item => item.type))].sort();
  const bibleTypes = [...new Set(bibleEntities.map(item => item.type))].sort();
  const visibleWorkEntities = availableEntities.filter(
    item => (!workTypeFilter || item.type === workTypeFilter) && matchesEntitySearch(item, workSearch),
  );
  const visibleBibleEntities = bibleEntities.filter(
    item => (!bibleTypeFilter || item.type === bibleTypeFilter) && matchesEntitySearch(item, bibleSearch),
  );
  const selectedBibleEntity = bibleEntities.find(item => item.id === selectedBibleEntityId);
  const workEntityIds = new Set(availableEntities.map(item => item.id));
  return (
    <section style={panelStyle} aria-label="作品の設定">
      <h2>設定項目を探す・編集する</h2>
      <button
        type="button"
        className={context.formClass?.('secondary')}
        aria-expanded={showCreate}
        onClick={() => setShowCreate(value => !value)}
      >
        {showCreate ? '作成欄を閉じる' : '設定項目を作成'}
      </button>
      {showCreate ? (
        <form style={panelStyle} onSubmit={event => void create(event)}>
          <h3>新しい設定項目</h3>
          <label {...fieldProps(context, 'field')}>
            種類{' '}
            <select
              {...fieldProps(context, 'select')}
              value={createType}
              onChange={event => {
                setCreateType(event.target.value);
                setCreateFields({});
              }}
            >
              {[
                'character',
                'location',
                'item',
                'faction',
                'event',
                'thread',
                'scene',
                'chapter',
                'volume',
                'arc',
                'lore',
                'dialogue_sketch',
              ].map(type => (
                <option key={type} value={type}>
                  {storyTerm(type)}
                </option>
              ))}
            </select>
          </label>
          <label {...fieldProps(context, 'field')}>
            {createType === 'scene' ? 'シーン名' : '名前'}{' '}
            <input {...fieldProps(context, 'text')} required value={createName} onChange={event => setCreateName(event.target.value)} />
          </label>
          <label {...fieldProps(context, 'field')}>
            項目ID（任意） <input {...fieldProps(context, 'text')} value={createId} onChange={event => setCreateId(event.target.value)} />
          </label>
          <label {...fieldProps(context, 'field')}>
            タグ{' '}
            <input
              {...fieldProps(context, 'text')}
              value={createTags}
              onChange={event => setCreateTags(event.target.value)}
              placeholder="複数は半角カンマで区切ります"
            />
          </label>
          {createType === 'scene' && (
            <>
              <label {...fieldProps(context, 'field')}>
                巻{' '}
                <select
                  {...fieldProps(context, 'select')}
                  required
                  value={createVolume}
                  onChange={event => {
                    setCreateVolume(event.target.value);
                    setCreateChapter('');
                  }}
                >
                  <option value="">巻を選択</option>
                  {volumes.map(volume => (
                    <option key={volume.id} value={volume.id}>
                      {volume.name ?? String(volume.raw.title ?? volume.id)}
                    </option>
                  ))}
                </select>
              </label>
              <label {...fieldProps(context, 'field')}>
                章{' '}
                <select
                  {...fieldProps(context, 'select')}
                  required
                  value={createChapter}
                  onChange={event => setCreateChapter(event.target.value)}
                >
                  <option value="">章を選択</option>
                  {chapters.map(chapter => (
                    <option key={chapter.id} value={chapter.id}>
                      {chapter.name ?? String(chapter.raw.title ?? chapter.id)}
                    </option>
                  ))}
                </select>
              </label>
              <label {...fieldProps(context, 'field')}>
                このシーンの登場人物{' '}
                <select
                  {...fieldProps(context, 'select')}
                  multiple
                  value={createCharacters}
                  onChange={event => setCreateCharacters(Array.from(event.target.selectedOptions, option => option.value))}
                >
                  {availableEntities
                    .filter(item => item.type === 'character')
                    .map(character => (
                      <option key={character.id} value={character.id}>
                        {character.name ?? character.id}
                      </option>
                    ))}
                </select>
              </label>
            </>
          )}
          {createType === 'chapter' && (
            <label {...fieldProps(context, 'field')}>
              巻{' '}
              <select
                {...fieldProps(context, 'select')}
                required
                value={createVolume}
                onChange={event => setCreateVolume(event.target.value)}
              >
                <option value="">巻を選択</option>
                {volumes.map(volume => (
                  <option key={volume.id} value={volume.id}>
                    {volume.name ?? String(volume.raw.title ?? volume.id)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {createFieldsForType
            .filter(field => field.key !== 'tags' && field.key !== 'title')
            .map(field => (
              <label {...fieldProps(context, 'field')} key={field.key} htmlFor={`story-create-${field.key}`}>
                {field.label}
                {field.kind === 'textarea' ? (
                  <textarea
                    {...fieldProps(context, 'text')}
                    id={`story-create-${field.key}`}
                    value={createFields[field.key] ?? ''}
                    onChange={event => setCreateFields(value => ({ ...value, [field.key]: event.target.value }))}
                  />
                ) : (
                  <input
                    {...fieldProps(context, 'text')}
                    id={`story-create-${field.key}`}
                    type={field.kind === 'number' ? 'number' : 'text'}
                    value={createFields[field.key] ?? ''}
                    onChange={event => setCreateFields(value => ({ ...value, [field.key]: event.target.value }))}
                  />
                )}
              </label>
            ))}
          <StructuredNotesEditor value={createNotes} onChange={setCreateNotes} />
          <button
            type="submit"
            className={context.formClass?.('secondary')}
            disabled={
              busy ||
              !createName.trim() ||
              (createType === 'scene' && (!createVolume || !createChapter)) ||
              (createType === 'chapter' && !createVolume)
            }
          >
            設定項目の追加を提案
          </button>
        </form>
      ) : null}
      <form style={rowStyle} onSubmit={event => void open(event)}>
        <label {...fieldProps(context, 'field')}>
          設定項目のID <input {...fieldProps(context, 'text')} value={id} onChange={event => setId(event.target.value)} />
        </label>
        <button type="submit" className={context.formClass?.('secondary')} disabled={busy || !id.trim()}>
          IDで開く
        </button>
      </form>
      <label {...fieldProps(context, 'field')}>
        作品の設定を検索{' '}
        <input
          {...fieldProps(context, 'text')}
          type="search"
          value={workSearch}
          onChange={event => setWorkSearch(event.target.value)}
          placeholder="名前、別名、タグ、ID"
        />
      </label>
      <label {...fieldProps(context, 'field')}>
        設定の種類{' '}
        <select {...fieldProps(context, 'select')} value={workTypeFilter} onChange={event => setWorkTypeFilter(event.target.value)}>
          <option value="">すべての種類</option>
          {workTypes.map(type => (
            <option key={type} value={type}>
              {storyTerm(type)}
            </option>
          ))}
        </select>
      </label>
      <label {...fieldProps(context, 'field')}>
        作品の設定項目{' '}
        <select
          {...fieldProps(context, 'select')}
          value={entity && workEntityIds.has(entity.id) && visibleWorkEntities.some(item => item.id === entity.id) ? entity.id : ''}
          onChange={event => {
            const selectedId = event.target.value;
            setId(selectedId);
            if (selectedId) void openEntity(selectedId);
          }}
        >
          <option value="">設定項目を選択</option>
          {workTypes.map(type => (
            <optgroup key={type} label={storyTerm(type)}>
              {visibleWorkEntities
                .filter(item => item.type === type)
                .map(item => (
                  <option key={item.id} value={item.id}>
                    {item.name ?? String(item.raw.title ?? item.id)} · {item.id}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </label>
      {!busy && !status && !visibleWorkEntities.length && (
        <p style={mutedStyle}>
          {availableEntities.length
            ? '条件に合う項目がありません。検索語か種類を変えてください。'
            : 'この作品には設定項目がまだありません。「設定項目を作成」から人物や場所を追加できます。'}
        </p>
      )}
      <section aria-label="シリーズ設定集の参照">
        <h3>シリーズの共通設定を参照</h3>
        {seriesOverlay ? (
          <>
            <details>
              <summary>参照している作品と設定集の版</summary>
              <p style={mutedStyle}>
                作品：{seriesOverlay.workSnapshot.projectId}@{seriesOverlay.workSnapshot.projectVersion} ／ 設定集：
                {seriesOverlay.bibleSnapshot.projectId}@{seriesOverlay.bibleSnapshot.projectVersion}
              </p>
            </details>
            <label {...fieldProps(context, 'field')}>
              設定集を検索{' '}
              <input
                {...fieldProps(context, 'text')}
                type="search"
                value={bibleSearch}
                onChange={event => setBibleSearch(event.target.value)}
                placeholder="名前、別名、タグ、ID"
              />
            </label>
            <label {...fieldProps(context, 'field')}>
              設定集の項目の種類{' '}
              <select {...fieldProps(context, 'select')} value={bibleTypeFilter} onChange={event => setBibleTypeFilter(event.target.value)}>
                <option value="">すべての種類</option>
                {bibleTypes.map(type => (
                  <option key={type} value={type}>
                    {storyTerm(type)}
                  </option>
                ))}
              </select>
            </label>
            <label {...fieldProps(context, 'field')}>
              設定集の項目{' '}
              <select
                {...fieldProps(context, 'select')}
                value={visibleBibleEntities.some(item => item.id === selectedBibleEntityId) ? selectedBibleEntityId : ''}
                onChange={event => setSelectedBibleEntityId(event.target.value)}
              >
                <option value="">設定集の項目を選択</option>
                {bibleTypes.map(type => (
                  <optgroup key={type} label={storyTerm(type)}>
                    {visibleBibleEntities
                      .filter(item => item.type === type)
                      .map(item => (
                        <option key={item.id} value={item.id}>
                          {item.name ?? String(item.raw.title ?? item.id)} · {item.id}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {selectedBibleEntity ? (
              <article aria-label="設定集の項目の詳細">
                <strong>{selectedBibleEntity.name ?? String(selectedBibleEntity.raw.title ?? selectedBibleEntity.id)}</strong>
                <p>
                  {storyTerm(selectedBibleEntity.type)} · {selectedBibleEntity.id} · {selectedBibleEntity.filePath} ・版{' '}
                  {selectedBibleEntity.revision}
                </p>
                {Array.isArray(selectedBibleEntity.raw.aliases) && selectedBibleEntity.raw.aliases.length > 0 && (
                  <p>別名： {selectedBibleEntity.raw.aliases.filter((value): value is string => typeof value === 'string').join(', ')}</p>
                )}
                {Array.isArray(selectedBibleEntity.raw.tags) && selectedBibleEntity.raw.tags.length > 0 && (
                  <p>タグ： {selectedBibleEntity.raw.tags.filter((value): value is string => typeof value === 'string').join(', ')}</p>
                )}
                <ReadOnlyNotes value={readStoryNotes(selectedBibleEntity.raw.notes)} />
                {workEntityIds.has(selectedBibleEntity.id) && (
                  <p style={mutedStyle}>
                    同じIDの項目が作品にもあるため、作品の設定を優先します。シリーズ設定集の元の項目は変更されません。
                  </p>
                )}
              </article>
            ) : (
              <p style={mutedStyle}>
                {visibleBibleEntities.length
                  ? '設定集の項目を選ぶと、内容を確認できます。'
                  : bibleEntities.length
                    ? '条件に合う設定がありません。検索語か種類を変えてください。'
                    : '共通設定集にはまだ項目がありません。設定集に使っている作品で項目を追加してください。'}
              </p>
            )}
          </>
        ) : (
          <p style={mutedStyle}>共通設定はまだありません。「シリーズ設定」で作品と設定集を結び付けると、ここで参照できます。</p>
        )}
      </section>
      {entity ? (
        <>
          <p style={mutedStyle}>
            {storyTerm(entity.type)} · {entity.filePath} · {entity.status ? storyTerm(entity.status) : '状態未設定'}
          </p>
          <form style={panelStyle} onSubmit={event => void save(event)}>
            <label {...fieldProps(context, 'field')}>
              名前・タイトル <input {...fieldProps(context, 'text')} value={name} onChange={event => setName(event.target.value)} />
            </label>
            <label {...fieldProps(context, 'field')}>
              タグ（半角カンマ区切り）{' '}
              <input {...fieldProps(context, 'text')} value={tags} onChange={event => setTags(event.target.value)} />
            </label>
            {(EDITABLE_FIELDS[entity.type] ?? [])
              .filter(field => field.key !== 'tags')
              .map(field => (
                <label {...fieldProps(context, 'field')} key={field.key} htmlFor={`story-edit-${field.key}`}>
                  {field.label}
                  {field.kind === 'textarea' ? (
                    <textarea
                      {...fieldProps(context, 'text')}
                      id={`story-edit-${field.key}`}
                      value={fields[field.key] ?? ''}
                      onChange={event => setFields(value => ({ ...value, [field.key]: event.target.value }))}
                    />
                  ) : (
                    <input
                      {...fieldProps(context, 'text')}
                      id={`story-edit-${field.key}`}
                      type={field.kind === 'number' ? 'number' : 'text'}
                      value={fields[field.key] ?? ''}
                      onChange={event => setFields(value => ({ ...value, [field.key]: event.target.value }))}
                    />
                  )}
                </label>
              ))}
            {notes ? (
              <StructuredNotesEditor
                value={notes}
                onChange={next => {
                  setNotes(next);
                  setNotesDirty(true);
                }}
              />
            ) : entity.raw.notes === undefined ? (
              <p style={mutedStyle}>この項目に設定メモはありません。</p>
            ) : (
              <details>
                <summary>元の形式のメモを表示（変更せず保持）</summary>
                <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(entity.raw.notes, null, 2)}</pre>
              </details>
            )}
            {notesDirty && notes ? <p style={mutedStyle}>メモの編集内容も、この設定変更の提案に含まれます。</p> : null}
            <fieldset style={boundedControl}>
              <legend>ほかの設定項目との関係</legend>
              <ul>
                {relations.map((relation, index) => (
                  <li key={`${String(relation.target ?? relation.to)}-${String(relation.kind)}-${index}`}>
                    {storyTerm(String(relation.kind ?? 'related'))} → {String(relation.target ?? relation.to ?? '不明')}
                    <button
                      type="button"
                      className={context.formClass?.('secondary')}
                      aria-label={`「${storyTerm(String(relation.kind))}」の参照を削除`}
                      onClick={() => setRelations(items => items.filter((_, itemIndex) => itemIndex !== index))}
                    >
                      削除
                    </button>
                  </li>
                ))}
              </ul>
              <div style={rowStyle}>
                <label {...fieldProps(context, 'field')}>
                  参照する項目{' '}
                  <select
                    {...fieldProps(context, 'select')}
                    value={relationTarget}
                    onChange={event => setRelationTarget(event.target.value)}
                  >
                    <option value="">設定項目を選択</option>
                    {relationTargets.map(item => (
                      <option key={item.id} value={item.id}>
                        {item.name ?? item.id} （{storyTerm(item.type)}）
                      </option>
                    ))}
                  </select>
                </label>
                <label {...fieldProps(context, 'field')}>
                  関係{' '}
                  <select
                    {...fieldProps(context, 'select')}
                    value={selectedRelation?.kind ?? 'related'}
                    onChange={event => {
                      setRelationKind(event.target.value);
                      setRelationTarget('');
                    }}
                  >
                    {relationChoices.map(({ kind }) => (
                      <option key={kind} value={kind}>
                        {storyTerm(kind)}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className={context.formClass?.('secondary')}
                  disabled={!relationTarget}
                  onClick={() => {
                    setRelations(items => [...items, { target: relationTarget, kind: relationKind }]);
                    setRelationTarget('');
                  }}
                >
                  参照を追加
                </button>
              </div>
            </fieldset>
            <button type="submit" className={context.formClass?.('secondary')} disabled={busy}>
              設定の変更を提案
            </button>
          </form>
          <details>
            <summary>元の設定データ</summary>
            <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(entity.raw, null, 2)}</pre>
          </details>
          <h3>この項目を参照している設定</h3>
          {backlinks.length ? (
            <ul>
              {backlinks.map(({ entity: from, link }, index) => (
                <li key={`${from.id}-${link.kind}-${index}`}>
                  {from.name ?? from.id} · {storyTerm(link.kind)}
                </li>
              ))}
            </ul>
          ) : (
            <p style={mutedStyle}>ほかの項目からの参照はまだありません。</p>
          )}
          <h3>登場するシーン</h3>
          {appearances.length ? (
            <ul>
              {appearances.map(({ scene, kinds }) => (
                <li key={scene.id}>
                  {scene.name ?? String(scene.raw.title ?? scene.id)} · {kinds.map(storyTerm).join('、')}
                </li>
              ))}
            </ul>
          ) : (
            <p style={mutedStyle}>この項目が登場するシーンはまだありません。</p>
          )}
        </>
      ) : null}
      {status}
    </section>
  );
}

function ContinuityPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status } = useAction(context);
  const [threads, setThreads] = useState<Entity[]>([]);
  const [tree, setTree] = useState<VolumeTree>([]);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [selected, setSelected] = useState('');
  const [lifecycle, setLifecycle] = useState<ThreadLifecycleResult | null>(null);
  const [timeline, setTimeline] = useState<StoryTimelineEntry[]>([]);
  const [map, setMap] = useState<StoryMap | null>(null);
  const [chapterId, setChapterId] = useState('');
  const [readerModel, setReaderModel] = useState<ReaderKnowledgeModel | null>(null);
  const [graph, setGraph] = useState<{
    nodes: Array<{ id: string; name: string; type: string }>;
    edges: Array<{ from: string; to: string; kind: string }>;
  } | null>(null);
  const [showCooccurrence, setShowCooccurrence] = useState(false);
  const [cooccurrence, setCooccurrence] = useState<{
    edges: Array<{ a: string; b: string; sceneCount: number; jaccard: number; pmi: number }>;
    gaps: Array<{ a: string; b: string; issue: string; sceneCount: number }>;
  } | null>(null);
  useEffect(() => {
    void invoke<Entity[]>('story.entities.list', { type: 'thread' })
      .then(setThreads)
      .catch(() => undefined);
    void invoke<Entity[]>('story.entities.list', {})
      .then(setEntities)
      .catch(() => undefined);
    void invoke<{ tree: VolumeTree }>('story.volumes.tree', {})
      .then(result => {
        setTree(result.tree);
        setChapterId(current => current || result.tree[0]?.chapters[0]?.chapter.id || '');
      })
      .catch(() => setTree([]));
    void invoke<StoryTimelineEntry[]>('story.timeline.query', {})
      .then(setTimeline)
      .catch(() => undefined);
    void invoke<StoryMap>('story.map.query', {})
      .then(setMap)
      .catch(() => setMap(null));
    void invoke<typeof graph>('story.graph.query', { types: ['character'] })
      .then(setGraph)
      .catch(() => setGraph(null));
    setReaderModel(null);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  useEffect(() => {
    if (!showCooccurrence) {
      setCooccurrence(null);
      return;
    }
    let cancelled = false;
    void invoke<typeof cooccurrence>('story.cooccurrence', {})
      .then(data => {
        if (!cancelled) setCooccurrence(data);
      })
      .catch(() => {
        if (!cancelled) setCooccurrence(null);
      });
    return () => {
      cancelled = true;
    };
  }, [showCooccurrence, context.snapshot.projectId, context.snapshot.projectVersion]);
  const openThread = async (threadId: string) => {
    setSelected(threadId);
    try {
      setLifecycle(await invoke('story.threads.lifecycle', { threadId }));
    } catch {
      setLifecycle(null);
    }
  };
  const buildReaderModel = async () => {
    if (!chapterId) return;
    try {
      setReaderModel(await invoke('story.reader-model.build', { chapterId }));
    } catch {
      setReaderModel(null);
    }
  };
  const entityName = (id: string) => {
    const entity = entities.find(item => item.id === id);
    return entity?.name ?? String(entity?.raw.title ?? id);
  };
  const sceneName = (id?: string | null) => (id ? entityName(id) : '記録なし');
  const chapters = tree.flatMap(({ volume, chapters: rows }) => rows.map(({ chapter }) => ({ volume, chapter })));
  return (
    <section style={panelStyle} aria-label="伏線と時系列">
      <h2>伏線の進み具合を確認する</h2>
      {!busy && !status && !threads.length && (
        <p style={mutedStyle}>登録した伏線はありません。「作品の設定」で伏線の追加を提案し、適用すると経過を確認できます。</p>
      )}
      <label {...fieldProps(context, 'field')}>
        伏線{' '}
        <select {...fieldProps(context, 'select')} value={selected} onChange={event => void openThread(event.target.value)}>
          <option value="">伏線を選択</option>
          {threads.map(thread => (
            <option key={thread.id} value={thread.id}>
              {thread.name ?? thread.id}
            </option>
          ))}
        </select>
      </label>
      {lifecycle ? (
        <section aria-label="伏線の経過">
          <h3>この伏線の経過</h3>
          {lifecycle.snapshots.map(item => (
            <article key={item.threadId}>
              <h4>
                {entityName(item.threadId)} · {storyTerm(item.state)}
              </h4>
              <p style={mutedStyle}>
                提示： {sceneName(item.plantedSceneId)} ／ 再登場： {item.recalledSceneIds.length} シーン ／ 回収：{' '}
                {sceneName(item.resolvedSceneId)} ／ 最後の言及からのシーン数： {item.scenesSinceLastMention}
              </p>
              {item.mentions.length > 0 && (
                <ul>
                  {item.mentions.map(mention => (
                    <li key={`${item.threadId}-${mention.sceneId}`}>
                      {sceneName(mention.sceneId)} · {mention.matchedKeywords.join(', ') || storyTerm(mention.via)}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
          {lifecycle.warnings.length > 0 && (
            <ul aria-label="伏線についての注意">
              {lifecycle.warnings.map(warning => (
                <li key={JSON.stringify([warning.threadId, warning.code, warning.message])}>
                  {entityName(warning.threadId)}: {warning.message}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
      <h3>シーンの時系列</h3>
      {timeline.length > 0 && <p>{timeline.length}シーン</p>}
      {timeline.length ? (
        <ol>
          {timeline.map(item => (
            <li key={item.sceneId}>
              <strong>{item.title}</strong> · {storyTerm(item.confidence)} ·{' '}
              {item.relation === 'unknown' ? '時期未確定' : `基準日から${item.cumulativeDayOffset ?? '?'}日`}
              {item.chapterName ? ` · ${item.chapterName}` : ''}
              {item.locationName ? ` · ${item.locationName}` : ''}
              {item.expressionSurfaces.length ? <span> · {item.expressionSurfaces.join(', ')}</span> : null}
            </li>
          ))}
        </ol>
      ) : (
        <p style={mutedStyle}>シーンがまだありません。「作品と構成」でシーンを追加すると、ここに時系列が表示されます。</p>
      )}
      <h3>場所のつながり</h3>
      {map?.edges.length ? (
        <ul>
          {map.edges.map(edge => {
            const names = new Map(map.nodes.map(node => [node.id, node.name]));
            return (
              <li key={JSON.stringify([edge.from, edge.to, edge.kind])}>
                {names.get(edge.from) ?? edge.from} ↔ {names.get(edge.to) ?? edge.to} · {storyTerm(edge.kind)}
                {edge.days === undefined ? '' : ` ／ ${edge.days}日`}
              </li>
            );
          })}
        </ul>
      ) : (
        <p style={mutedStyle}>移動経路はまだ登録されていません。</p>
      )}
      <section aria-label="読者に明かした情報">
        <h3>章末までに読者に伝わったこと</h3>
        <div style={rowStyle}>
          <label {...fieldProps(context, 'field')}>
            章{' '}
            <select
              {...fieldProps(context, 'select')}
              value={chapterId}
              onChange={event => {
                setChapterId(event.target.value);
                setReaderModel(null);
              }}
            >
              <option value="">章を選択</option>
              {chapters.map(({ volume, chapter }) => (
                <option key={chapter.id} value={chapter.id}>
                  {volume.name ?? volume.id} · {chapter.name ?? String(chapter.raw.title ?? chapter.id)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={context.formClass?.('secondary')}
            disabled={busy || !chapterId}
            onClick={() => void buildReaderModel()}
          >
            この章までの情報を確認
          </button>
        </div>
        {readerModel ? (
          <>
            <p>
              {readerModel.disclosures.length} 件の開示 ／ {readerModel.knowledgeGaps.length} 件の認識差 ／ {readerModel.forgetRisks.length}{' '}
              件の伏線の間隔を確認
            </p>
            <h4>読者が本文で目にした項目</h4>
            {readerModel.disclosures.length ? (
              <ol>
                {readerModel.disclosures.map(item => (
                  <li key={`${item.sceneId}-${item.entityId}`}>
                    {entityName(item.entityId)} の初出： {sceneName(item.sceneId)} · “{item.evidence}”
                  </li>
                ))}
              </ol>
            ) : (
              <p style={mutedStyle}>この章の終わりまでに、登録済みの設定項目への言及はありません。</p>
            )}
            <h4>人物と読者の認識差の候補</h4>
            {readerModel.knowledgeGaps.length ? (
              <ul>
                {readerModel.knowledgeGaps.map(gap => (
                  <li key={JSON.stringify([gap.kind, gap.characterId, gap.entityId])}>
                    {gap.kind === 'character_knows_reader_does_not'
                      ? `${entityName(gap.characterId)}が「${entityName(gap.entityId)}」を知るシーン：${sceneName(gap.characterKnewAtSceneId)}。読者への開示：${sceneName(gap.readerDisclosedAtSceneId)}。`
                      : `「${entityName(gap.entityId)}」の初出は「${sceneName(gap.readerDisclosedAtSceneId)}」です。${entityName(gap.characterId)}が知っているかは記録されていません。`}
                  </li>
                ))}
              </ul>
            ) : (
              <p style={mutedStyle}>人物と読者の認識差は見つかりませんでした。</p>
            )}
            <h4>伏線が再登場するまでの間隔</h4>
            {readerModel.forgetRisks.length ? (
              <ul>
                {readerModel.forgetRisks.map(risk => (
                  <li key={risk.threadId}>
                    {entityName(risk.threadId)} · {Math.round(risk.forgetRisk * 100)}% · {risk.sceneDistance} シーン経過 ／ その間の開示{' '}
                    {risk.disclosureCountBetween} 件
                  </li>
                ))}
              </ul>
            ) : (
              <p style={mutedStyle}>間隔を確認する伏線はありません。</p>
            )}
            <p style={mutedStyle}>本文に出たことと、登場人物が知っていることは区別します。記録がない場合は「不明」です。</p>
          </>
        ) : null}
      </section>
      <h3>人物相関図</h3>
      <button
        type="button"
        className={context.formClass?.('secondary')}
        aria-pressed={showCooccurrence}
        onClick={() => setShowCooccurrence(value => !value)}
      >
        {showCooccurrence ? '共に登場した人物を隠す' : '共に登場した人物を表示'}
      </button>
      {showCooccurrence && graph && cooccurrence ? <CharacterGraphOverlay graph={graph} cooccurrence={cooccurrence} /> : null}
      {status}
    </section>
  );
}

function CharacterGraphOverlay({
  graph,
  cooccurrence,
}: {
  graph: { nodes: Array<{ id: string; name: string; type: string }>; edges: Array<{ from: string; to: string; kind: string }> };
  cooccurrence: {
    edges: Array<{ a: string; b: string; sceneCount: number; jaccard: number; pmi: number }>;
    gaps: Array<{ a: string; b: string; issue: string; sceneCount: number }>;
  };
}) {
  const nodes = graph.nodes.filter(node => node.type === 'character').slice(0, 80);
  const positions = useMemo(() => {
    const byId = new Map<string, { x: number; y: number }>();
    const radius = Math.min(130, 22 + nodes.length * 4);
    nodes.forEach((node, index) => {
      const angle = (index / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2;
      byId.set(node.id, { x: 210 + Math.cos(angle) * radius, y: 160 + Math.sin(angle) * radius });
    });
    return byId;
  }, [nodes]);
  const names = new Map(nodes.map(node => [node.id, node.name]));
  const cooccurrenceKeys = new Set(cooccurrence.edges.map(edge => [edge.a, edge.b].sort().join('|')));
  return (
    <section aria-label="人物の共演関係">
      <p style={mutedStyle}>登録した人物関係に、同じシーンに登場した組み合わせを橙色で重ねます。太い線ほど登場シーンがよく重なります。</p>
      <svg
        viewBox="0 0 420 320"
        role="img"
        aria-label="登録した関係と同じシーンへの登場を重ねた人物相関図"
        style={{ width: '100%', maxHeight: '24rem', border: '1px solid currentColor', borderRadius: '0.4rem' }}
      >
        {graph.edges
          .filter(edge => names.has(edge.from) && names.has(edge.to) && edge.kind === 'related')
          .map(edge => {
            const from = positions.get(edge.from);
            const to = positions.get(edge.to);
            if (!from || !to) return null;
            return (
              <line
                key={JSON.stringify([edge.from, edge.to, edge.kind])}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke="currentColor"
                strokeOpacity="0.45"
                strokeWidth="1.5"
              />
            );
          })}
        {cooccurrence.edges
          .filter(edge => positions.has(edge.a) && positions.has(edge.b))
          .map(edge => {
            const from = positions.get(edge.a);
            const to = positions.get(edge.b);
            if (!from || !to) return null;
            return (
              <line
                key={`cooccurrence-${edge.a}-${edge.b}`}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke="#d97706"
                strokeOpacity="0.8"
                strokeWidth={Math.max(1.5, Math.min(6, edge.jaccard * 6))}
                strokeDasharray={cooccurrenceKeys.has(`${edge.a}|${edge.b}`) ? undefined : '5 3'}
              >
                <title>
                  {names.get(edge.a)} × {names.get(edge.b)}: {edge.sceneCount} シーンで共演、類似度 {edge.jaccard.toFixed(2)}
                </title>
              </line>
            );
          })}
        {nodes.map(node => {
          const point = positions.get(node.id);
          if (!point) return null;
          return (
            <g key={node.id}>
              <circle cx={point.x} cy={point.y} r="5" fill="currentColor" />
              <text x={point.x + 8} y={point.y + 4} fontSize="10" fill="currentColor">
                {node.name.length > 18 ? `${node.name.slice(0, 17)}…` : node.name}
              </text>
            </g>
          );
        })}
      </svg>
      <p>
        {cooccurrence.edges.length} 組の共演 ／ {cooccurrence.gaps.length} 件の関係のずれ
      </p>
      <ul aria-label="同じシーンに登場した組み合わせ">
        {cooccurrence.edges.slice(0, 30).map(edge => (
          <li key={`${edge.a}-${edge.b}`}>
            {names.get(edge.a) ?? edge.a} × {names.get(edge.b) ?? edge.b} · {edge.sceneCount} シーンで共演 ／ 類似度{' '}
            {edge.jaccard.toFixed(2)} ／ PMI {edge.pmi.toFixed(2)}
          </li>
        ))}
      </ul>
      {cooccurrence.gaps.length > 0 && (
        <section aria-label="登録した関係と共演のずれ">
          <h4>見直したい関係</h4>
          <ul>
            {cooccurrence.gaps.map(gap => (
              <li key={`${gap.a}-${gap.b}-${gap.issue}`}>
                {names.get(gap.a) ?? gap.a} × {names.get(gap.b) ?? gap.b}:{' '}
                {gap.issue === 'registered-but-no-cooccurrence'
                  ? '関係は登録されていますが、同じシーンには登場していません'
                  : `${gap.sceneCount}シーンで共演していますが、関係は未登録です`}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

type TemporalView = {
  sceneId: string;
  narrativeOrder: number;
  worldTime: { earliest: number; latest: number } | null;
  state: Array<{
    subject: string;
    predicate: string;
    status: string;
    facts: Array<{ value: string | null; sceneId: string; evidence: { path: string; revision: string | null } }>;
  }>;
  beliefs: Array<{ subject: string; predicate: string; value: string | null }>;
  disclosed: Array<{ subject: string; predicate: string; value: string | null }>;
  unresolved: unknown[];
  candidates: unknown[];
};
type NarrativeReviewView = {
  findings: Array<{
    id: string;
    rule: string;
    severity: string;
    certainty: string;
    status: string;
    reason: string | null;
    sceneId?: string;
    message: string;
    evidence: Array<{ path: string; revision: string | null }>;
  }>;
  diagnosticsAvailable: boolean;
};
function NarrativeReviewPanel({ context, sceneId }: { context: BrowserModuleContext; sceneId: string }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [review, setReview] = useState<NarrativeReviewView | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const request = useRef(0);
  useEffect(() => {
    request.current++;
    setReview(null);
    setReasons({});
  }, [context.snapshot.projectId, context.snapshot.projectVersion, sceneId]);
  const load = async () => {
    const id = ++request.current;
    try {
      const result = await invoke<NarrativeReviewView>('story.narrative.review', sceneId ? { sceneId } : {});
      if (id === request.current) setReview(result);
    } catch {}
  };
  const decide = async (id: string, decision: string) => {
    try {
      await invoke('story.narrative.disposition', {
        id,
        status: decision,
        reason: reasons[id],
        ...(sceneId ? { sceneId } : {}),
        operation_id: operationId(),
      });
      setMessage('判断を提案しました。「提案レビュー」で確認して適用できます。');
    } catch {}
  };
  return (
    <section aria-label="物語の整合性" style={panelStyle}>
      <h3>物語の整合性</h3>
      <button type="button" disabled={busy} onClick={() => void load()}>
        物語の整合性を調べる
      </button>
      {review ? (
        <>
          <p>
            {review.findings.length} 件の指摘 ／ {review.diagnosticsAvailable ? '文章診断の結果を含む' : '追加の文章診断は利用できません'}
          </p>
          {review.findings.map(finding => (
            <article key={finding.id}>
              <h4>
                {finding.rule} · {storyTerm(finding.severity)} · {storyTerm(finding.certainty)} · {storyTerm(finding.status)}
              </h4>
              <p>{finding.message}</p>
              {finding.reason ? <p>前回の判断： {finding.reason}</p> : null}
              <ul>
                {finding.evidence.map(source => (
                  <li key={source.path}>
                    <button type="button" disabled={!context.navigateDocument} onClick={() => void context.navigateDocument?.(source.path)}>
                      {source.path}
                    </button>
                    <small>{source.revision ?? '記録なし'}</small>
                  </li>
                ))}
              </ul>
              <label {...fieldProps(context, 'field')}>
                判断の理由
                <textarea
                  style={boundedControl}
                  value={reasons[finding.id] ?? ''}
                  onChange={e => setReasons(old => ({ ...old, [finding.id]: e.target.value }))}
                />
              </label>
              <div style={rowStyle}>
                {['confirmed', 'rejected', 'held', 'exception'].map(decision => (
                  <button
                    key={decision}
                    type="button"
                    disabled={busy || !reasons[finding.id]?.trim()}
                    onClick={() => void decide(finding.id, decision)}
                  >
                    {storyTerm(decision)}
                  </button>
                ))}
              </div>
            </article>
          ))}
        </>
      ) : null}
      {status}
    </section>
  );
}
type SavedScenarioView = { id: string; label: string; sceneId: string; alternatives: unknown[]; sourceFingerprint: string; stale: boolean };
function SavedScenariosPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [rows, setRows] = useState<SavedScenarioView[]>([]);
  const [selected, setSelected] = useState<SavedScenarioView | null>(null);
  const [comparison, setComparison] = useState<{ sourceFingerprint: string; alternatives: unknown[] } | null>(null);
  useEffect(() => {
    let active = true;
    setSelected(null);
    setComparison(null);
    void invoke<SavedScenarioView[]>('story.scenario.list', {})
      .then(rows => {
        if (active) setRows(rows);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const compare = async (row: SavedScenarioView) => {
    setSelected(row);
    setComparison(null);
    try {
      setComparison(await invoke('story.scenario.compare', { sceneId: row.sceneId, alternatives: row.alternatives }));
    } catch {}
  };
  return (
    <section aria-label="保存した仮説" style={panelStyle}>
      <h3>保存した仮説を比べる</h3>
      {!busy && !status && !rows.length && <p style={mutedStyle}>保存した仮説はありません。二つの案を比較した後で保存を提案できます。</p>}
      {rows.map(row => (
        <p key={row.id}>
          <button type="button" disabled={busy} onClick={() => void compare(row)}>
            {row.label} · {row.stale ? '再比較が必要' : '最新'}
          </button>
        </p>
      ))}
      {selected && comparison ? (
        <>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(comparison.alternatives, null, 2)}</pre>
          {selected.sourceFingerprint !== comparison.sourceFingerprint ? (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void invoke('story.scenario.save', {
                  ...selected,
                  sourceFingerprint: comparison.sourceFingerprint,
                  operation_id: operationId(),
                })
                  .then(() => setMessage('比較結果の更新を提案しました。「提案レビュー」で確認できます。'))
                  .catch(() => undefined)
              }
            >
              比較結果の更新を提案
            </button>
          ) : (
            [0, 1].map(index => (
              <button
                key={index}
                type="button"
                disabled={busy}
                onClick={() =>
                  void invoke('story.scenario.adopt', {
                    id: selected.id,
                    alternativeIndex: index,
                    sourceFingerprint: comparison.sourceFingerprint,
                    operation_id: operationId(),
                  })
                    .then(() => setMessage('採用案を提出しました。承認して適用するまで、作品の設定は変わりません。'))
                    .catch(() => undefined)
                }
              >
                採用を提案：案 {index + 1}
              </button>
            ))
          )}
        </>
      ) : null}
      {status}
    </section>
  );
}
function SharedContextExecution({
  context,
  sceneId,
  characterId,
}: {
  context: BrowserModuleContext;
  sceneId: string;
  characterId: string;
}) {
  const { invoke, busy, status } = useAction(context);
  const [scope, setScope] = useState<'author' | 'character' | 'reader'>('author');
  const [purpose, setPurpose] = useState('setting-qa');
  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{
    system: string;
    prompt: string;
    previewDigest: string;
    tokenCount: number;
    tokenExact: boolean;
  } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setPreview(null);
  }, [context.snapshot.projectId, context.snapshot.projectVersion, sceneId, characterId, scope, purpose, question]);
  const input = () => ({ sceneId, scope, purpose, question, ...(scope === 'character' ? { characterId } : {}), maxTokens: 4096 });
  const inspect = async () => {
    const id = ++generation.current;
    setPreview(null);
    try {
      const result = await invoke<NonNullable<typeof preview>>('assistant.context.prompt.preview', input());
      if (id === generation.current) setPreview(result);
    } catch {}
  };
  return (
    <section aria-label="共有する情報のプレビュー" style={panelStyle}>
      <h3>AIに渡す本文と設定</h3>
      <p>AIを動かさずに、渡す情報だけを確認できます。実行するには「AI連携」を開いてください。</p>
      <label {...fieldProps(context, 'field')}>
        視点{' '}
        <select {...fieldProps(context, 'select')} value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
          <option value="author">作者</option>
          <option value="character">登場人物</option>
          <option value="reader">読者</option>
        </select>
      </label>
      <label {...fieldProps(context, 'field')}>
        用途{' '}
        <select {...fieldProps(context, 'select')} value={purpose} onChange={e => setPurpose(e.target.value)}>
          <option value="setting-qa">設定への質問</option>
          <option value="continuation-options">続きを書く</option>
          <option value="first-read-reaction">読者の反応</option>
        </select>
      </label>
      <label {...fieldProps(context, 'field')}>
        質問
        <textarea style={boundedControl} value={question} maxLength={4000} onChange={e => setQuestion(e.target.value)} />
      </label>
      <button
        type="button"
        disabled={busy || !sceneId || !question.trim() || (scope === 'character' && !characterId)}
        onClick={() => void inspect()}
      >
        送信せずに内容を確認
      </button>
      {preview ? (
        <>
          <p>
            この端末で作成 ／ {preview.tokenCount} トークン（{preview.tokenExact ? '正確な値' : '推定値'}）
          </p>
          <details open>
            <summary>参照した情報と指示文</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{`${preview.system}\n${preview.prompt}`}</pre>
          </details>
        </>
      ) : null}
      {status}
    </section>
  );
}

function TemporalScenePanel({ context, scenes, entities }: { context: BrowserModuleContext; scenes: Entity[]; entities: Entity[] }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [sceneId, setSceneId] = useState('');
  const [earliest, setEarliest] = useState('');
  const [latest, setLatest] = useState('');
  const [characterId, setCharacterId] = useState('');
  const [predicate, setPredicate] = useState('rank');
  const [valueA, setValueA] = useState('');
  const [valueB, setValueB] = useState('');
  const [projection, setProjection] = useState<TemporalView | null>(null);
  const [comparison, setComparison] = useState<{
    sourceFingerprint: string;
    alternatives: Array<{ label: string; projection: TemporalView }>;
  } | null>(null);
  const [scenarioLabel, setScenarioLabel] = useState('');
  const [packageResult, setPackageResult] = useState<{ parts: unknown[]; omitted: number; budgetUnit: string } | null>(null);
  const request = useRef(0);
  useEffect(() => {
    request.current++;
    setProjection(null);
    setComparison(null);
    setPackageResult(null);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const name = (id: string | null) => (id === null ? 'なし' : (entities.find(item => item.id === id)?.name ?? id));
  const clear = () => {
    request.current++;
    setProjection(null);
    setComparison(null);
    setPackageResult(null);
  };
  const selectScene = (id: string) => {
    clear();
    setSceneId(id);
    const time = scenes.find(scene => scene.id === id)?.raw.world_time as { earliest?: unknown; latest?: unknown } | undefined;
    setEarliest(typeof time?.earliest === 'number' ? String(time.earliest) : '');
    setLatest(typeof time?.latest === 'number' ? String(time.latest) : '');
  };
  const inspect = async () => {
    const intent = ++request.current;
    try {
      const result = await invoke<TemporalView>('story.world-state.temporal', { sceneId });
      if (intent === request.current) setProjection(result);
    } catch {}
  };
  const proposeTime = async () => {
    try {
      const world_time = earliest === '' && latest === '' ? null : { earliest: Number(earliest), latest: Number(latest) };
      if ((earliest === '') !== (latest === '')) throw new Error('Enter both bounds or leave both empty.');
      await invoke('story.scene.metadata.update', { sceneId, patch: { world_time }, operation_id: operationId() });
      clear();
      setMessage('作中の日付の変更を提案しました。「提案レビュー」で確認できます。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  const event = (value: string) => ({ kind: 'attribute', subject: characterId, object: null, payload: { predicate, value } });
  const compare = async () => {
    const intent = ++request.current;
    try {
      const result = await invoke<{ sourceFingerprint: string; alternatives: Array<{ label: string; projection: TemporalView }> }>(
        'story.scenario.compare',
        {
          sceneId,
          alternatives: [
            { label: 'A', events: [event(valueA)] },
            { label: 'B', events: [event(valueB)] },
          ],
        },
      );
      if (intent === request.current) setComparison(result);
    } catch {}
  };
  const adopt = async (value: string) => {
    try {
      await invoke('story.state-proposals.create', { sceneId, event: event(value), operation_id: operationId() });
      setMessage('仮説の採用を提案しました。承認して適用するまで、作品の設定は変わりません。');
    } catch {}
  };
  const preview = async (scope: 'author' | 'character' | 'reader') => {
    const intent = ++request.current;
    try {
      const result = await invoke<{ parts: unknown[]; omitted: number; budgetUnit: string }>('story.context.package', {
        sceneId,
        scope,
        ...(scope === 'character' ? { characterId } : {}),
        budget: 12000,
      });
      if (intent === request.current) setPackageResult(result);
    } catch {}
  };
  const cells = (data: TemporalView) => (
    <ul>
      {data.state.map(cell => (
        <li key={JSON.stringify([cell.subject, cell.predicate])}>
          <strong>
            {name(cell.subject)} · {storyTerm(cell.predicate)} · {storyTerm(cell.status)}
          </strong>
          {cell.facts.map(fact => (
            <div key={JSON.stringify([fact.value, fact.sceneId, fact.evidence.path, fact.evidence.revision])}>
              {name(fact.value)} · {name(fact.sceneId)}{' '}
              <small>
                {fact.evidence.path} · {fact.evidence.revision ?? '未確認'}
              </small>
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
  return (
    <section aria-label="シーン時点の設定" style={panelStyle}>
      <h3>シーン時点の日時と設定</h3>
      {!scenes.length && <p style={mutedStyle}>確認するシーンがありません。「作品と構成」でシーンを追加してください。</p>}
      <label {...fieldProps(context, 'field')}>
        シーン{' '}
        <select {...fieldProps(context, 'select')} value={sceneId} onChange={e => selectScene(e.target.value)}>
          <option value="">シーンを選択</option>
          {scenes.map(scene => (
            <option key={scene.id} value={scene.id}>
              {String(scene.raw.title ?? scene.name ?? scene.id)}
            </option>
          ))}
        </select>
      </label>
      <div style={rowStyle}>
        <label {...fieldProps(context, 'field')}>
          最も早い日{' '}
          <input {...fieldProps(context, 'text')} type="number" step="1" value={earliest} onChange={e => setEarliest(e.target.value)} />
        </label>
        <label {...fieldProps(context, 'field')}>
          最も遅い日{' '}
          <input {...fieldProps(context, 'text')} type="number" step="1" value={latest} onChange={e => setLatest(e.target.value)} />
        </label>
      </div>
      <p style={mutedStyle}>
        作中の基準日を0として整数で指定します。同じ日なら日付が確定し、空欄なら未確定です。章やシーンの並び順には影響しません。
      </p>
      <div style={rowStyle}>
        <button type="button" disabled={!sceneId || busy} onClick={() => void proposeTime()}>
          日付の変更を提案
        </button>
        <button type="button" disabled={!sceneId || busy} onClick={() => void inspect()}>
          この時点の設定を確認
        </button>
      </div>
      {projection && projection.sceneId === sceneId && (
        <section>
          <p>
            物語での順番： {projection.narrativeOrder} ·{' '}
            {projection.worldTime ? `基準日から${projection.worldTime.earliest}〜${projection.worldTime.latest}日` : '作中の日付は未確定'}
          </p>
          {cells(projection)}
          <p>
            {projection.unresolved.length} 件の時期未確定の出来事 ／ {projection.candidates.length} 件の未確認候補
          </p>
          <h4>登場人物が信じていること</h4>
          <ul>
            {projection.beliefs.map(fact => (
              <li key={JSON.stringify([fact.subject, fact.predicate, fact.value])}>
                {name(fact.subject)} · {storyTerm(fact.predicate)} · {name(fact.value)}
              </li>
            ))}
          </ul>
          <h4>読者に明かしたこと</h4>
          <ul>
            {projection.disclosed.map(fact => (
              <li key={JSON.stringify([fact.subject, fact.predicate, fact.value])}>
                {name(fact.subject)} · {storyTerm(fact.predicate)} · {name(fact.value)}
              </li>
            ))}
          </ul>
        </section>
      )}
      <h3>仮説を比較する</h3>
      <label {...fieldProps(context, 'field')}>
        登場人物{' '}
        <select
          {...fieldProps(context, 'select')}
          value={characterId}
          onChange={e => {
            setCharacterId(e.target.value);
            setComparison(null);
            setPackageResult(null);
          }}
        >
          <option value="">登場人物を選択</option>
          {entities
            .filter(e => e.type === 'character')
            .map(e => (
              <option key={e.id} value={e.id}>
                {e.name ?? e.id}
              </option>
            ))}
        </select>
      </label>
      <label {...fieldProps(context, 'field')}>
        比べる設定{' '}
        <select
          {...fieldProps(context, 'select')}
          value={predicate}
          onChange={e => {
            setPredicate(e.target.value);
            setComparison(null);
          }}
        >
          <option value="rank">地位</option>
          <option value="affiliation">所属</option>
          <option value="life">生死</option>
        </select>
      </label>
      <label {...fieldProps(context, 'field')}>
        案A{' '}
        <input
          {...fieldProps(context, 'text')}
          value={valueA}
          onChange={e => {
            setValueA(e.target.value);
            setComparison(null);
          }}
        />
      </label>
      <label {...fieldProps(context, 'field')}>
        案B{' '}
        <input
          {...fieldProps(context, 'text')}
          value={valueB}
          onChange={e => {
            setValueB(e.target.value);
            setComparison(null);
          }}
        />
      </label>
      <button type="button" disabled={!sceneId || !characterId || !valueA.trim() || !valueB.trim() || busy} onClick={() => void compare()}>
        仮説を比較（作品の設定は変更しません）
      </button>
      {comparison ? (
        <section aria-label="仮説の比較結果">
          {comparison.alternatives.map((alternative, index) => (
            <article key={alternative.label}>
              <h4>案 {alternative.label} （仮説）</h4>
              {cells(alternative.projection)}
              <button type="button" disabled={busy} onClick={() => void adopt(index === 0 ? valueA : valueB)}>
                採用を提案：案 {alternative.label}
              </button>
            </article>
          ))}
        </section>
      ) : null}
      {comparison ? (
        <form
          onSubmit={e => {
            e.preventDefault();
            void invoke('story.scenario.save', {
              sceneId,
              label: scenarioLabel.trim(),
              sourceFingerprint: comparison.sourceFingerprint,
              alternatives: [
                { label: 'A', events: [event(valueA)] },
                { label: 'B', events: [event(valueB)] },
              ],
              operation_id: operationId(),
            })
              .then(() => setMessage('仮説の保存を提案しました。「提案レビュー」で確認できます。'))
              .catch(() => undefined);
          }}
        >
          <label {...fieldProps(context, 'field')}>
            仮説の名前
            <input
              {...fieldProps(context, 'text')}
              value={scenarioLabel}
              onChange={e => setScenarioLabel(e.target.value)}
              required
              maxLength={256}
            />
          </label>
          <button type="submit" disabled={busy || !scenarioLabel.trim()}>
            仮説の保存を提案
          </button>
        </form>
      ) : null}
      <SavedScenariosPanel context={context} />
      <NarrativeReviewPanel context={context} sceneId={sceneId} />
      <h3>視点ごとに情報を確認</h3>
      <div style={rowStyle}>
        {(['author', 'character', 'reader'] as const).map(scope => (
          <button
            key={scope}
            type="button"
            disabled={busy || !sceneId || (scope === 'character' && !characterId)}
            onClick={() => void preview(scope)}
          >
            {storyTerm(scope)}の視点
          </button>
        ))}
      </div>
      <SharedContextExecution context={context} sceneId={sceneId} characterId={characterId} />
      {packageResult ? (
        <details open>
          <summary>
            {packageResult.parts.length} 項目 ／ 省略 {packageResult.omitted} 項目 ／ {packageResult.budgetUnit}
          </summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(packageResult.parts, null, 2)}</pre>
        </details>
      ) : null}
      {status}
    </section>
  );
}

function WorldStatePanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [workbench, setWorkbench] = useState<WorldStateWorkbench | null>(null);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const refresh = async () => {
    const [nextWorkbench, nextEntities] = await Promise.all([
      invoke<WorldStateWorkbench>('story.world-state.workbench', {}),
      invoke<Entity[]>('story.entities.list', {}),
    ]);
    setWorkbench(nextWorkbench);
    setEntities(nextEntities);
  };
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const act = async (action: 'approve' | 'reject', id: string) => {
    try {
      await invoke(`story.state-proposals.${action}`, { id, operation_id: operationId() });
      await refresh();
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const saveEdit = async (id: string) => {
    try {
      const event = JSON.parse(draft) as Record<string, unknown>;
      const updated = await invoke<{ id: string; status: string; event: Record<string, unknown>; history: Array<Record<string, unknown>> }>(
        'story.state-proposals.update',
        { id, event, operation_id: operationId() },
      );
      setWorkbench(previous =>
        previous
          ? { ...previous, proposals: previous.proposals.map(proposal => (proposal.id === id ? { ...proposal, ...updated } : proposal)) }
          : previous,
      );
      setEditingId(null);
      setDraft('');
      setMessage('出来事の変更を提案しました。「提案レビュー」で確認できます。');
    } catch {
      /* The panel displays parse or action errors. */
    }
  };
  const entityName = (id: unknown) => {
    if (typeof id !== 'string') return '不明';
    const entity = entities.find(item => item.id === id);
    return entity?.name ?? String(entity?.raw.title ?? id);
  };
  return (
    <section style={panelStyle} aria-label="作中世界の状態">
      <h2>作中の変化を確認する</h2>
      <button type="button" style={buttonStyle} disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
        作中の変化を再読み込み
      </button>
      {workbench ? (
        <>
          <p>
            {workbench.scenes.length} シーン ／ {workbench.events.length} 件の変化 ／ {workbench.proposals.length} 件の提案
          </p>
          <TemporalScenePanel key={context.snapshot.projectId} context={context} scenes={workbench.scenes} entities={entities} />
          <h3>確定した変化</h3>
          {workbench.events.length ? (
            <ul>
              {workbench.events.map(event => (
                <li key={JSON.stringify([event.sceneId, event.order, event.kind, event.subject, event.object, event.payload])}>
                  {entityName(event.subject)} {storyTerm(event.kind)}
                  {event.object ? ` → ${entityName(event.object)}` : ''} · {entityName(event.sceneId)}
                </li>
              ))}
            </ul>
          ) : (
            <p style={mutedStyle}>確定した変化はまだありません。状態の変更案を「提案レビュー」で適用すると、ここに表示されます。</p>
          )}
          <h3>確認待ちの変更案</h3>
          {!workbench.proposals.length && <p style={mutedStyle}>確認する変更案はありません。シーンを選ぶと、現在の設定を調べられます。</p>}
          <ul>
            {workbench.proposals.map(proposal => (
              <li key={proposal.id}>
                <strong>{storyTerm(proposal.status)}</strong> · {storyTerm(String(proposal.event.kind ?? 'event'))} 対象：{' '}
                {entityName(proposal.event.subject)}
                {proposal.event.object ? ` → ${entityName(proposal.event.object)}` : ''} · {entityName(proposal.event.sceneId)}
                {editingId === proposal.id ? (
                  <div style={panelStyle}>
                    <label {...fieldProps(context, 'field')}>
                      変更案の内容{' '}
                      <textarea
                        style={boundedControl}
                        aria-label="出来事のデータ（JSON）"
                        rows={10}
                        value={draft}
                        onChange={event => setDraft(event.target.value)}
                      />
                    </label>
                    <div style={rowStyle}>
                      <button type="button" style={buttonStyle} disabled={busy} onClick={() => void saveEdit(proposal.id)}>
                        編集内容を提案
                      </button>
                      <button
                        type="button"
                        style={buttonStyle}
                        onClick={() => {
                          setEditingId(null);
                          setDraft('');
                        }}
                      >
                        編集をやめる
                      </button>
                    </div>
                  </div>
                ) : null}
                {proposal.history?.length ? (
                  <details>
                    <summary>提案の履歴（{proposal.history.length}件）</summary>
                    <ul>
                      {proposal.history.map((entry, index) => (
                        <li key={index}>
                          {storyTerm(String(entry.action ?? 'update'))} · {String(entry.at ?? '')}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {proposal.status === 'proposed' || proposal.status === 'stale' ? (
                  <span style={rowStyle}>
                    {editingId !== proposal.id && (
                      <button
                        type="button"
                        style={buttonStyle}
                        disabled={busy}
                        onClick={() => {
                          setEditingId(proposal.id);
                          setDraft(JSON.stringify(proposal.event, null, 2));
                        }}
                      >
                        変更案を編集
                      </button>
                    )}
                    <button type="button" style={buttonStyle} disabled={busy} onClick={() => void act('approve', proposal.id)}>
                      変更案の承認を提案
                    </button>
                    <button type="button" style={buttonStyle} disabled={busy} onClick={() => void act('reject', proposal.id)}>
                      却下を提案
                    </button>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {status}
    </section>
  );
}

function ZukanReviewPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [suggestions, setSuggestions] = useState<ZukanSuggestion[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const submitted = useRef(new Set<string>());
  const refresh = async () => {
    const result = await invoke<{ pendingCount: number; suggestions: ZukanSuggestion[] }>('story.zukan-suggestions.list', {
      status: 'pending',
    });
    setPendingCount(result.pendingCount);
    setSuggestions(result.suggestions);
  };
  useEffect(() => {
    submitted.current.clear();
    void refresh().catch(() => undefined);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const decide = async (decision: 'approve' | 'reject', item: ZukanSuggestion) => {
    try {
      await invoke(`story.zukan-suggestions.${decision}`, {
        id: item.id,
        ...(decision === 'approve' && item.entityRevision ? { entityRevision: item.entityRevision } : {}),
        operation_id: operationId(),
      });
      submitted.current.add(item.id);
      setMessage(`図鑑の候補を${decision === 'approve' ? '承認' : '却下'}する案を提出しました。「提案レビュー」で確認できます。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  return (
    <section style={panelStyle} aria-label="図鑑への提案">
      <h2>図鑑に加える候補を確認する</h2>
      {pendingCount > 0 && <p>確認待ち：{pendingCount}件</p>}
      <button type="button" style={buttonStyle} disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
        候補を再読み込み
      </button>
      {suggestions.length ? (
        <ul>
          {suggestions.map(item => (
            <li key={item.id}>
              <strong>{item.entityName ?? item.entityId}</strong> · {storyTerm(item.kind ?? 'note')} · {storyTerm(item.source)} ·{' '}
              {item.blockPath}
              <p>{item.proposedText}</p>
              {item.evidence.length > 0 && (
                <details>
                  <summary>根拠（{item.evidence.length}件）</summary>
                  <ul>
                    {item.evidence.map((evidence, index) => (
                      <li key={`${evidence.sceneId ?? 'quote'}-${index}`}>
                        {evidence.sceneId ? `${evidence.sceneId}: ` : ''}
                        {evidence.quote}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {submitted.current.has(item.id) && (
                <p role="status">判断を提案しました。「提案レビュー」で適用するまで、候補は確認待ちです。</p>
              )}
              <div style={rowStyle}>
                <button
                  type="button"
                  style={buttonStyle}
                  disabled={busy || !item.entityRevision || submitted.current.has(item.id)}
                  onClick={() => void decide('approve', item)}
                >
                  {submitted.current.has(item.id) ? '承認案を提出済み' : '承認を提案'}
                </button>
                <button
                  type="button"
                  style={buttonStyle}
                  disabled={busy || submitted.current.has(item.id)}
                  onClick={() => void decide('reject', item)}
                >
                  {submitted.current.has(item.id) ? '判断を提出済み' : '却下を提案'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p style={mutedStyle}>確認待ちの候補はありません。新しい候補が届いたら「候補を再読み込み」で確認できます。</p>
      )}
      {status}
    </section>
  );
}

function SeriesSettingsPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [series, setSeries] = useState<Array<{ id: string; name: string; bibleProjectId?: string; legacyBibleProjectId?: string }>>([]);
  const [repositories, setRepositories] = useState<Array<{ id: string; title: string }>>([]);
  const [name, setName] = useState('');
  const [bibleProjectId, setBibleRepositoryId] = useState('');
  const [selected, setSelected] = useState('');
  const [binding, setBinding] = useState<unknown>(null);
  const refresh = async () => {
    const [seriesRows, repoList, currentBinding] = await Promise.all([
      invoke<typeof series>('story.series.list', {}),
      invoke<{ projects: typeof repositories }>('core.projects.list', {}),
      invoke('story.series.binding.get', {}),
    ]);
    setSeries(seriesRows);
    setRepositories(repoList.projects);
    setBinding(currentBinding);
  };
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      const created = await invoke<{ id: string }>('story.series.create', { name, bibleProjectId, operation_id: operationId() });
      setName('');
      setSelected(created.id);
      await refresh();
      setMessage('シリーズの作成を提案しました。「提案レビュー」で確認できます。');
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const bind = async () => {
    if (!selected) return;
    try {
      await invoke('story.series.binding.update', { seriesId: selected, operation_id: operationId() });
      await refresh();
      setMessage('シリーズへの追加を提案しました。共通設定集は参照専用です。');
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const selectedSeries = useMemo(() => series.find(item => item.id === selected), [series, selected]);
  return (
    <section style={panelStyle} aria-label="シリーズ設定">
      <h2>作品と共通設定集を結び付ける</h2>
      {!busy && !status && !series.length && (
        <p style={mutedStyle}>シリーズはまだありません。名前と共通設定集に使う作品を指定して、作成を提案できます。</p>
      )}
      <form style={panelStyle} onSubmit={event => void create(event)}>
        <label {...fieldProps(context, 'field')}>
          シリーズ名 <input {...fieldProps(context, 'text')} value={name} onChange={event => setName(event.target.value)} />
        </label>
        <label {...fieldProps(context, 'field')}>
          共通設定集に使う作品{' '}
          <select
            {...fieldProps(context, 'select')}
            required
            value={bibleProjectId}
            onChange={event => setBibleRepositoryId(event.target.value)}
          >
            <option value="">作品を選択</option>
            {repositories.map(project => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" style={buttonStyle} disabled={busy || !name.trim() || !bibleProjectId}>
          シリーズの作成を提案
        </button>
      </form>
      <label {...fieldProps(context, 'field')}>
        シリーズ{' '}
        <select {...fieldProps(context, 'select')} value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">シリーズを選択</option>
          {series.map(item => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {selectedSeries?.bibleProjectId ? (
        <p style={mutedStyle}>共通設定集： {selectedSeries.bibleProjectId}</p>
      ) : selectedSeries?.legacyBibleProjectId ? (
        <p role="status">このシリーズの設定集の参照先を確認してください。</p>
      ) : null}
      <div style={rowStyle}>
        <button type="button" style={buttonStyle} disabled={busy || !selected} onClick={() => void bind()}>
          この作品の紐付けを提案
        </button>
        <button type="button" style={buttonStyle} disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
          シリーズを再読み込み
        </button>
      </div>
      <details>
        <summary>現在の紐付け</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(binding, null, 2)}</pre>
      </details>
      {status}
    </section>
  );
}

const components: Record<string, React.ComponentType<{ context: BrowserModuleContext }>> = {
  'story.navigator': StoryNavigator,
  'story.inspector': StoryInspector,
  'story.continuity': ContinuityPanel,
  'story.world-state': WorldStatePanel,
  'story.zukan-review': ZukanReviewPanel,
  'story.series': SeriesSettingsPanel,
};

export const browserModule: BrowserModuleDefinition = {
  async mount(contributionId, element, context) {
    const Component = components[contributionId];
    if (!Component) throw new TypeError(`Unknown Story UI contribution: ${contributionId}`);
    const root: Root = createRoot(element);
    root.render(<Component context={context} />);
    return () => root.unmount();
  },
};
