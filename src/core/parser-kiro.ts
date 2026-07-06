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
import { createHash } from 'crypto';
import { Session, SessionRequest } from './types';
import {
  assertTrustedPath,
  readFileSafe,
  createRequest,
  createSession,
  detectDevcontainerFromRequests,
  extractSkillNameFromPath,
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
  contextItems?: Array<{ name?: string; content?: string }>;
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
  _meta?: {
    kiro?: {
      disclosedContext?: {
        type?: string;
        displayName?: string;
        uri?: string;
      };
    };
  };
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
  skillsUsed: string[];
  customInstructions: string[];
  variableKinds: Record<string, number>;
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
    skillsUsed: [],
    customInstructions: [],
    variableKinds: {},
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
  steeringFiles: string[] = [],
): SessionRequest {
  const skillsUsed = [...new Set([...turn.skillsUsed, ...extractKiroSkillsFromRefs(turn.referencedFiles)])];
  const customInstructions = [...new Set([...turn.customInstructions, ...steeringFiles])];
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
    skillsUsed,
    customInstructions,
    variableKinds: turn.variableKinds,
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

/** Extract skill names from referencedFiles that match SKILL.md pattern. */
function extractKiroSkillsFromRefs(referencedFiles: string[]): string[] {
  const skills = new Set<string>();
  for (const ref of referencedFiles) {
    const name = extractSkillNameFromPath(ref);
    if (name) skills.add(name);
  }
  return [...skills];
}

/** Detect steering files in workspace .kiro/steering directory. */
function detectKiroSteeringFiles(workspacePath: string | null): string[] {
  if (!workspacePath || typeof workspacePath !== 'string') return [];
  try {
    const steeringDir = path.join(workspacePath, '.kiro', 'steering');
    if (!fs.existsSync(steeringDir)) return [];
    const entries = fs.readdirSync(steeringDir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(entry.name);
      }
    }
    return files;
  } catch {
    return [];
  }
}

