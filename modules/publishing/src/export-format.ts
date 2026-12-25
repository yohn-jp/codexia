export function exportFilenameStem(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return `arcadia-${cleaned.slice(0, 80) || 'export'}`;
}
