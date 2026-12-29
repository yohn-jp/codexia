import { isRecord, type ObjectValue } from '../operations.js';
import type { StoryEntity } from './types.js';

export function buildVoicePatterns(raw: StoryEntity['raw']): ObjectValue {
  const profiles = Array.isArray(raw.voice_profiles)
    ? raw.voice_profiles.filter(isRecord).filter(profile => typeof profile.id === 'string')
    : [];
  if (profiles.length) {
    const firstPerson = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.firstPerson) ? profile.firstPerson.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    const sentenceEndings = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.sentenceEndings) ? profile.sentenceEndings.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    return { ...(firstPerson.length ? { firstPerson } : {}), ...(sentenceEndings.length ? { sentenceEndings } : {}) };
  }
  const patterns = isRecord(raw.voicePatterns) ? raw.voicePatterns : {};
  const result: ObjectValue = {};
  for (const key of ['firstPerson', 'sentenceEndings'] as const) {
    const list = patterns[key];
    if (Array.isArray(list)) result[key] = list.filter((item): item is string => typeof item === 'string');
  }
  if (typeof patterns.tone === 'string' && patterns.tone.length) result.tone = patterns.tone;
  if (Object.keys(result).length) return result;
  const voice = isRecord(raw.voice) ? raw.voice : {};
  const voiceFirstPerson = voice.first_person;
  if (Array.isArray(voiceFirstPerson)) {
    const names = voiceFirstPerson
      .filter(isRecord)
      .map(item => item.name)
      .filter((item): item is string => typeof item === 'string');
    if (names.length) result.firstPerson = names;
  }
  const duality = isRecord(voice.duality) ? voice.duality : {};
  const outer = isRecord(duality.outer) ? duality.outer : {};
  const first = isRecord(outer.first_person) ? outer.first_person : {};
  if (!result.firstPerson) {
    const names = [first.name, first.reading].filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (names.length) result.firstPerson = [...new Set(names)];
  }
  if (typeof outer.tone === 'string' && outer.tone.length) result.tone = outer.tone;
  return result;
}
