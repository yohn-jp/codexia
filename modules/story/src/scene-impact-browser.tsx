import type { BrowserModuleContext } from '@codexia/contracts';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import type { ImpactCell, ImpactChange, ImpactScene, SceneChangeImpact } from './domain/changeImpact.js';
import type { TemporalEvidence, WorldTime } from './domain/temporal.js';
import { Actions, Button, Group, Help, Item, List, Notice } from './ui.js';

type ImpactPage = SceneChangeImpact & { totals: { affected: number; unverified: number }; nextOffset: number | null };
type ImpactPatch = { world_time?: WorldTime | null; location?: string | null; appears?: string[] };
type Preview = { status: 'idle' | 'stale' | 'loading' } | { status: 'error'; message: string } | { status: 'ready'; impact: ImpactPage };
type SceneLookup = {
  scene: { filePath?: string };
  sceneRevision?: string;
  sceneFileRevision?: string | null;
  manuscriptPath?: string | null;
  manuscriptRevision?: string | null;
};
type SceneReference = { sceneId: string; path: string; revision: string | null };

const changedVersion = '根拠の版が変わりました。最新の版で変更の影響を確認してください。';
const unknownSource = '根拠の版または本文を特定できません。';
const action = 'story.world-state.impact';

export function locationAndCastPatch(saved: Record<string, unknown>, edited: { location: string | null; appears: string[] }): ImpactPatch {
  return {
    ...((saved.location ?? null) !== edited.location ? { location: edited.location } : {}),
    ...(JSON.stringify(saved.appears ?? []) !== JSON.stringify(edited.appears) ? { appears: edited.appears } : {}),
  };
}

