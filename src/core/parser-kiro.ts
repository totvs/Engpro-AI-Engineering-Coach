/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Kiro session parser
 *
 * Data layout:
 *   ~/.kiro/sessions/<workspace-hash>/sess_<uuid>/
 *     session.json      - session metadata (id, title, modelId, workspacePaths, createdAt, ...)
 *     messages.jsonl    - conversation history (one JSON envelope per line)
 *
 * Each envelope: { id, timestamp, payload }
 * Payload types:
 *   user            - user input:           { type, content }
 *   turn_start      - turn boundary start:  { type, executionId }
 *   turn_end        - turn boundary end:    { type, stopReason, executionId }
 *   assistant       - AI response chunk:    { type, content, operationType, executionId }
 *   tool_call       - tool invocation:      { type, toolCallId, toolName, args, status, kind, executionId }
 *   tool_result     - tool outcome:         { type, toolCallId, content, success, executionId }
 *   usage_summary   - turn usage/timing:    { type, promptTurnSummaries, elapsedTime, executionId }
 *   session_metadata - contextUsage, etc.:  { type, key, value, executionId }
 *
 * Turn reconstruction: a user message immediately precedes its turn_start.
 * All events sharing the same executionId belong to that turn.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Session, SessionRequest } from './types';
import {
  assertTrustedPath,
  readFileSafe,
  createRequest,
  createSession,
  detectDevcontainerFromRequests,
} from './parser-shared';
import { warnCore } from './log';

// ---- Kiro session.json schema ----

interface KiroSessionJson {
  schemaVersion?: string;
  dataModelVersion?: number;
  id?: string;
  title?: string;
  agentMode?: string;
  workspacePaths?: string[];
  createdAt?: string;
  lastModifiedAt?: string;
  modelId?: string;
  autopilot?: boolean;
  semanticReviewEnabled?: boolean;
  ftaEnabled?: boolean;
  description?: string;
  status?: string;
}

// ---- Kiro messages.jsonl envelope & payload types ----

interface KiroEnvelope {
  id?: string;
  timestamp?: string;
  payload: KiroPayload;
}

type KiroPayload =
  | KiroUserPayload
  | KiroAssistantPayload
  | KiroTurnStartPayload
  | KiroTurnEndPayload
  | KiroToolCallPayload
  | KiroUsageSummaryPayload
  | KiroGenericPayload;

interface KiroUserPayload {
  type: 'user';
  content?: string;
}

interface KiroAssistantPayload {
  type: 'assistant';
  content?: string;
  operationType?: string;
  executionId?: string;
}

interface KiroTurnStartPayload {
  type: 'turn_start';
  executionId: string;
}

interface KiroTurnEndPayload {
  type: 'turn_end';
  stopReason: string;
  executionId: string;
}

interface KiroToolCallPayload {
  type: 'tool_call';
  toolCallId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  status?: string;
  kind?: string;
  executionId?: string;
}

interface KiroUsageSummaryPayload {
  type: 'usage_summary';
  promptTurnSummaries?: Array<{ unit?: string; usage?: number }>;
  elapsedTime?: number;
  executionId?: string;
}

interface KiroGenericPayload {
  type: string;
  [key: string]: unknown;
}

// ---- Tool classification ----

/** Tools whose args.path (or args.paths[]) represent files being written/edited. */
const KIRO_WRITE_TOOLS = new Set(['fs_write', 'str_replace', 'create_file']);

/** Tools whose args.path represents a file being read. */
const KIRO_READ_FILE_TOOLS = new Set(['read_file', 'readFile']);

/** Tools whose args.paths (array) represent files being read. */
const KIRO_READ_FILES_TOOLS = new Set(['read_files']);

/** Tools whose args.path is a directory or path being listed/referenced. */
const KIRO_LIST_TOOLS = new Set(['list_directory']);