/** Parse #[[file:PATH]] and #[[folder:PATH]] markers from user content. */
function parseContextItemsFromContent(content: string, contextItems?: Array<{ name?: string }>): { referencedFiles: string[]; variableKinds: Record<string, number> } {
  const referencedFiles: string[] = [];
  const variableKinds: Record<string, number> = {};

  // Parse inline markers: #[[file:PATH]] or #[[folder:PATH]]
  const markerRe = /#\[\[(file|folder):([^\]]+)\]\]/g;
  let match;
  while ((match = markerRe.exec(content)) !== null) {
    const kind = match[1]; // 'file' or 'folder'
    const path_val = match[2];
    if (path_val) {
      referencedFiles.push(path_val);
      variableKinds[kind] = (variableKinds[kind] || 0) + 1;
    }
  }

  // Parse contextItems array (name format: #[[file:/path]] or #[[folder:/path]])
  if (Array.isArray(contextItems)) {
    for (const item of contextItems) {
      if (item.name && typeof item.name === 'string') {
        const m = item.name.match(/^#\[\[(file|folder):(.+)\]\]$/);
        if (m) {
          const kind = m[1];
          const path_val = m[2];
          if (path_val && !referencedFiles.includes(path_val)) {
            referencedFiles.push(path_val);
            variableKinds[kind] = (variableKinds[kind] || 0) + 1;
          }
        }
      }
    }
  }

  return { referencedFiles, variableKinds };
}

function reconstructKiroRequests(
  envelopes: KiroEnvelope[],
  modelId: string,
  agentMode: string,
  sessionId: string,
  steeringFiles: string[] = [],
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
        // Parse contextItems and content for file references
        const { referencedFiles: parsedRefs, variableKinds: parsedVars } = parseContextItemsFromContent(p.content ?? '', p.contextItems);
        pendingUser = {
          content: typeof p.content === 'string' ? p.content : '',
          timestamp: ts,
          id: envelope.id ?? null,
        };
        // Store parsed items for consumption by turn_start
        (pendingUser as any)._parsedRefs = parsedRefs;
        (pendingUser as any)._parsedVars = parsedVars;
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
          // Transfer parsed references and variable kinds
          if ((pendingUser as any)._parsedRefs) {
            currentTurn.referencedFiles.push(...(pendingUser as any)._parsedRefs);
          }
          if ((pendingUser as any)._parsedVars) {
            const vars = (pendingUser as any)._parsedVars;
            for (const [kind, count] of Object.entries(vars)) {
              currentTurn.variableKinds[kind] = (currentTurn.variableKinds[kind] || 0) + (count as number);
            }
          }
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
          // Handle disclose_context tool for skills and steering
          if (p.toolName === 'disclose_context' && p._meta?.kiro?.disclosedContext) {
            const dc = p._meta.kiro.disclosedContext;
            if (dc.type === 'skill' && dc.displayName) {
              currentTurn.skillsUsed.push(dc.displayName);
              if (dc.uri && !currentTurn.referencedFiles.includes(dc.uri)) {
                currentTurn.referencedFiles.push(dc.uri);
              }
            } else if (dc.type === 'steering' && dc.displayName) {
              currentTurn.customInstructions.push(dc.displayName);
              if (dc.uri && !currentTurn.referencedFiles.includes(dc.uri)) {
                currentTurn.referencedFiles.push(dc.uri);
              }
            }
          }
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
              currentTurn, modelId, agentMode, sessionId, requestIndex, steeringFiles,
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
  const steeringFiles = detectKiroSteeringFiles(workspacePath);
  if (envelopes.length === 0) return null;

  // 3. Reconstruct conversation turns into requests
  const requests = reconstructKiroRequests(envelopes, modelId, agentMode, sessionId, steeringFiles);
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

// ====================================================================
// Kiro CLI session parser
//
// Data layout:
//   ~/.kiro/sessions/cli/<uuid>.json    - session metadata + per-turn billing
//   ~/.kiro/sessions/cli/<uuid>.jsonl   - messages
//
// Each .json: { session_id, cwd, created_at, updated_at, title,
//               session_state.conversation_metadata.user_turn_metadatas[] }
//   user_turn_metadatas[i]:
//     message_ids[0]      - user Prompt message_id (join key with JSONL)
//     metering_usage[]    - per-cycle credit entries { value, unit: "credit" }
//     turn_duration       - { secs, nanos } wall-clock duration
//
// Each .jsonl line: { version: "v1", kind: "Prompt"|"AssistantMessage"|"ToolResults", data }
//   Prompt:           { message_id, content: [{kind:"text", data:string}], meta: {timestamp} }
//   AssistantMessage: { message_id, content: [{kind:"text"|"toolUse", data:{toolUseId,name,input}}] }
//   ToolResults:      { message_id, content: [{kind:"toolResult", data:{toolUseId,content,status}}] }
//
// Turn reconstruction: each Prompt starts a new turn; the turn ends at the next Prompt (or EOF).
// Billing: credits and elapsed time are joined from the .json by matching message_ids[0] to
// the Prompt's message_id, mirroring how the IDE parser reads usage_summary envelopes.
// Tool names: write (create/strReplace via input.path), read (input.operations[].path),
//             shell, glob (tracked for toolsUsed; no file path extracted for glob/shell).
// ====================================================================

// ---- Kiro CLI session.json schema ----

interface KiroCliSessionJson {
  session_id?: string;
  cwd?: string;
  created_at?: string;
  updated_at?: string;
  title?: string;
  session_created_reason?: string;
  /** Full agent session state — contains per-turn billing under
   *  session_state.conversation_metadata.user_turn_metadatas[]. */
  session_state?: unknown;
}

// ---- Kiro CLI per-turn billing (extracted from session.json) ----

interface KiroCliTurnBilling {
  /** Total credits consumed by the turn (sum of metering_usage[].value). */
  creditsUsed: number | null;
  /** Wall-clock duration of the agent loop in milliseconds. */
  totalElapsed: number | null;
}

/**
 * Extracts per-turn billing from
 * `session_state.conversation_metadata.user_turn_metadatas[]`.
 *
 * Returns a Map keyed by the user Prompt's message_id (= message_ids[0] of
 * each turn metadata entry) so that reconstructKiroCliRequests can attach
 * credits and elapsed time to each SessionRequest — mirroring what the IDE
 * parser does via usage_summary envelopes in messages.jsonl.
 */
function extractKiroCliTurnBilling(meta: KiroCliSessionJson): Map<string, KiroCliTurnBilling> {
  const map = new Map<string, KiroCliTurnBilling>();
  try {
    const state = meta.session_state;
    if (typeof state !== 'object' || state === null) return map;
    const convMeta = (state as Record<string, unknown>).conversation_metadata;
    if (typeof convMeta !== 'object' || convMeta === null) return map;
    const turns = (convMeta as Record<string, unknown>).user_turn_metadatas;
    if (!Array.isArray(turns)) return map;

    for (const turn of turns) {
      if (typeof turn !== 'object' || turn === null) continue;
      const t = turn as Record<string, unknown>;

      // The first non-null entry in message_ids is the user Prompt's message_id.
      const messageIds = Array.isArray(t.message_ids) ? t.message_ids : [];
      const promptId = messageIds.find((id): id is string => typeof id === 'string');
      if (!promptId) continue;

      // Sum credits across all per-cycle metering_usage entries.
      let creditsUsed: number | null = null;
      const metering = Array.isArray(t.metering_usage) ? t.metering_usage : [];
      for (const entry of metering) {
        if (typeof entry === 'object' && entry !== null) {
          const e = entry as Record<string, unknown>;
          if (e.unit === 'credit' && typeof e.value === 'number') {
            creditsUsed = (creditsUsed ?? 0) + e.value;
          }
        }
      }

      // Elapsed time in milliseconds from turn_duration.{secs, nanos}.
      let totalElapsed: number | null = null;
      const dur = t.turn_duration;
      if (typeof dur === 'object' && dur !== null) {
        const d = dur as Record<string, unknown>;
        if (typeof d.secs === 'number') {
          totalElapsed = d.secs * 1000 + Math.round((typeof d.nanos === 'number' ? d.nanos : 0) / 1e6);
        }
      }

      map.set(promptId, { creditsUsed, totalElapsed });
    }
  } catch {
    // Defensive: malformed session_state is silently ignored.
  }
  return map;
}

/**
 * Extracts the model identifier from
 * `session_state.rts_model_state.model_info.model_id`.
 * This is a session-level field — all turns within a CLI session use the
 * same model, mirroring the IDE format where modelId comes from session.json.
 */
function extractKiroCliModelId(meta: KiroCliSessionJson): string {
  try {
    const state = meta.session_state;
    if (typeof state !== 'object' || state === null) return '';
    const rts = (state as Record<string, unknown>).rts_model_state;
    if (typeof rts !== 'object' || rts === null) return '';
    const info = (rts as Record<string, unknown>).model_info;
    if (typeof info !== 'object' || info === null) return '';
    const id = (info as Record<string, unknown>).model_id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

// ---- Kiro CLI JSONL message types ----

interface KiroCliEnvelope {
  version?: string;
  kind: string;
  data: Record<string, unknown>;
}

interface KiroCliContentItem {
  kind: string;
  data: unknown;
}

interface KiroCliToolUseData {
  toolUseId?: string;
  name?: string;
  input?: Record<string, unknown>;
}

// ---- CLI tool classification ----

/** Kiro CLI tools that write/create files (input.path = file path). */
const KIRO_CLI_WRITE_TOOLS = new Set(['write']);

/** Kiro CLI tools that read files (input.operations[].path). */
const KIRO_CLI_READ_TOOLS = new Set(['read']);

function applyKiroCliToolUse(
  toolName: string,
  input: Record<string, unknown>,
  editedFiles: string[],
  referencedFiles: string[],
): void {
  if (KIRO_CLI_WRITE_TOOLS.has(toolName)) {
    const p = typeof input.path === 'string' ? input.path : null;
    if (p) editedFiles.push(p);
    return;
  }
  if (KIRO_CLI_READ_TOOLS.has(toolName)) {
    const ops = Array.isArray(input.operations) ? input.operations : [];
    for (const op of ops) {
      if (typeof op === 'object' && op !== null) {
        const p = (op as Record<string, unknown>).path;
        if (typeof p === 'string') referencedFiles.push(p);
      }
    }
  }
}

// ---- CLI turn accumulator ----

interface KiroCliTurnAccumulator {
  userContent: string;
  userTimestamp: number | null;
  userMessageId: string | null;
  assistantTexts: string[];
  toolsUsed: string[];
  editedFiles: string[];
  referencedFiles: string[];
  skillsUsed: string[];
  customInstructions: string[];
  variableKinds: Record<string, number>;
}

function emptyCliTurn(): KiroCliTurnAccumulator {
  return {
    userContent: '',
    userTimestamp: null,
    userMessageId: null,
    assistantTexts: [],
    toolsUsed: [],
    editedFiles: [],
    referencedFiles: [],
    skillsUsed: [],
    customInstructions: [],
    variableKinds: {},
  };
}

function reconstructKiroCliRequests(
  envelopes: KiroCliEnvelope[],
  sessionId: string,
  billing: Map<string, KiroCliTurnBilling>,
  modelId: string,
  steeringFiles: string[] = [],
): SessionRequest[] {
  const requests: SessionRequest[] = [];
  let requestIndex = 0;
  let currentTurn: KiroCliTurnAccumulator | null = null;

  function flushTurn(): void {
    if (!currentTurn) return;
    if (!currentTurn.userContent && !currentTurn.userMessageId) {
      currentTurn = null;
      return;
    }
    const turnBilling = currentTurn.userMessageId ? billing.get(currentTurn.userMessageId) : undefined;
    const skillsUsed = [...new Set([...currentTurn.skillsUsed, ...extractKiroSkillsFromRefs(currentTurn.referencedFiles)])];
    const customInstructions = [...new Set([...currentTurn.customInstructions, ...steeringFiles])];
    requests.push(createRequest({
      requestId: currentTurn.userMessageId || `kiro-cli-${sessionId}-${requestIndex}`,
      timestamp: currentTurn.userTimestamp,
      messageText: currentTurn.userContent,
      responseText: currentTurn.assistantTexts.join('\n'),
      agentName: 'Kiro CLI',
      agentMode: 'agent',
      modelId,
      toolsUsed: currentTurn.toolsUsed,
      editedFiles: [...new Set(currentTurn.editedFiles)],
      referencedFiles: [...new Set(currentTurn.referencedFiles)],
      skillsUsed,
      customInstructions,
      variableKinds: currentTurn.variableKinds,
      isCanceled: false,
      totalElapsed: turnBilling?.totalElapsed ?? null,
      // Mirror Kiro IDE: pass creditsUsed only when a positive value was recorded.
      creditsUsed: turnBilling?.creditsUsed ?? undefined,
      // Kiro CLI reports credits; per-token fields are not available.
      promptTokens: null,
      completionTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    }));
    requestIndex++;
    currentTurn = null;
  }

  for (const envelope of envelopes) {
    switch (envelope.kind) {
      case 'Prompt': {
        flushTurn();
        currentTurn = emptyCliTurn();
        const data = envelope.data;
        currentTurn.userMessageId = typeof data.message_id === 'string' ? data.message_id : null;
        if (Array.isArray(data.content)) {
          const texts: string[] = [];
          for (const item of data.content as KiroCliContentItem[]) {
            if (item.kind === 'text' && typeof item.data === 'string') texts.push(item.data);
          }
          currentTurn.userContent = texts.join('\n');
        }
        // Kiro CLI stores timestamp in seconds (unix epoch).
        const meta = data.meta;
        if (typeof meta === 'object' && meta !== null) {
          const ts = (meta as Record<string, unknown>).timestamp;
          if (typeof ts === 'number') currentTurn.userTimestamp = ts * 1000;
        }
        break;
      }

      case 'AssistantMessage': {
        if (!currentTurn) break;
        const data = envelope.data;
        if (!Array.isArray(data.content)) break;
        for (const item of data.content as KiroCliContentItem[]) {
          if (item.kind === 'text' && typeof item.data === 'string') {
            currentTurn.assistantTexts.push(item.data);
          } else if (item.kind === 'toolUse') {
            const td = item.data as KiroCliToolUseData;
            const toolName = typeof td.name === 'string' ? td.name : '';
            if (toolName) {
              currentTurn.toolsUsed.push(toolName);
              if (td.input) applyKiroCliToolUse(toolName, td.input, currentTurn.editedFiles, currentTurn.referencedFiles);
            }
          }
        }
        break;
      }

      case 'ToolResults':
        // Tool names are already captured from AssistantMessage toolUse entries.
        break;

      default:
        break;
    }
  }

  flushTurn();
  return requests;
}

function parseKiroCliEnvelopes(raw: string): KiroCliEnvelope[] {
  const envelopes: KiroCliEnvelope[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.kind !== 'string') continue;
      if (typeof obj.data !== 'object' || obj.data === null) continue;
      envelopes.push({
        version: typeof obj.version === 'string' ? obj.version : undefined,
        kind: obj.kind,
        data: obj.data as Record<string, unknown>,
      });
    } catch {
      // skip malformed lines
    }
  }
  return envelopes;
}

function kiroCliWorkspaceId(cwd: string): string {
  return createHash('sha256').update(cwd, 'utf8').digest('hex').slice(0, 16);
}

function parseKiroCliSessionFile(sessionId: string, cliRoot: string): Session | null {
  const jsonPath = path.join(cliRoot, `${sessionId}.json`);
  const jsonlPath = path.join(cliRoot, `${sessionId}.jsonl`);

  assertTrustedPath(jsonPath);
  assertTrustedPath(jsonlPath);

  const jsonRaw = readFileSafe(jsonPath);
  if (jsonRaw === null) return null;
  let meta: KiroCliSessionJson;
  try {
    const parsed: unknown = JSON.parse(jsonRaw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    meta = parsed as KiroCliSessionJson;
  } catch {
    return null;
  }

  if (!fs.existsSync(jsonlPath)) return null;
  const jsonlRaw = readFileSafe(jsonlPath);
  if (jsonlRaw === null) return null;

  const envelopes = parseKiroCliEnvelopes(jsonlRaw);
  if (envelopes.length === 0) return null;

  const actualSessionId = typeof meta.session_id === 'string' ? meta.session_id : sessionId;
  const cwd = typeof meta.cwd === 'string' ? meta.cwd : '';
  const workspaceName = cwd ? path.basename(cwd) : actualSessionId.slice(0, 8);
  const workspaceId = cwd ? `kiro-cli-${kiroCliWorkspaceId(cwd)}` : `kiro-cli-${actualSessionId}`;

  const billing = extractKiroCliTurnBilling(meta);
  const modelId = extractKiroCliModelId(meta);
  const steeringFiles = detectKiroSteeringFiles(cwd);
  const requests = reconstructKiroCliRequests(envelopes, actualSessionId, billing, modelId, steeringFiles);
  if (requests.length === 0) return null;

  return createSession({
    sessionId: actualSessionId,
    workspaceId,
    workspaceName,
    workspaceRootPath: cwd || undefined,
    harness: 'Kiro CLI',
    location: 'terminal',
    requests,
    hasDevcontainer: detectDevcontainerFromRequests(requests, cwd),
  });
}

/**
 * Returns `~/.kiro/sessions/cli` if the directory exists; otherwise an empty array.
 * Follows the same convention as `findKiroDirs()` and `findClaudeDirs()`.
 */
export function findKiroCliDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return [];
  const cliRoot = path.join(home, '.kiro', 'sessions', 'cli');
  return fs.existsSync(cliRoot) ? [cliRoot] : [];
}

/**
 * Parses all Kiro CLI sessions found under `cliRoot` (e.g. `~/.kiro/sessions/cli`).
 * Each session is a pair of `<uuid>.json` + `<uuid>.jsonl` files in the flat directory.
 */
export function parseKiroCliSessions(cliRoot: string): Session[] {
  assertTrustedPath(cliRoot);
  const sessions: Session[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cliRoot, { withFileTypes: true });
  } catch {
    return sessions;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const sessionId = entry.name.slice(0, -5);
    if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) continue;
    try {
      const session = parseKiroCliSessionFile(sessionId, cliRoot);
      if (session) sessions.push(session);
    } catch (err) {
      warnCore('parser-kiro-cli', `Failed to parse CLI session: ${sessionId}`, err);
    }
  }

  return sessions;
}

/**
 * Async version of `parseKiroCliSessions` that yields to the event loop periodically
 * and reports per-session progress via the optional callback.
 */
export async function parseKiroCliSessionsAsync(
  cliRoot: string,
  onSession?: (idx: number, total: number, name: string) => void,
): Promise<Session[]> {
  assertTrustedPath(cliRoot);
  const sessions: Session[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cliRoot, { withFileTypes: true });
  } catch {
    return sessions;
  }

  const tasks = entries
    .filter(e => e.isFile() && e.name.endsWith('.json'))
    .map(e => e.name.slice(0, -5))
    .filter(id => !!id && /^[a-zA-Z0-9_-]+$/.test(id));

  for (let i = 0; i < tasks.length; i++) {
    const sessionId = tasks[i];
    if (onSession) onSession(i + 1, tasks.length, sessionId);

    try {
      const session = parseKiroCliSessionFile(sessionId, cliRoot);
      if (session) sessions.push(session);
    } catch (err) {
      warnCore('parser-kiro-cli', `Failed to parse CLI session: ${sessionId}`, err);
    }

    if (i % 10 === 0) await new Promise<void>(r => setTimeout(r, 0));
  }

  return sessions;
}
