/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Tests for the Kiro session parser */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { findKiroDirs, parseKiroSessions, findKiroCliDirs, parseKiroCliSessions } from './parser-kiro';

// ---- Test helpers ----

interface SessionJsonOptions {
  id?: string;
  modelId?: string;
  agentMode?: string;
  workspacePaths?: string[];
  status?: string;
}

interface MessageEnvelope {
  id?: string;
  timestamp?: string;
  payload: Record<string, unknown>;
}

/**
 * Creates a temporary Kiro sessions directory structure, writes the provided
 * session data, runs the callback with the sessions root path, then cleans up.
 */
function withKiroSession(
  sessionJson: SessionJsonOptions,
  messages: MessageEnvelope[],
  run: (sessionsRoot: string) => void,
): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-parser-test-'));
  const hashId = 'abc123def456';
  const sessId = sessionJson.id || 'sess_test-uuid-001';
  const sessDir = path.join(tmpRoot, hashId, sessId);
  fs.mkdirSync(sessDir, { recursive: true });

  fs.writeFileSync(
    path.join(sessDir, 'session.json'),
    JSON.stringify(sessionJson),
    'utf-8',
  );

  const jsonl = messages.map(m => JSON.stringify(m)).join('\n');
  fs.writeFileSync(path.join(sessDir, 'messages.jsonl'), jsonl, 'utf-8');

  try {
    run(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** Builds a minimal valid turn: user → turn_start → assistant → turn_end */
function makeTurn(opts: {
  userContent: string;
  assistantContent: string;
  executionId: string;
  ts?: string;
  stopReason?: string;
  toolCalls?: Array<{ toolName: string; args: Record<string, unknown> }>;
  elapsedTime?: number;
  creditsUsed?: number;
}): MessageEnvelope[] {
  const ts = opts.ts || '2026-01-15T10:00:00.000Z';
  const execId = opts.executionId;
  const stopReason = opts.stopReason || 'end_turn';

  const msgs: MessageEnvelope[] = [
    { id: `${execId}-user`, timestamp: ts, payload: { type: 'user', content: opts.userContent } },
    { id: `${execId}-turn-start`, timestamp: ts, payload: { type: 'turn_start', executionId: execId } },
    {
      id: `${execId}-say`,
      timestamp: ts,
      payload: { type: 'assistant', content: opts.assistantContent, executionId: execId },
    },
  ];

  if (opts.toolCalls) {
    for (const tc of opts.toolCalls) {
      msgs.push({
        id: `${execId}-call-${tc.toolName}`,
        timestamp: ts,
        payload: { type: 'tool_call', toolCallId: `tc-${tc.toolName}`, toolName: tc.toolName, args: tc.args, executionId: execId },
      });
    }
  }

  if (opts.elapsedTime !== undefined || opts.creditsUsed !== undefined) {
    const summaryPayload: Record<string, unknown> = { type: 'usage_summary', executionId: execId };
    if (opts.elapsedTime !== undefined) summaryPayload.elapsedTime = opts.elapsedTime;
    if (opts.creditsUsed !== undefined) {
      summaryPayload.promptTurnSummaries = [{ unit: 'credit', unitPlural: 'credits', usage: opts.creditsUsed }];
    }
    msgs.push({ id: `${execId}-usage`, timestamp: ts, payload: summaryPayload });
  }

  msgs.push({
    id: `${execId}-turn-end`,
    timestamp: ts,
    payload: { type: 'turn_end', stopReason, executionId: execId },
  });

  return msgs;
}

// ---- Tests ----

describe('parseKiroSessions', () => {
  it('parses a simple single-turn session', () => {
    withKiroSession(
      { id: 'sess_001', modelId: 'claude-sonnet-4.5', agentMode: 'vibe', workspacePaths: ['/home/user/my-project'] },
      makeTurn({ userContent: 'Hello Kiro', assistantContent: 'Hello!', executionId: 'exec-1' }),
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions).toHaveLength(1);
        const s = sessions[0];
        expect(s.sessionId).toBe('sess_001');
        expect(s.harness).toBe('Kiro');
        expect(s.workspaceName).toBe('my-project');
        expect(s.workspaceRootPath).toBe('/home/user/my-project');
        expect(s.requestCount).toBe(1);
        expect(s.requests[0].messageText).toBe('Hello Kiro');
        expect(s.requests[0].responseText).toBe('Hello!');
        expect(s.requests[0].modelId).toBe('claude-sonnet-4.5');
        expect(s.requests[0].agentMode).toBe('vibe');
        expect(s.requests[0].agentName).toBe('Kiro');
      },
    );
  });

  it('parses a multi-turn session', () => {
    const messages = [
      ...makeTurn({ userContent: 'First question', assistantContent: 'First answer', executionId: 'exec-1', ts: '2026-01-15T10:00:00.000Z' }),
      ...makeTurn({ userContent: 'Second question', assistantContent: 'Second answer', executionId: 'exec-2', ts: '2026-01-15T10:05:00.000Z' }),
      ...makeTurn({ userContent: 'Third question', assistantContent: 'Third answer', executionId: 'exec-3', ts: '2026-01-15T10:10:00.000Z' }),
    ];

    withKiroSession(
      { id: 'sess_multi', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions).toHaveLength(1);
        const s = sessions[0];
        expect(s.requestCount).toBe(3);
        expect(s.requests[0].messageText).toBe('First question');
        expect(s.requests[1].messageText).toBe('Second question');
        expect(s.requests[2].messageText).toBe('Third question');
      },
    );
  });

  it('extracts edited files from fs_write and str_replace tool calls', () => {
    const messages = makeTurn({
      userContent: 'Write a file',
      assistantContent: 'Done',
      executionId: 'exec-files',
      toolCalls: [
        { toolName: 'fs_write', args: { path: 'src/index.ts', text: 'export {}' } },
        { toolName: 'str_replace', args: { path: 'src/utils.ts', oldStr: 'old', newStr: 'new' } },
      ],
    });

    withKiroSession(
      { id: 'sess_files', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        const req = sessions[0].requests[0];
        expect(req.editedFiles).toContain('src/index.ts');
        expect(req.editedFiles).toContain('src/utils.ts');
        expect(req.toolsUsed).toContain('fs_write');
        expect(req.toolsUsed).toContain('str_replace');
      },
    );
  });

  it('extracts referenced files from read_file and read_files tool calls', () => {
    const messages = makeTurn({
      userContent: 'Read some files',
      assistantContent: 'Sure',
      executionId: 'exec-read',
      toolCalls: [
        { toolName: 'read_file', args: { path: 'src/main.ts' } },
        { toolName: 'read_files', args: { paths: ['src/a.ts', 'src/b.ts'] } },
      ],
    });

    withKiroSession(
      { id: 'sess_read', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        const req = sessions[0].requests[0];
        expect(req.referencedFiles).toContain('src/main.ts');
        expect(req.referencedFiles).toContain('src/a.ts');
        expect(req.referencedFiles).toContain('src/b.ts');
      },
    );
  });

  it('marks cancelled turns as isCanceled', () => {
    const messages = makeTurn({
      userContent: 'Do something',
      assistantContent: 'Working...',
      executionId: 'exec-cancel',
      stopReason: 'cancelled',
    });

    withKiroSession(
      { id: 'sess_cancel', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].requests[0].isCanceled).toBe(true);
      },
    );
  });

  it('records elapsed time from usage_summary', () => {
    const messages = makeTurn({
      userContent: 'Long task',
      assistantContent: 'Done',
      executionId: 'exec-time',
      elapsedTime: 45_000,
    });

    withKiroSession(
      { id: 'sess_time', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].requests[0].totalElapsed).toBe(45_000);
      },
    );
  });

  it('sets promptTokens and completionTokens to null (not available in Kiro format)', () => {
    withKiroSession(
      { id: 'sess_tokens', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      makeTurn({ userContent: 'test', assistantContent: 'test', executionId: 'exec-tok' }),
      (root) => {
        const sessions = parseKiroSessions(root);
        const req = sessions[0].requests[0];
        expect(req.promptTokens).toBeNull();
        expect(req.completionTokens).toBeNull();
      },
    );
  });

  it('extracts creditsUsed from usage_summary promptTurnSummaries', () => {
    const messages = makeTurn({
      userContent: 'Build a feature',
      assistantContent: 'Done',
      executionId: 'exec-credits',
      creditsUsed: 10.223928585754564,
    });

    withKiroSession(
      { id: 'sess_credits', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        const req = sessions[0].requests[0];
        expect(req.creditsUsed).toBeCloseTo(10.223928585754564);
      },
    );
  });

  it('sums credits across multiple promptTurnSummaries in one usage_summary', () => {
    const ts = '2026-01-15T10:00:00.000Z';
    const execId = 'exec-multi-credits';
    const messages: MessageEnvelope[] = [
      { id: `${execId}-user`, timestamp: ts, payload: { type: 'user', content: 'task' } },
      { id: `${execId}-start`, timestamp: ts, payload: { type: 'turn_start', executionId: execId } },
      { id: `${execId}-say`, timestamp: ts, payload: { type: 'assistant', content: 'ok', executionId: execId } },
      {
        id: `${execId}-usage`, timestamp: ts,
        payload: {
          type: 'usage_summary',
          executionId: execId,
          promptTurnSummaries: [
            { unit: 'credit', unitPlural: 'credits', usage: 3.5 },
            { unit: 'credit', unitPlural: 'credits', usage: 1.25 },
          ],
        },
      },
      { id: `${execId}-end`, timestamp: ts, payload: { type: 'turn_end', stopReason: 'end_turn', executionId: execId } },
    ];

    withKiroSession(
      { id: 'sess_multi_credits', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].requests[0].creditsUsed).toBeCloseTo(4.75);
      },
    );
  });

  it('leaves creditsUsed undefined when usage_summary has no credit entries', () => {
    const messages = makeTurn({
      userContent: 'test',
      assistantContent: 'test',
      executionId: 'exec-nocredits',
      elapsedTime: 1000,
    });

    withKiroSession(
      { id: 'sess_nocredits', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].requests[0].creditsUsed).toBeUndefined();
      },
    );
  });

  it('uses workspaceId derived from the parent hash directory', () => {
    withKiroSession(
      { id: 'sess_ws', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      makeTurn({ userContent: 'hi', assistantContent: 'hi', executionId: 'exec-ws' }),
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].workspaceId).toBe('kiro-abc123def456');
      },
    );
  });

  it('falls back to hash id as workspaceName when workspacePaths is absent', () => {
    withKiroSession(
      { id: 'sess_nopath', modelId: 'claude-sonnet-4.5' },
      makeTurn({ userContent: 'hi', assistantContent: 'hi', executionId: 'exec-nopath' }),
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].workspaceName).toBe('abc123def456');
      },
    );
  });

  it('returns empty array for a session dir with no messages.jsonl', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-empty-test-'));
    const sessDir = path.join(tmpRoot, 'hash1', 'sess_empty');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, 'session.json'), JSON.stringify({ id: 'sess_empty', modelId: 'test' }));
    // No messages.jsonl written
    try {
      const sessions = parseKiroSessions(tmpRoot);
      expect(sessions).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips directories not starting with sess_', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-noprefix-test-'));
    const nonSessDir = path.join(tmpRoot, 'hash1', 'not_a_session');
    fs.mkdirSync(nonSessDir, { recursive: true });
    fs.writeFileSync(path.join(nonSessDir, 'session.json'), JSON.stringify({ id: 'bad', modelId: 'test' }));
    fs.writeFileSync(path.join(nonSessDir, 'messages.jsonl'), JSON.stringify({ id: '1', payload: { type: 'user', content: 'x' } }));
    try {
      const sessions = parseKiroSessions(tmpRoot);
      expect(sessions).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('deduplicates repeated file references in the same turn', () => {
    const messages = makeTurn({
      userContent: 'Read twice',
      assistantContent: 'ok',
      executionId: 'exec-dedup',
      toolCalls: [
        { toolName: 'read_file', args: { path: 'src/foo.ts' } },
        { toolName: 'read_file', args: { path: 'src/foo.ts' } },
      ],
    });

    withKiroSession(
      { id: 'sess_dedup', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        const refs = sessions[0].requests[0].referencedFiles;
        expect(refs.filter(r => r === 'src/foo.ts')).toHaveLength(1);
      },
    );
  });

  it('concatenates multiple assistant messages within a turn', () => {
    const ts = '2026-01-15T10:00:00.000Z';
    const execId = 'exec-multiassist';
    const messages: MessageEnvelope[] = [
      { id: `${execId}-user`, timestamp: ts, payload: { type: 'user', content: 'Go' } },
      { id: `${execId}-start`, timestamp: ts, payload: { type: 'turn_start', executionId: execId } },
      { id: `${execId}-a1`, timestamp: ts, payload: { type: 'assistant', content: 'First part. ', executionId: execId } },
      { id: `${execId}-a2`, timestamp: ts, payload: { type: 'assistant', content: 'Second part.', executionId: execId } },
      { id: `${execId}-end`, timestamp: ts, payload: { type: 'turn_end', stopReason: 'end_turn', executionId: execId } },
    ];

    withKiroSession(
      { id: 'sess_multiassist', modelId: 'claude-sonnet-4.5', agentMode: 'vibe' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions[0].requests[0].responseText).toBe('First part. \nSecond part.');
      },
    );
  });
});

