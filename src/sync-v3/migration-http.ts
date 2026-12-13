import type {Op} from './http';
import {SyncV3ReaderHttp} from './reader-http';
import type {SourceManifest} from './migration-source-check';

// Per-run arguments, never a mutable current lease. A delayed call cannot inherit a newer attempt.
export type MigrationLease = Readonly<{libraryId:string; attempt?:number}>;
export class SyncV3MigrationHttp extends SyncV3ReaderHttp {
  migrationHeartbeat(progress: Record<string, number>, lease: MigrationLease) {
    return this.json<{status: string}>('POST', '/migration/heartbeat', {progress}, lease.libraryId, lease.attempt);
  }
  migrationFence(lease: MigrationLease) {
    return this.json<{commitOid: string | null; serverRevision: string; importMode: 'head'; fenceDeadlineMs: number;
      libraryId: string; sourceManifestVersion?:number}>('POST', '/migration/fence', {mode: 'head'}, lease.libraryId, lease.attempt);
  }
  migrationImport(ops: Op[], lease: MigrationLease) {
    return this.postOps('/migration/import', ops, lease.libraryId, lease.attempt);
  }
  migrationActivate(expected: {entities: Partial<Record<Op['entityType'], number>>; refs: number; legacyRefs: number},
    lease: MigrationLease, sourceManifest?: SourceManifest) {
    return this.json<{status: string; libraryId: string}>('POST', '/migration/activate',
      sourceManifest ? {expected, sourceManifest} : {expected}, lease.libraryId, lease.attempt);
  }
  migrationAbort(reason: string, lease: MigrationLease) {
    return this.json<{status: string}>('POST', '/migration/abort', {reason}, lease.libraryId, lease.attempt);
  }
  migrationBegin() {
    return this.json<{status: string; driverPlatform?: string; libraryId?: string; attempt?: number;
      state?:string; fenceDeadlineMs?:number}>('POST', '/migration/begin', {});
  }
}
