/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { buildSyncSnapshot, type SyncSnapshotAnalyzer } from './sync-snapshot';
import type { StatsResult, DailyActivity, WorkspaceBreakdown, CodeProductionData, ConsumptionData, AiCreditData, AntiPatternData, WorkLifeBalanceResult, SessionListItem } from './types/analytics-types';
import type { FlowStateData, ContextManagementData } from './types/context-types';
import type { ConfigHealthData } from './types/config-types';
import type { InsightsData } from './types/insights-types';

// ── Minimal fixtures ────────────────────────────────────────────────────────

const stats: StatsResult = { totalSessions: 3, totalRequests: 12, totalWorkspaces: 2 };

const dailyActivity: DailyActivity = {
  labels: ['2026-06-01', '2026-06-02'],
  values: [5, 7],
  loc: [100, 200],
  sessions: [1, 2],
  workspaces: [1, 1],
  byHarness: [],
};

const workspaceBreakdown: WorkspaceBreakdown = { labels: ['ws-a', 'ws-b'], values: [8, 4] };

const harnessBreakdown = { labels: ['Copilot', 'Claude'], sessions: [2, 1], requests: [10, 2] };

const codeProduction: CodeProductionData = {
  summary: { totalAiLoc: 500, totalUserLoc: 100, totalLoc: 600, aiBlocks: 5, userBlocks: 2, aiRatio: 0.83, locCost2010: 0, costPerLoc: 0 },
  byLanguage: { labels: ['typescript'], aiLoc: [500], userLoc: [100] },
  dailyTimeline: { labels: [], aiLoc: [], userLoc: [] },
  byWorkspace: { labels: [], aiLoc: [], userLoc: [] },
  dailyByWorkspace: {},
  dailyByModel: {},
  dailyByHarness: {},
};

const consumption: ConsumptionData = {
  totalRequests: 12,
  avgPerDay: 2,
  avgPerWeek: 14,
  avgPerMonth: 60,
  modelTotals: {},
  defaultMultipliers: {},
  daily: { labels: [], values: [], byModel: {} },
  weekly: { labels: [], values: [], byModel: {} },
  monthly: { labels: [], values: [], byModel: {} },
};

const aiCredits: AiCreditData = {
  totalCredits: 10,
  totalInputTokens: 1000,
  totalOutputTokens: 500,
  totalCacheReadTokens: 0,
  totalCacheWriteTokens: 0,
  totalRequests: 12,
  countedRequests: 12,
  partialRequests: 0,
  pendingRequests: 0,
  noDataRequests: 0,
  delegatedRequests: 0,
  finalizableRequests: 12,
  missingPct: 0,
  avgCreditsPerRequest: 0.83,
  avgCreditsPerDay: 2,
  totalServerReportedCredits: 0,
  costByModel: {},
  daily: { labels: [], credits: [], cumulative: [], byModel: {} },
  weekly: { labels: [], credits: [], cumulative: [], byModel: {} },
  dailyTokensByWorkspace: { labels: [], byWorkspace: {} },
  dailyTokensByHarness: { labels: [], byHarness: {} },
  topRequests: [],
};

const antiPatterns: AntiPatternData = {
  patterns: [],
  totalOccurrences: 0,
  weeklyTrend: { labels: [], counts: [] },
  groupScores: [],
  weeklyScores: { labels: [], series: [] },
};

const configHealth: ConfigHealthData = {
  workspaces: [],
  overallScore: 80,
  agenticReadiness: { score: 75, signals: [] },
  contextProvisionByHarness: {},
  suggestions: [],
  contextAntiPatterns: [],
};

const contextManagement: ContextManagementData = {
  overallScore: 70,
  estimatedContextWindow: 128000,
  thresholds: { optimalUtilization: 80, limitedUtilization: 50, adaptive: false, sampleSize: 10 },
  workspaces: [],
  trend: [],
  workspaceTrend: [],
  totalCompactions: 0,
  fullCompactions: 0,
  simpleCompactions: 0,
  sessionsWithTokenData: 3,
  totalSessions: 3,
  antiPatterns: [],
  tips: [],
};