describe('findKiroDirs', () => {
  it('returns empty array when HOME is not set', () => {
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    try {
      expect(findKiroDirs()).toEqual([]);
    } finally {
      if (origHome !== undefined) process.env.HOME = origHome;
      if (origUserProfile !== undefined) process.env.USERPROFILE = origUserProfile;
    }
  });
});

// ---- Kiro CLI helpers ----

interface CliSessionJsonOptions {
  session_id?: string;
  cwd?: string;
  title?: string;
  created_at?: string;
  session_created_reason?: string;
}

interface CliEnvelope {
  version: string;
  kind: string;
  data: Record<string, unknown>;
}

/**
 * Creates a temporary Kiro CLI sessions directory, writes the provided session
 * files, runs the callback with the cli root path, then cleans up.
 */
function withKiroCliSession(
  sessionJson: CliSessionJsonOptions,
  messages: CliEnvelope[],
  run: (cliRoot: string) => void,
): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cli-parser-test-'));
  const cliRoot = path.join(tmpRoot, 'cli');
  fs.mkdirSync(cliRoot, { recursive: true });

  const sessionId = sessionJson.session_id || 'aaaabbbb-cccc-dddd-eeee-111122223333';
  fs.writeFileSync(path.join(cliRoot, `${sessionId}.json`), JSON.stringify(sessionJson), 'utf-8');
  const jsonl = messages.map(m => JSON.stringify(m)).join('\n');
  fs.writeFileSync(path.join(cliRoot, `${sessionId}.jsonl`), jsonl, 'utf-8');

  try {
    run(cliRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** Builds a minimal valid CLI turn: Prompt → AssistantMessage */
function makeCliTurn(opts: {
  userContent: string;
  assistantContent: string;
  messageId?: string;
  timestamp?: number;
  toolUses?: Array<{ name: string; input: Record<string, unknown> }>;
}): CliEnvelope[] {
  const messageId = opts.messageId || 'msg-user-001';
  const ts = opts.timestamp ?? 1783021731;

  const assistantContent: Array<Record<string, unknown>> = [
    { kind: 'text', data: opts.assistantContent },
  ];
  for (const t of opts.toolUses ?? []) {
    assistantContent.push({
      kind: 'toolUse',
      data: { toolUseId: `tooluse-${t.name}`, name: t.name, input: t.input },
    });
  }

  return [
    {
      version: 'v1',
      kind: 'Prompt',
      data: {
        message_id: messageId,
        content: [{ kind: 'text', data: opts.userContent }],
        meta: { timestamp: ts },
      },
    },
    {
      version: 'v1',
      kind: 'AssistantMessage',
      data: {
        message_id: 'msg-assistant-001',
        content: assistantContent,
      },
    },
  ];
}

// ---- Kiro CLI tests ----

describe('parseKiroCliSessions', () => {
  it('parses a basic single-turn CLI session', () => {
    const sessionId = 'aaaabbbb-cccc-dddd-eeee-111122223333';
    const messages = makeCliTurn({ userContent: 'hello from cli', assistantContent: 'hi back' });
    withKiroCliSession({ session_id: sessionId, cwd: '/home/user/my-project' }, messages, (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions).toHaveLength(1);
      const s = sessions[0];
      expect(s.harness).toBe('Kiro CLI');
      expect(s.location).toBe('terminal');
      expect(s.workspaceName).toBe('my-project');
      expect(s.requests).toHaveLength(1);
      expect(s.requests[0].messageText).toBe('hello from cli');
    });
  });

  it('assigns correct workspaceId based on cwd hash', () => {
    const messages = makeCliTurn({ userContent: 'x', assistantContent: 'y' });
    withKiroCliSession({ cwd: '/home/user/project-a' }, messages, (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions[0].workspaceId).toMatch(/^kiro-cli-[a-f0-9]{16}$/);
    });
  });

  it('groups sessions from the same cwd under the same workspaceId', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cli-group-test-'));
    const cliRoot = path.join(tmpRoot, 'cli');
    fs.mkdirSync(cliRoot, { recursive: true });

    const cwd = '/home/user/shared-project';
    const turn = makeCliTurn({ userContent: 'q', assistantContent: 'a' });
    for (const [sid, mid] of [['id-111', 'msg-a'], ['id-222', 'msg-b']] as const) {
      fs.writeFileSync(path.join(cliRoot, `${sid}.json`), JSON.stringify({ session_id: sid, cwd }), 'utf-8');
      const envelopes = [
        { ...turn[0], data: { ...turn[0].data, message_id: mid } },
        turn[1],
      ];
      fs.writeFileSync(path.join(cliRoot, `${sid}.jsonl`), envelopes.map(e => JSON.stringify(e)).join('\n'), 'utf-8');
    }

    try {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions).toHaveLength(2);
      expect(sessions[0].workspaceId).toBe(sessions[1].workspaceId);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks write tool edited files', () => {
    const messages = makeCliTurn({
      userContent: 'create a file',
      assistantContent: 'done',
      toolUses: [{ name: 'write', input: { command: 'create', path: 'src/index.ts', content: 'export {}' } }],
    });
    withKiroCliSession({ cwd: '/home/user/proj' }, messages, (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions[0].requests[0].editedFiles).toContain('src/index.ts');
    });
  });

  it('tracks read tool referenced files', () => {
    const messages = makeCliTurn({
      userContent: 'read a file',
      assistantContent: 'ok',
      toolUses: [{
        name: 'read',
        input: { operations: [{ mode: 'Line', path: 'src/utils.ts' }] },
      }],
    });
    withKiroCliSession({ cwd: '/home/user/proj' }, messages, (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions[0].requests[0].referencedFiles).toContain('src/utils.ts');
    });
  });

  it('parses multi-turn session correctly', () => {
    const t1 = makeCliTurn({ userContent: 'first', assistantContent: 'reply1', messageId: 'msg-1', timestamp: 1783000000 });
    const t2 = makeCliTurn({ userContent: 'second', assistantContent: 'reply2', messageId: 'msg-2', timestamp: 1783001000 });
    withKiroCliSession({ cwd: '/home/user/proj' }, [...t1, ...t2], (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions[0].requests).toHaveLength(2);
      expect(sessions[0].requests[0].messageText).toBe('first');
      expect(sessions[0].requests[1].messageText).toBe('second');
    });
  });

  it('converts timestamp from seconds to milliseconds', () => {
    const tsSeconds = 1783021731;
    const messages = makeCliTurn({ userContent: 'ts test', assistantContent: 'ok', timestamp: tsSeconds });
    withKiroCliSession({ cwd: '/home/user/proj' }, messages, (cliRoot) => {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions[0].requests[0].timestamp).toBe(tsSeconds * 1000);
    });
  });

  it('returns empty array for directory with no .json files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cli-empty-test-'));
    try {
      const sessions = parseKiroCliSessions(tmpRoot);
      expect(sessions).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips session when .jsonl file is missing', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cli-nojsonl-test-'));
    const cliRoot = path.join(tmpRoot, 'cli');
    fs.mkdirSync(cliRoot, { recursive: true });
    // Write only .json, no .jsonl
    fs.writeFileSync(path.join(cliRoot, 'orphan-id.json'), JSON.stringify({ session_id: 'orphan-id', cwd: '/x' }), 'utf-8');
    try {
      const sessions = parseKiroCliSessions(cliRoot);
      expect(sessions).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('credits and elapsed are undefined when session_state is absent', () => {
    const messages = makeCliTurn({ userContent: 'q', assistantContent: 'a' });
    withKiroCliSession({ cwd: '/home/user/proj' }, messages, (cliRoot) => {
      const req = parseKiroCliSessions(cliRoot)[0].requests[0];
      // No session_state in the fixture JSON → billing lookup returns nothing.
      expect(req.creditsUsed).toBeUndefined();
      expect(req.totalElapsed).toBeNull();
      // Token fields are never populated for Kiro CLI.
      expect(req.promptTokens).toBeNull();
      expect(req.completionTokens).toBeNull();
      expect(req.cacheReadTokens).toBeNull();
      expect(req.cacheWriteTokens).toBeNull();
    });
  });

  it('extracts credits and elapsed from session_state billing', () => {
    const promptMsgId = 'prompt-billing-test-id';
    const messages = makeCliTurn({
      userContent: 'do work',
      assistantContent: 'done',
      messageId: promptMsgId,
    });
    // Embed session_state with one turn's billing keyed by promptMsgId.
    const sessionJson = {
      session_id: 'aaaabbbb-cccc-dddd-eeee-111122223333',
      cwd: '/home/user/proj',
      session_state: {
        version: 'v1',
        conversation_metadata: {
          user_turn_metadatas: [
            {
              message_ids: [promptMsgId, 'msg-assistant-001'],
              turn_duration: { secs: 42, nanos: 500000000 },
              metering_usage: [
                { value: 0.25, unit: 'credit', unitPlural: 'credits' },
                { value: 0.10, unit: 'credit', unitPlural: 'credits' },
              ],
            },
          ],
        },
      },
    };
    // Also embed model info so we verify both billing and model extraction together.
    (sessionJson as Record<string, unknown>).session_state = {
      ...(sessionJson.session_state as Record<string, unknown>),
      rts_model_state: {
        model_info: { model_id: 'claude-sonnet-4.5', model_name: 'claude-sonnet-4.5' },
      },
    };
    withKiroCliSession(sessionJson as Parameters<typeof withKiroCliSession>[0], messages, (cliRoot) => {
      const req = parseKiroCliSessions(cliRoot)[0].requests[0];
      expect(req.creditsUsed).toBeCloseTo(0.35);
      expect(req.totalElapsed).toBe(42500); // 42s + 500ms
      expect(req.modelId).toBe('claude-sonnet-4.5');
      expect(req.promptTokens).toBeNull();
    });
  });

  it('extracts modelId from session_state.rts_model_state.model_info.model_id', () => {
    const messages = makeCliTurn({ userContent: 'q', assistantContent: 'a' });
    const sessionJson = {
      cwd: '/home/user/proj',
      session_state: {
        rts_model_state: {
          model_info: { model_id: 'claude-opus-4', model_name: 'Claude Opus 4' },
        },
      },
    };
    withKiroCliSession(sessionJson as Parameters<typeof withKiroCliSession>[0], messages, (cliRoot) => {
      const req = parseKiroCliSessions(cliRoot)[0].requests[0];
      expect(req.modelId).toBe('claude-opus-4');
    });
  });

  it('modelId is empty string when session_state has no rts_model_state', () => {
    const messages = makeCliTurn({ userContent: 'q', assistantContent: 'a' });
    withKiroCliSession({ cwd: '/home/user/proj' }, messages, (cliRoot) => {
      const req = parseKiroCliSessions(cliRoot)[0].requests[0];
      expect(req.modelId).toBe('');
    });
  });

  it('ignores malformed session_state without throwing', () => {
    const messages = makeCliTurn({ userContent: 'q', assistantContent: 'a' });
    const sessionJson = { cwd: '/home/user/proj', session_state: 'not-an-object' };
    withKiroCliSession(sessionJson as Parameters<typeof withKiroCliSession>[0], messages, (cliRoot) => {
      expect(() => parseKiroCliSessions(cliRoot)).not.toThrow();
      const req = parseKiroCliSessions(cliRoot)[0].requests[0];
      expect(req.creditsUsed).toBeUndefined();
    });
  });
});

