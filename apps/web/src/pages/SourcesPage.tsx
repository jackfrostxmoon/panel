import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { SourceOrderSettings } from '@panel/shared';
import type { DetailedSourceHealth, SourceBenchmarkResult } from '../api/client';
import { useBenchmarkSources, useSaveSourceOrder, useSourceImageHealth, useSourceOrder } from '../api/hooks';
import { FilterSearchBar } from '../components/FilterSearchBar';
import { LogPanel } from '../components/LogPanel';
import { ErrorState } from '../components/StateView';
import { Switch } from '../components/Switch';
import { useToast } from '../components/Toast';
import { IconArrowLeft, IconExternal } from '../components/icons';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { log as rootLog } from '../lib/logger';
import { copyText } from '../utils/clipboard';
import { SOURCE_OPTIONS, effectiveHiddenSources, formatRelativeTime } from '../utils/format';
import { safeExternalUrl } from '../utils/safeExternalUrl';
import {
  IMAGE_ERROR_THRESHOLD,
  buildSourceDiagnostics,
  isBenchmarkStale,
  loadAutoBenchmarkEnabled,
  loadBenchmarkState,
  saveAutoBenchmarkEnabled,
  saveBenchmarkState,
  shouldAutoBenchmark,
  sourceStatus,
  type SourceStatus,
} from '../utils/sourceBenchmark';

/** Page-scoped log. Every trace line on this page carries this scope. */
const pageLog = rootLog.child('sources');

/** Per-row phase while a benchmark run is in flight. */
type RowProbeState = 'active' | 'queued' | 'done';

/** Filter chip keys: every status plus the hidden visibility flag. */
type SourceFilter = 'all' | SourceStatus | 'hidden';

/** Presentational sort modes; never persisted and never mutate display order. */
type SourceSort = 'display' | 'name' | 'status' | 'latency';

const STATUS_LABELS: Record<SourceStatus, string> = {
  up: 'Healthy',
  down: 'Down',
  degraded: 'Degraded',
  'not-checked': 'Not checked',
  disabled: 'Disabled',
};

const STATUS_PILL_CLASS: Record<SourceStatus, string | null> = {
  up: 'status-pill--up',
  down: 'status-pill--down',
  degraded: 'status-pill--hiatus',
  'not-checked': null,
  disabled: null,
};

/** Severity order for the Status sort: failures first, healthy last. */
const STATUS_SORT_RANK: Record<SourceStatus, number> = {
  down: 0,
  degraded: 1,
  'not-checked': 2,
  up: 3,
  disabled: 4,
};

const FILTER_CHIPS: readonly { key: SourceFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'up', label: 'Healthy' },
  { key: 'down', label: 'Down' },
  { key: 'degraded', label: 'Degraded' },
  { key: 'not-checked', label: 'Not checked' },
  { key: 'disabled', label: 'Disabled' },
  { key: 'hidden', label: 'Hidden' },
];

const REORDER_LOCKED_TITLE =
  'Reordering is disabled while a filter, search, or sort is active — clear filters and choose Display order';

const REORDER_BUSY_TITLE = 'Reordering is disabled while another operation is in progress';

/** Header progress line shown while a batch run is probing. */
interface RunProgress {
  current: number;
  total: number;
  activeLabel: string;
}

/** Inline confirmation bar shown after a successful order/visibility save. */
interface SaveNotice {
  kind: 'order' | 'visibility';
  message: string;
  snapshot: SourceOrderSettings;
}

/**
 * Sources: per-source health + on-demand live benchmark. The passive table
 * (`/api/health/detailed`) is polled in the background and never touches
 * the sources themselves; "Run benchmark" hits every enabled source's live
 * `latest(1)` listing. Benchmarking stays manual by default — the opt-in
 * "Auto-check stale sources on open" switch runs one sequential batch when
 * the page opens and any enabled source is missing or stale.
 *
 * Reached from the home page widget next to "Open cache settings".
 */
