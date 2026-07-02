/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Sync snapshot builder — pure function, no vscode dependency. */

import type {
  AiCreditData,
  AntiPatternData,
  CodeProductionData,
  ConsumptionData,
  DailyActivity,
  SessionListItem,
  StatsResult,
  WorkLifeBalanceResult,
  WorkspaceBreakdown,
} from './types/analytics-types';
import type { ContextManagementData, FlowStateData, WorkspaceContextSessionsData } from './types/context-types';
import type { ConfigHealthData } from './types/config-types';
import type { InsightsData } from './types/insights-types';
import type { DateFilter } from './types/session-types';
import { TOKEN_DATA_AVAILABLE_FROM } from './constants';

/** Number of sessions included in the snapshot sample (not a full dump). */
const SESSIONS_SAMPLE_SIZE = 50;

/**
 * Standard "days back" ranges offered by the Context Health range selector
 * (#ctxRangeBar in page-config.ts). `0` means "all time". The extension
 * pre-computes a full ConfigHealthData blob for each of these so the portal
 * backend can serve the exact same range-filtered view the extension shows,
 * instead of trying to re-slice a single all-time aggregate (which is
 * impossible for provision rates and scores).
 */
export const CONFIG_HEALTH_RANGE_DAYS = [30, 90, 180, 365, 0] as const;

/**
 * Build the DateFilter for a given "days back" range, mirroring
 * buildRangeFilter() in src/webview/page-config.ts exactly — including the
 * clamp to TOKEN_DATA_AVAILABLE_FROM — so the pre-computed buckets match what
 * the extension UI renders for the same button.
 */
function configHealthRangeFilter(base: DateFilter, days: number): DateFilter {
  const f: DateFilter = { ...base };
  if (days > 0) {
    const d = new Date();
    d.setDate(d.getDate() - days);
    f.fromDate = d.toISOString().slice(0, 10);
  }
  // The Context Health page is token-data sensitive: clamp the lower bound to
  // the cutoff so even "All time" excludes pre-cutoff sessions.
  if (!f.fromDate || f.fromDate < TOKEN_DATA_AVAILABLE_FROM) {
    f.fromDate = TOKEN_DATA_AVAILABLE_FROM;
  }
  return f;
}

/**
 * Inline type for getContextRangeAvailability — no named interface exists in the types barrel.
 * Mirrors the return type declared in Analyzer and RpcMethodMap.
 */
export interface ContextRangeAvailability {
  rangesWithTokens: number[];
  matchingSessions: number;
  sessionsWithRequestTokens: number;
  harnessesWithoutRequestTokens: string[];
}

/**
 * Versioned snapshot contract sent to the backend via POST /ingest.
 * This is the source of truth consumed by the dashboard domain.
 *
 * Snapshot represents full state (not incremental): each sync re-sends all
 * aggregated data. The backend deduplicates by contentHash / latest-per-user.
 */
export interface SyncSnapshot {
  /** Schema version — starts at 1; increment on breaking changes. */
  schemaVersion: 1;
  /** ISO timestamp; used for idempotency keying: (userId, generatedAt). */
  generatedAt: string;
  /** Identity sent to the backend to associate data with a user. */
  userId: string;
  /** Optional area hint; backend resolves the actual area server-side. */
  area?: string;
  /**
   * Optional content hash for deduplication. If absent, the backend computes it.
   * The extension may populate this to let the backend skip recomputation.
   */
  contentHash?: string;
  inventory: {
    workspaces: Array<{ id: string; name: string }>;
    harnesses: string[];
  };
  filter: DateFilter;
  metrics: {
    // — Overview (Dashboard) —
    stats: StatsResult;
    dailyActivity: DailyActivity;
    workspaceBreakdown: WorkspaceBreakdown;
    harnessBreakdown: { labels: string[]; sessions: number[]; requests: number[] };
    // — Output (Code Output + Token Usage; fork enables token reporting) —
    codeProduction: CodeProductionData;
    consumption: ConsumptionData;
    aiCredits: AiCreditData;
    // — Anti-Patterns —
    antiPatterns: AntiPatternData;
    // — Context Health —
    configHealth: ConfigHealthData;
    /**
     * Per-range pre-computed Context Health, keyed by "days back"
     * ("30" | "90" | "180" | "365" | "0" = all time). Each entry is a full
     * ConfigHealthData computed by the analyzer with the matching date filter,
     * so the portal backend serves range-accurate provision rates, scores and
     * workspace lists — identical to the extension UI — rather than re-slicing
     * a single all-time aggregate. See CONFIG_HEALTH_RANGE_DAYS.
     */
    configHealthByRange: Record<string, ConfigHealthData>;
    contextManagement: ContextManagementData;
    contextRangeAvailability: ContextRangeAvailability;
    /**
     * Per-workspace session details, keyed by workspaceId.
     * Populated for up to 15 workspaces (highest request volume), capped at
     * 100 sessions each. Allows the portal to show session-level context
     * health without a separate RPC round-trip.
     */
    workspaceContextSessions?: Record<string, WorkspaceContextSessionsData>;
    // — Auxiliary signals (overview / insights) —
    flowState: FlowStateData;
    workLifeBalance: WorkLifeBalanceResult | null;
    insights: InsightsData;
  };
  /** Limited sample of sessions — not a full dump. */
  sessionsSample: SessionListItem[];
}

