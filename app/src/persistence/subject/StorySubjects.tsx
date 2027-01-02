import type { SnapshotId } from '@codexia/contracts';
import { STORY_ENTITY_FIELDS, STORY_RELATION_LABELS, STORY_TYPE_LABELS } from '@codexia/contracts/story-entities';
import { isStructuredNotes, type NotesBlock, type NotesSection } from '@codexia/contracts/story-notes';
import { type ReactNode, useState } from 'react';
import { useWorkAccess } from '../../session-access';
import { Button } from '../../ui/Button';
import { StatusMessage } from '../../ui/StatusMessage';
import { linkedKnowledge, type SubjectAssociations, type SubjectTab, soleKnowledgeSubject, subjectCategory } from './subject';
import * as styles from './subject.css';
import { type StoryRead, type StorySubject, useStoryReferences, useStoryThreadEvidence } from './useStorySubjects';

/** Story entities that are structure or text rather than a subject the author looks up. */
const NON_SUBJECT_TYPES = new Set(['manuscript', 'volume', 'chapter', 'scene', 'dialogue_sketch']);
const PAGE = 50;

const APPEARANCE_LABELS: Record<string, string> = { appears: '登場', mentions: '言及', pov: '視点' };
const SCENE_LINK_LABELS: Record<string, string> = { ...STORY_RELATION_LABELS, ...APPEARANCE_LABELS };

const labelOf = (labels: Readonly<Record<string, string>>, key: string): string => labels[key] ?? key;
export const storyTypeLabel = (type: string): string => labelOf(STORY_TYPE_LABELS, type);
export const storyName = (entity: StorySubject): string => entity.name ?? String(entity.raw.title ?? '名称未設定');

function matches(entity: StorySubject, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase('ja');
  if (!needle) return true;
  const aliases = Array.isArray(entity.raw.aliases) ? entity.raw.aliases.filter(alias => typeof alias === 'string') : [];
  return [storyName(entity), ...aliases, ...(entity.tags ?? [])].some(value => String(value).toLocaleLowerCase('ja').includes(needle));
}

/** How an entity relates to Knowledge, by explicit association only. */
function associationLabel(links: StoryRead<SubjectAssociations>, entityId: string): string {
  if (links.state !== 'ready') return links.state === 'loading' ? '知識との関連を確認中' : '知識との関連を確認できません';
  if (soleKnowledgeSubject(links.data, entityId)) return '知識と関連あり';
  const found = linkedKnowledge(links.data.links, entityId);
  if (!links.data.complete) return found.length ? '関連の候補あり（未確認）' : '知識との関連を確認できません';
  return found.length ? '関連の候補が複数' : 'Storyのみ';
}

export function StorySubjectList({
  read,
  links,
  query,
  typeFilter,
  statusFilter,
  selectedId,
  onOpen,
}: {
  read: StoryRead<StorySubject[]>;
  links: StoryRead<SubjectAssociations>;
  query: string;
  typeFilter: string;
  statusFilter: string;
  selectedId: string;
  onOpen: (entityId: string) => void;
}) {
  const [limit, setLimit] = useState(PAGE);
  const found =
    read.state === 'ready'
      ? read.data.filter(
          entity =>
            !NON_SUBJECT_TYPES.has(entity.type) &&
            (!typeFilter || subjectCategory(entity.type) === subjectCategory(typeFilter)) &&
            (!statusFilter || entity.status === statusFilter) &&
            matches(entity, query),
        )
      : [];
  return (
    <section aria-label="Storyの人物・設定" className={styles.group}>
      <h3 className={styles.groupTitle}>Storyの人物・設定</h3>
      {read.state === 'loading' && <p role="status">Storyの人物・設定を読み込んでいます。</p>}
      {read.state === 'failed' && (
        <div role="alert">
          <StatusMessage tone="error">{read.message}</StatusMessage>
        </div>
      )}
      {read.state === 'ready' && found.length === 0 && <p className={styles.note}>条件に合うStoryの項目はありません。</p>}
      <ul className={styles.list}>
        {found.slice(0, limit).map(entity => (
          <li key={entity.id}>
            <button type="button" className={styles.item} aria-pressed={entity.id === selectedId} onClick={() => onOpen(entity.id)}>
              <span>{storyName(entity)}</span>
              <small className={styles.note}>
                {storyTypeLabel(entity.type)} · {associationLabel(links, entity.id)}
              </small>
            </button>
          </li>
        ))}
      </ul>
      {found.length > limit && (
        <Button type="button" tone="outline" size="control" onClick={() => setLimit(value => value + PAGE)}>
          さらに表示（{limit} / {found.length}件）
        </Button>
      )}
    </section>
  );
}

