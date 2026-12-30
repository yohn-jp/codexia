/** The single definition of what the author can ask for. The request panel and the prompt action both read it. */

export type NarrativeScope = 'author' | 'character' | 'reader';
export type SharedPromptPurpose = 'setting-qa' | 'continuation-options' | 'first-read-reaction' | 'continuation' | 'revision';
export type WritingPurpose = 'continuation' | 'revision';

export const SHARED_PROMPT_PURPOSES: readonly SharedPromptPurpose[] = [
  'setting-qa',
  'continuation-options',
  'first-read-reaction',
  'continuation',
  'revision',
];

export function isWritingPurpose(value: unknown): value is WritingPurpose {
  return value === 'continuation' || value === 'revision';
}

/**
 * The token limit of a prompt and the UTF-8 byte budget of its context package.
 * A writing package fills its budget with prose, so it keeps more room below the limit for the prompt around it.
 */
export function promptBudget(purpose: SharedPromptPurpose, maxTokens = isWritingPurpose(purpose) ? 8192 : 4096) {
  return { maxTokens, budget: Math.min(200_000, maxTokens * (isWritingPurpose(purpose) ? 2 : 3)) };
}

export interface AiTask {
  id: string;
  label: string;
  description: string;
  instruction: string;
  /** Null lets the author choose among the question purposes. */
  purpose: SharedPromptPurpose | null;
  scopes: readonly NarrativeScope[];
  /** Whether an explicitly selected passage can be the target. */
  selection: boolean;
}

export const AI_TASKS: readonly AiTask[] = [
  {
    id: 'continue',
    label: '続きを書く',
    description: '保存済みの本文と前後の場面、関連する設定をもとに、この場面の続きを依頼します。',
    instruction: 'この場面の末尾から自然につながる続きを書いてください。次の場面の内容は上書きしないでください。',
    purpose: 'continuation',
    scopes: ['author'],
    selection: false,
  },
  {
    id: 'revise',
    label: '文章を推敲',
    description: '場面全体か選択した範囲の推敲を依頼します。結果は自動で反映されません。',
    instruction: '意味と文体を保ったまま、読みにくい箇所を推敲してください。変える理由も短く示してください。',
    purpose: 'revision',
    scopes: ['author'],
    selection: true,
  },
  {
    id: 'verify',
    label: '設定を確認',
    description: '登録した設定と本文を根拠に、矛盾や不明な点を確かめます。',
    instruction: 'この場面の記述が設定と食い違っていないか、根拠を示して確認してください。分からない点は不明としてください。',
    purpose: 'setting-qa',
    scopes: ['author', 'character', 'reader'],
    selection: false,
  },
  {
    id: 'discuss',
    label: '展開を相談',
    description: '次の展開の方向を相談します。案は確定した設定になりません。',
    instruction: 'この先の展開の方向を3案、理由と合わせて提案してください。本文は書かないでください。',
    purpose: 'continuation-options',
    scopes: ['author', 'character'],
    selection: false,
  },
  {
    id: 'reader',
    label: '読者の反応',
    description: '読者に開示済みの情報だけを使い、初読の反応を確かめます。',
    instruction: '初読の読者が抱く疑問、期待、混乱を挙げてください。',
    purpose: 'first-read-reaction',
    scopes: ['reader'],
    selection: false,
  },
  {
    id: 'free',
    label: '自由に依頼',
    description: '用途と参照する視点を選び、自分の言葉で依頼します。',
    instruction: '',
    purpose: null,
    scopes: ['author', 'character', 'reader'],
    selection: false,
  },
];

export const QUESTION_PURPOSES: ReadonlyArray<{ id: SharedPromptPurpose; label: string }> = [
  { id: 'setting-qa', label: '設定についての質問' },
  { id: 'continuation-options', label: '続きの案' },
  { id: 'first-read-reaction', label: '初読の反応' },
];

export const SCOPE_LABELS: Record<NarrativeScope, string> = { author: '作者', character: '登場人物', reader: '読者' };

