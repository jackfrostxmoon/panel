/**
 * Client-side persistence for the Sources page benchmark results.
 *
 * The live benchmark is expensive (one upstream `latest(1)` per source), so
 * the last outcome is cached per browser and restored across full reloads.
 * Stored values are validated field by field; anything unexpected falls back
 * to an empty state instead of corrupting the page.
 */

import type { DetailedSourceHealth, SourceBenchmarkResult } from '../api/client';

export const SOURCE_BENCHMARK_STORAGE_KEY = 'panel-sources:benchmark:v1';

/** Local preference for the opt-in auto-benchmark on Sources page open. */
export const SOURCE_AUTO_BENCHMARK_STORAGE_KEY = 'panel-sources:auto-benchmark:v1';

/** Results older than this are flagged stale in the "Last benchmark" line. */
export const SOURCE_BENCHMARK_STALE_MS = 10 * 60 * 1000;

/**
 * Minimum recent image errors before the passive stats call a source
 * degraded. A single transient blip must not flag a source, but repeated
 * failures do.
 */
export const IMAGE_ERROR_THRESHOLD = 3;

/** Derived source status shared by row pills, filter counts, and diagnostics. */
export type SourceStatus = 'up' | 'down' | 'degraded' | 'not-checked' | 'disabled';

export interface SourceStatusInput {
  enabled: boolean;
  probe: SourceBenchmarkResult | null;
  imageBlocked: number;
  imageErrors: number;
}

/**
 * Status precedence: disabled → benchmark result → passive image signal →
 * not checked. Kept pure so the pill, summary/filter counts, and copied
 * diagnostics cannot disagree.
 */
export function sourceStatus({
  enabled,
  probe,
  imageBlocked,
  imageErrors,
}: SourceStatusInput): SourceStatus {
  if (!enabled) return 'disabled';
  if (probe) return probe.ok ? 'up' : 'down';
  if (imageBlocked > 0 || imageErrors >= IMAGE_ERROR_THRESHOLD) return 'degraded';
  return 'not-checked';
}

export interface PersistedSourceBenchmark {
  checkedAt: string | null;
  results: Record<string, SourceBenchmarkResult>;
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** Structural check for one cached benchmark row. */
export function isSourceBenchmarkResult(value: unknown): value is SourceBenchmarkResult {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.name === 'string' &&
    row.name.length > 0 &&
    typeof row.label === 'string' &&
    typeof row.baseUrl === 'string' &&
    typeof row.enabled === 'boolean' &&
    typeof row.ok === 'boolean' &&
    isNullableNumber(row.latencyMs) &&
    isNullableNumber(row.items) &&
    isNullableString(row.errorCode) &&
    isNullableString(row.errorMessage) &&
    typeof row.checkedAt === 'string'
  );
}

