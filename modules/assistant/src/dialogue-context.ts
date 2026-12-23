import { isStructuredNotes, type NotesBlock, type NotesSection, type StructuredNotes } from '@codexia/contracts/story-notes';
import { extractVoicePatterns, extractVoiceProfiles, type VoiceProfile } from '@codexia/module-diagnostics';

/** Public fields consumed from `speaker.dialogue.list` for one character. */
export interface PublicSpeakerDialogueLineDto {
  text: string;
  sceneId: string;
  sceneName: string;
  sentenceIndex: number;
  confidence: 'high' | 'low' | 'none';
  reason: string;
}

/**
 * `speaker.dialogue.list` data shape. The action also returns generated-result
 * identity fields; this helper consumes only characterId and lines.
 */
export interface PublicSpeakerDialogueListDto {
  characterId: string;
  count: number;
  minConfidence: 'high' | 'low';
  lines: readonly PublicSpeakerDialogueLineDto[];
}

/** Fingerprint fields returned in each row of `speaker.voice.profiles.fingerprints`. */
export interface PublicSpeakerFingerprintDto {
  entityId: string;
  dialogueCount: number;
  firstPersonDist: Record<string, number>;
  endingBigramDist: Record<string, number>;
  politeRatio: number;
  avgDialogueLength: number;
  exclamationRate: number;
  questionRate: number;
}

/** The profile action also returns matrix, stylometric, tokenizer and engine metadata. */
export interface PublicSpeakerVoiceProfilesDto {
  fingerprints: readonly PublicSpeakerFingerprintDto[];
}

export interface DialogueSketchFingerprintSummary {
  entityId: string;
  dialogueCount: number;
  topFirstPersons: string[];
  topEndings: string[];
  politeRatio: number;
  avgDialogueLength: number;
  exclamationRate: number;
  questionRate: number;
}

/** Prompt-ready output compatible with the source dialogue-sketch speaker context. */
export interface DialogueSketchSpeakerContext {
  entityId: string;
  name: string;
  voiceProfileExcerpt: string | null;
  fingerprintSummary: DialogueSketchFingerprintSummary | null;
  notesExcerpt: string | null;
  exampleDialogues: string[];
  blankHeadings: string[];
}

export interface BuildDialogueSketchSpeakerContextInput {
  entityId: string;
  name?: string;
  /** Raw story entity fields, including voice, voicePatterns, voice_profiles and notes. */
  raw: Record<string, unknown>;
  /** Result data from `speaker.dialogue.list`, requested with minConfidence="high". */
  speakerDialogues?: PublicSpeakerDialogueListDto | null;
  /** Result data from `speaker.voice.profiles`; fingerprints are matched by entityId. */
  speakerProfiles?: PublicSpeakerVoiceProfilesDto | null;
}

const MAX_VOICE_EXCERPT_CHARS = 1_200;
const MAX_NOTE_CHARS = 800;
const EXAMPLE_DIALOGUE_LIMIT = 6;
const META_LINE_PATTERNS = [/^声紋の詳細.*voice\.yaml/u, /^voice\.yaml/u, /^同ディレクトリの voice\.yaml/u];

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function uniqueOrdered(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function firstPersonNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map(item => {
        const record = asRecord(item);
        return record && typeof record.name === 'string' ? record.name.trim() : '';
      })
      .filter(name => name.length > 0);
  }
  const record = asRecord(value);
  const name = record && typeof record.name === 'string' ? record.name.trim() : '';
  return name ? [name] : [];
}

function formatSecondPerson(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const parts = [record.form, record.note].filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return parts.length ? parts.join(' / ') : null;
}

function formatSentenceEndings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const record = asRecord(item);
    if (!record) return [];
    const example = typeof record.example === 'string' ? record.example.trim() : '';
    const note = typeof record.note === 'string' ? record.note.trim() : '';
    if (example && note) return [`${example}（${note}）`];
    if (example) return [example];
    if (note) return [note];
    return [];
  });
}

function formatProfileLines(profiles: VoiceProfile[]): string[] {
  const lines: string[] = [];
  for (const profile of profiles) {
    if (!profile.sentenceEndings?.length) continue;
    const trigger = profile.contextTrigger;
    const triggerLabel =
      trigger?.type === 'match_metadata' ? `${trigger.key}=${trigger.value}` : trigger?.type === 'text_structure' ? trigger.value : null;
    const label = triggerLabel ? `${profile.id} / ${triggerLabel}` : profile.id;
    lines.push(`- [${label}] 語尾=${profile.sentenceEndings.join('、')}`);
  }
  return lines.length ? ['状況別プロファイル:', ...lines] : [];
}