export interface ExternalRequest {
  taskLabel: string;
  projectId: string;
  sceneId: string;
  purpose: SharedPromptPurpose;
  scope: NarrativeScope;
  characterId?: string;
  instruction: string;
  /** Present only when the author chose to include the selected passage. */
  selection?: string;
}

/** The read the external client must make first, using the registered MCP tools and their argument names. */
export function externalContextCall(request: ExternalRequest): { tool: string; arguments: Record<string, unknown> } {
  const target = { project_id: request.projectId, scene_id: request.sceneId };
  const { budget } = promptBudget(request.purpose);
  if (isWritingPurpose(request.purpose)) return { tool: 'get_writing_context', arguments: { ...target, purpose: request.purpose, budget } };
  return {
    tool: 'get_context_package',
    arguments: {
      ...target,
      scope: request.scope,
      ...(request.characterId ? { character_id: request.characterId } : {}),
      budget,
    },
  };
}

/** A request the author pastes into an external AI. It names the work and the tools, not the manuscript. */
export function externalRequestText(request: ExternalRequest): string {
  const call = externalContextCall(request);
  return [
    `Codexiaの作品について依頼します（${request.taskLabel}）。`,
    '',
    `最初にCodexiaのMCPツール ${call.tool} を次の引数で呼び出し、返された内容を根拠にしてください。`,
    JSON.stringify(call.arguments, null, 2),
    '',
    '依頼内容:',
    request.instruction,
    ...(request.selection ? ['', '対象は場面全体ではなく、次の選択範囲です:', request.selection] : []),
    '',
    '約束:',
    '- ツールが返した視点と範囲の外の情報を推測で補わないでください。根拠がないことは不明としてください。',
    '- 原稿や設定を直接書き換えないでください。変更は作者が確認する提案として送り、承認を待ってください。',
    '- ツールを呼び出せない場合は、回答を作らずにそのことを伝えてください。',
  ].join('\n');
}

const PART_LABELS: Record<string, string> = {
  manuscript: '対象の原稿',
  scene: '場面の情報',
  'previous-scene-tail': '前の場面の末尾',
  'next-scene-head': '次の場面の冒頭',
  entity: '関連する人物・設定',
  'entity-notes': '人物・設定のメモ',
  'declared-voice': '口調の設定',
  vocabulary: '語彙',
  objective: '作中の事実',
  'character-belief': '人物の認識',
  'reader-disclosure': '読者に開示した情報',
  'candidate-fact': '未確定の事実',
  'unresolved-fact': '未解決の事実',
  perspectives: '視点',
  threads: '伏線',
  'native-knowledge': '知識と根拠',
  'acquired-knowledge': '取得済みの知識',
  'scoped-context': '視点内の情報',
};

export function partLabel(kind: string): string {
  return PART_LABELS[kind] ?? kind;
}

const GAP_LABELS: Record<string, string> = {
  'no-previous-scene': '前の場面がありません',
  'no-next-scene': '次の場面がありません',
  'previous-scene-manuscript-empty': '前の場面の本文が空です',
  'previous-scene-manuscript-missing': '前の場面の本文がありません',
  'next-scene-manuscript-empty': '次の場面の本文が空です',
  'next-scene-manuscript-missing': '次の場面の本文がありません',
  'target-manuscript-missing': '対象の本文がありません',
  'target-manuscript-empty': '対象の本文が空です',
  'world-time-unknown': '場面の作中時刻が未登録です',
  'no-linked-entities': '場面に関連付けた人物・設定がありません',
  'linked-entity-missing': '関連付けた項目が見つかりません',
  'declared-voice-unavailable': '口調の設定がない人物がいます',
  'declared-voice-unreadable': '口調の設定を読み取れない人物がいます',
  'vocabulary-unavailable': '語彙庫を取得できませんでした',
  'vocabulary-inventory-limit': '語彙庫の一部は取得上限を超えています',
  'vocabulary-limit': '語彙の一部を省略しました',
  'vocabulary-document-unresolved': '語彙の出典と照合できない場面があります',
  'no-rated-vocabulary': '評価を付けた語彙がありません',
  'knowledge-projection-unavailable': '知識と根拠を取得できませんでした',
};

export function gapLabel(code: string): string {
  return GAP_LABELS[code] ?? code;
}