describe('findKiroCliDirs', () => {
  it('returns empty array when HOME is not set', () => {
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    try {
      expect(findKiroCliDirs()).toEqual([]);
    } finally {
      if (origHome !== undefined) process.env.HOME = origHome;
      if (origUserProfile !== undefined) process.env.USERPROFILE = origUserProfile;
    }
  });

  it('parses disclose_context tool calls for skills', () => {
    const messages = [
      {
        id: 'user-1',
        timestamp: '2026-01-15T10:00:00.000Z',
        payload: { type: 'user', content: 'Use AI skill' },
      },
      {
        id: 'turn-start-1',
        timestamp: '2026-01-15T10:00:01.000Z',
        payload: { type: 'turn_start', executionId: 'exec-1' },
      },
      {
        id: 'tool-call-1',
        timestamp: '2026-01-15T10:00:02.000Z',
        payload: {
          type: 'tool_call',
          toolName: 'disclose_context',
          toolCallId: 'tc-1',
          _meta: {
            kiro: {
              disclosedContext: {
                type: 'skill',
                displayName: 'my-skill',
                uri: '/workspace/.github/skills/my-skill/SKILL.md',
              },
            },
          },
        },
      },
      {
        id: 'assistant-1',
        timestamp: '2026-01-15T10:00:03.000Z',
        payload: { type: 'assistant', content: 'Used skill' },
      },
      {
        id: 'turn-end-1',
        timestamp: '2026-01-15T10:00:04.000Z',
        payload: { type: 'turn_end', stopReason: 'completed', executionId: 'exec-1' },
      },
    ];

    withKiroSession(
      { id: 'sess_skill', modelId: 'claude-sonnet-4.5', workspacePaths: ['/workspace'] },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions).toHaveLength(1);
        const req = sessions[0].requests[0];
        expect(req.skillsUsed).toContain('my-skill');
        expect(req.referencedFiles).toContain('/workspace/.github/skills/my-skill/SKILL.md');
      },
    );
  });

  it('parses contextItems from user payload', () => {
    const messages = [
      {
        id: 'user-1',
        timestamp: '2026-01-15T10:00:00.000Z',
        payload: {
          type: 'user',
          content: 'Check the files #[[file:/src/main.ts]] and #[[folder:/tests]]',
          contextItems: [
            { name: '#[[file:/config.json]]', content: '{"test":true}' },
          ],
        },
      },
      {
        id: 'turn-start-1',
        timestamp: '2026-01-15T10:00:01.000Z',
        payload: { type: 'turn_start', executionId: 'exec-1' },
      },
      {
        id: 'assistant-1',
        timestamp: '2026-01-15T10:00:02.000Z',
        payload: { type: 'assistant', content: 'Analyzed' },
      },
      {
        id: 'turn-end-1',
        timestamp: '2026-01-15T10:00:03.000Z',
        payload: { type: 'turn_end', stopReason: 'completed', executionId: 'exec-1' },
      },
    ];

    withKiroSession(
      { id: 'sess_files', modelId: 'claude-sonnet-4.5' },
      messages,
      (root) => {
        const sessions = parseKiroSessions(root);
        expect(sessions).toHaveLength(1);
        const req = sessions[0].requests[0];
        expect(req.referencedFiles).toContain('/src/main.ts');
        expect(req.referencedFiles).toContain('/tests');
        expect(req.referencedFiles).toContain('/config.json');
        expect(req.variableKinds['file']).toBeGreaterThanOrEqual(2);
        expect(req.variableKinds['folder']).toBeGreaterThanOrEqual(1);
      },
    );
  });

});