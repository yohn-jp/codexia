export function containsKnowledgeNodeReference(value: unknown, nodeId: string): boolean {
  if (value === nodeId) return true;
  if (Array.isArray(value)) return value.some(item => containsKnowledgeNodeReference(item, nodeId));
  return Boolean(value && typeof value === 'object' && Object.values(value).some(item => containsKnowledgeNodeReference(item, nodeId)));
}
