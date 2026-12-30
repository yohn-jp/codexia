import {
  type ActionResult,
  ASSISTANT_QUESTION_MAX_LENGTH,
  type BrowserModuleContext,
  type BrowserModuleDefinition,
  codePointLimitMessage,
  SCENARIO_LABEL_MAX_LENGTH,
  type SnapshotId,
} from '@codexia/contracts';
import { readAllStoryEntities } from '@codexia/contracts/story-entities';
import type { NotesBlock, NotesSection, StructuredNotes } from '@codexia/contracts/story-notes';
import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readStoryNotes } from './notes.js';
import { locationAndCastPatch, SceneImpactPanel, useSceneImpact } from './scene-impact-browser.js';
import {
  Actions,
  AreaField,
  Button,
  ChoiceField,
  Group,
  Heading,
  Help,
  Item,
  List,
  Notice,
  PartContext,
  partOf,
  Result,
  Stack,
  Text,
  TextField,
  usePart,
} from './ui.js';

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
  manuscript?: Entity & { body?: string };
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
type ThreadPayoffImpact = {
  projectVersion: number;
  thread: { id: string; name?: string };
  source: { sceneId: string; name?: string; metadataRevision?: string };
  candidates: Array<{ sceneId: string; name?: string; path: string; reasons: string[]; duplicateId: boolean }>;
  missing: Array<{ sceneId: string; reasons: string[] }>;
};
type PlantRegistration = { threadId: string; sceneId: string };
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

type EditableField = { key: string; label: string; kind?: 'text' | 'textarea' | 'list' | 'number' | 'ref' | 'refs'; refType?: string };
type RelationChoice = { kind: string; targetType?: string };

const TYPE_LABELS: Record<string, string> = {
  character: '人物',
  location: '場所',
  item: '持ち物・道具',
  faction: '勢力',
  event: '出来事',
  thread: '伏線',
  scene: '場面',
  chapter: '章',
  volume: '巻',
  arc: '物語の流れ',
  lore: '設定',
  dialogue_sketch: '会話スケッチ',
};
const RELATION_LABELS: Record<string, string> = {
  plants: '仕込む',
  advances: '進める',
  payoff: '回収する',
  planted: '仕込んだ場面',
  related: '関連',
  affiliated: '所属',
};
const THREAD_STATE_LABELS: Record<string, string> = {
  unset: '未設定',
  planted: '仕込み済み',
  recalled: '思い出し済み',
  resolved: '回収済み',
};
const PAYOFF_REASON_LABELS: Record<string, string> = {
  'thread-resolution': '伏線の「回収する場面」に指定',
  'thread-payoff': '伏線の関連に「回収する」として登録',
  'scene-payoff': '場面の関連に「回収する」として登録',
};
const PROPOSAL_STATUS_LABELS: Record<string, string> = {
  proposed: '提案中',
  stale: '内容が古い',
  approved: '承認済み',
  rejected: '却下済み',
};
const EVENT_KIND_LABELS: Record<string, string> = {
  location: '居場所',
  acquaintance: '面識',
  ownership: '所有',
  knowledge: '知識',
  attribute: '属性',
};
const DISPOSITION_LABELS: Record<string, string> = {
  confirmed: '確定する',
  rejected: '却下する',
  held: '保留する',
  exception: '例外とする',
};
const SCOPE_LABELS = { author: '作者', character: '登場人物', reader: '読者' } as const;
const PURPOSE_LABELS: Record<string, string> = {
  'setting-qa': '設定について質問する',
  'continuation-options': '続きの案を出す',
  'first-read-reaction': '初めて読む人の反応を見る',
};
const CONFIDENCE_LABELS: Record<string, string> = { exact: '確実', estimated: '推定', unknown: '不明' };

