/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createSyncClient, isSyncConfigValid, type SyncConfig } from './sync-client';
import type { SyncSnapshot } from './sync-snapshot';

// ── Minimal snapshot fixture ─────────────────────────────────────────────────

const minimalSnapshot: SyncSnapshot = {
  schemaVersion: 1,
  generatedAt: '2026-06-15T10:00:00.000Z',
  userId: 'user-42',
  inventory: { workspaces: [], harnesses: [] },
  filter: {},
  metrics: {
    stats: { totalSessions: 0, totalRequests: 0, totalWorkspaces: 0 },
    dailyActivity: { labels: [], values: [], loc: [], sessions: [], workspaces: [], byHarness: [] },
    workspaceBreakdown: { labels: [], values: [] },
    harnessBreakdown: { labels: [], sessions: [], requests: [] },
    codeProduction: {
      summary: { totalAiLoc: 0, totalUserLoc: 0, totalLoc: 0, aiBlocks: 0, userBlocks: 0, aiRatio: 0, locCost2010: 0, costPerLoc: 0 },
      byLanguage: { labels: [], aiLoc: [], userLoc: [] },
      dailyTimeline: { labels: [], aiLoc: [], userLoc: [] },
      byWorkspace: { labels: [], aiLoc: [], userLoc: [] },
      dailyByWorkspace: {},
      dailyByModel: {},
      dailyByHarness: {},
    },
    consumption: {
      totalRequests: 0, avgPerDay: 0, avgPerWeek: 0, avgPerMonth: 0,
      modelTotals: {}, defaultMultipliers: {},
      daily: { labels: [], values: [], byModel: {} },
      weekly: { labels: [], values: [], byModel: {} },
      monthly: { labels: [], values: [], byModel: {} },
    },
    aiCredits: {
      totalCredits: 0, totalInputTokens: 0, totalOutputTokens: 0,
      totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      totalRequests: 0, countedRequests: 0, partialRequests: 0,
      pendingRequests: 0, noDataRequests: 0, delegatedRequests: 0,
      finalizableRequests: 0, missingPct: 0,
      avgCreditsPerRequest: 0, avgCreditsPerDay: 0, totalServerReportedCredits: 0,
      costByModel: {},
      daily: { labels: [], credits: [], cumulative: [], byModel: {} },
      weekly: { labels: [], credits: [], cumulative: [], byModel: {} },
      dailyTokensByWorkspace: { labels: [], byWorkspace: {} },
      dailyTokensByHarness: { labels: [], byHarness: {} },
      topRequests: [],
    },
    antiPatterns: { patterns: [], totalOccurrences: 0, weeklyTrend: { labels: [], counts: [] }, groupScores: [], weeklyScores: { labels: [], series: [] } },
    configHealth: { workspaces: [], overallScore: 0, agenticReadiness: { score: 0, signals: [] }, contextProvisionByHarness: {}, suggestions: [], contextAntiPatterns: [] },
    configHealthByRange: {},
    contextManagement: {
      overallScore: 0, estimatedContextWindow: 0,
      thresholds: { optimalUtilization: 80, limitedUtilization: 50, adaptive: false, sampleSize: 0 },
      workspaces: [], trend: [], workspaceTrend: [],
      totalCompactions: 0, fullCompactions: 0, simpleCompactions: 0,
      sessionsWithTokenData: 0, totalSessions: 0, antiPatterns: [], tips: [],
    },
    contextRangeAvailability: { rangesWithTokens: [], matchingSessions: 0, sessionsWithRequestTokens: 0, harnessesWithoutRequestTokens: [] },
    flowState: { days: [], overallFlowScore: 0, avgFollowUpSec: 0, avgBlockMin: 0, deepFlowDays: 0, totalDays: 0, weeklyTrend: { labels: [], scores: [] }, hourlyFlow: [], suggestions: [] },
    workLifeBalance: null,
    insights: {
      learningVelocity: { weeklyLanguages: [], totalLanguagesEncountered: 0, totalNewLanguagesLearned: 0, velocityTrend: { labels: [], newLanguages: [], cumulativeLanguages: [] }, topLanguages: [] },
      intentClassification: { sessionIntents: [], distribution: { Planning: 0, Implementation: 0, Debugging: 0, Review: 0, Exploration: 0 }, weeklyDistribution: { labels: [], series: { Planning: [], Implementation: [], Debugging: [], Review: [], Exploration: [] } }, avgRequestsByIntent: { Planning: 0, Implementation: 0, Debugging: 0, Review: 0, Exploration: 0 } },
      specDriven: { totalSessions: 0, specDrivenCount: 0, specDrivenRate: 0, weeklyTrend: { labels: [], specDriven: [], unstructured: [] }, unstructuredExamples: [] },
      productionReview: { totalAiLoc: 0, estimatedReviewedLoc: 0, reviewRatio: 0, weeklyTrend: { labels: [], produced: [], estimated_reviewed: [] }, sessionsWithoutReview: 0, avgReviewGapSec: 0 },
      sustainablePace: { weeklyTrend: { labels: [], lateNightReqs: [], weekendReqs: [], totalReqs: [], avgSessionLength: [] }, burnoutRisk: 'low', alerts: [], currentStreak: 0, weekendTrending: 'stable', lateNightTrending: 'stable' },
      promptMaturity: { overallGrade: 'B', score: 0, dimensions: { constraints: 0, successCriteria: 0, verificationSteps: 0, contextProvision: 0, specificity: 0 }, weeklyTrend: { labels: [], scores: [] }, samplePrompts: [] },
      migrationReadiness: { primaryHarness: '', missingFeatures: [], readinessScore: 0, featureUsage: [] },
    },
  },
  sessionsSample: [],
};