/** Load the cached benchmark state, or an empty state when absent/invalid. */
export function loadBenchmarkState(): PersistedSourceBenchmark {
  try {
    const raw = localStorage.getItem(SOURCE_BENCHMARK_STORAGE_KEY);
    if (!raw) return { checkedAt: null, results: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { checkedAt: null, results: {} };
    const stored = parsed as { checkedAt?: unknown; results?: unknown };
    const checkedAt =
      typeof stored.checkedAt === 'string' && !Number.isNaN(Date.parse(stored.checkedAt))
        ? stored.checkedAt
        : null;
    const results: Record<string, SourceBenchmarkResult> = {};
    if (stored.results && typeof stored.results === 'object' && !Array.isArray(stored.results)) {
      for (const value of Object.values(stored.results)) {
        if (isSourceBenchmarkResult(value)) results[value.name] = value;
      }
    }
    return { checkedAt, results };
  } catch {
    return { checkedAt: null, results: {} };
  }
}

/** Persist the merged benchmark state. Best-effort — storage can be disabled. */
export function saveBenchmarkState(state: PersistedSourceBenchmark): void {
  try {
    localStorage.setItem(SOURCE_BENCHMARK_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private mode / quota / disabled storage: never block the UI.
  }
}

/** True when the last benchmark predates the staleness window. */
export function isBenchmarkStale(checkedAt: string | null, now = Date.now()): boolean {
  if (!checkedAt) return false;
  const time = Date.parse(checkedAt);
  if (Number.isNaN(time)) return false;
  return now - time >= SOURCE_BENCHMARK_STALE_MS;
}

/** Auto-benchmark-on-open preference. Default OFF — the live probe is expensive. */
export function loadAutoBenchmarkEnabled(): boolean {
  try {
    return localStorage.getItem(SOURCE_AUTO_BENCHMARK_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Persist the auto-benchmark preference. Best-effort — storage can be disabled. */
export function saveAutoBenchmarkEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SOURCE_AUTO_BENCHMARK_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Private mode / quota / disabled storage: never block the UI.
  }
}

export interface AutoBenchmarkCheck {
  enabled: boolean;
  probing: boolean;
  enabledSourceNames: readonly string[];
  results: Readonly<Record<string, SourceBenchmarkResult>>;
  now?: number;
}

/**
 * True only when auto-benchmark is opted in, no probe is running, there is at
 * least one enabled source, and some enabled source is missing a result or has
 * a stale one. Pure so the page effect can re-check against the wall clock.
 */
export function shouldAutoBenchmark({
  enabled,
  probing,
  enabledSourceNames,
  results,
  now = Date.now(),
}: AutoBenchmarkCheck): boolean {
  if (!enabled || probing || enabledSourceNames.length === 0) return false;
  return enabledSourceNames.some((name) => {
    const row = results[name];
    if (!row) return true;
    return isBenchmarkStale(row.checkedAt, now);
  });
}

export interface SourceDiagnosticsInput {
  sources: DetailedSourceHealth[];
  results: Record<string, SourceBenchmarkResult>;
  hidden: ReadonlySet<string>;
  checkedAt: string | null;
  /** Oldest row timestamp used for the stale flag; defaults to checkedAt. */
  staleCheckedAt?: string | null;
  healthUpdatedAt: number | null | undefined;
  now?: number;
}

/**
 * Build the pretty-printed diagnostics report copied from the Sources header:
 * page freshness plus one merged entry per configured source in display order.
 */
export function buildSourceDiagnostics({
  sources,
  results,
  hidden,
  checkedAt,
  staleCheckedAt,
  healthUpdatedAt,
  now = Date.now(),
}: SourceDiagnosticsInput): string {
  const report = {
    generatedAt: new Date(now).toISOString(),
    checkedAt,
    stale: isBenchmarkStale(staleCheckedAt ?? checkedAt, now),
    healthUpdatedAt:
      typeof healthUpdatedAt === 'number' && healthUpdatedAt > 0
        ? new Date(healthUpdatedAt).toISOString()
        : null,
    sources: sources.map((source) => {
      const probe = results[source.name] ?? null;
      return {
        name: source.name,
        label: source.label,
        baseUrl: source.baseUrl,
        enabled: source.enabled,
        hidden: hidden.has(source.name),
        status: sourceStatus({
          enabled: source.enabled,
          probe,
          imageBlocked: source.imageBlocked,
          imageErrors: source.imageErrors,
        }),
        telemetry: {
          requests: source.requests,
          errors: source.errors,
          avgLatencyMs: source.avgLatencyMs,
          lastLatencyMs: source.lastLatencyMs,
          lastRequestAt: source.lastRequestAt,
          imageAttempts: source.imageAttempts,
          imageErrors: source.imageErrors,
          imageBlocked: source.imageBlocked,
          imageLastFailureAt: source.imageLastFailureAt,
        },
        benchmark: probe,
      };
    }),
  };
  return JSON.stringify(report, null, 2);
}
