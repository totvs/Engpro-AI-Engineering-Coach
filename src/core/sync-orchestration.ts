/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Sync orchestration helper — pure, no vscode dependency.
 * Wires buildSyncSnapshot + SyncClient together and logs the result.
 * Extracted here so it can be unit-tested independently of extension.ts.
 */

import { buildSyncSnapshot, type SyncSnapshotAnalyzer } from './sync-snapshot';
import { createSyncClient, isSyncConfigValid, type SyncConfig } from './sync-client';
import type { DateFilter } from './types/session-types';

/**
 * Build a snapshot from `analyzer` and send it via the configured client.
 * Silent no-op when sync is disabled or config is incomplete.
 * Logs a single success or error line via `log`; never logs the ingest token.
 */
export async function performSync(
  analyzer: SyncSnapshotAnalyzer,
  config: SyncConfig,
  log: (msg: string) => void,
  filter?: DateFilter,
): Promise<void> {
  if (!isSyncConfigValid(config)) {
    // No-op: disabled or config incomplete — no log, no network call.
    return;
  }

  const snapshot = buildSyncSnapshot(analyzer, {
    userId: config.userId,
    area: config.area,
    filter,
  });

  const client = createSyncClient(config);
  const result = await client.send(snapshot);

  if (result.ok) {
    log(`Sync: snapshot sent (HTTP ${result.status}, userId=${config.userId}, sessions=${snapshot.sessionsSample.length})`);
  } else if (result.reason !== 'disabled') {
    log(`Sync: failed — ${result.reason}`);
  }
}