/** Keys repeated stored values by their content and occurrence. */
function keyed<T>(items: readonly T[], name: (item: T) => string): Array<{ key: string; item: T }> {
  const seen = new Map<string, number>();
  return items.map(item => {
    const base = name(item);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: `${base}#${count}`, item };
  });
}

function notesBlock(block: NotesBlock, index: number): ReactNode {
  if (block.type === 'paragraph') return <p key={index}>{block.text}</p>;
  return (
    <dl key={index}>
      {keyed(block.items, item => item.term).map(({ key, item }) => (
        <div key={key}>
          <dt>{item.term}</dt>
          <dd>{item.description}</dd>
        </div>
      ))}
    </dl>
  );
}

function notesSection(section: NotesSection, index: number): ReactNode {
  return (
    <section key={index}>
      {section.heading ? <h5>{section.heading}</h5> : null}
      {section.body.map(notesBlock)}
      {section.children.map(notesSection)}
    </section>
  );
}

export interface StorySubjectDetailProps {
  projectId: string;
  snapshot: SnapshotId | null;
  entity: StorySubject;
  entities: ReadonlyMap<string, StorySubject>;
  tab: SubjectTab;
  onOpen: (entityId: string) => void;
  /** Null when the scene has no manuscript in the open work. */
  sceneOpener: (scene: StorySubject) => (() => void) | null;
  onEdit: (entityId: string) => void;
}

/**
 * The Story face of a subject, read only: what the Story module holds about it, shown under its own source heading.
 * Changes go through the Story panel's existing proposals.
 */