/** The host pins Story reads and proposals to the same Snapshot and retains the open panel on a tab switch. */
export function useSceneImpact(
  context: BrowserModuleContext,
  sceneId: string,
  baseRevision: string | undefined,
  patch: ImpactPatch | null,
) {
  const { projectId, projectVersion } = context.snapshot;
  const target = JSON.stringify([projectId, projectVersion, sceneId]);
  const intent = JSON.stringify([target, baseRevision, patch]);
  const [state, setState] = useState<{ target: string; intent: string; preview: Preview }>({
    target,
    intent,
    preview: { status: 'idle' },
  });
  const [navigationError, setNavigationError] = useState('');
  const request = useRef(0);
  useLayoutEffect(() => {
    setNavigationError('');
    setState(previous => {
      if (previous.intent === intent) return previous;
      const status = previous.target === target && previous.preview.status !== 'idle' ? 'stale' : 'idle';
      return { target, intent, preview: { status } };
    });
    return () => {
      request.current++;
    };
  }, [target, intent]);

  const lifetime = context.snapshotSignal ?? context.signal;
  useLayoutEffect(() => {
    const invalidate = () => {
      request.current++;
      setNavigationError('');
      setState(previous => ({ ...previous, preview: previous.preview.status === 'idle' ? previous.preview : { status: 'stale' } }));
    };
    if (lifetime.aborted) invalidate();
    lifetime.addEventListener('abort', invalidate, { once: true });
    return () => lifetime.removeEventListener('abort', invalidate);
  }, [lifetime]);

  const preview: Preview =
    state.intent === intent ? state.preview : { status: state.target === target && state.preview.status !== 'idle' ? 'stale' : 'idle' };
  const update = (next: Preview) => setState({ target, intent, preview: next });
  const active = (generation: number) =>
    generation === request.current &&
    !lifetime.aborted &&
    context.snapshot.projectId === projectId &&
    context.snapshot.projectVersion === projectVersion;
  const cancel = () => {
    request.current++;
    setNavigationError('');
    update({ status: 'idle' });
  };

  async function load(previous?: ImpactPage) {
    if (lifetime.aborted || !sceneId || !patch || Object.keys(patch).length === 0) return;
    const generation = ++request.current;
    update({ status: 'loading' });
    setNavigationError('');
    try {
      const read = async (offset?: number) => {
        const result = await context.invoke(action, { sceneId, patch, baseRevision, offset });
        if (!result.ok) throw new Error(result.error.message);
        return (result.data as { impact: ImpactPage }).impact;
      };
      let page = await read(previous?.nextOffset ?? undefined);
      if (!active(generation)) return;
      const canAppend = previous && page.projectVersion === previous.projectVersion && page.source.revision === previous.source.revision;
      if (previous && !canAppend) page = await read();
      if (!active(generation)) return;
      if (
        page.projectVersion !== projectVersion ||
        page.source.sceneId !== sceneId ||
        !page.source.revision ||
        (baseRevision && page.source.revision !== baseRevision)
      ) {
        throw new Error(changedVersion);
      }
      const impact = canAppend
        ? { ...page, affected: [...previous.affected, ...page.affected], unverified: [...previous.unverified, ...page.unverified] }
        : page;
      update({ status: 'ready', impact });
    } catch (error) {
      if (active(generation)) update({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  async function open(reference: SceneReference, revisionKind: 'scene' | 'file') {
    if (lifetime.aborted || !context.navigateDocument) return;
    const generation = ++request.current;
    setNavigationError('');
    try {
      if (!reference.revision) throw new Error(unknownSource);
      const result = await context.invoke('story.scene.context', { sceneId: reference.sceneId });
      if (!active(generation)) return;
      if (!result.ok) throw new Error(result.error.message);
      const scene = result.data as SceneLookup | null;
      if (!scene || scene.scene.filePath !== reference.path) throw new Error(unknownSource);
      if ((revisionKind === 'scene' ? scene.sceneRevision : scene.sceneFileRevision) !== reference.revision) {
        throw new Error(changedVersion);
      }
      if (!scene.manuscriptPath || !scene.manuscriptRevision) throw new Error(unknownSource);
      await context.navigateDocument(scene.manuscriptPath);
    } catch (error) {
      if (active(generation)) setNavigationError(error instanceof Error ? error.message : String(error));
    }
  }

  return {
    preview,
    basisExpired: lifetime.aborted,
    enabled: !lifetime.aborted && !!sceneId && !!patch && Object.keys(patch).length > 0,
    blocksProposal: lifetime.aborted || (preview.status !== 'idle' && preview.status !== 'ready'),
    proposalRevision: preview.status === 'ready' ? preview.impact.source.revision : baseRevision,
    load,
    cancel,
    open: context.navigateDocument ? open : undefined,
    navigationError,
  };
}

const layerNames: Record<ImpactChange['layer'], string> = {
  objective: '客観状態',
  'character-belief': '人物の認識',
  'narrative-order': '作品順からの候補',
};
const stateNames: Record<ImpactCell['status'], string> = {
  confirmed: '確定',
  conflict: '競合',
  unknown: '順序・状態不明',
  unregistered: '未登録',
};
const reasonNames: Record<SceneChangeImpact['unverified'][number]['reason'], string> = {
  'scene-world-time-missing': '場面の作中時刻が未登録です。',
  'event-order-undetermined': '出来事の前後関係を特定できません。',
  'scene-without-position': '作品順に位置を特定できません。',
};
const certainty = (value: ImpactChange['certainty']) => (value === 'confirmed' ? '確認できる変化' : '見直し候補');
const dayRange = (time: WorldTime | null) => (time ? `${time.earliest}〜${time.latest}日目` : '時刻不明');

function SceneReferenceView({ source, name, open }: { source: SceneReference; name: string; open?: () => void }) {
  return (
    <>
      <Help>
        根拠場面 {name}（{source.sceneId}） ・ {source.path} ・ 版 {source.revision ?? '不明'}
      </Help>
      {open && source.revision ? (
        <Button onClick={open} aria-label={`${name}（${source.sceneId}）の現在の本文を開く`}>
          現在の本文を開く
        </Button>
      ) : null}
    </>
  );
}

function ChangeList({
  changes,
  name,
  evidence,
}: {
  changes: ImpactChange[];
  name: (id: string) => string;
  evidence: (source: TemporalEvidence) => ReactNode;
}) {
  if (!changes.length) return null;
  return (
    <List label="確認できる変化と見直し候補">
      {changes.map(change => (
        <Item key={JSON.stringify([change.layer, change.subject, change.predicate])}>
          <strong>
            {layerNames[change.layer]} ・ {certainty(change.certainty)} ・ {name(change.subject)} ・ {change.predicate}
          </strong>
          {(
            [
              ['変更前', change.before],
              ['変更後', change.after],
            ] as const
          ).map(([label, cell]) => (
            <div key={label}>
              <Help>
                {label}（{stateNames[cell.status]}）{cell.values.map(value => (value === null ? 'なし' : name(value))).join('、')}
              </Help>
              {cell.facts.map((fact, index) => (
                <div key={index}>{evidence(fact.evidence)}</div>
              ))}
              {cell.unresolved.map((fact, index) => (
                <div key={index}>
                  <Help>前後関係を特定できない登録 ・ {fact.value === null ? 'なし' : name(fact.value)}</Help>
                  {evidence(fact.evidence)}
                </div>
              ))}
            </div>
          ))}
        </Item>
      ))}
    </List>
  );
}

export function SceneImpactPanel({
  review,
  scope,
  name,
}: {
  review: ReturnType<typeof useSceneImpact>;
  scope: string;
  name: (id: string) => string;
}) {
  const { preview, open } = review;
  const impact = preview.status === 'ready' ? preview.impact : undefined;
  const evidence = (source: TemporalEvidence) => (
    <SceneReferenceView source={source} name={name(source.sceneId)} open={open && (() => void open(source, 'file'))} />
  );
  const scene = (source: ImpactScene) => {
    const label = name(source.sceneId);
    return (
      <SceneReferenceView
        source={source}
        name={label === source.sceneId ? (source.name ?? label) : label}
        open={open && (() => void open(source, 'scene'))}
      />
    );
  };

  return (
    <Group title="変更の影響を確認">
      <Help>対象は{scope}です。保存済みの登録内容をもとに、本文へ移動して見直す箇所を確認できます。</Help>
      <Actions>
        <Button data-action={action} disabled={!review.enabled || preview.status === 'loading'} onClick={() => void review.load()}>
          変更の影響を確認
        </Button>
        {preview.status !== 'idle' ? <Button onClick={review.cancel}>影響確認を取り消す</Button> : null}
      </Actions>
      {preview.status === 'loading' ? <Notice role="status">変更の影響を調べています。</Notice> : null}
      {preview.status === 'stale' ? (
        <Notice role="status">{review.basisExpired ? changedVersion : '入力が変わりました。もう一度影響を確認してください。'}</Notice>
      ) : null}
      {preview.status === 'error' ? <Notice role="alert">影響を取得できませんでした。{preview.message}</Notice> : null}
      {review.navigationError ? <Notice role="alert">{review.navigationError}</Notice> : null}
      {impact ? (
        <>
          <Help>
            根拠の版は場面情報の版です。移動先には現在の本文が表示されます。本文や登録を改稿した場合は最新の版で影響を確認してください。
          </Help>
          <Group title="変更した場面">
            {scene(impact.source)}
            <Help>
              作中時刻 ・ {dayRange(impact.source.worldTime.before)} → {dayRange(impact.source.worldTime.after)}
            </Help>
            <ChangeList changes={impact.source.changes} name={name} evidence={evidence} />
          </Group>
          <Help>
            作品版 {impact.projectVersion} ・ 関連する登録 {impact.coverage.referencingScenes}場面 ・ 対象外{' '}
            {impact.coverage.unreferencedScenes}場面
          </Help>
          <Help>
            見直し箇所 {impact.totals.affected}件 ・ 判定不能 {impact.totals.unverified}件
          </Help>
          {impact.totals.affected === 0 ? (
            <Help>登録された範囲では見直し箇所が見つかりませんでした。本文の整合性の確認には、必要な箇所を読み返してください。</Help>
          ) : null}
          <List label="見直す場面">
            {impact.affected.map(item => (
              <Item key={item.sceneId}>
                <strong>{certainty(item.certainty)}</strong>
                {scene(item)}
                <Help>明示的に参照する項目 ・ {item.references.map(name).join('、')}</Help>
                <ChangeList changes={item.changes} name={name} evidence={evidence} />
              </Item>
            ))}
          </List>
          <List label="判定できない場面">
            {impact.unverified.map(item => (
              <Item key={item.sceneId}>
                <strong>判定不能</strong>
                {scene(item)}
                <Help>
                  {reasonNames[item.reason]} ・ 明示的に参照する項目 {item.references.map(name).join('、')}
                </Help>
                {item.unresolved.map((fact, index) => (
                  <div key={index}>
                    <Help>
                      {layerNames[fact.layer]} ・ {name(fact.subject)} ・ {fact.predicate} ・{' '}
                      {fact.value === null ? 'なし' : name(fact.value)}
                    </Help>
                    {evidence(fact.evidence)}
                  </div>
                ))}
              </Item>
            ))}
          </List>
          {impact.nextOffset !== null ? <Button onClick={() => void review.load(impact)}>続きの候補を表示</Button> : null}
        </>
      ) : null}
    </Group>
  );
}
