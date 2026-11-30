import type {Context} from './crypto';
import {businessIntents, compactTombstone, type V2MetadataRow} from './business-model';

export type {V2MetadataRow} from './business-model';

export async function* v2MetadataIntents(ctx: Context, firstKeyVersion: number, device: string, rows: AsyncIterable<V2MetadataRow>) {
  for await (const intent of businessIntents(ctx, firstKeyVersion, device, rows, true)) yield compactTombstone(intent);
}
