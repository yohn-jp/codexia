import { fnv1aHash } from '@codexia/contracts/text-hash';

/** 補正を正確な本文へ結び付けるため、前後空白を除いた台詞のFNV-1aハッシュを返す。 */
export function hashDialogueText(text: string): string {
  return fnv1aHash(text.trim());
}