function applyKiroToolCall(
  toolName: string,
  args: Record<string, unknown>,
  editedFiles: string[],
  referencedFiles: string[],
): void {
  if (KIRO_WRITE_TOOLS.has(toolName)) {
    const p = typeof args.path === 'string' ? args.path : null;
    if (p) editedFiles.push(p);
    return;
  }
  if (KIRO_READ_FILE_TOOLS.has(toolName)) {
    const p = typeof args.path === 'string' ? args.path : null;
    if (p) referencedFiles.push(p);
    return;
  }
  if (KIRO_READ_FILES_TOOLS.has(toolName)) {
    const paths = Array.isArray(args.paths) ? args.paths : [];
    for (const p of paths) {
      if (typeof p === 'string') referencedFiles.push(p);
    }
    return;
  }
  if (KIRO_LIST_TOOLS.has(toolName)) {
    const p = typeof args.path === 'string' ? args.path : null;
    if (p) referencedFiles.push(p);
  }
}

// ---- JSONL parsing ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseKiroEnvelope(rawLine: string): KiroEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (!isRecord(parsed)) return null;
    if (!isRecord(parsed.payload) || typeof parsed.payload.type !== 'string') return null;
    return {
      id: typeof parsed.id === 'string' ? parsed.id : undefined,
      timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : undefined,
      payload: parsed.payload as KiroPayload,
    };
  } catch {
    return null;
  }
}

function parseKiroEnvelopes(raw: string): KiroEnvelope[] {
  const envelopes: KiroEnvelope[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const env = parseKiroEnvelope(line);
    if (env) envelopes.push(env);
  }
  return envelopes;
}

// ---- Turn reconstruction ----

interface KiroTurnAccumulator {
  userContent: string;
  userTimestamp: number | null;
  userMessageId: string | null;
  assistantTexts: string[];
  toolsUsed: string[];
  editedFiles: string[];
  referencedFiles: string[];
  elapsedTime: number | null;
  creditsUsed: number | null;
  isCanceled: boolean;
}

function emptyTurn(): KiroTurnAccumulator {
  return {
    userContent: '',
    userTimestamp: null,
    userMessageId: null,
    assistantTexts: [],
    toolsUsed: [],
    editedFiles: [],
    referencedFiles: [],
    elapsedTime: null,
    creditsUsed: null,
    isCanceled: false,
  };
}

function buildRequestFromTurn(
  turn: KiroTurnAccumulator,
  modelId: string,
  agentMode: string,
  sessionId: string,
  requestIndex: number,
): SessionRequest {
  return createRequest({
    requestId: turn.userMessageId || `kiro-${sessionId}-${requestIndex}`,
    timestamp: turn.userTimestamp,
    messageText: turn.userContent,
    responseText: turn.assistantTexts.join('\n'),
    agentName: 'Kiro',
    agentMode: agentMode || 'agent',
    modelId,
    toolsUsed: turn.toolsUsed,
    editedFiles: [...new Set(turn.editedFiles)],
    referencedFiles: [...new Set(turn.referencedFiles)],
    isCanceled: turn.isCanceled,
    totalElapsed: turn.elapsedTime,
    creditsUsed: turn.creditsUsed ?? undefined,
    // Kiro reports usage in credits, not tokens.
    promptTokens: null,
    completionTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  });
}

