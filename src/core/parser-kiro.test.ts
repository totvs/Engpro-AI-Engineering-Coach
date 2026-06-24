/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Tests for the Kiro session parser */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { findKiroDirs, parseKiroSessions } from './parser-kiro';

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
