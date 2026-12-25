export function groupImpact<T extends { evidence?: { anchor: { documentId: string } } | undefined }>(rows: readonly T[]) {
  const documents = new Map<string, T[]>();
  const missing: T[] = [];
  for (const row of rows) {
    if (!row.evidence) {
      missing.push(row);
      continue;
    }
    const id = row.evidence.anchor.documentId;
    const group = documents.get(id);
    if (group) group.push(row);
    else documents.set(id, [row]);
  }
  return { documents, missing };
}