/** At most `maxLength` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
function clipAtCodePoint(text: string, maxLength: number): string {
  const splitsPair = (text.codePointAt(maxLength - 1) ?? 0) > 0xffff;
  return text.slice(0, splitsPair ? maxLength - 1 : maxLength);
}

function clipVoiceExcerpt(value: string): string {
  const text = value.replace(/\s+\n/gu, '\n').trim();
  return text.length <= MAX_VOICE_EXCERPT_CHARS ? text : `${clipAtCodePoint(text, MAX_VOICE_EXCERPT_CHARS - 1)}…`;
}

function buildVoiceProfileExcerpt(raw: Record<string, unknown>): string | null {
  const voice = asRecord(raw.voice);
  const patterns = extractVoicePatterns(raw);
  const profiles = extractVoiceProfiles(raw);
  const lines: string[] = [];
  const firstPerson: string[] = [];
  if (patterns?.firstPerson) firstPerson.push(...patterns.firstPerson);
  if (profiles) {
    for (const profile of profiles) if (profile.firstPerson) firstPerson.push(...profile.firstPerson);
  }
  if (voice) {
    firstPerson.push(...firstPersonNames(voice.first_person));
    const outer = asRecord(asRecord(voice.duality)?.outer);
    if (outer) firstPerson.push(...firstPersonNames(outer.first_person));
  }
  const normalizedFirstPerson = uniqueOrdered(firstPerson);
  if (normalizedFirstPerson.length) lines.push(`一人称: ${normalizedFirstPerson.join('、')}`);

  const outer = voice ? asRecord(asRecord(voice.duality)?.outer) : null;
  const outerTone = outer && typeof outer.tone === 'string' ? outer.tone.trim() : '';
  const patternTone = patterns?.tone?.trim() ?? '';
  const tone = outerTone || patternTone;
  if (tone) lines.push(`口調: ${tone}`);
  if (patterns?.sentenceEndings?.length) {
    lines.push(`語尾（登録）: ${patterns.sentenceEndings.join('、')}`);
  }
  const secondPerson = outer ? formatSecondPerson(outer.second_person) : null;
  if (secondPerson) lines.push(`二人称: ${secondPerson}`);
  const endings = outer ? formatSentenceEndings(outer.sentence_endings) : [];
  if (endings.length) lines.push(`語尾例: ${endings.slice(0, 8).join(' / ')}`);
  const register =
    outer && typeof outer.register === 'string' && outer.register.trim()
      ? outer.register.trim()
      : voice && typeof voice.register === 'string' && voice.register.trim()
        ? voice.register.trim()
        : null;
  if (register) lines.push(`文体: ${register}`);
  if (profiles) lines.push(...formatProfileLines(profiles));

  const unique = uniqueOrdered(lines);
  return unique.length ? clipVoiceExcerpt(unique.join('\n')) : null;
}

function notesPlainExcerpt(notes: StructuredNotes | null): string {
  if (!notes) return '';
  const parts: string[] = [];
  const addParagraphs = (blocks: NotesBlock[]) => {
    for (const block of blocks) if (block.type === 'paragraph') parts.push(block.text);
  };
  addParagraphs(notes.lead);
  for (const section of notes.sections) {
    if (section.heading) parts.push(`# ${section.heading}`);
    addParagraphs(section.body);
  }
  const joined = parts.join('\n').trim();
  return joined.length <= MAX_NOTE_CHARS ? joined : `${clipAtCodePoint(joined, MAX_NOTE_CHARS)}…`;
}

function blockHasContent(block: NotesBlock): boolean {
  if (block.type === 'paragraph') return block.text.trim().length > 0;
  return block.items.some(item => item.term.trim().length > 0 || item.description.trim().length > 0);
}

function blankHeadings(sections: NotesSection[], out: string[]): void {
  for (const section of sections) {
    const heading = section.heading.trim();
    if (heading && !section.body.some(blockHasContent)) out.push(heading);
    blankHeadings(section.children, out);
  }
}

function buildNotes(raw: Record<string, unknown>): { excerpt: string | null; blankHeadings: string[] } {
  const notes = raw.notes;
  if (!isStructuredNotes(notes)) return { excerpt: null, blankHeadings: [] };
  const excerpt = notesPlainExcerpt(notes)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .filter(line => !META_LINE_PATTERNS.some(pattern => pattern.test(line)))
    .join('\n')
    .trim();
  const blank: string[] = [];
  blankHeadings(notes.sections, blank);
  return { excerpt: excerpt || null, blankHeadings: blank };
}

function topKeys(distribution: Record<string, number>, limit: number): string[] {
  return Object.entries(distribution)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([key]) => key);
}

function fingerprintSummary(
  profile: PublicSpeakerVoiceProfilesDto | null | undefined,
  entityId: string,
): DialogueSketchFingerprintSummary | null {
  const fingerprint = profile?.fingerprints.find(item => item.entityId === entityId);
  if (!fingerprint) return null;
  return {
    entityId: fingerprint.entityId,
    dialogueCount: fingerprint.dialogueCount,
    topFirstPersons: topKeys(fingerprint.firstPersonDist, 5),
    topEndings: topKeys(fingerprint.endingBigramDist, 5).map(key => key.replace(/\|/gu, '')),
    politeRatio: fingerprint.politeRatio,
    avgDialogueLength: fingerprint.avgDialogueLength,
    exclamationRate: fingerprint.exclamationRate,
    questionRate: fingerprint.questionRate,
  };
}

function exampleDialogues(dialogue: PublicSpeakerDialogueListDto | null | undefined, entityId: string): string[] {
  if (!dialogue || dialogue.characterId !== entityId || !Array.isArray(dialogue.lines)) return [];
  return dialogue.lines
    .filter(line => line.confidence === 'high' && typeof line.text === 'string')
    .slice(-EXAMPLE_DIALOGUE_LIMIT)
    .map(line => line.text);
}

/**
 * Build the prompt-ready context from pinned raw entity fields and public speaker
 * action DTOs. The function is deterministic, performs no I/O, and does not mutate inputs.
 */
export function buildDialogueSketchSpeakerContext(input: BuildDialogueSketchSpeakerContextInput): DialogueSketchSpeakerContext {
  const notes = buildNotes(input.raw);
  return {
    entityId: input.entityId,
    name: input.name || input.entityId,
    voiceProfileExcerpt: buildVoiceProfileExcerpt(input.raw),
    fingerprintSummary: fingerprintSummary(input.speakerProfiles, input.entityId),
    notesExcerpt: notes.excerpt,
    exampleDialogues: exampleDialogues(input.speakerDialogues, input.entityId),
    blankHeadings: notes.blankHeadings,
  };
}
