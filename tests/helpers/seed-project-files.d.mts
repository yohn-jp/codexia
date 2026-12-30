import type { PostgresPersistence } from '@codexia/persistence-postgres';

export function seedProjectFiles(persistence: PostgresPersistence, projectId: string, files: Record<string, string>): Promise<void>;
