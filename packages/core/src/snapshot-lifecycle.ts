import type { SnapshotId } from '@codexia/contracts';
import { type ModuleRecord, type Persistence, PersistenceError, type PersistenceReader } from '@codexia/persistence-contracts';
import { canonicalJson, fail, hash, pid } from './core-primitives.js';
import { constructCurrentManifest } from './snapshot-construction.js';
import type { Manifest } from './snapshot-manifest.js';
import { joinManifest, SNAPSHOT_MODULE, saveParts, splitManifest } from './snapshot-storage.js';

export type { Manifest, StoredFile } from './snapshot-manifest.js';
// Increment this proof epoch when the canonical projected bytes change. Older
// pinned snapshots retain their original key and are never rewritten.
export const SNAPSHOT_PROJECTION_EPOCH = 3;

function projectionProofKey(version: number): string {
  return `proof:projection:${SNAPSHOT_PROJECTION_EPOCH}:snapshot:${version}`;
}

function storedManifest(value: unknown, projectId: string, projectVersion: number): Manifest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(409, 'snapshot_unavailable', 'The stored immutable project snapshot is invalid');
  const manifest = value as Manifest;
  if (
    !manifest.snapshot ||
    manifest.snapshot.projectId !== projectId ||
    manifest.snapshot.projectVersion !== projectVersion ||
    !manifest.project ||
    manifest.project.id !== projectId ||
    manifest.project.version !== projectVersion ||
    !manifest.files ||
    typeof manifest.files !== 'object' ||
    Array.isArray(manifest.files) ||
    !Array.isArray(manifest.documents)
  ) {
    fail(409, 'snapshot_unavailable', 'The stored immutable project snapshot does not match its project version');
  }
  return manifest;
}

async function readManifest(
  reader: PersistenceReader,
  value: unknown,
  projectId: string,
  projectVersion: number,
  savedParts?: readonly ModuleRecord[],
): Promise<Manifest> {
  return storedManifest(await joinManifest(reader, pid(projectId), value, savedParts), projectId, projectVersion);
}

function manifestFingerprint(manifest: Manifest): string {
  return hash(canonicalJson(manifest));
}

/** Owns immutable SnapshotId resolution, durable manifests and compatibility proofs. */
export class SnapshotLifecycle {
  /** Construction of one project version in progress, shared by the requests that arrive while it runs. */
  private readonly building = new Map<string, Promise<Manifest | undefined>>();

  constructor(private readonly persistence: Persistence) {}

  async readStoredManifest(reader: PersistenceReader, projectId: string, projectVersion: number): Promise<Manifest | undefined> {
    const saved = await reader.getModuleRecord(pid(projectId), SNAPSHOT_MODULE, `snapshot:${projectVersion}`);
    return saved ? readManifest(reader, saved.value, projectId, projectVersion) : undefined;
  }

  async manifest(projectId: string, pinned?: SnapshotId): Promise<Manifest> {
    if (pinned && pinned.projectId !== projectId) fail(409, 'snapshot_scope_mismatch', 'Snapshot belongs to another project');
    const resolved = await this.persistence.read(async reader => {
      if (pinned) {
        const saved = await reader.getModuleRecord(pid(projectId), SNAPSHOT_MODULE, `snapshot:${pinned.projectVersion}`);
        if (saved) return { manifest: await readManifest(reader, saved.value, projectId, pinned.projectVersion) };
      }
      const project = await reader.getProject(pid(projectId));
      if (!project) fail(404, 'project_not_found', 'Project not found');
      if (pinned && project.version !== pinned.projectVersion)
        fail(409, 'snapshot_unavailable', 'The requested immutable project snapshot is unavailable');
      if (!pinned) {
        const saved = await reader.getModuleRecord(pid(projectId), SNAPSHOT_MODULE, `snapshot:${project.version}`);
        if (saved) {
          const manifest = await readManifest(reader, saved.value, projectId, project.version);
          const proof = await reader.getModuleRecord(pid(projectId), SNAPSHOT_MODULE, projectionProofKey(project.version));
          if (proof?.value.snapshotRecordVersion !== saved.version) {
            fail(409, 'snapshot_unavailable', 'Current snapshot requires explicit projection maintenance before reuse');
          }
          return { manifest };
        }
      }
      return { unbuiltVersion: project.version };
    });
    if (resolved.manifest) return resolved.manifest;
    // A version that moved on before the build read it is resolved again.
    return (await this.buildOnce(projectId, resolved.unbuiltVersion)) ?? this.manifest(projectId, pinned);
  }

  private buildOnce(projectId: string, projectVersion: number): Promise<Manifest | undefined> {
    const key = `${projectId}:${projectVersion}`;
    let build = this.building.get(key);
    if (!build) {
      // A failed build is shared by the requests already waiting and then forgotten, so the next one retries.
      build = this.build(projectId, projectVersion).finally(() => this.building.delete(key));
      this.building.set(key, build);
    }
    return build;
  }

