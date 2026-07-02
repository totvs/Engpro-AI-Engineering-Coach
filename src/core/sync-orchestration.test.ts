/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Integration tests for the sync orchestration layer.
 * Verifies that performSync correctly wires buildSyncSnapshot → SyncClient
 * and logs the right messages without leaking secrets.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { performSync } from './sync-orchestration';
import type { SyncConfig } from './sync-client';
import type { SyncSnapshotAnalyzer } from './sync-snapshot';

// ── Minimal mock analyzer ────────────────────────────────────────────────────

function makeAnalyzer(overrides: Partial<SyncSnapshotAnalyzer> = {}): SyncSnapshotAnalyzer {
  return {
    getStats: () => ({ totalSessions: 5, totalRequests: 20, totalWorkspaces: 2 }),
    getDailyActivity: () => ({ labels: [], values: [], loc: [], sessions: [], workspaces: [], byHarness: [] }),
    getWorkspaceBreakdown: () => ({ labels: [], values: [] }),
    getHarnessBreakdown: () => ({ labels: [], sessions: [], requests: [] }),
    getWorkspaces: () => [{ id: 'ws-1', name: 'MyProject' }],
    getHarnesses: () => ['Copilot'],
    getCodeProduction: () => ({
      summary: { totalAiLoc: 0, totalUserLoc: 0, totalLoc: 0, aiBlocks: 0, userBlocks: 0, aiRatio: 0, locCost2010: 0, costPerLoc: 0 },
      byLanguage: { labels: [], aiLoc: [], userLoc: [] },
      dailyTimeline: { labels: [], aiLoc: [], userLoc: [] },
      byWorkspace: { labels: [], aiLoc: [], userLoc: [] },
      dailyByWorkspace: {}, dailyByModel: {}, dailyByHarness: {},
    }),
    getConsumption: () => ({
      totalRequests: 0, avgPerDay: 0, avgPerWeek: 0, avgPerMonth: 0,
      modelTotals: {}, defaultMultipliers: {},
      daily: { labels: [], values: [], byModel: {} },
      weekly: { labels: [], values: [], byModel: {} },
      monthly: { labels: [], values: [], byModel: {} },
    }),
    getAiCredits: () => ({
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
    }),
    getAntiPatterns: () => ({ patterns: [], totalOccurrences: 0, weeklyTrend: { labels: [], counts: [] }, groupScores: [], weeklyScores: { labels: [], series: [] } }),
    getConfigHealth: () => ({ workspaces: [], overallScore: 0, agenticReadiness: { score: 0, signals: [] }, contextProvisionByHarness: {}, suggestions: [], contextAntiPatterns: [] }),
    getContextManagement: () => ({
      overallScore: 0, estimatedContextWindow: 0,
      thresholds: { optimalUtilization: 80, limitedUtilization: 50, adaptive: false, sampleSize: 0 },
      workspaces: [], trend: [], workspaceTrend: [],
      totalCompactions: 0, fullCompactions: 0, simpleCompactions: 0,
      sessionsWithTokenData: 0, totalSessions: 0, antiPatterns: [], tips: [],
    }),
    getContextRangeAvailability: () => ({ rangesWithTokens: [], matchingSessions: 0, sessionsWithRequestTokens: 0, harnessesWithoutRequestTokens: [] }),
    getWorkspaceContextSessions: () => ({ workspaceName: '', estimatedContextWindow: 0, thresholds: { optimalUtilization: 60, limitedUtilization: 80, adaptive: true, sampleSize: 0 }, sessions: [] }),
    getFlowState: () => ({ days: [], overallFlowScore: 0, avgFollowUpSec: 0, avgBlockMin: 0, deepFlowDays: 0, totalDays: 0, weeklyTrend: { labels: [], scores: [] }, hourlyFlow: [], suggestions: [] }),
    getWorkLifeBalance: () => null,
    getInsights: () => ({
      learningVelocity: { weeklyLanguages: [], totalLanguagesEncountered: 0, totalNewLanguagesLearned: 0, velocityTrend: { labels: [], newLanguages: [], cumulativeLanguages: [] }, topLanguages: [] },
      intentClassification: { sessionIntents: [], distribution: { Planning: 0, Implementation: 0, Debugging: 0, Review: 0, Exploration: 0 }, weeklyDistribution: { labels: [], series: { Planning: [], Implementation: [], Debugging: [], Review: [], Exploration: [] } }, avgRequestsByIntent: { Planning: 0, Implementation: 0, Debugging: 0, Review: 0, Exploration: 0 } },
      specDriven: { totalSessions: 0, specDrivenCount: 0, specDrivenRate: 0, weeklyTrend: { labels: [], specDriven: [], unstructured: [] }, unstructuredExamples: [] },
      productionReview: { totalAiLoc: 0, estimatedReviewedLoc: 0, reviewRatio: 0, weeklyTrend: { labels: [], produced: [], estimated_reviewed: [] }, sessionsWithoutReview: 0, avgReviewGapSec: 0 },
      sustainablePace: { weeklyTrend: { labels: [], lateNightReqs: [], weekendReqs: [], totalReqs: [], avgSessionLength: [] }, burnoutRisk: 'low', alerts: [], currentStreak: 0, weekendTrending: 'stable', lateNightTrending: 'stable' },
      promptMaturity: { overallGrade: 'B', score: 0, dimensions: { constraints: 0, successCriteria: 0, verificationSteps: 0, contextProvision: 0, specificity: 0 }, weeklyTrend: { labels: [], scores: [] }, samplePrompts: [] },
      migrationReadiness: { primaryHarness: '', missingFeatures: [], readinessScore: 0, featureUsage: [] },
    }),
    getSessions: () => ({ sessions: [] }),
    ...overrides,
  };
}

function validConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    enabled: true,
    backendUrl: 'https://backend.example.com',
    ingestToken: 'secret-token',
    userId: 'user-42',
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('performSync', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('is a silent no-op when sync is disabled', async () => {
    const log = vi.fn();
    await performSync(makeAnalyzer(), validConfig({ enabled: false }), log);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('is a silent no-op when config is incomplete (empty backendUrl)', async () => {
    const log = vi.fn();
    await performSync(makeAnalyzer(), validConfig({ backendUrl: '' }), log);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('is a silent no-op when userId is empty', async () => {
    const log = vi.fn();
    await performSync(makeAnalyzer(), validConfig({ userId: '' }), log);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('calls fetch and logs success on HTTP 200', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);
    const log = vi.fn();

    const p = performSync(makeAnalyzer(), validConfig(), log);
    await vi.runAllTimersAsync();
    await p;

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    const msg = log.mock.calls[0][0] as string;
    expect(msg).toContain('Sync: snapshot sent');
    expect(msg).toContain('HTTP 200');
    expect(msg).toContain('user-42');
  });

  it('logs an error message on failure without leaking the token', async () => {
    fetchSpy.mockResolvedValue({ ok: false, status: 503, text: async () => '' } as Response);
    const log = vi.fn();

    const p = performSync(makeAnalyzer(), validConfig({ ingestToken: 'secret-xyz' }), log);
    await vi.runAllTimersAsync();
    await p;

    expect(log).toHaveBeenCalledOnce();
    const msg = log.mock.calls[0][0] as string;
    expect(msg).toContain('Sync: failed');
    expect(msg).not.toContain('secret-xyz');
  });

  it('posts the snapshot built from the analyzer to the correct URL', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);
    const log = vi.fn();

    const p = performSync(makeAnalyzer(), validConfig(), log);
    await vi.runAllTimersAsync();
    await p;

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://backend.example.com/ingest');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.schemaVersion).toBe(1);
    expect(body.userId).toBe('user-42');
    expect(typeof body.generatedAt).toBe('string');
  });

  it('forwards the optional filter to buildSyncSnapshot', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);
    const log = vi.fn();
    const filter = { workspaceId: 'ws-1', fromDate: '2026-06-01' };

    const p = performSync(makeAnalyzer(), validConfig(), log, filter);
    await vi.runAllTimersAsync();
    await p;

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.filter).toEqual(filter);
  });

  it('includes the area from config in the snapshot', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as Response);
    const log = vi.fn();

    const p = performSync(makeAnalyzer(), validConfig({ area: 'eu-west' }), log);
    await vi.runAllTimersAsync();
    await p;

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.area).toBe('eu-west');
  });
});