export function SourcesPage() {
  useDocumentTitle('Sources');
  const { toast } = useToast();
  const health = useSourceImageHealth();
  const benchmark = useBenchmarkSources();
  const [logPanelOpen, setLogPanelOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<SourceFilter>('all');
  const [searchText, setSearchText] = useState('');
  const [sortMode, setSortMode] = useState<SourceSort>('display');
  const [mountedAt] = useState(() => Date.now());
  const [initialBenchmark] = useState(loadBenchmarkState);
  const [results, setResults] = useState<Record<string, SourceBenchmarkResult>>(
    initialBenchmark.results,
  );
  const [checkedAt, setCheckedAt] = useState<string | null>(initialBenchmark.checkedAt);
  const [autoBenchmark, setAutoBenchmark] = useState(loadAutoBenchmarkEnabled);
  // The opt-in is evaluated once for this page open: toggling the switch mid-
  // session only affects the next visit, not an immediate probe.
  const autoBenchmarkOnOpen = useRef(autoBenchmark);
  const autoBenchmarkAttempted = useRef(false);
  // Latest merged results for async loops and persistence (state closures lag
  // across awaits in the sequential run).
  const resultsRef = useRef(initialBenchmark.results);
  /**
   * True for the whole sequential run. The mutation's `isPending` alone
   * can't guard it — it flickers false in the gap between one source's
   * request settling and the next starting, inviting a double run.
   */
  const [running, setRunning] = useState(false);
  const [activeSource, setActiveSource] = useState<string | null>(null);
  const [probeStates, setProbeStates] = useState<Record<string, RowProbeState>>({});
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [completionMessage, setCompletionMessage] = useState<string | null>(null);
  const stopRequested = useRef(false);
  const runningRef = useRef(false);
  const retryingRef = useRef(false);
  const probing = benchmark.isPending || running || retrying;
  // Re-render periodically so relative freshness ages without user input.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const telemetryUpdatedAt =
    health.dataUpdatedAt > 0 ? new Date(health.dataUpdatedAt).toISOString() : null;
  const telemetryAge = telemetryUpdatedAt ? formatRelativeTime(telemetryUpdatedAt) : '';

  /**
   * Display order editor. The saved order (pending mutation wins so rows
   * jump instantly) ranks the health rows; unsaved/unknown codes keep
   * their server relative order at the end. Persisted server-side to
   * `data/display/sources.json` — the source pills and the Latest/Search
   * default follow it.
   */
  const sourceOrderQuery = useSourceOrder();
  const saveSourceOrder = useSaveSourceOrder();
  const [orderError, setOrderError] = useState<string | null>(null);
  const [visibilityError, setVisibilityError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<SaveNotice | null>(null);
  const [dragOverName, setDragOverName] = useState<string | null>(null);
  const dragName = useRef<string | null>(null);
  const savedOrder = sourceOrderQuery.data?.order ?? [];
  const effectiveOrder =
    saveSourceOrder.isPending && saveSourceOrder.variables
      ? saveSourceOrder.variables.order
      : savedOrder;
  /**
   * Visibility toggle. Same pending-wins pattern as the order so the
   * switch flips instantly; persisted to the same `sources.json` file.
   * Display-only — hiding a source drops its pills and cards, the source
   * itself keeps working behind direct links.
   */
  const savedHidden = sourceOrderQuery.data?.hidden ?? [];
  const effectiveHiddenList =
    saveSourceOrder.isPending && saveSourceOrder.variables
      ? saveSourceOrder.variables.hidden
      : savedHidden;
  const effectiveHidden = useMemo(
    () => effectiveHiddenSources(effectiveHiddenList),
    [effectiveHiddenList],
  );
  /** Hiding the last visible source would brick every pill grid — the
   *  switch for it is disabled instead (the shared fail-open rule is the
   *  backstop for stale states). */
  const isLastVisible = (name: string): boolean =>
    !effectiveHidden.has(name) &&
    SOURCE_OPTIONS.every((option) => option.code === name || effectiveHidden.has(option.code));
  const rank = useMemo(
    () => new Map(effectiveOrder.map((code, i) => [code, i] as const)),
    [effectiveOrder],
  );
  const orderedSources = useMemo(
    () =>
      [...(health.data?.sources ?? [])].sort(
        (a, b) =>
          (rank.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.name) ?? Number.MAX_SAFE_INTEGER),
      ),
    // health.data?.sources is the only stable reference here; an inline
    // `?? []` fallback would re-mint on every render and re-sort each time.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [health.data?.sources, rank],
  );
  const hasResults = useMemo(
    () => orderedSources.some((source) => results[source.name] !== undefined),
    [orderedSources, results],
  );
  const enabledSourceCount = useMemo(
    () => orderedSources.filter((source) => source.enabled).length,
    [orderedSources],
  );
  const validRowTimes = orderedSources.flatMap((source) => {
    // Disabled sources are never probed by runAll/Retry, so a cached row for
    // one must not pin the page-level freshness badge to "stale" forever.
    if (!source.enabled) return [];
    const row = results[source.name];
    if (!row) return [];
    const ms = Date.parse(row.checkedAt);
    return Number.isNaN(ms) ? [] : [{ at: row.checkedAt, ms }];
  });
  const oldestRowCheckedAt =
    validRowTimes.length > 0
      ? validRowTimes.reduce((oldest, entry) => (entry.ms < oldest.ms ? entry : oldest)).at
      : null;
  const latestRowCheckedAt =
    validRowTimes.length > 0
      ? validRowTimes.reduce((latest, entry) => (entry.ms > latest.ms ? entry : latest)).at
      : null;
  // Display the freshest timestamp, but grade page freshness by the oldest
  // current row so a single-row retry cannot make stale rows look fresh.
  const displayCheckedAt = latestRowCheckedAt ?? checkedAt;
  const freshnessCheckedAt = oldestRowCheckedAt ?? checkedAt;
  const benchmarkStale = isBenchmarkStale(freshnessCheckedAt, clock);
  const benchmarkAge = freshnessCheckedAt ? formatRelativeTime(freshnessCheckedAt) : '';

  /**
   * Counts + per-source status derived once from the full ordered list so the
   * filter chips, pills, and diagnostics cannot diverge. Filters and sorting
   * below only project this list — orderedSources and the saved order stay
   * untouched.
   */
  const sourceStats = useMemo(() => {
    const counts: Record<SourceStatus, number> = {
      up: 0,
      down: 0,
      degraded: 0,
      'not-checked': 0,
      disabled: 0,
    };
    let hiddenCount = 0;
    const statuses = new Map<string, SourceStatus>();
    for (const source of orderedSources) {
      const status = sourceStatus({
        enabled: source.enabled,
        probe: results[source.name] ?? null,
        imageBlocked: source.imageBlocked,
        imageErrors: source.imageErrors,
      });
      statuses.set(source.name, status);
      counts[status] += 1;
      if (effectiveHidden.has(source.name)) hiddenCount += 1;
    }
    return { counts, hiddenCount, statuses, all: orderedSources.length };
  }, [orderedSources, results, effectiveHidden]);

  const filtersActive =
    statusFilter !== 'all' || searchText.trim().length > 0 || sortMode !== 'display';
  const reorderLocked = filtersActive || probing || saveSourceOrder.isPending;

  const visibleSources = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    const rows = orderedSources.flatMap((source, index) => {
      const status = sourceStats.statuses.get(source.name) ?? 'not-checked';
      if (statusFilter === 'hidden') {
        if (!effectiveHidden.has(source.name)) return [];
      } else if (statusFilter !== 'all' && status !== statusFilter) {
        return [];
      }
      if (needle) {
        const haystack = `${source.label} ${source.name} ${source.baseUrl} ${STATUS_LABELS[status]} ${status}`.toLowerCase();
        if (!haystack.includes(needle)) return [];
      }
      return [{ source, index, status }];
    });
    if (sortMode === 'display') return rows;
    rows.sort((a, b) => {
      let diff = 0;
      if (sortMode === 'name') {
        diff = a.source.label.localeCompare(b.source.label, undefined, { sensitivity: 'base' });
      } else if (sortMode === 'status') {
        diff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
      } else {
        const aLatency = results[a.source.name]?.latencyMs ?? null;
        const bLatency = results[b.source.name]?.latencyMs ?? null;
        if (aLatency === null && bLatency === null) diff = 0;
        else if (aLatency === null) diff = 1;
        else if (bLatency === null) diff = -1;
        else diff = aLatency - bLatency;
      }
      return diff !== 0 ? diff : a.index - b.index;
    });
    return rows;
  }, [orderedSources, sourceStats, statusFilter, searchText, sortMode, effectiveHidden, results]);

  /** Merge one benchmark response into the per-source result map. */
  function absorb(data: { checkedAt: string; results: SourceBenchmarkResult[] }) {
    const merged = data.results.map((row) => row.name);
    pageLog.debug('absorb', {
      checkedAt: data.checkedAt,
      returned: data.results.length,
      sources: merged,
      ok: data.results.filter((r) => r.ok).length,
      down: data.results.filter((r) => !r.ok).map((r) => r.name),
    });
    const knownNames = new Set(orderedSources.map((source) => source.name));
    const nextResults: Record<string, SourceBenchmarkResult> = {};
    for (const [name, row] of Object.entries(resultsRef.current)) {
      if (knownNames.has(name)) nextResults[name] = row;
    }
    for (const row of data.results) {
      if (knownNames.has(row.name)) nextResults[row.name] = row;
    }
    const nextCheckedAt = Object.keys(nextResults).length > 0 ? data.checkedAt : null;
    resultsRef.current = nextResults;
    setCheckedAt(nextCheckedAt);
    setResults(nextResults);
    saveBenchmarkState({ checkedAt: nextCheckedAt, results: nextResults });
  }

  /** Persist the opt-in auto-benchmark-on-open preference. */
  function toggleAutoBenchmark(next: boolean) {
    setAutoBenchmark(next);
    saveAutoBenchmarkEnabled(next);
    pageLog.info('auto benchmark setting changed', { enabled: next });
  }

  async function runAll() {
    if (probing || runningRef.current || orderedSources.length === 0) {
      // Both guards are silent no-ops for the user, so they get a trace line —
      // this is the first thing to check when "Run benchmark" appears dead.
      pageLog.warn('run rejected', {
        reason: probing ? 'a run is already in progress' : 'no sources to probe',
        probing,
        sourceCount: orderedSources.length,
      });
      return;
    }
    // Disabled sources are skipped client-side: never spend a live probe on
    // a source the user has switched off.
    const enabledSources = orderedSources.filter((s) => s.enabled);
    if (enabledSources.length === 0) {
      pageLog.warn('run rejected', {
        reason: 'no enabled sources to probe',
        probing,
        sourceCount: orderedSources.length,
      });
      return;
    }
    // Clear any previous single-probe error before the batch starts; per-probe
    // failures are absorbed as Down rows and must not leave the global banner up.
    setCompletionMessage(null);
    benchmark.reset();
    const plan = enabledSources.map((s) => s.name);
    const firstSource = enabledSources[0];
    const runStartedAt = performance.now();
    pageLog.info('benchmark run start', {
      total: plan.length,
      // The order the probes fire in — this is the arrangement the user set.
      plan,
      enabled: plan,
      disabled: orderedSources.filter((s) => !s.enabled).map((s) => s.name),
      reRun: hasResults,
    });
    runningRef.current = true;
    stopRequested.current = false;
    setStopping(false);
    setRunning(true);
    setProbeStates(
      Object.fromEntries(plan.map((name, i) => [name, i === 0 ? 'active' : 'queued'])),
    );
    setActiveSource(plan[0] ?? null);
    setProgress(
      firstSource
        ? { current: 1, total: plan.length, activeLabel: firstSource.label }
        : null,
    );
    let completed = 0;
    try {
      // One source at a time: a single fan-out request puts the slowest
      // source's wall time (plus the upstream thundering herd) on one HTTP
      // response, which the server/proxy can hang up on. Sequential probes
      // stay small, paint rows progressively, and isolate failures — a sick
      // source records a Down row instead of sinking the whole run.
      //
      // Probed in the displayed order, so the run follows the arrangement
      // the user set with the grip/↑↓ (rows paint top-down in probe order).
      for (const [index, source] of enabledSources.entries()) {
        // Stop is checked at loop boundaries: the in-flight probe always
        // settles first so already-collected results stay valid.
        if (stopRequested.current) {
          pageLog.info('benchmark run stopped', {
            completed,
            total: plan.length,
            remaining: plan.slice(index),
          });
          break;
        }
        setActiveSource(source.name);
        setProbeStates((prev) => ({ ...prev, [source.name]: 'active' }));
        setProgress({ current: index + 1, total: plan.length, activeLabel: source.label });
        const probeStartedAt = performance.now();
        pageLog.debug('probe start', {
          index: index + 1,
          total: plan.length,
          source: source.name,
          enabled: source.enabled,
        });
        try {
          absorb(await benchmark.mutateAsync(source.name));
          pageLog.debug('probe done', {
            index: index + 1,
            total: plan.length,
            source: source.name,
            durationMs: Math.round(performance.now() - probeStartedAt),
          });
        } catch (error) {
          pageLog.warn('probe request threw — recording a synthetic Down row', {
            index: index + 1,
            total: plan.length,
            source: source.name,
            durationMs: Math.round(performance.now() - probeStartedAt),
            message: error instanceof Error ? error.message : String(error),
          });
          const at = new Date().toISOString();
          absorb({
            checkedAt: at,
            results: [
              {
                name: source.name,
                label: source.label,
                baseUrl: source.baseUrl,
                enabled: source.enabled,
                ok: false,
                latencyMs: null,
                items: null,
                errorCode: 'NETWORK_ERROR',
                errorMessage: error instanceof Error ? error.message : 'Probe request failed.',
                checkedAt: at,
              },
            ],
          });
        }
        completed += 1;
        setProbeStates((prev) => ({ ...prev, [source.name]: 'done' }));
      }
      const currentResults = resultsRef.current;
      const latencies = enabledSources
        .map((s) => currentResults[s.name]?.latencyMs)
        .filter((ms): ms is number => ms !== null && ms !== undefined);
      pageLog.info('benchmark run finished', {
        total: plan.length,
        durationMs: Math.round(performance.now() - runStartedAt),
        ok: plan.filter((name) => currentResults[name]?.ok).length,
        down: plan.filter((name) => currentResults[name] && !currentResults[name]?.ok),
        slowest: latencies.length > 0 ? Math.max(...latencies) : null,
        stopped: stopRequested.current,
      });
    } finally {
      const stopped = stopRequested.current;
      runningRef.current = false;
      stopRequested.current = false;
      setRunning(false);
      setStopping(false);
      setActiveSource(null);
      setProbeStates({});
      setProgress(null);
      // The batch absorbs per-source failures into Down rows; clear any
      // mutation error so a finished batch never leaves a contradictory
      // global "Benchmark failed" banner behind.
      benchmark.reset();
      const finalResults = resultsRef.current;
      const okCount = plan.filter((name) => finalResults[name]?.ok).length;
      const downCount = plan.filter((name) => finalResults[name] && !finalResults[name]?.ok).length;
      setCompletionMessage(
        stopped
          ? `Benchmark stopped after ${completed} of ${plan.length} sources.`
          : `Benchmark finished: ${okCount} healthy, ${downCount} down.`,
      );
      pageLog.debug('running flag cleared');
    }
  }

  /** Cancel the remaining probes of a batch run after the current one settles. */
  function stopBenchmark() {
    if (!running || stopping) return;
    stopRequested.current = true;
    setStopping(true);
    pageLog.info('benchmark stop requested', {
      active: activeSource,
      current: progress?.current ?? null,
      total: progress?.total ?? null,
    });
  }

  async function retryOne(name: string) {
    if (probing || retryingRef.current) {
      pageLog.warn('retry ignored — a probe is already in flight', { source: name });
      return;
    }
    const startedAt = performance.now();
    pageLog.info('single-source probe', { source: name });
    // Synchronous guard for same-frame double clicks; render state can lag.
    retryingRef.current = true;
    setRetrying(true);
    setCompletionMessage(null);
    // Clear a previous error so the banner only reflects this probe's outcome.
    benchmark.reset();
    setActiveSource(name);
    setProbeStates({ [name]: 'active' });
    try {
      absorb(await benchmark.mutateAsync(name));
      pageLog.info('single-source probe finished', {
        source: name,
        durationMs: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      // Record a synthetic Down row like runAll does, then clear the mutation
      // error so a failed retry surfaces on the row instead of an unhandled
      // rejection or a misleading global "Benchmark failed" banner.
      pageLog.error('single-source probe failed', {
        source: name,
        durationMs: Math.round(performance.now() - startedAt),
        message: error instanceof Error ? error.message : String(error),
      });
      const source = orderedSources.find((entry) => entry.name === name);
      if (source) {
        const at = new Date().toISOString();
        absorb({
          checkedAt: at,
          results: [
            {
              name: source.name,
              label: source.label,
              baseUrl: source.baseUrl,
              enabled: source.enabled,
              ok: false,
              latencyMs: null,
              items: null,
              errorCode: 'NETWORK_ERROR',
              errorMessage: error instanceof Error ? error.message : 'Probe request failed.',
              checkedAt: at,
            },
          ],
        });
      }
      benchmark.reset();
    } finally {
      retryingRef.current = false;
      setRetrying(false);
      setActiveSource(null);
      setProbeStates({});
    }
  }

  function persistOrder(next: string[], successMessage = 'Source order saved') {
    if (saveSourceOrder.isPending || probing) {
      pageLog.warn('persist order ignored — another operation is in progress', {
        next,
        saving: saveSourceOrder.isPending,
        probing,
      });
      return;
    }
    setOrderError(null);
    setSaveNotice(null);
    // Save the normalized hidden list (known codes subject to fail-open), never
    // the raw file contents, so a stale/all-hidden file cannot poison writes.
    const previous: SourceOrderSettings = {
      order: [...effectiveOrder],
      hidden: [...effectiveHidden],
    };
    pageLog.debug('persist order', {
      next,
      changed: next.join(',') !== effectiveOrder.join(','),
    });
    saveSourceOrder.mutate(
      { order: next, hidden: [...effectiveHidden] },
      {
        onError: (error) => {
          const message = error instanceof Error ? error.message : 'Could not save source order.';
          pageLog.error('persist order failed', { next, message });
          setOrderError(message);
        },
        onSuccess: (saved) => {
          pageLog.debug('persist order settled', { requested: next, saved: saved.order });
          setSaveNotice({ kind: 'order', message: successMessage, snapshot: previous });
        },
      },
    );
  }

  /** Flip one source's visibility, then auto-save (order untouched). */
  function toggleVisibility(name: string, visible: boolean) {
    if (saveSourceOrder.isPending || probing) {
      pageLog.warn('visibility toggle ignored — a save is still in flight', { source: name, visible });
      return;
    }
    setVisibilityError(null);
    setSaveNotice(null);
    const previous: SourceOrderSettings = {
      order: [...effectiveOrder],
      hidden: [...effectiveHidden],
    };
    const nextHidden = new Set(effectiveHidden);
    if (visible) nextHidden.delete(name);
    else nextHidden.add(name);
    const next = [...nextHidden];
    pageLog.debug('persist visibility', { source: name, visible, next });
    saveSourceOrder.mutate(
      { order: [...effectiveOrder], hidden: next },
      {
        onError: (error) => {
          const message = error instanceof Error ? error.message : 'Could not save source visibility.';
          pageLog.error('persist visibility failed', { next, message });
          setVisibilityError(message);
        },
        onSuccess: (saved) => {
          pageLog.debug('persist visibility settled', { requested: next, saved: saved.hidden });
          setSaveNotice({ kind: 'visibility', message: 'Source visibility saved', snapshot: previous });
        },
      },
    );
  }

  /** Show every source again (hidden: []), preserving the saved order. */
  function showAllVisible() {
    if (saveSourceOrder.isPending || probing) {
      pageLog.warn('show all ignored — a save is still in flight');
      return;
    }
    if (effectiveHidden.size === 0) return;
    setVisibilityError(null);
    setSaveNotice(null);
    const previous: SourceOrderSettings = {
      order: [...effectiveOrder],
      hidden: [...effectiveHidden],
    };
    pageLog.debug('persist visibility', { source: '(all)', visible: true, next: [] });
    saveSourceOrder.mutate(
      { order: [...effectiveOrder], hidden: [] },
      {
        onError: (error) => {
          const message = error instanceof Error ? error.message : 'Could not save source visibility.';
          pageLog.error('persist visibility failed', { next: [], message });
          setVisibilityError(message);
        },
        onSuccess: (saved) => {
          pageLog.debug('persist visibility settled', { requested: [], saved: saved.hidden });
          setSaveNotice({ kind: 'visibility', message: 'All sources shown', snapshot: previous });
        },
      },
    );
  }

  /** Copy the merged diagnostics report (page freshness + per-source state). */
  async function copyDiagnostics() {
    const report = buildSourceDiagnostics({
      sources: orderedSources,
      results,
      hidden: effectiveHidden,
      checkedAt: displayCheckedAt,
      staleCheckedAt: freshnessCheckedAt,
      healthUpdatedAt: health.dataUpdatedAt,
      now: Date.now(),
    });
    const copied = await copyText(report);
    toast(copied ? 'Source diagnostics copied' : 'Could not copy diagnostics', copied ? 'success' : 'error');
  }

  /** Copy the failure details for one Down row without the full report. */
  async function copyRowError(source: DetailedSourceHealth, probe: SourceBenchmarkResult) {
    const report = JSON.stringify(
      {
        name: source.name,
        label: source.label,
        baseUrl: source.baseUrl,
        errorCode: probe.errorCode,
        errorMessage: probe.errorMessage,
        latencyMs: probe.latencyMs,
        checkedAt: probe.checkedAt,
      },
      null,
      2,
    );
    const copied = await copyText(report);
    toast(
      copied ? `Copied ${source.label} error` : `Could not copy ${source.label} error`,
      copied ? 'success' : 'error',
    );
  }

  /** Reset presentational filter, search, and sort (never touches saved order). */
  function clearFilters() {
    setStatusFilter('all');
    setSearchText('');
    setSortMode('display');
  }

  /** Restore the {order, hidden} snapshot captured before the last save. */
  function undoLastSave() {
    if (!saveNotice || saveSourceOrder.isPending || probing) return;
    const { kind, snapshot } = saveNotice;
    setOrderError(null);
    setVisibilityError(null);
    pageLog.debug('undo save', { kind, order: snapshot.order, hidden: snapshot.hidden });
    saveSourceOrder.mutate(
      { order: [...snapshot.order], hidden: [...snapshot.hidden] },
      {
        onError: (error) => {
          const message = error instanceof Error ? error.message : 'Could not save source changes.';
          pageLog.error('undo save failed', { kind, message });
          if (kind === 'visibility') setVisibilityError(message);
          else setOrderError(message);
        },
        onSuccess: (saved) => {
          pageLog.debug('undo save settled', { kind, order: saved.order, hidden: saved.hidden });
          setSaveNotice(null);
        },
      },
    );
  }

  /** Move one source by delta in the displayed order, then auto-save. */
  function moveSource(name: string, delta: -1 | 1) {
    if (filtersActive) {
      pageLog.warn('move ignored — reordering is locked by active filters or sort', {
        source: name,
        delta,
      });
      return;
    }
    if (probing) {
      pageLog.warn('move ignored — a benchmark run is in progress', { source: name, delta });
      return;
    }
    if (saveSourceOrder.isPending) {
      pageLog.warn('move ignored — an order save is still in flight', { source: name, delta });
      return;
    }
    const codes = orderedSources.map((s) => s.name);
    const from = codes.indexOf(name);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= codes.length) {
      pageLog.debug('move out of range', { source: name, delta, from, to, count: codes.length });
      return;
    }
    const next = [...codes];
    const [moved] = next.splice(from, 1);
    if (moved !== undefined) next.splice(to, 0, moved);
    pageLog.debug('move', { source: name, delta, from, to, next });
    persistOrder(next);
  }

  /** Drop the dragged source before the drop target, then auto-save. */
  function dropOn(name: string) {
    const from = dragName.current;
    dragName.current = null;
    setDragOverName(null);
    if (filtersActive || !from || from === name || saveSourceOrder.isPending || probing) {
      pageLog.debug('drop ignored', {
        dragged: from,
        target: name,
        locked: filtersActive,
        saving: saveSourceOrder.isPending,
        probing,
      });
      return;
    }
    const codes = orderedSources.map((s) => s.name);
    const fromIdx = codes.indexOf(from);
    const targetIdx = codes.indexOf(name);
    if (fromIdx < 0 || targetIdx < 0) {
      pageLog.warn('drop could not resolve indices', { dragged: from, target: name, fromIdx, targetIdx });
      return;
    }
    const next = codes.filter((c) => c !== from);
    // Post-removal coordinates: a downward move shifts the target up one.
    next.splice(fromIdx < targetIdx ? targetIdx - 1 : targetIdx, 0, from);
    pageLog.debug('drop', { dragged: from, target: name, fromIdx, targetIdx, next });
    persistOrder(next);
  }

  /**
   * Lifecycle trace for the page: mount, the incoming health payload, the
   * effective rank map, and re-sorts. Effects keyed on the data references
   * fire when that data actually changes, not on every render, so the count
   * of these lines is a genuine count of state transitions.
   */
  // Mount/unmount only, so the values it reads are captured once through a ref
  // rather than tracked as dependencies (which would re-fire on every poll).
  const mountSnapshot = useRef({
    healthLoading: health.isLoading,
    healthError: health.error?.message ?? null,
    orderLoading: sourceOrderQuery.isLoading,
    savedOrder,
  });
  useEffect(() => {
    pageLog.info('sources page mounted', mountSnapshot.current);
    return () => pageLog.info('sources page unmounted');
  }, []);

  useEffect(() => {
    const data = health.data;
    if (!data) return;
    pageLog.debug('health payload changed', {
      status: data.status,
      count: data.sources.length,
      sources: data.sources.map((s) => ({
        name: s.name,
        enabled: s.enabled,
        requests: s.requests,
        errors: s.errors,
        avgLatencyMs: s.avgLatencyMs,
        imageErrors: s.imageErrors,
        imageBlocked: s.imageBlocked,
      })),
    });
  }, [health.data]);

  /**
   * Drop cached benchmark rows for sources the server no longer reports, from
   * both state and localStorage. Keyed on the resolved health payload and only
   * writes when something actually disappeared, so it cannot loop.
   */
  useEffect(() => {
    const sources = health.data?.sources;
    if (!sources) return;
    const known = new Set(sources.map((source) => source.name));
    const current = resultsRef.current;
    const unknown = Object.keys(current).filter((name) => !known.has(name));
    if (unknown.length === 0) return;
    const next: Record<string, SourceBenchmarkResult> = {};
    for (const [name, row] of Object.entries(current)) {
      if (known.has(name)) next[name] = row;
    }
    const nextCheckedAt = Object.keys(next).length > 0 ? checkedAt : null;
    resultsRef.current = next;
    setResults(next);
    if (nextCheckedAt !== checkedAt) setCheckedAt(nextCheckedAt);
    saveBenchmarkState({ checkedAt: nextCheckedAt, results: next });
    pageLog.debug('pruned benchmark results for removed sources', { removed: unknown });
  }, [health.data, checkedAt]);

  /**
   * Opt-in auto-benchmark on page open. Runs at most once per mount, only after
   * both the health payload and the saved source order have settled so the
   * probe sequence honors the saved order. `clock` is intentionally not a
   * dependency: the wall clock is re-read inside the effect, so minute ticks
   * cannot re-evaluate (or re-trigger) this check.
   */
  useEffect(() => {
    if (autoBenchmarkAttempted.current) return;
    if (!autoBenchmarkOnOpen.current) return;
    if (!health.isSuccess || sourceOrderQuery.isPending) return;
    const enabledSourceNames = orderedSources
      .filter((source) => source.enabled)
      .map((source) => source.name);
    const nowMs = Date.now();
    if (
      !shouldAutoBenchmark({
        enabled: autoBenchmarkOnOpen.current,
        probing,
        enabledSourceNames,
        results,
        now: nowMs,
      })
    ) {
      return;
    }
    autoBenchmarkAttempted.current = true;
    pageLog.info('auto benchmark triggered', {
      sources: enabledSourceNames.length,
      missing: enabledSourceNames.filter((name) => results[name] === undefined),
      stale: enabledSourceNames.filter((name) => {
        const row = results[name];
        return row !== undefined && isBenchmarkStale(row.checkedAt, nowMs);
      }),
    });
    // runAll closes over this render's orderedSources/results; the attempted
    // ref plus the settled-query guard make this a one-shot open trigger, so
    // its per-render identity must not re-fire this effect.
    void runAll();
    // oxlint-disable-next-line react/exhaustive-deps -- runAll is recreated every render; attempted ref guard.
  }, [health.isSuccess, sourceOrderQuery.isSuccess, probing, orderedSources, results]);

  useEffect(() => {
    // rank changes => orderedSources was re-sorted, i.e. the saved order
    // landed (or was reset).
    pageLog.debug('rank map changed', {
      order: effectiveOrder,
      ranks: Object.fromEntries(rank),
    });
  }, [rank, effectiveOrder]);

  useEffect(() => {
    pageLog.debug('display order computed', {
      order: orderedSources.map((s) => s.name),
      movedByUser: effectiveOrder.length > 0,
    });
  }, [orderedSources, effectiveOrder]);

  useEffect(() => {
    pageLog.debug('benchmark results changed', {
      checkedAt,
      count: Object.keys(results).length,
      ok: Object.values(results).filter((r) => r.ok).length,
      down: Object.values(results).filter((r) => !r.ok).map((r) => r.name),
    });
  }, [results, checkedAt]);

  /**
   * While the panel is open the page stays mounted for long stretches with no
   * visible activity, so a periodic heartbeat makes it obvious the app is
   * alive and the health poll is still landing.
   */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!logPanelOpen) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [logPanelOpen]);

  useEffect(() => {
    if (!logPanelOpen) return;
    pageLog.debug('heartbeat', {
      sinceMs: Date.now() - mountedAt,
      healthFetching: health.isFetching,
      benchmarking: probing,
      savingOrder: saveSourceOrder.isPending,
      resultCount: Object.keys(results).length,
    });
  }, [now, logPanelOpen, mountedAt, health.isFetching, probing, saveSourceOrder.isPending, results]);

  const activeSourceLabel = activeSource
    ? (orderedSources.find((source) => source.name === activeSource)?.label ?? activeSource)
    : null;
  const liveAnnouncement =
    running && progress
      ? `Benchmarking ${progress.current} of ${progress.total}, active ${progress.activeLabel}`
      : activeSourceLabel
        ? `Probing ${activeSourceLabel}`
        : (completionMessage ?? saveNotice?.message ?? '');

  if (health.isError && orderedSources.length === 0) {
    return (
      <div className="page sources-page" aria-labelledby="sources-title">
        <ErrorState
          title="Could not load source status"
          message={health.error.message}
          onRetry={() => void health.refetch()}
        />
        {/* The panel stays available on the error state: "the API is down" is
            exactly when you want the log that proves it. */}
        <LogPanel open={logPanelOpen} onOpenChange={setLogPanelOpen} />
      </div>
    );
  }

  return (
    <div className="page sources-page" aria-labelledby="sources-title">
      <header className="page-header page-header--split">
        <div className="cache-settings__title-group">
          <Link to="/" className="cache-settings__back-link" aria-label="Back to home">
            <IconArrowLeft size={16} />
            <span>Back</span>
          </Link>
          <h1 id="sources-title" className="cache-settings__title">Sources</h1>
          <p className="cache-settings__subtitle">
            Live status of every configured source. The table below is passive telemetry —
            run the benchmark to probe each source&apos;s live listing right now, or opt
            in to auto-check stale sources when you open this page. Drag a row by its grip
            (or use ↑ ↓) to reorder sources: the order sets the source pills, the
            Latest/Search default, and the sequence the benchmark probes. The Visible
            switch hides a source&apos;s pills and cards everywhere (display-only —
            bookmarks and direct links keep working).
          </p>
        </div>
        <div className="cache-settings__actions sources-page__header-actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => persistOrder([], 'Source order reset')}
            disabled={saveSourceOrder.isPending || savedOrder.length === 0 || probing}
            title="Reset the source order to the built-in default"
          >
            Reset order
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => showAllVisible()}
            disabled={saveSourceOrder.isPending || effectiveHidden.size === 0 || probing}
            title="Show every source in pills and grids"
          >
            Show all
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => void copyDiagnostics()}
            disabled={orderedSources.length === 0}
            title="Copy source health and benchmark diagnostics as JSON"
          >
            Copy report
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => void runAll()}
            disabled={probing || health.isLoading || enabledSourceCount === 0}
            title={
              enabledSourceCount === 0 && !health.isLoading
                ? 'No enabled sources to probe — enable a source in the server configuration'
                : probing
                  ? 'A benchmark run is already in progress'
                  : 'Probe every enabled source now'
            }
          >
            {probing ? 'Benchmarking…' : hasResults ? 'Re-run benchmark' : 'Run benchmark'}
          </button>
        </div>
      </header>

      {/* Persistent live region: visible progress/save bars are not live
          themselves, so announcements stay here without duplicated roles. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </p>

      {running && progress && (
        <div className="sources-page__progress">
          <span>
            Benchmarking {progress.current} / {progress.total} · Active: {progress.activeLabel}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={stopBenchmark}
            disabled={stopping}
            title="Stop after the current probe finishes"
          >
            {stopping ? 'Stopping…' : 'Stop benchmark'}
          </button>
        </div>
      )}

      {health.isError && orderedSources.length > 0 && (
        <p className="sources-page__error" role="alert">
          Could not refresh source status: {health.error.message}{' '}
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => void health.refetch()}
          >
            Retry
          </button>
        </p>
      )}

      {benchmark.isError && !probing && (
        <p className="sources-page__error" role="alert">
          Benchmark failed: {benchmark.error.message}
        </p>
      )}

      {(displayCheckedAt || telemetryUpdatedAt) && (
        <p className="sources-page__checked">
          {freshnessCheckedAt ? (
            <>
              {freshnessCheckedAt === displayCheckedAt ? 'Last benchmark:' : 'Oldest probe:'}{' '}
              <time dateTime={freshnessCheckedAt}>
                {new Date(freshnessCheckedAt).toLocaleString()}
              </time>
              {benchmarkAge && ` · ${benchmarkAge}`}
              {benchmarkStale && <span className="sources-page__stale"> · stale</span>}
              {displayCheckedAt && freshnessCheckedAt !== displayCheckedAt && (
                <>
                  {' · '}newest probe{' '}
                  <time dateTime={displayCheckedAt}>
                    {formatRelativeTime(displayCheckedAt)}
                  </time>
                </>
              )}
            </>
          ) : (
            'No benchmark run yet'
          )}
          {telemetryUpdatedAt && telemetryAge && (
            <>
              {' · '}Telemetry updated <time dateTime={telemetryUpdatedAt}>{telemetryAge}</time>
            </>
          )}
        </p>
      )}

      {health.isLoading && orderedSources.length === 0 ? (
        <p className="cache-settings__empty">Loading source status…</p>
      ) : orderedSources.length === 0 ? (
        <p className="cache-settings__empty">No sources are configured.</p>
      ) : (
        <>
          {orderError && (
            <p className="sources-page__error" role="alert">
              Could not save source order: {orderError}
            </p>
          )}
          {visibilityError && (
            <p className="sources-page__error" role="alert">
              Could not save source visibility: {visibilityError}
            </p>
          )}
          {saveNotice && (
            <div className="sources-page__saved">
              <span>{saveNotice.message}</span>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => undoLastSave()}
                disabled={saveSourceOrder.isPending || probing}
                title="Restore the previous source order and visibility"
              >
                Undo
              </button>
            </div>
          )}
          <div className="sources-page__auto">
            <span className="sources-page__auto-label" id="sources-auto-benchmark-label">
              Auto-check stale sources on open
            </span>
            <Switch
              checked={autoBenchmark}
              onChange={toggleAutoBenchmark}
              labelledBy="sources-auto-benchmark-label"
              size="sm"
            />
            <span className="sources-page__auto-hint">
              Off by default — probes enabled sources once when any result is missing or stale.
            </span>
          </div>
          <div className="sources-page__toolbar">
            <div className="sources-page__chips" role="group" aria-label="Filter sources by status">
              {FILTER_CHIPS.map((chip) => {
                const count =
                  chip.key === 'all'
                    ? sourceStats.all
                    : chip.key === 'hidden'
                      ? sourceStats.hiddenCount
                      : sourceStats.counts[chip.key];
                return (
                  <button
                    key={chip.key}
                    type="button"
                    className="sources-page__chip"
                    aria-pressed={statusFilter === chip.key}
                    onClick={() => setStatusFilter(chip.key)}
                    title={`Show ${chip.label.toLowerCase()} sources`}
                  >
                    {chip.label}
                    <span className="sources-page__chip-count">{count}</span>
                  </button>
                );
              })}
            </div>
            <div className="sources-page__toolbar-row">
              <div className="sources-page__toolbar-search">
                <FilterSearchBar
                  value={searchText}
                  onChange={setSearchText}
                  placeholder="Name, code, URL or status"
                  label="Search sources"
                />
              </div>
              <label className="sources-page__sort">
                <span className="sources-page__sort-label">Sort</span>
                <select
                  className="sources-page__select"
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value as SourceSort)}
                  aria-label="Sort sources"
                >
                  <option value="display">Display order</option>
                  <option value="name">Name</option>
                  <option value="status">Status</option>
                  <option value="latency">Latency (fastest)</option>
                </select>
              </label>
            </div>
          </div>
          {visibleSources.length === 0 ? (
            <div className="sources-page__empty">
              <p className="cache-settings__empty">No sources match the current filters.</p>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={clearFilters}
                title="Reset the filter, search, and sort"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <ul className="sources-list" role="list">
              {visibleSources.map(({ source, index }) => {
                const probe = results[source.name] ?? null;
                const probeStale = probe ? isBenchmarkStale(probe.checkedAt, clock) : false;
                const probeAge = probe ? formatRelativeTime(probe.checkedAt) : '';
                const rowState = probing ? probeStates[source.name] : undefined;
                const rowProbing = rowState === 'active';
                const rowQueued = rowState === 'queued';
                const hidden = effectiveHidden.has(source.name);
                const safeUrl = safeExternalUrl(source.baseUrl);
                const navBlockedReason = !source.enabled
                  ? `${source.label} is disabled in the server configuration`
                  : hidden
                    ? `${source.label} is hidden — Latest and Search remap hidden sources to the default`
                    : null;
                return (
                  <li
                    key={source.name}
                    className={`sources-row${probeStale ? ' sources-row--stale' : ''}${!reorderLocked && dragOverName === source.name ? ' sources-row--drop' : ''}${rowProbing ? ' sources-row--probing' : ''}${rowQueued ? ' sources-row--queued' : ''}`}
                    aria-busy={rowProbing || undefined}
                    onDragOver={(e) => {
                      if (reorderLocked) return;
                      e.preventDefault();
                      if (dragOverName !== source.name) setDragOverName(source.name);
                    }}
                    onDrop={(e) => {
                      if (reorderLocked) return;
                      e.preventDefault();
                      dropOn(source.name);
                    }}
                    onDragLeave={() => {
                      if (dragOverName === source.name) setDragOverName(null);
                    }}
                  >
                    <div className="sources-row__head">
                      <span
                        className={`sources-row__grip${reorderLocked ? ' sources-row__grip--disabled' : ''}`}
                        draggable={!reorderLocked}
                        onDragStart={(e) => {
                          if (reorderLocked) return;
                          dragName.current = source.name;
                          e.dataTransfer.effectAllowed = 'move';
                          try {
                            e.dataTransfer.setData('text/plain', source.name);
                          } catch {
                            // setData is best-effort (dragover/drop use the ref).
                          }
                        }}
                        onDragEnd={() => {
                          dragName.current = null;
                          setDragOverName(null);
                        }}
                        title={
                          filtersActive
                            ? REORDER_LOCKED_TITLE
                            : probing || saveSourceOrder.isPending
                              ? REORDER_BUSY_TITLE
                              : `Drag to reorder ${source.label}`
                        }
                        aria-hidden="true"
                      >
                        ⋮⋮
                      </span>
                      <span className="sources-row__title">
                        <strong>{source.label}</strong>
                        <span className="sources-row__code">{source.name}</span>
                      </span>
                      <span className="sources-row__order-btns">
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => moveSource(source.name, -1)}
                          disabled={
                            filtersActive || index === 0 || saveSourceOrder.isPending || probing
                          }
                          aria-label={`Move ${source.label} up`}
                          title={filtersActive ? REORDER_LOCKED_TITLE : `Move ${source.label} up`}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => moveSource(source.name, 1)}
                          disabled={
                            filtersActive ||
                            index === orderedSources.length - 1 ||
                            saveSourceOrder.isPending ||
                            probing
                          }
                          aria-label={`Move ${source.label} down`}
                          title={filtersActive ? REORDER_LOCKED_TITLE : `Move ${source.label} down`}
                        >
                          ↓
                        </button>
                      </span>
                      <SourcePill
                        enabled={source.enabled}
                        probe={probe}
                        imageBlocked={source.imageBlocked}
                        imageErrors={source.imageErrors}
                      />
                    </div>
                    <p className="sources-row__url">
                      {safeUrl ? (
                        <a
                          className="sources-row__url-link"
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Open ${source.baseUrl} in a new tab`}
                        >
                          {source.baseUrl}
                          <IconExternal size={12} className="sources-row__url-icon" />
                        </a>
                      ) : (
                        source.baseUrl
                      )}
                    </p>
                    <span className="sources-row__links">
                      {navBlockedReason ? (
                        <>
                          <span
                            className="sources-row__nav-link sources-row__nav-link--disabled"
                            aria-disabled="true"
                            title={navBlockedReason}
                          >
                            Latest
                          </span>
                          <span
                            className="sources-row__nav-link sources-row__nav-link--disabled"
                            aria-disabled="true"
                            title={navBlockedReason}
                          >
                            Search
                          </span>
                        </>
                      ) : (
                        <>
                          <Link
                            to={`/latest?source=${encodeURIComponent(source.name)}`}
                            className="sources-row__nav-link"
                            title={`Open ${source.label} on Latest`}
                          >
                            Latest
                          </Link>
                          <Link
                            to={`/search?source=${encodeURIComponent(source.name)}`}
                            className="sources-row__nav-link"
                            title={`Search ${source.label}`}
                          >
                            Search
                          </Link>
                        </>
                      )}
                    </span>
                    <p className="sources-row__freshness">
                      {probe ? (
                        <>
                          probed{' '}
                          <time dateTime={probe.checkedAt}>{probeAge || '—'}</time>
                          {probeStale && (
                            <span
                              className="sources-row__stale"
                              title="This probe result is older than 10 minutes and may not reflect the source now"
                            >
                              {' '}
                              · stale
                            </span>
                          )}
                        </>
                      ) : (
                        'probed —'
                      )}
                    </p>
                    <SourceDetail
                      enabled={source.enabled}
                      probe={probe}
                      requests={source.requests}
                      errors={source.errors}
                      avgLatencyMs={source.avgLatencyMs}
                      lastRequestAt={source.lastRequestAt}
                      imageAttempts={source.imageAttempts}
                      imageErrors={source.imageErrors}
                      imageBlocked={source.imageBlocked}
                    />
                    <div className="sources-row__actions">
                      <span
                        className="sources-row__visibility"
                        title={
                          isLastVisible(source.name)
                            ? 'This is the last visible source — at least one must stay visible'
                            : `Show ${source.label} in pills and grids`
                        }
                      >
                        <span
                          className="sources-row__visibility-label"
                          id={`sources-visible-${source.name}`}
                        >
                          Visible
                          <span className="sr-only"> for {source.label} in pills and grids</span>
                        </span>
                        <Switch
                          checked={!hidden}
                          onChange={(visible) => toggleVisibility(source.name, visible)}
                          labelledBy={`sources-visible-${source.name}`}
                          size="sm"
                          disabled={
                            saveSourceOrder.isPending || isLastVisible(source.name) || probing
                          }
                        />
                      </span>
                      {probe && !probe.ok && (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => void copyRowError(source, probe)}
                          title={`Copy ${source.label} error details as JSON`}
                        >
                          Copy error
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void retryOne(source.name)}
                        disabled={!source.enabled || probing}
                        title={
                          source.enabled
                            ? `Probe ${source.label} now`
                            : `${source.label} is disabled`
                        }
                      >
                        {rowProbing
                          ? 'Probing…'
                          : rowQueued
                            ? 'Queued'
                            : 'Retry this source'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      <LogPanel open={logPanelOpen} onOpenChange={setLogPanelOpen} />
    </div>
  );
}

/** Status pill: disabled → benchmark result → passive image signal → not checked. */
function SourcePill({
  enabled,
  probe,
  imageBlocked,
  imageErrors,
}: {
  enabled: boolean;
  probe: SourceBenchmarkResult | null;
  imageBlocked: number;
  imageErrors: number;
}) {
  const status = sourceStatus({ enabled, probe, imageBlocked, imageErrors });
  const pillClass = STATUS_PILL_CLASS[status];
  return (
    <span className={`status-pill${pillClass ? ` ${pillClass}` : ''}`}>
      {STATUS_LABELS[status]}
    </span>
  );
}

/** Per-row detail: benchmark outcome when probed, otherwise passive telemetry. */
function SourceDetail({
  enabled,
  probe,
  requests,
  errors,
  avgLatencyMs,
  lastRequestAt,
  imageAttempts,
  imageErrors,
  imageBlocked,
}: {
  enabled: boolean;
  probe: SourceBenchmarkResult | null;
  requests: number;
  errors: number;
  avgLatencyMs: number | null;
  lastRequestAt: string | null;
  imageAttempts: number;
  imageErrors: number;
  imageBlocked: number;
}) {
  if (!enabled) {
    return <p className="sources-row__meta">This source is disabled in the server configuration.</p>;
  }
  if (probe && !probe.ok) {
    return (
      <p className="sources-row__meta sources-row__meta--down">
        {probe.errorCode && <span className="sources-row__error-code">{probe.errorCode}</span>}
        {probe.errorCode && ' · '}
        {probe.errorMessage ?? 'Probe failed.'}
        {probe.latencyMs !== null && <> · after {formatLatency(probe.latencyMs)}</>}
      </p>
    );
  }
  const parts: string[] = [];
  if (probe?.ok) {
    parts.push(`live listing in ${formatLatency(probe.latencyMs ?? 0)}`);
    parts.push(`${probe.items ?? 0} items`);
  }
  parts.push(`${requests} requests · ${errors} errors`);
  parts.push(avgLatencyMs !== null ? `avg ${formatLatency(avgLatencyMs)}` : 'avg —');
  if (lastRequestAt) parts.push(`last request ${formatRelativeTime(lastRequestAt)}`);
  if (imageAttempts > 0) {
    parts.push(
      imageBlocked > 0
        ? `${imageBlocked} images blocked`
        : imageErrors > 0
          ? `${imageErrors} image errors`
          : 'images ok',
    );
  } else if (imageBlocked > 0 || imageErrors >= IMAGE_ERROR_THRESHOLD) {
    parts.push('images failing');
  }
  return <p className="sources-row__meta">{parts.join(' · ')}</p>;
}

function formatLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}