/**
 * Duck-typed interface that buildSyncSnapshot requires from the Analyzer.
 * Mirrors the pattern of SummaryExportAnalyzer: only the getters we call.
 */
export interface SyncSnapshotAnalyzer {
  getStats(filter?: DateFilter): StatsResult;
  getDailyActivity(filter?: DateFilter): DailyActivity;
  getWorkspaceBreakdown(filter?: DateFilter): WorkspaceBreakdown;
  getHarnessBreakdown(filter?: DateFilter): { labels: string[]; sessions: number[]; requests: number[] };
  getWorkspaces(): { id: string; name: string; recent?: boolean; harnesses?: string[] }[];
  getHarnesses(): string[];
  getCodeProduction(filter?: DateFilter): CodeProductionData;
  getConsumption(filter?: DateFilter): ConsumptionData;
  getAiCredits(filter?: DateFilter): AiCreditData;
  getAntiPatterns(filter?: DateFilter): AntiPatternData;
  getConfigHealth(filter?: DateFilter): ConfigHealthData;
  getContextManagement(filter?: DateFilter): ContextManagementData;
  getContextRangeAvailability(filter?: DateFilter): ContextRangeAvailability;
  getWorkspaceContextSessions(workspaceId: string, filter?: DateFilter): WorkspaceContextSessionsData;
  getFlowState(filter?: DateFilter): FlowStateData;
  getWorkLifeBalance(filter?: DateFilter): WorkLifeBalanceResult | null;
  getInsights(filter?: DateFilter): InsightsData;
  getSessions(page: number, pageSize: number, filter?: DateFilter): { sessions: SessionListItem[] };
}

function toIsoString(value: string | Date | undefined): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  return value;
}

/**
 * Build a versioned SyncSnapshot from the analyzer's outputs.
 *
 * Pure function — no vscode dependency, safe to unit test in isolation.
 * Mirrors the pattern of buildSummaryExportFromAnalyzer.
 */
export function buildSyncSnapshot(
  analyzer: SyncSnapshotAnalyzer,
  opts: {
    userId: string;
    area?: string;
    filter?: DateFilter;
    generatedAt?: string | Date;
  },
): SyncSnapshot {
  const filter = opts.filter ?? {};
  const workspaces = analyzer.getWorkspaces().map(ws => ({ id: ws.id, name: ws.name }));
  const harnesses = analyzer.getHarnesses();
  const sessionPage = analyzer.getSessions(1, SESSIONS_SAMPLE_SIZE, filter);

  // Build per-workspace session details for the top 15 workspaces so the
  // portal can render session-level context health without a separate call.
  const MAX_WS = 15;
  const MAX_SESSIONS_PER_WS = 100;
  const contextMgmtData = analyzer.getContextManagement(filter);
  const workspaceContextSessions: Record<string, WorkspaceContextSessionsData> = {};
  const topWorkspaces = (contextMgmtData.workspaces ?? []).slice(0, MAX_WS);
  for (const ws of topWorkspaces) {
    try {
      const data = analyzer.getWorkspaceContextSessions(ws.workspaceId, filter);
      workspaceContextSessions[ws.workspaceId] = {
        ...data,
        sessions: data.sessions.slice(0, MAX_SESSIONS_PER_WS),
      };
    } catch {
      // Skip workspaces that fail — they will fall back to empty sessions in the portal.
    }
  }

  // Pre-compute Context Health for every standard range the selector offers.
  // This is the crux of range-accurate portal data: getConfigHealth() fully
  // recomputes activity, provision rates and scores from date-filtered
  // sessions, so one blob per range is the only faithful representation.
  const configHealthByRange: Record<string, ConfigHealthData> = {};
  for (const days of CONFIG_HEALTH_RANGE_DAYS) {
    configHealthByRange[String(days)] = analyzer.getConfigHealth(configHealthRangeFilter(filter, days));
  }

  const snapshot: SyncSnapshot = {
    schemaVersion: 1,
    generatedAt: toIsoString(opts.generatedAt),
    userId: opts.userId,
    inventory: { workspaces, harnesses },
    filter,
    metrics: {
      stats: analyzer.getStats(filter),
      dailyActivity: analyzer.getDailyActivity(filter),
      workspaceBreakdown: analyzer.getWorkspaceBreakdown(filter),
      harnessBreakdown: analyzer.getHarnessBreakdown(filter),
      codeProduction: analyzer.getCodeProduction(filter),
      consumption: analyzer.getConsumption(filter),
      aiCredits: analyzer.getAiCredits(filter),
      antiPatterns: analyzer.getAntiPatterns(filter),
      configHealth: configHealthByRange['0'],
      configHealthByRange,
      contextManagement: contextMgmtData,
      contextRangeAvailability: analyzer.getContextRangeAvailability(filter),
      workspaceContextSessions,
      flowState: analyzer.getFlowState(filter),
      workLifeBalance: analyzer.getWorkLifeBalance(filter),
      insights: analyzer.getInsights(filter),
    },
    sessionsSample: sessionPage.sessions,
  };

  if (opts.area !== undefined) {
    snapshot.area = opts.area;
  }

  return snapshot;
}