function reconstructKiroRequests(
  envelopes: KiroEnvelope[],
  modelId: string,
  agentMode: string,
  sessionId: string,
): SessionRequest[] {
  const requests: SessionRequest[] = [];
  let requestIndex = 0;

  // Pending user message waiting to be consumed when its turn_start arrives.
  let pendingUser: { content: string; timestamp: number | null; id: string | null } | null = null;

  // Active turn accumulator, populated from turn_start to turn_end.
  let currentTurn: KiroTurnAccumulator | null = null;

  for (const envelope of envelopes) {
    const ts = envelope.timestamp ? new Date(envelope.timestamp).getTime() : null;
    const payload = envelope.payload;

    switch (payload.type) {
      case 'user': {
        const p = payload as KiroUserPayload;
        // A new user message: keep the latest one as pending.
        pendingUser = {
          content: typeof p.content === 'string' ? p.content : '',
          timestamp: ts,
          id: envelope.id ?? null,
        };
        break;
      }

      case 'turn_start': {
        const p = payload as KiroTurnStartPayload;
        // Start a new turn accumulator, consuming the pending user message.
        currentTurn = emptyTurn();
        if (pendingUser) {
          currentTurn.userContent = pendingUser.content;
          currentTurn.userTimestamp = pendingUser.timestamp;
          currentTurn.userMessageId = pendingUser.id;
          pendingUser = null;
        }
        // executionId is available if needed for debugging: p.executionId
        void p;
        break;
      }

      case 'assistant': {
        const p = payload as KiroAssistantPayload;
        if (currentTurn && typeof p.content === 'string' && p.content) {
          currentTurn.assistantTexts.push(p.content);
        }
        break;
      }

      case 'tool_call': {
        const p = payload as KiroToolCallPayload;
        if (currentTurn) {
          currentTurn.toolsUsed.push(p.toolName);
          if (p.args) {
            applyKiroToolCall(p.toolName, p.args, currentTurn.editedFiles, currentTurn.referencedFiles);
          }
        }
        break;
      }

      case 'usage_summary': {
        const p = payload as KiroUsageSummaryPayload;
        if (currentTurn) {
          if (typeof p.elapsedTime === 'number') {
            currentTurn.elapsedTime = p.elapsedTime;
          }
          if (Array.isArray(p.promptTurnSummaries)) {
            for (const entry of p.promptTurnSummaries) {
              if (entry.unit === 'credit' && typeof entry.usage === 'number') {
                currentTurn.creditsUsed = (currentTurn.creditsUsed ?? 0) + entry.usage;
              }
            }
          }
        }
        break;
      }

      case 'turn_end': {
        const p = payload as KiroTurnEndPayload;
        if (currentTurn) {
          if (p.stopReason === 'cancelled') currentTurn.isCanceled = true;

          // Only emit a request if the turn had a user message.
          if (currentTurn.userContent || currentTurn.userMessageId) {
            const request = buildRequestFromTurn(
              currentTurn, modelId, agentMode, sessionId, requestIndex,
            );
            requests.push(request);
            requestIndex++;
          }
          currentTurn = null;
        }
        break;
      }

      default:
        // Ignore: tool_result, session_metadata, session_event, pending_interaction,
        //         interaction_resolved, update_session_information, etc.
        break;
    }
  }

  return requests;
}

// ---- Session-level parsing ----

function parseKiroSessionDir(
  sessionDir: string,
  workspaceHashId: string,
): Session | null {
  assertTrustedPath(sessionDir);

  // 1. Read and parse session.json
  const sessionJsonPath = path.join(sessionDir, 'session.json');
  const sessionJsonRaw = readFileSafe(sessionJsonPath);
  if (sessionJsonRaw === null) return null;

  let sessionMeta: KiroSessionJson;
  try {
    const parsed: unknown = JSON.parse(sessionJsonRaw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    sessionMeta = parsed as KiroSessionJson;
  } catch {
    return null;
  }

  const sessionId = typeof sessionMeta.id === 'string' ? sessionMeta.id : path.basename(sessionDir);
  const workspacePaths = Array.isArray(sessionMeta.workspacePaths) ? sessionMeta.workspacePaths : [];
  const workspacePath = typeof workspacePaths[0] === 'string' ? workspacePaths[0] : '';
  const workspaceName = workspacePath ? path.basename(workspacePath) : workspaceHashId;
  const workspaceId = `kiro-${workspaceHashId}`;
  const modelId = typeof sessionMeta.modelId === 'string' ? sessionMeta.modelId : '';
  const agentMode = typeof sessionMeta.agentMode === 'string' ? sessionMeta.agentMode : '';

  // 2. Read and parse messages.jsonl
  const messagesPath = path.join(sessionDir, 'messages.jsonl');
  if (!fs.existsSync(messagesPath)) return null;

  const messagesRaw = readFileSafe(messagesPath);
  if (messagesRaw === null) return null;

  const envelopes = parseKiroEnvelopes(messagesRaw);
  if (envelopes.length === 0) return null;

  // 3. Reconstruct conversation turns into requests
  const requests = reconstructKiroRequests(envelopes, modelId, agentMode, sessionId);
  if (requests.length === 0) return null;

  return createSession({
    sessionId,
    workspaceId,
    workspaceName,
    workspaceRootPath: workspacePath || undefined,
    harness: 'Kiro',
    location: 'panel',
    requests,
    hasDevcontainer: detectDevcontainerFromRequests(requests, workspacePath),
  });
}

// ---- Directory scanning ----

/**
 * Finds workspace hash directories inside a Kiro sessions root.
 * The sessions root is typically `~/.kiro/sessions/`.
 * Each subdirectory (e.g. `b1a0285c5e0295c4`) contains `sess_<uuid>/` session dirs.
 */
function listKiroWorkspaceDirs(sessionsRoot: string): string[] {
  try {
    return fs.readdirSync(sessionsRoot, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => path.join(sessionsRoot, e.name));
  } catch {
    return [];
  }
}

/**
 * Returns `~/.kiro/sessions` if the directory exists; otherwise an empty array.
 * The array contains exactly one entry when present, following the same
 * convention as `findClaudeDirs()` and `findCodexDirs()`.
 */
export function findKiroDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return [];
  const sessionsRoot = path.join(home, '.kiro', 'sessions');
  return fs.existsSync(sessionsRoot) ? [sessionsRoot] : [];
}