const label = (labels: Record<string, string>, key: string): string => labels[key] ?? key;
const typeLabel = (type: string): string => label(TYPE_LABELS, type);
const entityLabel = (entity: Entity): string => entity.name ?? String(entity.raw.title ?? '名称未設定');
const splitList = (value: string): string[] =>
  value
    .split(/[,、]/)
    .map(item => item.trim())
    .filter(Boolean);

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
    { key: 'folder', label: '分類フォルダー' },
  ],
  location: [
    { key: 'region', label: '地域' },
    { key: 'description', label: '説明', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  item: [
    { key: 'category', label: '種類' },
    { key: 'owner', label: '持ち主', kind: 'ref', refType: 'character' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  faction: [
    { key: 'leader', label: '指導者', kind: 'ref', refType: 'character' },
    { key: 'members', label: '構成員', kind: 'refs', refType: 'character' },
    { key: 'status', label: '状態' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  event: [
    { key: 'date', label: '物語内の日付' },
    { key: 'location', label: '場所', kind: 'ref', refType: 'location' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  thread: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '回収する場面', kind: 'ref', refType: 'scene' },
    { key: 'keywords', label: 'キーワード', kind: 'list' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  scene: [
    { key: 'title', label: '題名' },
    { key: 'goal', label: '場面の目的', kind: 'textarea' },
    { key: 'conflict', label: '葛藤', kind: 'textarea' },
    { key: 'date', label: '物語内の日付' },
    { key: 'pov', label: '視点人物', kind: 'ref', refType: 'character' },
    { key: 'location', label: '場所', kind: 'ref', refType: 'location' },
    { key: 'appears', label: '登場する項目', kind: 'refs' },
    { key: 'mentions', label: '言及される項目', kind: 'refs' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  chapter: [
    { key: 'title', label: '題名' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'order', label: '順序', kind: 'number' },
  ],
  volume: [
    { key: 'title', label: '題名' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'order', label: '順序', kind: 'number' },
  ],
  arc: [
    { key: 'status', label: '状態' },
    { key: 'resolution', label: '結末' },
    { key: 'threads', label: '関わる伏線', kind: 'refs', refType: 'thread' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  lore: [
    { key: 'aliases', label: '別名', kind: 'list' },
    { key: 'summary', label: '要約', kind: 'textarea' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
  dialogue_sketch: [
    { key: 'title', label: '題名' },
    { key: 'tags', label: 'タグ', kind: 'list' },
  ],
};

/** The presentations of a thread that this entity's relations register. */
function plantRegistrations(entity: Pick<Entity, 'id' | 'type'>, relations: Array<Record<string, unknown>>): PlantRegistration[] {
  return relations.flatMap(({ target, kind }) => {
    if (typeof target !== 'string') return [];
    if (entity.type === 'scene' && (kind === 'plants' || kind === 'planted')) return [{ threadId: target, sceneId: entity.id }];
    if (entity.type === 'thread' && kind === 'planted') return [{ threadId: entity.id, sceneId: target }];
    return [];
  });
}

/** Read once when a presentation is removed, so the list stays on the version before the change. */
function ThreadPayoffImpactList({ context, threadId, sceneId }: { context: BrowserModuleContext } & PlantRegistration) {
  const [impact, setImpact] = useState<ThreadPayoffImpact | null | 'error'>(null);
  const [attempt, setAttempt] = useState(0);
  const [openError, setOpenError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setImpact(null);
    void context
      .invoke('story.threads.lifecycle', { threadId, plantSceneId: sceneId })
      .then(result => {
        if (!cancelled) setImpact(resultData<{ impact: ThreadPayoffImpact }>(result).impact);
      })
      .catch(() => {
        if (!cancelled) setImpact('error');
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, sceneId, attempt]);
  const open = async (path: string) => {
    setOpenError('');
    try {
      await context.navigateDocument?.(path);
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
    }
  };
  if (impact === null) return <Help>回収場面を調べています。</Help>;
  if (impact === 'error')
    return (
      <>
        <Notice role="alert">回収場面を取得できませんでした。</Notice>
        <Actions>
          <Button onClick={() => setAttempt(value => value + 1)}>再取得</Button>
        </Actions>
      </>
    );
  const heading = `「${impact.thread.name ?? '名称未設定'}」の回収場面（間接の見直し候補）`;
  return (
    <Group title={heading} label={heading}>
      <Help>
        {impact.source.metadataRevision === undefined ? '場面として確認できない登録先' : `「${impact.source.name ?? '名称未設定'}」`}
        の提示を変える前の版（{impact.projectVersion}
        ）の登録です。本文の根拠ではなく、見直しの判断には記録しません。
      </Help>
      {impact.candidates.length ? (
        <List>
          {impact.candidates.map(candidate => (
            <Item key={candidate.sceneId}>
              <Actions>
                <span>
                  {candidate.name ?? '名称未設定'}（{candidate.reasons.map(reason => label(PAYOFF_REASON_LABELS, reason)).join('、')}
                  {candidate.duplicateId ? '／同じIDの場面が複数あります' : ''}）
                </span>
                <Button disabled={!context.navigateDocument} onClick={() => void open(candidate.path)}>
                  場面を開く
                </Button>
              </Actions>
            </Item>
          ))}
        </List>
      ) : impact.missing.length ? null : (
        <Help>回収場面は登録されていません。影響がないことを示すものではありません。</Help>
      )}
      {impact.missing.length ? <Help>登録先の場面が見つからない回収が{impact.missing.length}件あります。</Help> : null}
      {openError ? <Notice role="alert">{openError}</Notice> : null}
    </Group>
  );
}

/** One editable entity field. References are chosen by name; values stay the stored identifiers. */
function FieldInput({
  field,
  value,
  onChange,
  entities,
}: {
  field: EditableField;
  value: string;
  onChange: (next: string) => void;
  entities: Entity[];
}) {
  if (field.kind === 'ref' || field.kind === 'refs') {
    const candidates = entities.filter(item => !field.refType || item.type === field.refType);
    const selected = field.kind === 'refs' ? splitList(value) : value ? [value] : [];
    const unknown = selected.filter(id => !candidates.some(item => item.id === id));
    const options = (
      <>
        {field.kind === 'ref' ? <option value="">未設定</option> : null}
        {candidates.map(item => (
          <option key={item.id} value={item.id}>
            {entityLabel(item)}
            {field.refType ? '' : `（${typeLabel(item.type)}）`}
          </option>
        ))}
        {unknown.map(id => (
          <option key={id} value={id}>
            見つからない項目
          </option>
        ))}
      </>
    );
    return field.kind === 'refs' ? (
      <ChoiceField
        label={field.label}
        multiple
        value={selected}
        onChange={event => onChange(Array.from(event.target.selectedOptions, option => option.value).join(', '))}
      >
        {options}
      </ChoiceField>
    ) : (
      <ChoiceField label={field.label} value={value} onChange={event => onChange(event.target.value)}>
        {options}
      </ChoiceField>
    );
  }
  return field.kind === 'textarea' ? (
    <AreaField label={field.label} value={value} onChange={event => onChange(event.target.value)} />
  ) : (
    <TextField
      label={field.label}
      type={field.kind === 'number' ? 'number' : 'text'}
      value={value}
      placeholder={field.kind === 'list' ? '読点またはカンマで区切る' : undefined}
      onChange={event => onChange(event.target.value)}
    />
  );
}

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
        <AreaField
          key={`${prefix}-${index}`}
          label="段落"
          value={block.text}
          onChange={event => update(index, prior => (prior.type === 'paragraph' ? { ...prior, text: event.target.value } : prior))}
        />
      ) : (
        <Group key={`${prefix}-${index}`} title={block.type === 'steps' ? '手順' : '用語と説明'}>
          {block.items.map((item, itemIndex) => (
            <Actions key={itemIndex}>
              <Text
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
              <Text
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
            </Actions>
          ))}
        </Group>
      ),
    );
  const renderSection = (section: NotesSection, path: number[]) => (
    <Group key={path.join('.')} label="入れ子のメモ">
      <TextField
        label={path.length > 1 ? '小見出し' : '見出し'}
        value={section.heading}
        onChange={event =>
          onChange({ ...value, sections: patchSectionTree(value.sections, path, prior => ({ ...prior, heading: event.target.value })) })
        }
      />
      {renderBlocks(section.body, (index, change) => updateSectionBlock(path, index, change), `section-${path.join('-')}`)}
      <Actions>
        <Button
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
        </Button>
        <Button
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
        </Button>
        <Button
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
          この見出しを削除
        </Button>
      </Actions>
      {section.children.map((child, index) => renderSection(child, [...path, index]))}
    </Group>
  );
  return (
    <Group title="メモ" label="構造化メモ">
      {renderBlocks(value.lead, (index, change) => updateLead(index, change), 'lead')}
      <Actions>
        <Button onClick={() => onChange({ ...value, lead: [...value.lead, { type: 'paragraph', text: '' }] })}>冒頭の段落を追加</Button>
        <Button onClick={() => onChange({ ...value, sections: [...value.sections, { heading: '', body: [], children: [] }] })}>
          見出しを追加
        </Button>
      </Actions>
      {value.sections.map((section, index) => renderSection(section, [index]))}
    </Group>
  );
}

function resultData<T>(result: ActionResult): T {
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
  return result.data as T;
}

function operationId(): string {
  return `story-ui-${globalThis.crypto.randomUUID()}`;
}

function impactEntityName(entities: Entity[], id: string): string {
  const entity = entities.find(item => item.id === id);
  if (!entity) return id;
  const chapter = entity.type === 'scene' ? entities.find(item => item.type === 'chapter' && item.id === entity.raw.chapter) : undefined;
  return chapter ? `${entityLabel(chapter)} ／ ${entityLabel(entity)}` : entityLabel(entity);
}

function matchesEntitySearch(entity: Entity, query: string): boolean {
  const aliases = Array.isArray(entity.raw.aliases) ? entity.raw.aliases.filter((value): value is string => typeof value === 'string') : [];
  const tags = Array.isArray(entity.raw.tags) ? entity.raw.tags.filter((value): value is string => typeof value === 'string') : [];
  const haystack = [entityLabel(entity), typeLabel(entity.type), ...aliases, ...tags].join(' ').toLocaleLowerCase();
  return haystack.includes(query.trim().toLocaleLowerCase());
}

function ReadOnlyNotes({ value }: { value: StructuredNotes | null }) {
  const part = usePart();
  if (!value) return <Help>メモはありません。</Help>;
  const renderBlocks = (blocks: NotesBlock[]) => (
    <ul className={part('list')}>
      {blocks.map((block, index) => (
        <li className={part('item')} key={index}>
          {block.type === 'paragraph' ? (
            block.text
          ) : (
            <ul className={part('list')}>
              {block.items.map((item, itemIndex) => (
                <li className={part('item')} key={itemIndex}>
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
        {section.heading ? <Heading>{section.heading}</Heading> : null}
        {renderBlocks(section.body)}
        {renderSections(section.children)}
      </section>
    ));
  return (
    <section aria-label="連携した設定資料のメモ">
      {renderBlocks(value.lead)}
      {renderSections(value.sections)}
    </section>
  );
}

function useAction(context: BrowserModuleContext) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const invoke = async <T,>(id: string, input: unknown, isCurrent = () => true): Promise<T> => {
    setBusy(true);
    setMessage('');
    try {
      const result = await context.invoke(id, input);
      return resultData<T>(result);
    } catch (error) {
      if (isCurrent()) setMessage(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const listEntities = async (filter: { type?: string } = {}): Promise<Entity[]> => {
    setBusy(true);
    setMessage('');
    try {
      const result = await readAllStoryEntities(input => context.invoke('story.entities.list', input), { ...filter, detail: true });
      return resultData<Entity[]>(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      setBusy(false);
    }
  };
  const status = message ? <Notice role="alert">{message}</Notice> : busy ? <Notice role="status">読み込んでいます…</Notice> : null;
  return { invoke, listEntities, busy, setMessage, setBusy, status };
}

function StoryNavigator({ context }: { context: BrowserModuleContext }) {
  const { invoke, listEntities, busy, status, setMessage } = useAction(context);
  const [tree, setTree] = useState<VolumeTree>([]);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [sceneId, setSceneId] = useState('');
  const [scene, setScene] = useState<SceneContext | null>(null);
  const sceneRead = useRef(0);
  const [metadata, setMetadata] = useState<Record<string, string>>({});
  const pendingReorder = useRef<{ intent: string; idempotencyKey: string } | null>(null);
  const refresh = async () => {
    const result = await invoke<{ tree: VolumeTree }>('story.volumes.tree', {});
    setTree(result.tree);
  };
  useEffect(() => {
    void refresh().catch(() => undefined);
    void listEntities()
      .then(setEntities)
      .catch(() => setEntities([]));
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const selectScene = async (id: string) => {
    const generation = ++sceneRead.current;
    const isCurrent = () => generation === sceneRead.current;
    setSceneId(id);
    setScene(null);
    try {
      const selected = await invoke<SceneContext | null>('story.scene.context', { sceneId: id }, isCurrent);
      if (!isCurrent()) return;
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
      if (isCurrent()) setScene(null);
    }
  };
  const locationAndCast = { location: metadata.location?.trim() || null, appears: splitList(metadata.appears ?? '') };
  const impact = useSceneImpact(
    context,
    scene?.scene.id ?? '',
    scene?.sceneRevision,
    scene ? locationAndCastPatch(scene.scene.raw, locationAndCast) : null,
  );
  const saveMetadata = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!scene || scene.scene.id !== sceneId || impact.blocksProposal) return;
    const generation = sceneRead.current;
    const isCurrent = () => generation === sceneRead.current;
    const patch: Record<string, unknown> = { ...locationAndCast, mentions: splitList(metadata.mentions ?? '') };
    for (const key of ['title', 'goal', 'conflict', 'date', 'pov'] as const) patch[key] = metadata[key]?.trim() || null;
    try {
      await invoke(
        'story.scene.metadata.update',
        {
          sceneId: scene.scene.id,
          patch,
          baseRevision: impact.proposalRevision,
          operationId: operationId(),
        },
        isCurrent,
      );
      if (!isCurrent()) return;
      setMessage(`「${entityLabel(scene.scene)}」の場面情報の変更を提案しました。レビューで確認してから適用してください。`);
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
        `${target.kind === 'chapter' ? '章' : '場面'}の並べ替えを提案しました。提案レビューで承認して適用すると目次に反映されます。`,
      );
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const names = (items: Entity[]) => items.map(entityLabel).join('、') || 'なし';
  const metadataFields = (EDITABLE_FIELDS.scene ?? []).filter(field => field.key !== 'tags');
  return (
    <Stack label="物語の構成">
      <Actions>
        <Button onClick={() => void refresh().catch(() => undefined)}>目次を更新</Button>
      </Actions>
      {tree.length === 0 ? (
        <Help>この版には巻・章・場面の構成がありません。</Help>
      ) : (
        tree.map(({ volume, chapters }) => (
          <Group key={volume.id} title={entityLabel(volume)}>
            {chapters.map(({ chapter, scenes }, chapterIndex) => (
              <div key={chapter.id}>
                <Actions>
                  <Heading>{entityLabel(chapter)}</Heading>
                  <Button
                    data-action="core.hierarchy.reorder"
                    disabled={busy || chapterIndex === 0}
                    aria-label={`章「${entityLabel(chapter)}」を前へ移動`}
                    onClick={() =>
                      void moveSibling(
                        { kind: 'chapter', volumeId: volume.id },
                        chapters.map(item => item.chapter),
                        chapterIndex,
                        -1,
                      )
                    }
                  >
                    前へ
                  </Button>
                  <Button
                    data-action="core.hierarchy.reorder"
                    disabled={busy || chapterIndex === chapters.length - 1}
                    aria-label={`章「${entityLabel(chapter)}」を後ろへ移動`}
                    onClick={() =>
                      void moveSibling(
                        { kind: 'chapter', volumeId: volume.id },
                        chapters.map(item => item.chapter),
                        chapterIndex,
                        1,
                      )
                    }
                  >
                    後ろへ
                  </Button>
                </Actions>
                <List>
                  {scenes.map((item, sceneIndex) => (
                    <Item key={item.id}>
                      <Actions>
                        <Button aria-pressed={sceneId === item.id} onClick={() => void selectScene(item.id)}>
                          {entityLabel(item)}
                        </Button>
                        <Button
                          data-action="core.hierarchy.reorder"
                          disabled={busy || sceneIndex === 0}
                          aria-label={`場面「${entityLabel(item)}」を前へ移動`}
                          onClick={() =>
                            void moveSibling({ kind: 'scene', volumeId: volume.id, chapterId: chapter.id }, scenes, sceneIndex, -1)
                          }
                        >
                          ↑
                        </Button>
                        <Button
                          data-action="core.hierarchy.reorder"
                          disabled={busy || sceneIndex === scenes.length - 1}
                          aria-label={`場面「${entityLabel(item)}」を後ろへ移動`}
                          onClick={() =>
                            void moveSibling({ kind: 'scene', volumeId: volume.id, chapterId: chapter.id }, scenes, sceneIndex, 1)
                          }
                        >
                          ↓
                        </Button>
                      </Actions>
                    </Item>
                  ))}
                </List>
              </div>
            ))}
          </Group>
        ))
      )}
      {scene ? (
        <Group title={entityLabel(scene.scene)} label="選択した場面">
          <Help>登場する項目: {names(scene.appears)}</Help>
          <Help>言及される項目: {names(scene.mentions)}</Help>
          <Help>持ち物・道具: {names(scene.items)}</Help>
          <Help>仕込んだ伏線: {names(scene.threadsPlanted)}</Help>
          <Help>進めた伏線: {names(scene.threadsAdvanced)}</Help>
          {scene.manuscript?.body ? (
            <details>
              <summary>場面の本文を読む</summary>
              <Result>{scene.manuscript.body}</Result>
            </details>
          ) : null}
          <form onSubmit={event => void saveMetadata(event)}>
            <Stack label="場面情報の編集">
              {metadataFields.map(field => (
                <FieldInput
                  key={field.key}
                  field={field}
                  entities={entities}
                  value={metadata[field.key] ?? ''}
                  onChange={next => setMetadata(value => ({ ...value, [field.key]: next }))}
                />
              ))}
              <SceneImpactPanel review={impact} scope="場所と登場する項目の変更" name={id => impactEntityName(entities, id)} />
              <Actions>
                <Button data-action="story.scene.metadata.update" tone="primary" type="submit" disabled={busy || impact.blocksProposal}>
                  場面情報の変更を提案
                </Button>
              </Actions>
            </Stack>
          </form>
        </Group>
      ) : null}
      {status}
    </Stack>
  );
}

const CREATABLE_TYPES = [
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
];

function ProposalSlot({ context, path, label }: { context: BrowserModuleContext; path: string; label: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (slot.current) return context.mountProposalMarker?.(slot.current, { path, label });
  }, [context, path, label]);
  return <span ref={slot} />;
}

function StoryInspector({ context }: { context: BrowserModuleContext }) {
  const { invoke, listEntities, busy, status, setMessage, setBusy } = useAction(context);
  const [entity, setEntity] = useState<Entity | null>(null);
  const [selectedWorkEntityId, setSelectedWorkEntityId] = useState('');
  const entityRead = useRef(0);
  const [name, setName] = useState('');
  const [tags, setTags] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<StructuredNotes | null>(null);
  const [notesDirty, setNotesDirty] = useState(false);
  const [relations, setRelations] = useState<Array<Record<string, unknown>>>([]);
  // Kept from the opened entity: a proposal replaces `entity` before the change is applied.
  const [savedPlants, setSavedPlants] = useState<PlantRegistration[]>([]);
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
  const [createName, setCreateName] = useState('');
  const [createTags, setCreateTags] = useState('');
  const [createFields, setCreateFields] = useState<Record<string, string>>({});
  const [createNotes, setCreateNotes] = useState<StructuredNotes>({ lead: [], sections: [] });
  const [createVolume, setCreateVolume] = useState('');
  const [createChapter, setCreateChapter] = useState('');
  const [createCharacters, setCreateCharacters] = useState<string[]>([]);
  type Backlinks = Array<{ entity: Entity; link: { kind: string } }>;
  type Appearances = Array<{ scene: Entity; kinds: string[] }>;
  const [backlinks, setBacklinks] = useState<Backlinks | null | 'error'>(null);
  const [appearances, setAppearances] = useState<Appearances | null | 'error'>(null);
  useEffect(() => {
    void listEntities()
      .then(setAvailableEntities)
      .catch(() => setAvailableEntities([]));
    void invoke<SeriesOverlay | null>('story.series.overlay', {})
      .then(setSeriesOverlay)
      .catch(() => setSeriesOverlay(null));
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const openEntity = async (entityId: string) => {
    const generation = ++entityRead.current;
    const isCurrent = () => generation === entityRead.current;
    setSelectedWorkEntityId(entityId);
    setEntity(null);
    setBacklinks(null);
    setAppearances(null);
    setNotes(null);
    setSavedPlants([]);
    if (!entityId) {
      setMessage('');
      setBusy(false);
      return;
    }
    try {
      const found = await invoke<Entity | null>('story.entities.get', { id: entityId.trim() }, isCurrent);
      if (!isCurrent() || !found) return;
      setEntity(found);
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
      const savedRelations = Array.isArray(found.raw.relations)
        ? found.raw.relations
            .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
            .map(item => ({ ...item }))
        : [];
      setRelations(savedRelations);
      setSavedPlants(plantRegistrations(found, savedRelations));
      setRelationKind(relationChoicesFor(found.type)[0]?.kind ?? 'related');
      // These independent read-only projections must not block or release the edit action.
      void context
        .invoke('story.entities.backlinks', { id: found.id })
        .then(result => {
          if (isCurrent()) setBacklinks(resultData<Backlinks>(result));
        })
        .catch(() => {
          if (isCurrent()) setBacklinks('error');
        });
      void context
        .invoke('story.entities.appearances', { id: found.id })
        .then(result => {
          if (isCurrent()) setAppearances(resultData<Appearances>(result));
        })
        .catch(() => {
          if (isCurrent()) setAppearances('error');
        });
    } catch {
      /* The current request's error is displayed by useAction. */
    }
  };
  const locationAndCast = { location: fields.location?.trim() ? fields.location : null, appears: splitList(fields.appears ?? '') };
  const impact = useSceneImpact(
    context,
    entity?.type === 'scene' ? entity.id : '',
    entity?.revision,
    entity?.type === 'scene' ? locationAndCastPatch(entity.raw, locationAndCast) : null,
  );
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!entity || entity.id !== selectedWorkEntityId || impact.blocksProposal) return;
    const generation = entityRead.current;
    const isCurrent = () => generation === entityRead.current;
    const patch: Record<string, unknown> = {};
    if (entity.name !== undefined || entity.raw.title === undefined) patch.name = name;
    else patch.title = name;
    patch.tags = splitList(tags);
    for (const field of EDITABLE_FIELDS[entity.type] ?? []) {
      if (field.key === 'tags' || (entity.type === 'scene' && (field.key === 'location' || field.key === 'appears'))) continue;
      const value = fields[field.key] ?? '';
      if (field.kind === 'list' || field.kind === 'refs') patch[field.key] = splitList(value);
      else if (field.kind === 'number') patch[field.key] = value.trim() ? Number(value) : null;
      else patch[field.key] = value.trim() ? value : null;
    }
    if (entity.type === 'scene') Object.assign(patch, locationAndCast);
    if (notesDirty && notes) patch.notes = notes;
    patch.relations = relations;
    try {
      const updated = await invoke<Entity>(
        'story.entities.update',
        {
          id: entity.id,
          patch,
          baseRevision: impact.proposalRevision,
          operationId: operationId(),
        },
        isCurrent,
      );
      if (!isCurrent()) return;
      setEntity(updated);
      setMessage(`「${name}」の変更を提案しました。承認待ちの変更で確認してから適用してください。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    const payload: Record<string, unknown> = {
      type: createType,
      ...(createType === 'scene'
        ? { title: createName.trim(), volume: createVolume, chapter: createChapter, characters: createCharacters }
        : { name: createName.trim() }),
      tags: splitList(createTags),
      operationId: operationId(),
    };
    for (const field of EDITABLE_FIELDS[createType] ?? []) {
      if (['tags', 'title'].includes(field.key)) continue;
      const value = createFields[field.key] ?? '';
      if (field.kind === 'list' || field.kind === 'refs') payload[field.key] = splitList(value);
      else if (field.kind === 'number') payload[field.key] = value.trim() ? Number(value) : undefined;
      else if (value.trim()) payload[field.key] = value;
    }
    if (createNotes.lead.length || createNotes.sections.length) payload.notes = createNotes;
    if (createType === 'chapter') payload.volume = createVolume;
    try {
      await invoke<{ id: string; type: string }>('story.entities.create', payload);
      setCreateName('');
      setCreateTags('');
      setCreateFields({});
      setCreateNotes({ lead: [], sections: [] });
      setShowCreate(false);
      setMessage(`${typeLabel(createType)}「${createName.trim()}」の作成を提案しました。承認待ちの変更で確認してから適用してください。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const volumes = availableEntities.filter(item => item.type === 'volume');
  const chapters = availableEntities.filter(item => item.type === 'chapter' && item.raw.volume === createVolume);
  const relationChoices = entity ? relationChoicesFor(entity.type) : [];
  const selectedRelation = relationChoices.find(choice => choice.kind === relationKind) ?? relationChoices[0];
  const relationTargets = availableEntities.filter(
    item => item.id !== entity?.id && (!selectedRelation?.targetType || item.type === selectedRelation.targetType),
  );
  const targetName = (id: unknown) => {
    const found = availableEntities.find(item => item.id === id);
    return found ? entityLabel(found) : '見つからない項目';
  };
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
  const draftPlants = new Set(entity ? plantRegistrations(entity, relations).map(plant => JSON.stringify(plant)) : []);
  const removedPlants = savedPlants.filter(plant => !draftPlants.has(JSON.stringify(plant)));
  const textList = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  return (
    <Stack label="作品の設定">
      <Actions>
        <Button aria-expanded={showCreate} onClick={() => setShowCreate(value => !value)}>
          {showCreate ? '作成フォームを閉じる' : '設定項目を作る'}
        </Button>
      </Actions>
      {showCreate ? (
        <form onSubmit={event => void create(event)}>
          <Group title="設定項目の作成">
            <ChoiceField
              label="種類"
              value={createType}
              onChange={event => {
                setCreateType(event.target.value);
                setCreateFields({});
              }}
            >
              {CREATABLE_TYPES.map(type => (
                <option key={type} value={type}>
                  {typeLabel(type)}
                </option>
              ))}
            </ChoiceField>
            <TextField
              label={createType === 'scene' ? '場面の題名' : '名前'}
              required
              value={createName}
              onChange={event => setCreateName(event.target.value)}
            />
            <TextField
              label="タグ"
              value={createTags}
              onChange={event => setCreateTags(event.target.value)}
              placeholder="読点またはカンマで区切る"
            />
            {createType === 'scene' && (
              <>
                <ChoiceField
                  label="巻"
                  required
                  value={createVolume}
                  onChange={event => {
                    setCreateVolume(event.target.value);
                    setCreateChapter('');
                  }}
                >
                  <option value="">巻を選ぶ</option>
                  {volumes.map(volume => (
                    <option key={volume.id} value={volume.id}>
                      {entityLabel(volume)}
                    </option>
                  ))}
                </ChoiceField>
                <ChoiceField label="章" required value={createChapter} onChange={event => setCreateChapter(event.target.value)}>
                  <option value="">章を選ぶ</option>
                  {chapters.map(chapter => (
                    <option key={chapter.id} value={chapter.id}>
                      {entityLabel(chapter)}
                    </option>
                  ))}
                </ChoiceField>
                <ChoiceField
                  label="この場面に登場する人物"
                  multiple
                  value={createCharacters}
                  onChange={event => setCreateCharacters(Array.from(event.target.selectedOptions, option => option.value))}
                >
                  {availableEntities
                    .filter(item => item.type === 'character')
                    .map(character => (
                      <option key={character.id} value={character.id}>
                        {entityLabel(character)}
                      </option>
                    ))}
                </ChoiceField>
              </>
            )}
            {createType === 'chapter' && (
              <ChoiceField label="巻" required value={createVolume} onChange={event => setCreateVolume(event.target.value)}>
                <option value="">巻を選ぶ</option>
                {volumes.map(volume => (
                  <option key={volume.id} value={volume.id}>
                    {entityLabel(volume)}
                  </option>
                ))}
              </ChoiceField>
            )}
            {(EDITABLE_FIELDS[createType] ?? [])
              .filter(field => field.key !== 'tags' && field.key !== 'title')
              .map(field => (
                <FieldInput
                  key={field.key}
                  field={field}
                  entities={availableEntities}
                  value={createFields[field.key] ?? ''}
                  onChange={next => setCreateFields(value => ({ ...value, [field.key]: next }))}
                />
              ))}
            <StructuredNotesEditor value={createNotes} onChange={setCreateNotes} />
            <Actions>
              <Button
                data-action="story.entities.create"
                tone="primary"
                type="submit"
                disabled={
                  busy ||
                  !createName.trim() ||
                  (createType === 'scene' && (!createVolume || !createChapter)) ||
                  (createType === 'chapter' && !createVolume)
                }
              >
                作成を提案
              </Button>
            </Actions>
          </Group>
        </form>
      ) : null}
      <Group title="作品内の項目を探す">
        <TextField
          label="検索"
          type="search"
          value={workSearch}
          onChange={event => setWorkSearch(event.target.value)}
          placeholder="名前、別名、タグ"
        />
        <ChoiceField label="種類で絞り込む" value={workTypeFilter} onChange={event => setWorkTypeFilter(event.target.value)}>
          <option value="">すべての種類</option>
          {workTypes.map(type => (
            <option key={type} value={type}>
              {typeLabel(type)}
            </option>
          ))}
        </ChoiceField>
        <ChoiceField
          label="作品の設定項目"
          value={
            workEntityIds.has(selectedWorkEntityId) && visibleWorkEntities.some(item => item.id === selectedWorkEntityId)
              ? selectedWorkEntityId
              : ''
          }
          onChange={event => void openEntity(event.target.value)}
        >
          <option value="">名前で項目を選ぶ</option>
          {workTypes.map(type => (
            <optgroup key={type} label={typeLabel(type)}>
              {visibleWorkEntities
                .filter(item => item.type === type)
                .map(item => (
                  <option key={item.id} value={item.id}>
                    {entityLabel(item)}
                  </option>
                ))}
            </optgroup>
          ))}
        </ChoiceField>
        {availableEntities.length === 0 ? <Help>この版にはまだ設定項目がありません。「設定項目を作る」から追加できます。</Help> : null}
      </Group>
      <Group title="連携した設定資料（読み取り専用）">
        {seriesOverlay ? (
          <>
            <TextField
              label="検索"
              type="search"
              value={bibleSearch}
              onChange={event => setBibleSearch(event.target.value)}
              placeholder="名前、別名、タグ"
            />
            <ChoiceField label="種類で絞り込む" value={bibleTypeFilter} onChange={event => setBibleTypeFilter(event.target.value)}>
              <option value="">すべての種類</option>
              {bibleTypes.map(type => (
                <option key={type} value={type}>
                  {typeLabel(type)}
                </option>
              ))}
            </ChoiceField>
            <ChoiceField
              label="設定資料の項目"
              value={visibleBibleEntities.some(item => item.id === selectedBibleEntityId) ? selectedBibleEntityId : ''}
              onChange={event => setSelectedBibleEntityId(event.target.value)}
            >
              <option value="">連携した項目を選ぶ</option>
              {bibleTypes.map(type => (
                <optgroup key={type} label={typeLabel(type)}>
                  {visibleBibleEntities
                    .filter(item => item.type === type)
                    .map(item => (
                      <option key={item.id} value={item.id}>
                        {entityLabel(item)}
                      </option>
                    ))}
                </optgroup>
              ))}
            </ChoiceField>
            {selectedBibleEntity ? (
              <Group title={entityLabel(selectedBibleEntity)} label="連携した項目の詳細">
                <Help>{typeLabel(selectedBibleEntity.type)}</Help>
                {textList(selectedBibleEntity.raw.aliases).length > 0 && (
                  <Help>別名: {textList(selectedBibleEntity.raw.aliases).join('、')}</Help>
                )}
                {textList(selectedBibleEntity.raw.tags).length > 0 && (
                  <Help>タグ: {textList(selectedBibleEntity.raw.tags).join('、')}</Help>
                )}
                <ReadOnlyNotes value={readStoryNotes(selectedBibleEntity.raw.notes)} />
                {workEntityIds.has(selectedBibleEntity.id) && (
                  <Help>同じ項目がこの作品にもあり、作品側の内容が優先されます。連携した設定資料はここでは変更されません。</Help>
                )}
              </Group>
            ) : (
              <Help>検索と種類の条件に合う設定資料の項目がありません。</Help>
            )}
          </>
        ) : (
          <Help>この作品に連携した設定資料はありません。</Help>
        )}
      </Group>
      {entity ? (
        <>
          <Group title={`${typeLabel(entity.type)}「${entityLabel(entity)}」`} label="選択した項目">
            {entity.filePath !== undefined && <ProposalSlot context={context} path={entity.filePath} label={entityLabel(entity)} />}
            <Help>状態: {entity.status ?? '未設定'}</Help>
            <form onSubmit={event => void save(event)}>
              <Stack label="項目の編集">
                <TextField label="名前または題名" value={name} onChange={event => setName(event.target.value)} />
                <TextField
                  label="タグ"
                  value={tags}
                  onChange={event => setTags(event.target.value)}
                  placeholder="読点またはカンマで区切る"
                />
                {(EDITABLE_FIELDS[entity.type] ?? [])
                  .filter(field => field.key !== 'tags')
                  .map(field => (
                    <FieldInput
                      key={field.key}
                      field={field}
                      entities={availableEntities}
                      value={fields[field.key] ?? ''}
                      onChange={next => setFields(value => ({ ...value, [field.key]: next }))}
                    />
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
                  <Help>この項目にはメモがありません。</Help>
                ) : (
                  <details>
                    <summary>読み取れなかったメモ（そのまま保持されます）</summary>
                    <Result>{JSON.stringify(entity.raw.notes, null, 2)}</Result>
                  </details>
                )}
                {notesDirty && notes ? <Help>メモの変更も、この変更提案に含まれます。</Help> : null}
                <Group title="関連する項目">
                  {relations.length ? (
                    <List>
                      {relations.map((relation, index) => (
                        <Item key={`${String(relation.target ?? relation.to)}-${String(relation.kind)}-${index}`}>
                          <Actions>
                            <span>
                              {label(RELATION_LABELS, String(relation.kind ?? 'related'))} → {targetName(relation.target ?? relation.to)}
                            </span>
                            <Button
                              aria-label={`${targetName(relation.target ?? relation.to)}との関連を外す`}
                              onClick={() => setRelations(items => items.filter((_, itemIndex) => itemIndex !== index))}
                            >
                              外す
                            </Button>
                          </Actions>
                        </Item>
                      ))}
                    </List>
                  ) : (
                    <Help>関連する項目はありません。</Help>
                  )}
                  {removedPlants.map(plant => (
                    <ThreadPayoffImpactList key={JSON.stringify(plant)} context={context} {...plant} />
                  ))}
                  <ChoiceField
                    label="関連の種類"
                    value={selectedRelation?.kind ?? 'related'}
                    onChange={event => {
                      setRelationKind(event.target.value);
                      setRelationTarget('');
                    }}
                  >
                    {relationChoices.map(({ kind }) => (
                      <option key={kind} value={kind}>
                        {label(RELATION_LABELS, kind)}
                      </option>
                    ))}
                  </ChoiceField>
                  <ChoiceField label="関連先" value={relationTarget} onChange={event => setRelationTarget(event.target.value)}>
                    <option value="">項目を選ぶ</option>
                    {relationTargets.map(item => (
                      <option key={item.id} value={item.id}>
                        {entityLabel(item)}（{typeLabel(item.type)}）
                      </option>
                    ))}
                  </ChoiceField>
                  <Actions>
                    <Button
                      disabled={!relationTarget}
                      onClick={() => {
                        setRelations(items => [...items, { target: relationTarget, kind: relationKind }]);
                        setRelationTarget('');
                      }}
                    >
                      関連を追加
                    </Button>
                  </Actions>
                </Group>
                {entity.type === 'scene' ? (
                  <SceneImpactPanel review={impact} scope="場所と登場する項目の変更" name={id => impactEntityName(availableEntities, id)} />
                ) : null}
                <Actions>
                  <Button data-action="story.entities.update" tone="primary" type="submit" disabled={busy || impact.blocksProposal}>
                    変更を提案
                  </Button>
                </Actions>
              </Stack>
            </form>
            <details>
              <summary>元データを見る</summary>
              <Result>{JSON.stringify(entity.raw, null, 2)}</Result>
            </details>
          </Group>
          <Group title="この項目を参照している項目">
            {backlinks === null ? (
              <Help>参照を読み込んでいます。</Help>
            ) : backlinks === 'error' ? (
              <Notice role="alert">参照を読み込めませんでした。項目を選び直してください。</Notice>
            ) : backlinks.length ? (
              <List>
                {backlinks.map(({ entity: from, link }, index) => (
                  <Item key={`${from.id}-${link.kind}-${index}`}>
                    {entityLabel(from)}（{label(RELATION_LABELS, link.kind)}）
                  </Item>
                ))}
              </List>
            ) : (
              <Help>この項目を参照している項目はありません。</Help>
            )}
          </Group>
          <Group title="登場する場面">
            {appearances === null ? (
              <Help>登場する場面を読み込んでいます。</Help>
            ) : appearances === 'error' ? (
              <Notice role="alert">登場する場面を読み込めませんでした。項目を選び直してください。</Notice>
            ) : appearances.length ? (
              <List>
                {appearances.map(({ scene, kinds }) => (
                  <Item key={scene.id}>
                    {entityLabel(scene)}（{kinds.map(kind => label({ appears: '登場', mentions: '言及', pov: '視点' }, kind)).join('、')}）
                  </Item>
                ))}
              </List>
            ) : (
              <Help>登場する場面の記録はありません。</Help>
            )}
          </Group>
        </>
      ) : null}
      {status}
    </Stack>
  );
}

function ContinuityPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, listEntities, busy, status } = useAction(context);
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
    void listEntities({ type: 'thread' })
      .then(setThreads)
      .catch(() => undefined);
    void listEntities()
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
    return entity ? entityLabel(entity) : '見つからない項目';
  };
  const sceneName = (id?: string | null) => (id ? entityName(id) : 'まだ読者に示されていない');
  const chapters = tree.flatMap(({ volume, chapters: rows }) => rows.map(({ chapter }) => ({ volume, chapter })));
  return (
    <Stack label="伏線と時系列">
      <Group title="伏線の経過">
        <ChoiceField label="伏線" value={selected} onChange={event => void openThread(event.target.value)}>
          <option value="">伏線を選ぶ</option>
          {threads.map(thread => (
            <option key={thread.id} value={thread.id}>
              {entityLabel(thread)}
            </option>
          ))}
        </ChoiceField>
        {threads.length === 0 ? <Help>この版には伏線がありません。</Help> : null}
        {lifecycle ? (
          <>
            {lifecycle.snapshots.map(item => (
              <Group key={item.threadId} title={`${entityName(item.threadId)}（${label(THREAD_STATE_LABELS, item.state)}）`}>
                <Help>
                  仕込み: {sceneName(item.plantedSceneId)} ／ 思い出された場面: {item.recalledSceneIds.length}件 ／ 回収:{' '}
                  {sceneName(item.resolvedSceneId)} ／ 最後の言及から {item.scenesSinceLastMention} 場面
                </Help>
                {item.mentions.length > 0 && (
                  <List>
                    {item.mentions.map(mention => (
                      <Item key={`${item.threadId}-${mention.sceneId}`}>
                        {sceneName(mention.sceneId)}（
                        {mention.matchedKeywords.join('、') || (mention.via === 'embedding' ? '意味の近さ' : 'キーワード')}）
                      </Item>
                    ))}
                  </List>
                )}
              </Group>
            ))}
            {lifecycle.warnings.length > 0 && (
              <List label="伏線の注意点">
                {lifecycle.warnings.map(warning => (
                  <Item key={JSON.stringify([warning.threadId, warning.code, warning.message])}>
                    {entityName(warning.threadId)}: {warning.message}
                  </Item>
                ))}
              </List>
            )}
          </>
        ) : null}
      </Group>
      <Group title="場面の時系列">
        <Help>{timeline.length}場面</Help>
        {timeline.length ? (
          <List>
            {timeline.map(item => (
              <Item key={item.sceneId}>
                <strong>{item.title}</strong>
                <span>
                  {item.relation === 'unknown' ? '時間は不明' : `${item.cumulativeDayOffset ?? '?'}日目`}（
                  {label(CONFIDENCE_LABELS, item.confidence)}）{item.chapterName ? ` ・ ${item.chapterName}` : ''}
                  {item.locationName ? ` ・ ${item.locationName}` : ''}
                  {item.expressionSurfaces.length ? ` ・ ${item.expressionSurfaces.join('、')}` : ''}
                </span>
              </Item>
            ))}
          </List>
        ) : (
          <Help>時系列を示せる場面がありません。</Help>
        )}
      </Group>
      <Group title="場所のつながり">
        {map?.edges.length ? (
          <List>
            {map.edges.map(edge => {
              const names = new Map(map.nodes.map(node => [node.id, node.name]));
              return (
                <Item key={JSON.stringify([edge.from, edge.to, edge.kind])}>
                  {names.get(edge.from) ?? '見つからない場所'} ↔ {names.get(edge.to) ?? '見つからない場所'}
                  {edge.days === undefined ? '' : `（${edge.days}日）`}
                </Item>
              );
            })}
          </List>
        ) : (
          <Help>つながりの記録された場所がありません。</Help>
        )}
      </Group>
      <Group title="読者が知っていること" label="読者の知識">
        <ChoiceField
          label="章"
          value={chapterId}
          onChange={event => {
            setChapterId(event.target.value);
            setReaderModel(null);
          }}
        >
          <option value="">章を選ぶ</option>
          {chapters.map(({ volume, chapter }) => (
            <option key={chapter.id} value={chapter.id}>
              {entityLabel(volume)} ・ {entityLabel(chapter)}
            </option>
          ))}
        </ChoiceField>
        <Actions>
          <Button disabled={busy || !chapterId} onClick={() => void buildReaderModel()}>
            読者の知識を調べる
          </Button>
        </Actions>
        {readerModel ? (
          <>
            <Help>
              読者に示された項目 {readerModel.disclosures.length}件 ／ 知識のずれ {readerModel.knowledgeGaps.length}件 ／ 伏線の忘れやすさ{' '}
              {readerModel.forgetRisks.length}件
            </Help>
            <Heading>読者に示された項目の候補</Heading>
            {readerModel.disclosures.length ? (
              <List>
                {readerModel.disclosures.map(item => (
                  <Item key={`${item.sceneId}-${item.entityId}`}>
                    {entityName(item.entityId)}は{sceneName(item.sceneId)}で初めて登場します。「{item.evidence}」
                  </Item>
                ))}
              </List>
            ) : (
              <Help>選んだ章の終わりまでに読者へ示された登録済みの項目はありません。</Help>
            )}
            <Heading>人物と読者の知識のずれ</Heading>
            {readerModel.knowledgeGaps.length ? (
              <List>
                {readerModel.knowledgeGaps.map(gap => (
                  <Item key={JSON.stringify([gap.kind, gap.characterId, gap.entityId])}>
                    {gap.kind === 'character_knows_reader_does_not'
                      ? `${entityName(gap.characterId)}は${sceneName(gap.characterKnewAtSceneId)}で${entityName(gap.entityId)}を知っていますが、読者に示されたのは${sceneName(gap.readerDisclosedAtSceneId)}です。`
                      : `${entityName(gap.entityId)}は${sceneName(gap.readerDisclosedAtSceneId)}で示されますが、${entityName(gap.characterId)}が知っている記録はありません。`}
                  </Item>
                ))}
              </List>
            ) : (
              <Help>知識のずれは見つかりませんでした。</Help>
            )}
            <Heading>伏線の忘れやすさ</Heading>
            {readerModel.forgetRisks.length ? (
              <List>
                {readerModel.forgetRisks.map(risk => (
                  <Item key={risk.threadId}>
                    {entityName(risk.threadId)}（忘れやすさ {Math.round(risk.forgetRisk * 100)}%）: 仕込みから{risk.sceneDistance}
                    場面、その間に示された項目 {risk.disclosureCountBetween}件
                  </Item>
                ))}
              </List>
            ) : (
              <Help>忘れやすさを確認する伏線はありません。</Help>
            )}
            <Help>
              言及は読者が知った根拠の候補で、確定ではありません。知識の記録がない場合は「不明」であり、知らないことを意味しません。
            </Help>
          </>
        ) : null}
      </Group>
      <Group title="人物関係図">
        <Actions>
          <Button aria-pressed={showCooccurrence} onClick={() => setShowCooccurrence(value => !value)}>
            {showCooccurrence ? '同じ場面への登場を隠す' : '同じ場面への登場を重ねて表示'}
          </Button>
        </Actions>
        {showCooccurrence && graph && cooccurrence ? <CharacterGraphOverlay graph={graph} cooccurrence={cooccurrence} /> : null}
      </Group>
      {status}
    </Stack>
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
  const nameOf = (id: string) => names.get(id) ?? '見つからない人物';
  return (
    <Group label="人物の同時登場図">
      <Help>細い線は登録済みの人物関係です。太い線は同じ場面に登場した人物の組で、共通する場面が多いほど太くなります。</Help>
      <svg viewBox="0 0 420 320" role="img" aria-label="人物関係と同時登場を重ねた図" width="100%">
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
                stroke="currentColor"
                strokeOpacity="0.8"
                strokeWidth={Math.max(2.5, Math.min(7, edge.jaccard * 6 + 1))}
              >
                <title>
                  {nameOf(edge.a)} × {nameOf(edge.b)}: {edge.sceneCount}場面、重なり度 {edge.jaccard.toFixed(2)}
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
      <Help>
        同時に登場する人物の組 {cooccurrence.edges.length}件 ／ 関係の登録漏れの可能性 {cooccurrence.gaps.length}件
      </Help>
      <List label="同時に登場する人物の組">
        {cooccurrence.edges.slice(0, 30).map(edge => (
          <Item key={`${edge.a}-${edge.b}`}>
            {nameOf(edge.a)} × {nameOf(edge.b)}（{edge.sceneCount}場面、重なり度 {edge.jaccard.toFixed(2)}）
          </Item>
        ))}
      </List>
      {cooccurrence.gaps.length > 0 && (
        <Group title="人物関係のずれ">
          <List>
            {cooccurrence.gaps.map(gap => (
              <Item key={`${gap.a}-${gap.b}-${gap.issue}`}>
                {nameOf(gap.a)} × {nameOf(gap.b)}:{' '}
                {gap.issue === 'registered-but-no-cooccurrence'
                  ? '関係は登録されていますが、同じ場面に登場しません'
                  : `関係が未登録のまま ${gap.sceneCount} 場面に同時に登場します`}
              </Item>
            ))}
          </List>
        </Group>
      )}
    </Group>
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
type HypothesisAlternative = { label: string; projection: TemporalView };

const PREDICATE_LABELS: Record<string, string> = { rank: '階級', affiliation: '所属', life: '生死' };
const SEVERITY_LABELS: Record<string, string> = { warning: '注意', error: '要修正' };
const CERTAINTY_LABELS: Record<string, string> = { rule: '規則による指摘', candidate: '候補' };
const FINDING_STATUS_LABELS: Record<string, string> = {
  open: '未対応',
  confirmed: '確定',
  rejected: '却下',
  held: '保留',
  exception: '例外',
};

/** Shows a scene's computed state; every value is shown by entity name, never by stored identifier. */
function StateCells({ data, name }: { data: TemporalView; name: (id: string | null) => string }) {
  return (
    <List>
      {data.state.map(cell => (
        <Item key={JSON.stringify([cell.subject, cell.predicate])}>
          <strong>
            {name(cell.subject)} ・ {label(PREDICATE_LABELS, cell.predicate)}
          </strong>
          {cell.facts.map(fact => (
            <span key={JSON.stringify([fact.value, fact.sceneId, fact.evidence.path, fact.evidence.revision])}>
              {name(fact.value)}（{name(fact.sceneId)}）
            </span>
          ))}
        </Item>
      ))}
    </List>
  );
}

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
        operationId: operationId(),
      });
      setMessage('対応の記録を提案しました。提案レビューで適用してください。');
    } catch {}
  };
  return (
    <Group title="物語の整合性チェック" label="物語の整合性チェック">
      <Actions>
        <Button disabled={busy} onClick={() => void load()}>
          整合性を確認する
        </Button>
      </Actions>
      {review ? (
        <>
          <Help>
            指摘 {review.findings.length}件{review.diagnosticsAvailable ? '' : ' ／ 診断機能が未導入のため、一部の確認は行われていません'}
          </Help>
          {review.findings.length === 0 ? <Help>指摘はありません。</Help> : null}
          {review.findings.map(finding => (
            <Group key={finding.id} title={`${label(SEVERITY_LABELS, finding.severity)}（${label(CERTAINTY_LABELS, finding.certainty)}）`}>
              <Help>{label(FINDING_STATUS_LABELS, finding.status)}</Help>
              <p>{finding.message}</p>
              {finding.reason ? <Help>前回の対応理由: {finding.reason}</Help> : null}
              <List label="根拠のある文書">
                {finding.evidence.map((source, index) => (
                  <Item key={source.path}>
                    <Button disabled={!context.navigateDocument} onClick={() => void context.navigateDocument?.(source.path)}>
                      根拠の文書を開く（{index + 1}）
                    </Button>
                  </Item>
                ))}
              </List>
              <AreaField
                label="対応の理由"
                value={reasons[finding.id] ?? ''}
                onChange={e => setReasons(old => ({ ...old, [finding.id]: e.target.value }))}
              />
              <Actions>
                {(['confirmed', 'rejected', 'held', 'exception'] as const).map(decision => (
                  <Button
                    data-action="story.narrative.disposition"
                    key={decision}
                    disabled={busy || !reasons[finding.id]?.trim()}
                    onClick={() => void decide(finding.id, decision)}
                  >
                    {label(DISPOSITION_LABELS, decision)}
                  </Button>
                ))}
              </Actions>
            </Group>
          ))}
        </>
      ) : null}
      {status}
    </Group>
  );
}

type SavedScenarioView = { id: string; label: string; sceneId: string; alternatives: unknown[]; sourceFingerprint: string; stale: boolean };
function SavedScenariosPanel({ context, name }: { context: BrowserModuleContext; name: (id: string | null) => string }) {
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
    <Group title="保存した仮説" label="保存した仮説">
      {rows.length === 0 ? <Help>保存した仮説はありません。</Help> : null}
      <List>
        {rows.map(row => (
          <Item key={row.id}>
            <Button disabled={busy} onClick={() => void compare(row)}>
              {row.label}（{row.stale ? '内容が古い' : '最新'}）
            </Button>
          </Item>
        ))}
      </List>
      {selected && comparison ? (
        <>
          {(comparison.alternatives as HypothesisAlternative[]).map(alternative => (
            <Group key={alternative.label} title={`案${alternative.label}（仮説）`}>
              <StateCells data={alternative.projection} name={name} />
            </Group>
          ))}
          <Actions>
            {selected.sourceFingerprint !== comparison.sourceFingerprint ? (
              <Button
                data-action="story.scenario.save"
                disabled={busy}
                onClick={() =>
                  void invoke('story.scenario.save', {
                    ...selected,
                    sourceFingerprint: comparison.sourceFingerprint,
                    operationId: operationId(),
                  })
                    .then(() => setMessage('更新した比較の保存を提案しました。適用前にレビューしてください。'))
                    .catch(() => undefined)
                }
              >
                更新した比較を保存
              </Button>
            ) : (
              [0, 1].map(index => (
                <Button
                  data-action="story.scenario.adopt"
                  key={index}
                  disabled={busy}
                  onClick={() =>
                    void invoke('story.scenario.adopt', {
                      id: selected.id,
                      alternativeIndex: index,
                      sourceFingerprint: comparison.sourceFingerprint,
                      operationId: operationId(),
                    })
                      .then(() => setMessage('採用を状態の提案として送りました。正史はまだ変わりません。'))
                      .catch(() => undefined)
                  }
                >
                  案{index === 0 ? 'A' : 'B'}の採用を提案
                </Button>
              ))
            )}
          </Actions>
        </>
      ) : null}
      {status}
    </Group>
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
  const questionExcess = codePointLimitMessage(question, ASSISTANT_QUESTION_MAX_LENGTH);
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
    <Group title="AIに渡す内容の確認" label="AIに渡す内容の確認">
      <Help>推論は実行せず、渡す内容だけを確認します。ローカル推論を使うときはAI連携のパネルを開いてください。</Help>
      <ChoiceField label="視点" value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
        {(Object.keys(SCOPE_LABELS) as Array<keyof typeof SCOPE_LABELS>).map(key => (
          <option key={key} value={key}>
            {SCOPE_LABELS[key]}
          </option>
        ))}
      </ChoiceField>
      <ChoiceField label="用途" value={purpose} onChange={e => setPurpose(e.target.value)}>
        {Object.entries(PURPOSE_LABELS).map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </ChoiceField>
      <AreaField label="質問・用途の説明" value={question} onChange={e => setQuestion(e.target.value)} />
      {questionExcess ? <Notice role="alert">質問・用途の説明は{questionExcess}</Notice> : null}
      <Actions>
        <Button
          disabled={busy || !sceneId || !question.trim() || questionExcess !== '' || (scope === 'character' && !characterId)}
          onClick={() => void inspect()}
        >
          送る内容をこの端末で確認
        </Button>
      </Actions>
      {preview ? (
        <>
          <Help>
            この端末で用意しました ・ {preview.tokenCount}トークン（{preview.tokenExact ? '正確な数' : '推定'}）
          </Help>
          <details open>
            <summary>根拠つきの文脈とプロンプト</summary>
            <Result>{`${preview.system}\n${preview.prompt}`}</Result>
          </details>
        </>
      ) : null}
      {status}
    </Group>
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
    alternatives: HypothesisAlternative[];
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
  const name = (id: string | null) => {
    if (id === null) return 'なし';
    const found = entities.find(item => item.id === id);
    return found ? entityLabel(found) : id;
  };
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
  const world_time = earliest === '' && latest === '' ? null : { earliest: Number(earliest), latest: Number(latest) };
  const validTime =
    (earliest === '') === (latest === '') &&
    (world_time === null ||
      (Number.isSafeInteger(world_time.earliest) && Number.isSafeInteger(world_time.latest) && world_time.earliest <= world_time.latest));
  const impact = useSceneImpact(
    context,
    sceneId,
    entities.find(entity => entity.type === 'scene' && entity.id === sceneId)?.revision,
    validTime ? { world_time } : null,
  );
  const proposeTime = async () => {
    if (impact.blocksProposal) return;
    try {
      if ((earliest === '') !== (latest === '')) throw new Error('開始日と終了日は、両方入力するか両方空にしてください。');
      await invoke('story.scene.metadata.update', {
        sceneId,
        patch: { world_time },
        ...(impact.preview.status === 'ready' ? { baseRevision: impact.proposalRevision } : {}),
        operationId: operationId(),
      });
      clear();
      setMessage('物語内の時間の変更を提案しました。適用前にレビューしてください。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  const event = (value: string) => ({ kind: 'attribute', subject: characterId, object: null, payload: { predicate, value } });
  const compare = async () => {
    const intent = ++request.current;
    try {
      const result = await invoke<{ sourceFingerprint: string; alternatives: HypothesisAlternative[] }>('story.scenario.compare', {
        sceneId,
        alternatives: [
          { label: 'A', events: [event(valueA)] },
          { label: 'B', events: [event(valueB)] },
        ],
      });
      if (intent === request.current) setComparison(result);
    } catch {}
  };
  const adopt = async (value: string) => {
    try {
      await invoke('story.state-proposals.create', { sceneId, event: event(value), operationId: operationId() });
      setMessage('仮説を状態の提案として送りました。正史はまだ変わりません。');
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
  return (
    <Group title="物語内の時間と場面の状態" label="物語内の時間と場面の状態">
      <ChoiceField label="場面" value={sceneId} onChange={e => selectScene(e.target.value)}>
        <option value="">場面を選ぶ</option>
        {scenes.map(scene => (
          <option key={scene.id} value={scene.id}>
            {String(scene.raw.title ?? scene.name ?? '名称未設定')}
          </option>
        ))}
      </ChoiceField>
      <TextField label="開始日" type="number" step="1" value={earliest} onChange={e => setEarliest(e.target.value)} />
      <TextField label="終了日" type="number" step="1" value={latest} onChange={e => setLatest(e.target.value)} />
      <Help>
        物語内の相対的な日数を整数で入力します。開始日と終了日が同じなら特定の1日、空欄は不明です。物語の語られる順序とは別に扱います。
      </Help>
      {sceneId ? <SceneImpactPanel review={impact} scope="作中時刻の変更" name={id => impactEntityName(entities, id)} /> : null}
      <Actions>
        <Button
          data-action="story.scene.metadata.update"
          disabled={!sceneId || busy || impact.blocksProposal}
          onClick={() => void proposeTime()}
        >
          物語内の時間の変更を提案
        </Button>
        <Button disabled={!sceneId || busy} onClick={() => void inspect()}>
          場面の状態を調べる
        </Button>
      </Actions>
      {projection && projection.sceneId === sceneId && (
        <Group title="場面の状態" label="場面の状態">
          <Help>
            語られる順序 {projection.narrativeOrder}番目 ・{' '}
            {projection.worldTime ? `${projection.worldTime.earliest}〜${projection.worldTime.latest}日目` : '物語内の時間は不明'}
          </Help>
          <StateCells data={projection} name={name} />
          <Help>
            未解決の時間の出来事 {projection.unresolved.length}件 ／ 未確認の候補 {projection.candidates.length}件
          </Help>
          <Heading>人物が信じていること</Heading>
          <List>
            {projection.beliefs.map(fact => (
              <Item key={JSON.stringify([fact.subject, fact.predicate, fact.value])}>
                {name(fact.subject)} ・ {label(PREDICATE_LABELS, fact.predicate)} ・ {name(fact.value)}
              </Item>
            ))}
          </List>
          <Heading>読者に示されたこと</Heading>
          <List>
            {projection.disclosed.map(fact => (
              <Item key={JSON.stringify([fact.subject, fact.predicate, fact.value])}>
                {name(fact.subject)} ・ {label(PREDICATE_LABELS, fact.predicate)} ・ {name(fact.value)}
              </Item>
            ))}
          </List>
        </Group>
      )}
      <Group title="仮説の比較">
        <ChoiceField
          label="人物"
          value={characterId}
          onChange={e => {
            setCharacterId(e.target.value);
            setComparison(null);
            setPackageResult(null);
          }}
        >
          <option value="">人物を選ぶ</option>
          {entities
            .filter(e => e.type === 'character')
            .map(e => (
              <option key={e.id} value={e.id}>
                {entityLabel(e)}
              </option>
            ))}
        </ChoiceField>
        <ChoiceField
          label="比べる状態"
          value={predicate}
          onChange={e => {
            setPredicate(e.target.value);
            setComparison(null);
          }}
        >
          {Object.entries(PREDICATE_LABELS).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </ChoiceField>
        <TextField
          label="案A"
          value={valueA}
          onChange={e => {
            setValueA(e.target.value);
            setComparison(null);
          }}
        />
        <TextField
          label="案B"
          value={valueB}
          onChange={e => {
            setValueB(e.target.value);
            setComparison(null);
          }}
        />
        <Actions>
          <Button disabled={!sceneId || !characterId || !valueA.trim() || !valueB.trim() || busy} onClick={() => void compare()}>
            仮説を比べる（読み取りのみ）
          </Button>
        </Actions>
        {comparison ? (
          <>
            {comparison.alternatives.map((alternative, index) => (
              <Group key={alternative.label} title={`案${alternative.label}（仮説）`}>
                <StateCells data={alternative.projection} name={name} />
                <Actions>
                  <Button
                    data-action="story.state-proposals.create"
                    disabled={busy}
                    onClick={() => void adopt(index === 0 ? valueA : valueB)}
                  >
                    案{alternative.label}の採用を提案
                  </Button>
                </Actions>
              </Group>
            ))}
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
                  operationId: operationId(),
                })
                  .then(() => setMessage('仮説の保存を提案しました。提案レビューで適用してください。'))
                  .catch(() => undefined);
              }}
            >
              <Stack>
                <TextField
                  label="仮説の名前"
                  value={scenarioLabel}
                  onChange={e => setScenarioLabel(e.target.value)}
                  required
                  maxCodePoints={SCENARIO_LABEL_MAX_LENGTH}
                />
                <Actions>
                  <Button data-action="story.scenario.save" tone="primary" type="submit" disabled={busy || !scenarioLabel.trim()}>
                    仮説を保存
                  </Button>
                </Actions>
              </Stack>
            </form>
          </>
        ) : null}
      </Group>
      <SavedScenariosPanel context={context} name={name} />
      <NarrativeReviewPanel context={context} sceneId={sceneId} />
      <Group title="AIに渡す文脈の確認">
        <Actions>
          {(['author', 'character', 'reader'] as const).map(scope => (
            <Button key={scope} disabled={busy || !sceneId || (scope === 'character' && !characterId)} onClick={() => void preview(scope)}>
              {SCOPE_LABELS[scope]}の視点の文脈
            </Button>
          ))}
        </Actions>
        {packageResult ? (
          <details open>
            <summary>
              {packageResult.parts.length}件の内容 ／ {packageResult.omitted}件は上限のため省略
            </summary>
            <Result>{JSON.stringify(packageResult.parts, null, 2)}</Result>
          </details>
        ) : null}
      </Group>
      <SharedContextExecution context={context} sceneId={sceneId} characterId={characterId} />
      {status}
    </Group>
  );
}

function WorldStatePanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, listEntities, busy, status, setMessage } = useAction(context);
  const [workbench, setWorkbench] = useState<WorldStateWorkbench | null>(null);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const refresh = async () => {
    const [nextWorkbench, nextEntities] = await Promise.all([
      invoke<WorldStateWorkbench>('story.world-state.workbench', {}),
      listEntities(),
    ]);
    setWorkbench(nextWorkbench);
    setEntities(nextEntities);
  };
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [context.snapshot.projectId, context.snapshot.projectVersion]);
  const act = async (action: 'approve' | 'reject', id: string) => {
    try {
      await invoke(`story.state-proposals.${action}`, { id, operationId: operationId() });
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
        { id, event, operationId: operationId() },
      );
      setWorkbench(previous =>
        previous
          ? { ...previous, proposals: previous.proposals.map(proposal => (proposal.id === id ? { ...proposal, ...updated } : proposal)) }
          : previous,
      );
      setEditingId(null);
      setDraft('');
      setMessage('状態の出来事の編集を提案しました。');
    } catch (error) {
      if (error instanceof SyntaxError) setMessage('出来事の内容を読み取れません。入力の形式を確認してください。');
    }
  };
  const entityName = (id: unknown) => {
    if (typeof id !== 'string') return '不明';
    const entity = entities.find(item => item.id === id);
    return entity ? entityLabel(entity) : '見つからない項目';
  };
  return (
    <Stack label="作中世界の状態">
      <Actions>
        <Button disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
          状態を更新
        </Button>
      </Actions>
      {workbench ? (
        <>
          <Help>
            場面 {workbench.scenes.length}件 ／ 確定した状態の出来事 {workbench.events.length}件 ／ 提案 {workbench.proposals.length}件
          </Help>
          <TemporalScenePanel key={context.snapshot.projectId} context={context} scenes={workbench.scenes} entities={entities} />
          <Group title="確定した状態の変化">
            {workbench.events.length ? (
              <List>
                {workbench.events.map(event => (
                  <Item key={JSON.stringify([event.sceneId, event.order, event.kind, event.subject, event.object, event.payload])}>
                    {entityName(event.subject)}（{label(EVENT_KIND_LABELS, event.kind)}）
                    {event.object ? ` → ${entityName(event.object)}` : ''} ・ {entityName(event.sceneId)}
                  </Item>
                ))}
              </List>
            ) : (
              <Help>確定した状態の出来事はまだありません。</Help>
            )}
          </Group>
          <Group title="確認待ちの出来事の提案">
            {workbench.proposals.length === 0 ? <Help>確認待ちの提案はありません。</Help> : null}
            <List>
              {workbench.proposals.map(proposal => (
                <Item key={proposal.id}>
                  <span>
                    <strong>{label(PROPOSAL_STATUS_LABELS, proposal.status)}</strong> ・ {entityName(proposal.event.subject)}（
                    {label(EVENT_KIND_LABELS, String(proposal.event.kind ?? ''))}）
                    {proposal.event.object ? ` → ${entityName(proposal.event.object)}` : ''} ・ {entityName(proposal.event.sceneId)}
                  </span>
                  {editingId === proposal.id ? (
                    <>
                      <AreaField label="出来事の内容を編集" rows={10} value={draft} onChange={event => setDraft(event.target.value)} />
                      <Actions>
                        <Button
                          data-action="story.state-proposals.update"
                          tone="primary"
                          disabled={busy}
                          onClick={() => void saveEdit(proposal.id)}
                        >
                          編集を提案
                        </Button>
                        <Button
                          onClick={() => {
                            setEditingId(null);
                            setDraft('');
                          }}
                        >
                          編集をやめる
                        </Button>
                      </Actions>
                    </>
                  ) : null}
                  {proposal.history?.length ? (
                    <details>
                      <summary>提案の履歴（{proposal.history.length}件）</summary>
                      <List>
                        {proposal.history.map((entry, index) => (
                          <Item key={index}>{String(entry.at ?? '')}</Item>
                        ))}
                      </List>
                    </details>
                  ) : null}
                  {proposal.status === 'proposed' || proposal.status === 'stale' ? (
                    <Actions>
                      {editingId !== proposal.id && (
                        <Button
                          data-action="story.state-proposals.update"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(proposal.id);
                            setDraft(JSON.stringify(proposal.event, null, 2));
                          }}
                        >
                          内容を編集
                        </Button>
                      )}
                      <Button data-action="story.state-proposals.approve" disabled={busy} onClick={() => void act('approve', proposal.id)}>
                        確定を提案
                      </Button>
                      <Button data-action="story.state-proposals.reject" disabled={busy} onClick={() => void act('reject', proposal.id)}>
                        却下を提案
                      </Button>
                    </Actions>
                  ) : null}
                </Item>
              ))}
            </List>
          </Group>
        </>
      ) : null}
      {status}
    </Stack>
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
        operationId: operationId(),
      });
      submitted.current.add(item.id);
      setMessage(
        `「${item.entityName ?? '名称未設定'}」の図鑑の提案について、${decision === 'approve' ? '承認' : '却下'}を提案しました。適用前に提案レビューで確認してください。`,
      );
    } catch {
      /* The panel displays the machine error. */
    }
  };
  return (
    <Stack label="図鑑への提案">
      <Help>確認待ち：{pendingCount}件</Help>
      <Actions>
        <Button disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
          提案を更新
        </Button>
      </Actions>
      {suggestions.length ? (
        <List>
          {suggestions.map(item => (
            <Item key={item.id}>
              <strong>{item.entityName ?? '名称未設定'}</strong>
              <p>{item.proposedText}</p>
              {item.evidence.length > 0 && (
                <details>
                  <summary>根拠（{item.evidence.length}件）</summary>
                  <List>
                    {item.evidence.map((evidence, index) => (
                      <Item key={`${evidence.sceneId ?? 'quote'}-${index}`}>{evidence.quote}</Item>
                    ))}
                  </List>
                </details>
              )}
              {submitted.current.has(item.id) && (
                <Notice role="status">レビューの提案を送信済みです。適用されるまで、この提案は確認待ちのままです。</Notice>
              )}
              <Actions>
                <Button
                  data-action="story.zukan-suggestions.approve"
                  disabled={busy || !item.entityRevision || submitted.current.has(item.id)}
                  onClick={() => void decide('approve', item)}
                >
                  {submitted.current.has(item.id) ? '承認の提案を送信済み' : '承認を提案'}
                </Button>
                <Button
                  data-action="story.zukan-suggestions.reject"
                  disabled={busy || submitted.current.has(item.id)}
                  onClick={() => void decide('reject', item)}
                >
                  {submitted.current.has(item.id) ? '判断の提案を送信済み' : '却下を提案'}
                </Button>
              </Actions>
            </Item>
          ))}
        </List>
      ) : (
        <Help>この版には確認待ちの提案がありません。</Help>
      )}
      {status}
    </Stack>
  );
}

function SeriesSettingsPanel({ context }: { context: BrowserModuleContext }) {
  const { invoke, busy, status, setMessage } = useAction(context);
  const [series, setSeries] = useState<Array<{ id: string; name: string; bibleProjectId: string }>>([]);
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
      const created = await invoke<{ id: string }>('story.series.create', { name, bibleProjectId, operationId: operationId() });
      setName('');
      setSelected(created.id);
      await refresh();
      setMessage(`シリーズ「${name}」の作成を提案しました。`);
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const bind = async () => {
    if (!selected) return;
    try {
      await invoke('story.series.binding.update', { seriesId: selected, operationId: operationId() });
      await refresh();
      setMessage('この作品とシリーズの連携を提案しました。連携した設定資料は読み取り専用のままです。');
    } catch {
      /* The panel displays the machine error. */
    }
  };
  const selectedSeries = useMemo(() => series.find(item => item.id === selected), [series, selected]);
  const projectTitle = (id: string) => repositories.find(project => project.id === id)?.title ?? '見つからない作品';
  return (
    <Stack label="シリーズ設定">
      <form onSubmit={event => void create(event)}>
        <Group title="シリーズを作る">
          <TextField label="シリーズ名" value={name} onChange={event => setName(event.target.value)} />
          <ChoiceField
            label="設定資料にする作品"
            required
            value={bibleProjectId}
            onChange={event => setBibleRepositoryId(event.target.value)}
          >
            <option value="">作品を選ぶ</option>
            {repositories.map(project => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
          </ChoiceField>
          <Actions>
            <Button data-action="story.series.create" tone="primary" type="submit" disabled={busy || !name.trim() || !bibleProjectId}>
              シリーズの作成を提案
            </Button>
          </Actions>
        </Group>
      </form>
      <Group title="この作品を連携する">
        <ChoiceField label="シリーズ" value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">シリーズを選ぶ</option>
          {series.map(item => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </ChoiceField>
        {series.length === 0 ? <Help>シリーズはまだありません。</Help> : null}
        {selectedSeries ? <Help>設定資料: {projectTitle(selectedSeries.bibleProjectId)}</Help> : null}
        <Actions>
          <Button data-action="story.series.binding.update" disabled={busy || !selected} onClick={() => void bind()}>
            この作品の連携を提案
          </Button>
          <Button disabled={busy} onClick={() => void refresh().catch(() => undefined)}>
            シリーズを更新
          </Button>
        </Actions>
        <details>
          <summary>現在の連携状況</summary>
          <Result>{JSON.stringify(binding, null, 2)}</Result>
        </details>
      </Group>
      {status}
    </Stack>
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
    root.render(
      <PartContext.Provider value={partOf(context)}>
        <Component context={context} />
      </PartContext.Provider>,
    );
    return () => root.unmount();
  },
};