  private async build(projectId: string, projectVersion: number): Promise<Manifest | undefined> {
    const constructed = await this.persistence.read(async reader => {
      const project = await reader.getProject(pid(projectId));
      if (project?.version !== projectVersion) return undefined;
      // Another request may have persisted after the initial miss but before this build started.
      // Resolve again so pinned/current reads keep their respective compatibility rules.
      if (await reader.getModuleRecord(pid(projectId), SNAPSHOT_MODULE, `snapshot:${projectVersion}`)) return undefined;
      return constructCurrentManifest(reader, projectId, project);
    });
    return constructed && this.persistManifest(constructed);
  }

  private async persistManifest(manifest: Manifest): Promise<Manifest> {
    const projectId = pid(manifest.snapshot.projectId);
    const version = manifest.snapshot.projectVersion;
    const key = `snapshot:${version}`;
    return this.persistence.transaction(async tx => {
      let record: ModuleRecord | undefined;
      let savedParts: readonly ModuleRecord[] | undefined;
      const { head, parts } = splitManifest(manifest);
      try {
        record = await tx.saveModuleRecord({ projectId, moduleId: SNAPSHOT_MODULE, key, value: head, expectedVersion: null });
        savedParts = await saveParts(tx, projectId, parts);
      } catch (error) {
        if (!(error instanceof PersistenceError) || error.code !== 'conflict') throw error;
        record = await tx.getModuleRecord(projectId, SNAPSHOT_MODULE, key);
        if (!record) throw error;
      }
      const saved = await readManifest(tx, record.value, projectId, version, savedParts);
      if (manifestFingerprint(saved) !== manifestFingerprint(manifest)) {
        fail(409, 'snapshot_unavailable', 'Concurrent snapshot builders produced different immutable project snapshots');
      }
      // The immutable record and its proof are committed together, under the
      // existing project lock. Proofs are scoped to the exact record version.
      const proofKey = projectionProofKey(version);
      const proof = await tx.getModuleRecord(projectId, SNAPSHOT_MODULE, proofKey);
      if (!proof) {
        await tx.saveModuleRecord({
          projectId,
          moduleId: SNAPSHOT_MODULE,
          key: proofKey,
          value: { snapshotRecordVersion: record.version },
          expectedVersion: null,
        });
      } else if (proof.value.snapshotRecordVersion !== record.version) {
        fail(409, 'snapshot_unavailable', 'Stored snapshot compatibility proof does not match its immutable record');
      }
      return saved;
    });
  }

  /** Apply an explicit projection transition; ordinary reads never migrate snapshots. */
  async prepareSnapshotReuse(project: string): Promise<void> {
    const projectId = pid(project);
    for (let attempt = 0; attempt < 3; attempt++) {
      const legacy = await this.persistence.read(async reader => {
        const project = await reader.getProject(projectId);
        if (!project) fail(404, 'project_not_found', 'Project not found');
        const record = await reader.getModuleRecord(projectId, SNAPSHOT_MODULE, `snapshot:${project.version}`);
        if (!record) return null;
        const proof = await reader.getModuleRecord(projectId, SNAPSHOT_MODULE, projectionProofKey(project.version));
        if (proof?.value.snapshotRecordVersion === record.version) return null;
        const saved = await readManifest(reader, record.value, projectId, project.version);
        const fresh = await constructCurrentManifest(reader, projectId, project);
        return {
          version: project.version,
          recordVersion: record.version,
          fresh,
          equivalent: manifestFingerprint(saved) === manifestFingerprint(fresh),
        };
      });
      if (!legacy) return;
      if (legacy.equivalent) {
        await this.persistManifest(legacy.fresh);
        return;
      }
      try {
        await this.persistence.transaction(async tx => {
          await tx.assertProjectVersion(projectId, legacy.version);
          const record = await tx.getModuleRecord(projectId, SNAPSHOT_MODULE, `snapshot:${legacy.version}`);
          if (!record || record.version !== legacy.recordVersion) {
            fail(409, 'snapshot_unavailable', 'Legacy snapshot changed during the compatibility transition');
          }
          const proof = await tx.getModuleRecord(projectId, SNAPSHOT_MODULE, projectionProofKey(legacy.version));
          if (proof) fail(409, 'snapshot_unavailable', 'Incompatible snapshot has an unexpected compatibility proof');
          // Changed projected bytes allocate a new SnapshotId while preserving
          // manuscript, metadata, and every old pinned record.
          await tx.updateProject({ projectId, expectedVersion: legacy.version });
        });
        return;
      } catch (error) {
        if (!(error instanceof PersistenceError) || error.code !== 'conflict') throw error;
        // A concurrent content mutation or maintenance transition advanced the
        // version. Re-read the current project instead of bumping it again.
      }
    }
    fail(409, 'snapshot_unavailable', 'Project changed repeatedly during the projection compatibility transition');
  }
}