const contextRangeAvailability = {
  rangesWithTokens: [128000],
  matchingSessions: 3,
  sessionsWithRequestTokens: 3,
  harnessesWithoutRequestTokens: [],
};

const flowState: FlowStateData = {
  days: [],
  overallFlowScore: 72,
  avgFollowUpSec: 60,
  avgBlockMin: 45,
  deepFlowDays: 2,
  totalDays: 5,
  weeklyTrend: { labels: [], scores: [] },
  hourlyFlow: [],
  suggestions: [],
};

const workLifeBalance: WorkLifeBalanceResult = {
  score: 85,
  totalRequests: 12,
  weekdayReqs: 10,
  weekendReqs: 2,
  weekendRatio: 0.17,
  timeDistribution: { lateNight: 0, earlyMorning: 1, workHours: 9, evening: 2 },
  hours: [],
  weekdayHours: [],
  weekendHours: [],
  avgStartHour: 9,
  avgEndHour: 18,
  avgSpanHours: 8,
  maxStreak: 3,
  maxBreak: 1,
  activeDays: 5,
  weeklyTrend: { labels: [], weekday: [], weekend: [] },
};

const insights: InsightsData = {
  learningVelocity: { weeklyLanguages: [], totalLanguagesEncountered: 2, totalNewLanguagesLearned: 1, velocityTrend: { labels: [], newLanguages: [], cumulativeLanguages: [] }, topLanguages: [] },
  intentClassification: { sessionIntents: [], distribution: { Planning: 1, Implementation: 2, Debugging: 0, Review: 0, Exploration: 0 }, weeklyDistribution: { labels: [], series: { Planning: [], Implementation: [], Debugging: [], Review: [], Exploration: [] } }, avgRequestsByIntent: { Planning: 2, Implementation: 5, Debugging: 0, Review: 0, Exploration: 0 } },
  specDriven: { totalSessions: 3, specDrivenCount: 1, specDrivenRate: 0.33, weeklyTrend: { labels: [], specDriven: [], unstructured: [] }, unstructuredExamples: [] },
  productionReview: { totalAiLoc: 500, estimatedReviewedLoc: 400, reviewRatio: 0.8, weeklyTrend: { labels: [], produced: [], estimated_reviewed: [] }, sessionsWithoutReview: 0, avgReviewGapSec: 10 },
  sustainablePace: { weeklyTrend: { labels: [], lateNightReqs: [], weekendReqs: [], totalReqs: [], avgSessionLength: [] }, burnoutRisk: 'low', alerts: [], currentStreak: 2, weekendTrending: 'stable', lateNightTrending: 'stable' },
  promptMaturity: { overallGrade: 'B', score: 72, dimensions: { constraints: 70, successCriteria: 65, verificationSteps: 60, contextProvision: 80, specificity: 75 }, weeklyTrend: { labels: [], scores: [] }, samplePrompts: [] },
  migrationReadiness: { primaryHarness: 'Copilot', missingFeatures: [], readinessScore: 90, featureUsage: [] },
};

const sessionSample: SessionListItem[] = [
  { sessionId: 's1', workspaceName: 'ws-a', workspaceId: 'ws-a-id', creationDate: 1_717_200_000_000, lastMessageDate: 1_717_203_600_000, requestCount: 5, firstMessage: 'Build the feature' },
];

// ── Minimal mock analyzer factory ──────────────────────────────────────────