/**
 * Parses all Kiro sessions found under `sessionsRoot` (e.g. `~/.kiro/sessions`).
 * Traverses `<sessionsRoot>/<workspace-hash>/sess_<uuid>/` session directories.
 */
export function parseKiroSessions(sessionsRoot: string): Session[] {
  const sessions: Session[] = [];

  for (const workspaceDir of listKiroWorkspaceDirs(sessionsRoot)) {
    const workspaceHashId = path.basename(workspaceDir);
    let sessionEntries: fs.Dirent[];
    try {
      sessionEntries = fs.readdirSync(workspaceDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of sessionEntries) {
      if (!entry.isDirectory() || !entry.name.startsWith('sess_')) continue;
      const sessionDir = path.join(workspaceDir, entry.name);
      try {
        const session = parseKiroSessionDir(sessionDir, workspaceHashId);
        if (session) sessions.push(session);
      } catch (err) {
        warnCore('parser-kiro', `Failed to parse session dir: ${sessionDir}`, err);
      }
    }
  }

  return sessions;
}

/**
 * Async version of `parseKiroSessions` that yields to the event loop periodically
 * and reports per-session progress via the optional callback.
 */
export async function parseKiroSessionsAsync(
  sessionsRoot: string,
  onSession?: (idx: number, total: number, name: string) => void,
): Promise<Session[]> {
  const sessions: Session[] = [];

  const workspaceDirs = listKiroWorkspaceDirs(sessionsRoot);

  // Collect all (workspaceDir, hashId, sessionDirName) tuples up front.
  const tasks: { workspaceDir: string; hashId: string; sessionName: string }[] = [];
  for (const workspaceDir of workspaceDirs) {
    const hashId = path.basename(workspaceDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(workspaceDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('sess_')) {
        tasks.push({ workspaceDir, hashId, sessionName: entry.name });
      }
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    const { workspaceDir, hashId, sessionName } = tasks[i];
    if (onSession) onSession(i + 1, tasks.length, sessionName);

    const sessionDir = path.join(workspaceDir, sessionName);
    try {
      const session = parseKiroSessionDir(sessionDir, hashId);
      if (session) sessions.push(session);
    } catch (err) {
      warnCore('parser-kiro', `Failed to parse session dir: ${sessionDir}`, err);
    }

    // Yield to the event loop every 10 sessions to keep the UI responsive.
    if (i % 10 === 0) await new Promise<void>(r => setTimeout(r, 0));
  }

  return sessions;
}
