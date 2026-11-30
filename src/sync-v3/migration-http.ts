import type {Op} from './http';
import {SyncV3ReaderHttp} from './reader-http';

export class SyncV3MigrationHttp extends SyncV3ReaderHttp {
  migrationHeartbeat(progress: Record<string, number>) {
    return this.json<{status: string}>('POST', '/migration/heartbeat', {progress});
  }
  migrationFence() {
    return this.json<{commitOid: string | null; serverRevision: string; importMode: 'head'; fenceDeadlineMs: number; libraryId: string}>(
      'POST', '/migration/fence', {mode: 'head'});
  }
  migrationImport(ops: Op[]) {
    return this.postOps('/migration/import', ops);
  }
  migrationActivate(expected: {entities: Partial<Record<Op['entityType'], number>>; refs: number; legacyRefs: number}) {
    return this.json<{status: string; libraryId: string}>('POST', '/migration/activate', {expected});
  }
  migrationAbort(reason: string) {
    return this.json<{status: string}>('POST', '/migration/abort', {reason});
  }
  migrationBegin() {
    return this.json<{status: string; driverPlatform?: string; libraryId?: string}>('POST', '/migration/begin', {});
  }
}