function makeAnalyzer(overrides: Partial<SyncSnapshotAnalyzer> = {}): SyncSnapshotAnalyzer {
  return {
    getStats: () => stats,
    getDailyActivity: () => dailyActivity,
    getWorkspaceBreakdown: () => workspaceBreakdown,
    getHarnessBreakdown: () => harnessBreakdown,
    getWorkspaces: () => [{ id: 'ws-a-id', name: 'ws-a' }, { id: 'ws-b-id', name: 'ws-b' }],
    getHarnesses: () => ['Copilot', 'Claude'],
    getCodeProduction: () => codeProduction,
    getConsumption: () => consumption,
    getAiCredits: () => aiCredits,
    getAntiPatterns: () => antiPatterns,
    getConfigHealth: () => configHealth,
    getContextManagement: () => contextManagement,
    getContextRangeAvailability: () => contextRangeAvailability,
    getFlowState: () => flowState,
    getWorkLifeBalance: () => workLifeBalance,
    getInsights: () => insights,
    getSessions: (_page, _size, _filter) => ({ sessions: sessionSample }),
    getWorkspaceContextSessions: () => ({ workspaceName: '', estimatedContextWindow: 0, thresholds: { optimalUtilization: 60, limitedUtilization: 80, adaptive: true, sampleSize: 0 }, sessions: [] }),
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('buildSyncSnapshot', () => {
  it('sets schemaVersion to 1 and generatedAt as ISO string', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), {
      userId: 'user-42',
      generatedAt: '2026-06-15T10:00:00.000Z',
    });

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.generatedAt).toBe('2026-06-15T10:00:00.000Z');
  });

  it('converts a Date generatedAt to ISO string', () => {
    const d = new Date('2026-06-15T10:00:00.000Z');
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u', generatedAt: d });
    expect(snapshot.generatedAt).toBe('2026-06-15T10:00:00.000Z');
  });

  it('uses a current timestamp when generatedAt is omitted', () => {
    const before = Date.now();
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    const after = Date.now();
    const ts = new Date(snapshot.generatedAt).getTime();
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it('includes userId in the snapshot', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'admin-007' });
    expect(snapshot.userId).toBe('admin-007');
  });

  it('omits area when not provided', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    expect('area' in snapshot).toBe(false);
  });

  it('includes area when provided', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u', area: 'eu-west' });
    expect(snapshot.area).toBe('eu-west');
  });

  it('builds the inventory from getWorkspaces and getHarnesses', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    expect(snapshot.inventory.workspaces).toEqual([
      { id: 'ws-a-id', name: 'ws-a' },
      { id: 'ws-b-id', name: 'ws-b' },
    ]);
    expect(snapshot.inventory.harnesses).toEqual(['Copilot', 'Claude']);
  });

  it('passes the filter through and sets an empty filter as default', () => {
    const snap1 = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    expect(snap1.filter).toEqual({});

    const filter = { fromDate: '2026-05-01', toDate: '2026-05-31' };
    const snap2 = buildSyncSnapshot(makeAnalyzer(), { userId: 'u', filter });
    expect(snap2.filter).toEqual(filter);
  });

  it('passes the filter to all analyzer getter calls', () => {
    const filter = { workspaceId: 'ws-a-id' };
    const spies: Record<string, unknown[][]> = {};
    const proxied = makeAnalyzer();

    for (const key of ['getStats', 'getDailyActivity', 'getWorkspaceBreakdown', 'getHarnessBreakdown', 'getCodeProduction', 'getConsumption', 'getAiCredits', 'getAntiPatterns', 'getContextManagement', 'getContextRangeAvailability', 'getFlowState', 'getWorkLifeBalance', 'getInsights'] as const) {
      const original = proxied[key] as (...args: unknown[]) => unknown;
      spies[key] = [];
      (proxied as unknown as Record<string, unknown>)[key] = (...args: unknown[]) => {
        spies[key].push(args);
        return original(...args);
      };
    }

    buildSyncSnapshot(proxied, { userId: 'u', filter });

    for (const key of Object.keys(spies)) {
      const calls = spies[key];
      expect(calls.length, `${key} should be called once`).toBe(1);
      expect(calls[0][0], `${key} should receive the filter`).toEqual(filter);
    }
  });

  it('contains all required metrics fields', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    const m = snapshot.metrics;

    expect(m.stats).toBeDefined();
    expect(m.dailyActivity).toBeDefined();
    expect(m.workspaceBreakdown).toBeDefined();
    expect(m.harnessBreakdown).toBeDefined();
    expect(m.codeProduction).toBeDefined();
    expect(m.consumption).toBeDefined();
    expect(m.aiCredits).toBeDefined();
    expect(m.antiPatterns).toBeDefined();
    expect(m.configHealth).toBeDefined();
    expect(m.configHealthByRange).toBeDefined();
    expect(m.contextManagement).toBeDefined();
    expect(m.contextRangeAvailability).toBeDefined();
    expect(m.flowState).toBeDefined();
    expect(m.workLifeBalance).toBeDefined();
    expect(m.insights).toBeDefined();
  });

  it('pre-computes configHealthByRange for every standard range with a clamped fromDate', () => {
    const filters: Array<Record<string, unknown> | undefined> = [];
    const analyzer = makeAnalyzer({
      getConfigHealth: (f) => { filters.push(f as Record<string, unknown> | undefined); return configHealth; },
    });

    const snapshot = buildSyncSnapshot(analyzer, { userId: 'u' });

    // One bucket per standard range, keyed by "days back" ("0" = all time).
    expect(Object.keys(snapshot.metrics.configHealthByRange).sort()).toEqual(['0', '180', '30', '365', '90']);
    // configHealth mirrors the "all time" bucket.
    expect(snapshot.metrics.configHealth).toBe(snapshot.metrics.configHealthByRange['0']);

    // getConfigHealth is called once per range, each with a fromDate that is
    // never earlier than the token-data cutoff.
    expect(filters).toHaveLength(5);
    for (const f of filters) {
      expect(typeof f?.fromDate).toBe('string');
      expect(f?.fromDate as string >= '2026-04-01').toBe(true);
    }
  });

  it('accepts null workLifeBalance (empty data scenario)', () => {
    const analyzer = makeAnalyzer({ getWorkLifeBalance: () => null });
    const snapshot = buildSyncSnapshot(analyzer, { userId: 'u' });
    expect(snapshot.metrics.workLifeBalance).toBeNull();
  });

  it('includes sessionsSample from getSessions page 1', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), { userId: 'u' });
    expect(snapshot.sessionsSample).toEqual(sessionSample);
  });

  it('produces a valid payload even when there are no sessions', () => {
    const emptyAnalyzer = makeAnalyzer({
      getWorkspaces: () => [],
      getHarnesses: () => [],
      getStats: () => ({ totalSessions: 0, totalRequests: 0, totalWorkspaces: 0 }),
      getSessions: () => ({ sessions: [] }),
    });

    const snapshot = buildSyncSnapshot(emptyAnalyzer, { userId: 'u' });

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.inventory.workspaces).toHaveLength(0);
    expect(snapshot.inventory.harnesses).toHaveLength(0);
    expect(snapshot.metrics.stats.totalSessions).toBe(0);
    expect(snapshot.sessionsSample).toHaveLength(0);
  });

  it('strips extra workspace fields (only id and name in inventory)', () => {
    const analyzer = makeAnalyzer({
      getWorkspaces: () => [{ id: 'x', name: 'X', recent: true, harnesses: ['Copilot'] }],
    });
    const snapshot = buildSyncSnapshot(analyzer, { userId: 'u' });
    expect(snapshot.inventory.workspaces[0]).toEqual({ id: 'x', name: 'X' });
    expect(Object.keys(snapshot.inventory.workspaces[0])).toHaveLength(2);
  });

  it('snapshot is serialisable to JSON without loss', () => {
    const snapshot = buildSyncSnapshot(makeAnalyzer(), {
      userId: 'u',
      generatedAt: '2026-06-15T10:00:00.000Z',
    });
    const roundTripped = JSON.parse(JSON.stringify(snapshot));
    expect(roundTripped).toEqual(snapshot);
  });
});