// ── Config helpers ───────────────────────────────────────────────────────────

function validConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    enabled: true,
    backendUrl: 'https://backend.example.com',
    ingestToken: 'secret-token',
    userId: 'user-42',
    ...overrides,
  };
}

// ── isSyncConfigValid ────────────────────────────────────────────────────────

describe('isSyncConfigValid', () => {
  it('returns true for a fully valid config', () => {
    expect(isSyncConfigValid(validConfig())).toBe(true);
  });

  it('returns false when enabled is false', () => {
    expect(isSyncConfigValid(validConfig({ enabled: false }))).toBe(false);
  });

  it('returns false when backendUrl is empty', () => {
    expect(isSyncConfigValid(validConfig({ backendUrl: '' }))).toBe(false);
    expect(isSyncConfigValid(validConfig({ backendUrl: '   ' }))).toBe(false);
  });

  it('returns false when ingestToken is empty', () => {
    expect(isSyncConfigValid(validConfig({ ingestToken: '' }))).toBe(false);
  });

  it('returns false when userId is empty', () => {
    expect(isSyncConfigValid(validConfig({ userId: '' }))).toBe(false);
  });
});

// ── createSyncClient ─────────────────────────────────────────────────────────

describe('createSyncClient', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    // Speed up retry delays in tests
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // ── No-op cases ─────────────────────────────────────────────────────────────

  it('is a no-op (silent) when sync is disabled', async () => {
    const client = createSyncClient(validConfig({ enabled: false }));
    const result = await client.send(minimalSnapshot);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe('disabled');
  });

  it('is a no-op when backendUrl is empty', async () => {
    const client = createSyncClient(validConfig({ backendUrl: '' }));
    const result = await client.send(minimalSnapshot);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('is a no-op when ingestToken is empty', async () => {
    const client = createSyncClient(validConfig({ ingestToken: '' }));
    await client.send(minimalSnapshot);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is a no-op when userId is empty', async () => {
    const client = createSyncClient(validConfig({ userId: '' }));
    await client.send(minimalSnapshot);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ── Success ──────────────────────────────────────────────────────────────────

  it('sends a POST to {backendUrl}/ingest on success', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);
    const client = createSyncClient(validConfig());

    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(true);
    expect((result as { status: number }).status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://backend.example.com/ingest');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer secret-token');
    expect(JSON.parse(init.body as string)).toMatchObject({ schemaVersion: 1, userId: 'user-42' });
  });

  it('strips trailing slash from backendUrl before appending /ingest', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 201, text: async () => '' } as Response);
    const client = createSyncClient(validConfig({ backendUrl: 'https://backend.example.com/' }));

    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    await sendPromise;

    expect(fetchSpy.mock.calls[0][0]).toBe('https://backend.example.com/ingest');
  });

  // ── 401 ──────────────────────────────────────────────────────────────────────

  it('returns ok:false on 401 without retrying', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Unauthorized' } as Response);
    const client = createSyncClient(validConfig());

    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(false);
    expect((result as { status: number }).status).toBe(401);
    // No retry — fetch called exactly once
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('does not include the token in the 401 error message', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 401, text: async () => '' } as Response);
    const client = createSyncClient(validConfig({ ingestToken: 'super-secret-xyz' }));

    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('super-secret-xyz');
  });

  // ── 400 (other 4xx) ──────────────────────────────────────────────────────────

  it('returns ok:false on 400 without retrying, including server message', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'Bad payload' } as Response);
    const client = createSyncClient(validConfig());

    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(false);
    expect((result as { status: number }).status).toBe(400);
    expect((result as { reason: string }).reason).toContain('400');
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  // ── Retry on network error ────────────────────────────────────────────────────

  it('retries on network error and succeeds on the second attempt', async () => {
    fetchSpy
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);

    const client = createSyncClient(validConfig());
    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('retries on 503 and returns ok:false after exhausting all attempts', async () => {
    fetchSpy.mockResolvedValue({ ok: false, status: 503, text: async () => '' } as Response);

    const client = createSyncClient(validConfig());
    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(false);
    // 3 attempts total (RETRY_DELAYS_MS has 3 entries)
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('succeeds on the third attempt after two network failures', async () => {
    fetchSpy
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ ok: true, status: 202, text: async () => '' } as Response);

    const client = createSyncClient(validConfig());
    const sendPromise = client.send(minimalSnapshot);
    await vi.runAllTimersAsync();
    const result = await sendPromise;

    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