export function StorySubjectDetail(props: StorySubjectDetailProps) {
  const { entity, entities, tab, onOpen, sceneOpener, onEdit } = props;
  const { canPropose } = useWorkAccess(props.projectId);
  const references = useStoryReferences(props.projectId, props.snapshot, entity.id, tab);
  const [requestedThread, setRequestedThread] = useState('');
  const wantsThread = entity.type === 'thread' && tab === 'appearances' && requestedThread === `${props.projectId}:${entity.id}`;
  const threadEvidence = useStoryThreadEvidence(props.projectId, props.snapshot, entity.id, wantsThread);
  const outgoing = Array.isArray(entity.raw.relations)
    ? entity.raw.relations.filter(
        (item): item is { target: string; kind?: string } => typeof (item as { target?: unknown } | null)?.target === 'string',
      )
    : [];

  const reference = (id: unknown): ReactNode => {
    const found = typeof id === 'string' ? entities.get(id) : undefined;
    if (!found) return <span>見つからない項目</span>;
    if (found.type === 'scene') return sceneLine(found);
    return NON_SUBJECT_TYPES.has(found.type) ? (
      <span>{storyName(found)}</span>
    ) : (
      <Button type="button" tone="quiet" size="compact" onClick={() => onOpen(found.id)}>
        {storyName(found)}（{storyTypeLabel(found.type)}）
      </Button>
    );
  };

  /** A scene by its place in the work, with the way to its manuscript. */
  function sceneLine(scene: StorySubject): ReactNode {
    const place = [scene.raw.volume, scene.raw.chapter]
      .map(id => (typeof id === 'string' ? entities.get(id) : undefined))
      .flatMap(parent => (parent ? [storyName(parent)] : []));
    const open = sceneOpener(scene);
    return (
      <span>
        {[...place, storyName(scene)].join(' / ')}
        {open ? (
          <Button type="button" tone="quiet" size="compact" aria-label={`場面「${storyName(scene)}」の原稿を開く`} onClick={open}>
            原稿を開く
          </Button>
        ) : (
          <small className={styles.note}> 対応する原稿はありません</small>
        )}
      </span>
    );
  }

  const failure =
    references.state === 'failed' ? (
      <div role="alert">
        <StatusMessage tone="error">{references.message}</StatusMessage>
      </div>
    ) : references.state === 'loading' ? (
      <p role="status">参照を読み込んでいます。</p>
    ) : null;

  let body: ReactNode;
  if (tab === 'overview') {
    const fields = (STORY_ENTITY_FIELDS[entity.type] ?? []).filter(field => field.key !== 'tags' && field.key !== 'title');
    const notes = isStructuredNotes(entity.raw.notes) ? entity.raw.notes : null;
    body = (
      <>
        <dl className={styles.facts}>
          <div>
            <dt className={styles.factTerm}>状態</dt>
            <dd className={styles.factValue}>{entity.status ?? '未登録'}</dd>
          </div>
          {fields
            .filter(field => field.key !== 'status')
            .map(field => {
              const value = entity.raw[field.key];
              const values = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value];
              return (
                <div key={field.key}>
                  <dt className={styles.factTerm}>{field.label}</dt>
                  <dd className={styles.factValue}>
                    {values.length === 0
                      ? '未登録'
                      : field.kind === 'ref' || field.kind === 'refs'
                        ? keyed(values, String).map(({ key, item }) => <span key={key}>{reference(item)}</span>)
                        : values.map(String).join('、')}
                  </dd>
                </div>
              );
            })}
        </dl>
        {notes ? (
          <>
            {notes.lead.map(notesBlock)}
            {notes.sections.map(notesSection)}
          </>
        ) : (
          <p className={styles.note}>{entity.raw.notes === undefined ? 'メモは未登録です。' : 'メモは設定パネルで確認してください。'}</p>
        )}
        {Boolean(canPropose) && (
          <Button type="button" tone="outline" size="compact" onClick={() => onEdit(entity.id)}>
            作品の設定で編集
          </Button>
        )}
      </>
    );
  } else if (tab === 'relations') {
    const incoming = references.state === 'ready' ? references.data.backlinks : [];
    body = (
      <>
        <ul className={styles.list} aria-label="この項目からの関連">
          {keyed(outgoing, relation => `out:${relation.kind}:${relation.target}`).map(({ key, item: relation }) => (
            <li key={key}>
              {labelOf(STORY_RELATION_LABELS, relation.kind ?? 'related')} → {reference(relation.target)}
            </li>
          ))}
          {keyed(incoming, backlink => `in:${backlink.link.kind}:${backlink.entity.id}`).map(({ key, item: backlink }) => (
            <li key={key}>
              {reference(backlink.entity.id)} → {labelOf(SCENE_LINK_LABELS, backlink.link.kind)}
            </li>
          ))}
        </ul>
        {failure}
        {references.state === 'ready' && outgoing.length + incoming.length === 0 && <p className={styles.note}>関連する項目は0件です。</p>}
      </>
    );
  } else if (tab === 'appearances') {
    const appearances = references.state === 'ready' ? references.data.appearances : [];
    // A scene may both mention a subject and be a registered plant/payoff. Keep the independent meanings.
    const threadScenes =
      references.state === 'ready'
        ? references.data.backlinks.filter(
            item =>
              item.entity.type === 'scene' &&
              !appearances.some(appearance => appearance.scene.id === item.entity.id && appearance.kinds.includes(item.link.kind)),
          )
        : [];
    const outgoingScenes = entity.type === 'thread' ? outgoing.filter(item => item.kind === 'planted' || item.kind === 'payoff') : [];
    const registered = ['planted', 'payoff', 'resolution', 'first_appears'].flatMap(key => {
      const field = entity.raw[key];
      const values = Array.isArray(field) ? field : [field];
      return values.flatMap(id => (typeof id === 'string' ? [{ key, id }] : []));
    });
    const sceneReference = (id: string): ReactNode => {
      const scene = entities.get(id);
      return scene?.type === 'scene' ? sceneLine(scene) : <span>登録先の場面を確認できません（{id}）</span>;
    };
    body = (
      <>
        {failure}
        <ul className={styles.list} aria-label="登場と参照の場面">
          {appearances.map(item => (
            <li key={item.scene.id}>
              {item.kinds.map(kind => labelOf(APPEARANCE_LABELS, kind)).join('・')}: {sceneLine(entities.get(item.scene.id) ?? item.scene)}
            </li>
          ))}
          {keyed(threadScenes, item => `ref:${item.link.kind}:${item.entity.id}`).map(({ key, item }) => (
            <li key={key}>
              {labelOf(SCENE_LINK_LABELS, item.link.kind)}: {sceneLine(entities.get(item.entity.id) ?? item.entity)}
            </li>
          ))}
          {keyed(outgoingScenes, item => `out:${item.kind}:${item.target}`).map(({ key, item }) => (
            <li key={key}>
              {labelOf(STORY_RELATION_LABELS, item.kind ?? 'related')}（登録された関連）: {sceneReference(item.target)}
            </li>
          ))}
          {keyed(registered, item => `${item.key}:${item.id}`).map(({ key, item }) => (
            <li key={key}>
              {STORY_ENTITY_FIELDS[entity.type]?.find(field => field.key === item.key)?.label ?? labelOf(STORY_RELATION_LABELS, item.key)}
              （設定された場面）: {sceneReference(item.id)}
            </li>
          ))}
        </ul>
        {references.state === 'ready' && appearances.length + threadScenes.length + outgoingScenes.length + registered.length === 0 && (
          <p className={styles.note}>登場・参照の記録は0件です。名前が本文にあるだけでは登場としません。</p>
        )}
        {entity.type === 'thread' && (
          <section className={styles.group} aria-label="伏線の経過">
            <h4 className={styles.groupTitle}>伏線の経過</h4>
            {!wantsThread ? (
              <Button type="button" tone="outline" size="compact" onClick={() => setRequestedThread(`${props.projectId}:${entity.id}`)}>
                経過を確認
              </Button>
            ) : threadEvidence.state === 'loading' ? (
              <p role="status">伏線の経過を読み込んでいます。</p>
            ) : threadEvidence.state === 'failed' ? (
              <div role="alert">
                <StatusMessage tone="error">{threadEvidence.message}</StatusMessage>
                <Button type="button" tone="outline" size="compact" onClick={() => setRequestedThread('')}>
                  経過を閉じる
                </Button>
              </div>
            ) : threadEvidence.data === null ? (
              <p className={styles.note}>経過の記録を確認できません。</p>
            ) : (
              <>
                <p className={styles.note}>
                  仕込み候補は登録を優先し、登録がなければ最初の言及から推定します。回収場面は登録された情報に限ります。検出した言及候補を作者の確定事実とはしません。
                </p>
                <ul className={styles.list}>
                  <li>
                    仕込み候補:{' '}
                    {threadEvidence.data.plantedSceneId !== undefined ? sceneReference(threadEvidence.data.plantedSceneId) : '未確認'}
                  </li>
                  <li>
                    登録された回収場面:{' '}
                    {threadEvidence.data.resolvedSceneId !== undefined ? sceneReference(threadEvidence.data.resolvedSceneId) : '未確認'}
                  </li>
                  {keyed(threadEvidence.data.mentions, mention => mention.sceneId).map(({ key, item }) => (
                    <li key={key}>
                      言及候補（{item.via === 'embedding' ? '意味の近さ' : item.matchedKeywords.join('、') || 'キーワード'}）:{' '}
                      {sceneReference(item.sceneId)}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        )}
      </>
    );
  } else {
    body = <p className={styles.note}>作中事実（命題と根拠）は知識に登録します。Storyの項目には命題を保存しません。</p>;
  }

  return (
    <section className={styles.group} aria-label={`Story「${storyName(entity)}」`}>
      <p className={styles.note}>出所: Story · {storyTypeLabel(entity.type)}</p>
      {body}
    </section>
  );
}
