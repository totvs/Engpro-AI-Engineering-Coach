/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Sync client — opt-in HTTP push of a SyncSnapshot to the backend. */

import type { SyncSnapshot } from './sync-snapshot';

// ── Config ──────────────────────────────────────────────────────────────────

/** Settings read from aiEngineerCoach.sync.* configuration. */
export interface SyncConfig {
  /** aiEngineerCoach.sync.enabled — master switch; no data is sent when false. */
  enabled: boolean;
  /** aiEngineerCoach.sync.backendUrl — base URL of the backend (no trailing slash). */
  backendUrl: string;
  /** aiEngineerCoach.sync.ingestToken — Bearer token; never logged. */
  ingestToken: string;
  /** aiEngineerCoach.sync.userId — identifies the user on the backend. */
  userId: string;
  /** aiEngineerCoach.sync.area — optional hint; backend resolves the actual area. */
  area?: string;
}

/** Returns true when the config is complete enough to attempt a sync. */
export function isSyncConfigValid(config: SyncConfig): boolean {
  return (
    config.enabled === true &&
    typeof config.backendUrl === 'string' && config.backendUrl.trim().length > 0 &&
    typeof config.ingestToken === 'string' && config.ingestToken.trim().length > 0 &&
    typeof config.userId === 'string' && config.userId.trim().length > 0
  );
}

// ── Result ──────────────────────────────────────────────────────────────────

export type SyncResult =
  | { ok: true; status: number }
  | { ok: false; reason: string; status?: number };

// ── Client interface ────────────────────────────────────────────────────────

export interface SyncClient {
  /** Send a snapshot. Returns immediately (fire-and-forget caller responsibility). */
  send(snapshot: SyncSnapshot): Promise<SyncResult>;
}

// ── Internal helpers ─────────────────────────────────────────────────────────

/** Backoff delays for retry attempts (index = attempt number, 0-based). */
const RETRY_DELAYS_MS = [0, 1_000, 2_000] as const;

/** Per-attempt request timeout. */
const REQUEST_TIMEOUT_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Execute a single POST attempt with an AbortController timeout.
 * Throws on network error or timeout; resolves with the Response otherwise.
 * NOTE: token is used in the header but must never appear in thrown messages.
 */
async function postOnce(
  url: string,
  token: string,
  body: string,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    // Re-throw with a safe message — never include the token.
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw error instanceof Error ? error : new Error('Network error');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Attempt to POST the snapshot up to RETRY_DELAYS_MS.length times with
 * exponential backoff. Non-retryable status codes (4xx) fail immediately.
 */
async function sendWithRetry(
  ingestUrl: string,
  token: string,
  snapshot: SyncSnapshot,
): Promise<SyncResult> {
  const body = JSON.stringify(snapshot);
  let lastReason = 'Unknown error';

  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay > 0) await sleep(delay);

    let response: Response;
    try {
      response = await postOnce(ingestUrl, token, body, REQUEST_TIMEOUT_MS);
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
      // Retry on network/timeout errors.
      continue;
    }

    if (response.ok) {
      return { ok: true, status: response.status };
    }

    if (response.status === 401) {
      // Auth failures are permanent — do not retry.
      return { ok: false, reason: 'Unauthorized (401): verify ingestToken', status: 401 };
    }

    if (response.status >= 400 && response.status < 500) {
      // Other 4xx are permanent client errors — do not retry.
      const body400 = await response.text().catch(() => '');
      return {
        ok: false,
        reason: `HTTP ${response.status}: ${body400.slice(0, 200)}`,
        status: response.status,
      };
    }

    // 5xx — server-side transient error, retry.
    lastReason = `HTTP ${response.status}`;
  }

  return { ok: false, reason: lastReason };
}

// ── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a SyncClient bound to the provided config.
 *
 * - If `isSyncConfigValid(config)` returns false, `send()` is a no-op (silent).
 * - Retry is attempted up to 3 times with 0 / 1s / 2s backoff.
 * - The ingestToken is never included in log messages or thrown errors.
 */
export function createSyncClient(config: SyncConfig): SyncClient {
  return {
    async send(snapshot: SyncSnapshot): Promise<SyncResult> {
      if (!isSyncConfigValid(config)) {
        // No-op: disabled or config incomplete — silent return.
        return { ok: false, reason: 'disabled' };
      }

      const ingestUrl = `${config.backendUrl.replace(/\/+$/, '')}/ingest`;
      return sendWithRetry(ingestUrl, config.ingestToken, snapshot);
    },
  };
}
