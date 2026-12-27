import type { ProjectAuditEntry } from '@codexia/persistence-contracts';

/** The documents an entry is about. Other resources are never resolved as documents. */
function auditDocumentIds(entry: ProjectAuditEntry): string[] {
  const ids = entry.targets.filter(target => target.resource === 'document').map(target => target.id);
  return [...new Set(entry.documentId === null ? ids : [entry.documentId, ...ids])];
}

/** What an entry is about, in words where the current document list has a name, otherwise by kind and identifier. */
export function auditSubject(entry: ProjectAuditEntry, documentNames: ReadonlyMap<string, string>): string {
  const ids = auditDocumentIds(entry);
  if (ids.length === 0) return entry.targets.map(target => `${target.resource}: ${target.id}`).join(' / ') || '対象の記録なし';
  const names = ids.map(id => {
    const name = documentNames.get(id);
    return name === undefined ? `現在の文書名を取得できません（document: ${id}）` : `現在の文書名「${name}」`;
  });
  return ids.length === 1 ? names[0] : `対象文書${ids.length}件: ${names.join('、')}`;
}
