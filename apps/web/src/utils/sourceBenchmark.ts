/**
 * Client-side persistence for the Sources page benchmark results.
 *
 * The live benchmark is expensive (one upstream `latest(1)` per source), so
 * the last outcome is cached per browser and restored across full reloads.
 * Stored values are validated field by field; anything unexpected falls back
 * to an empty state instead of corrupting the page.
 */

import type { SourceBenchmarkResult } from '../api/client';

export const SOURCE_BENCHMARK_STORAGE_KEY = 'panel-sources:benchmark:v1';

/** Results older than this are flagged stale in the "Last benchmark" line. */
export const SOURCE_BENCHMARK_STALE_MS = 10 * 60 * 1000;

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
