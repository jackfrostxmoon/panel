import type { Database } from '../db/client.js';
import { logger } from './logger.js';
import type { ImageCache } from './imageCache.js';
import { sourceImageFetcher } from './imageCache.js';
import type { PanelService } from '../services/panelService.js';
import type { SourceRegistry } from '../sources/registry.js';
import { PrefetchJobRepository } from '../repositories/prefetchJobRepository.js';
import type { PrefetchJobRow } from '../db/schema.js';

/**
 * Background worker that drains the `prefetch_jobs` queue.
 *
 * Started once per API process (from `apps/api/src/index.ts`) and stopped
 * on graceful shutdown. A single instance per process is sufficient for
 * the local single-user app — multiple API replicas would coordinate via
 * the atomic `claimNext` (only one UPDATE can win a pending row).
 *
 * Loop:
 *   1. `claimNext()` — atomic transition `pending` → `running`.
 *   2. Resolve the chapter pages (live source via the source registry,
 *      offline fallback to the `chapter_pages` DB cache — same path the
 *      synchronous prefetch endpoint already uses).
 *   3. Probe ImageCache for already-cached pages (when `onlyMissing`).
 *   4. Fetch the missing pages in parallel chunks (concurrency =
 *      the job's `page_concurrency`, following the reader's image loading
 *      width) via the source adapters; persist counters after each chunk
 *      so the polled web UI sees live progress.
 *   5. Mark the job `completed` / `failed`. If the status was flipped to
 *      `cancelled` mid-run (by the user via DELETE /api/prefetch/jobs/:id),
 *      mark it `cancelled` and stop without an error.
 *
 * Pacing: after each completion the worker pushes the remaining
 * pending jobs in the same `batchId` forward by `intervalMs`
 * (`run_after`). The loop itself never sleeps — other batches' jobs stay
 * claimable while one batch waits — and pacing survives a restart
 * because the timestamps live in the database, not in memory.
 */

/**
 * Fallback pages-in-flight when a job row predates the `page_concurrency`
 * column (or carries an out-of-range value). New jobs always store a
 * clamped 1–16 value following the reader's image loading width.
 */
export const PREFETCH_PAGE_CONCURRENCY_FALLBACK = 3;
const PROGRESS_PERSIST_EVERY = 3;
/**
 * A `running` job older than this without settling is wedged (crash
 * between claim and finish, or a terminal-mark write that failed) and
 * gets reaped to `failed` by the tick watchdog. Generous on purpose: a
 * legitimately slow chapter (width-1 data-saver against a source that
 * times every page out) can run for tens of minutes. Reaped jobs read
 * as failed and a re-run resumes them cheaply via `onlyMissing`.
 */
const STALE_RUNNING_MS = 90 * 60_000;
/** Minimum gap between watchdog reap scans (the tick itself fires every 500ms). */
const WATCHDOG_INTERVAL_MS = 60_000;
/** Consecutive job-level failures before the worker pauses claiming. */
const FAILURE_BACKOFF_AFTER = 3;
/** First pause after repeated failures; doubles per further failure. */
const FAILURE_BACKOFF_BASE_MS = 30_000;
/** Longest the failure backoff ever pauses claiming. */
const FAILURE_BACKOFF_MAX_MS = 120_000;
/** Consecutive `claimNext` errors before the worker pauses claiming. */
const CLAIM_ERROR_BACKOFF_AFTER = 5;
/** Pause after repeated claim errors (DB hiccup — self-heals on retry). */
const CLAIM_ERROR_BACKOFF_MS = 30_000;

/** Internal control-flow error: the user cancelled mid-run. Never surfaced. */
class JobCancelledError extends Error {
  constructor() {
    super('job cancelled');
    this.name = 'JobCancelledError';
  }
}

export interface PrefetchWorkerDeps {
  db: Database;
  registry: SourceRegistry;
  imageCache: ImageCache;
  panelService: PanelService;
}

export class PrefetchWorker {
  private readonly repo: PrefetchJobRepository;
  private running = false;
  private stopRequested = false;
  private inflightAbort: AbortController | null = null;
  private inflightJobId: string | null = null;
  /**
   * Guard against overlapping ticks. The tick interval fires every
   * 500ms but a single chapter can take minutes; without this flag a
   * second tick would claim (and process) a second job concurrently.
   * The queue is intentionally single-flight per process.
   */
  private processing = false;
  /**
   * Politeness + self-healing state. `consecutiveFailures` counts
   * back-to-back job-level failures (upstream 429/5xx/timeouts); past
   * the threshold the worker pauses claiming briefly so an unpaced bulk
   * run stops hammering a struggling source and burning the whole batch
   * into failures. Any success resets the count. `pausedUntil` is the
   * timestamp claiming resumes (failure backoff or claim-error backoff).
   * `lastWatchdogAt` throttles the stale-`running` reap scan.
   */
  private consecutiveFailures = 0;
  private pausedUntil = 0;
  private lastWatchdogAt = 0;
  private claimErrors = 0;
  /**
   * Performance-mode profile (toggled via `setPerformanceMode`, wired
   * through the cache-settings route like PanelService/ImageCache): max
   * intra-chapter width, no failure/claim backoffs. Batch pacing
   * (inter-chapter wait) is left to the user's explicit setting — the
   * profile never suppresses a configured interval.
   * Single-flight is kept (one chapter at a time) to avoid 429s — only
   * the pages within the chapter fan out wider. OFF restores exact
   * defaults with no restart.
   */
  private performanceMode = false;

  constructor(private readonly deps: PrefetchWorkerDeps) {
    this.repo = new PrefetchJobRepository(deps.db);
  }

  /** Runtime max-throughput switch — no restart needed. */
  setPerformanceMode(on: boolean): void {
    this.performanceMode = on;
    if (on) {
      this.pausedUntil = 0;
      this.consecutiveFailures = 0;
      this.claimErrors = 0;
    }
  }

  /** Whether the max-throughput profile is currently applied. */
  isPerformanceMode(): boolean {
    return this.performanceMode;
  }

  /** Start the drain loop. First cancels jobs stranded `pending`/`running`
   *  by a previous run (see `cancelActive`) — a cold start stops downloads
   *  instead of resuming them — then returns. The loop itself runs on the
   *  API's setInterval so HTTP requests aren't blocked. */
  async start(): Promise<void> {
    if (this.running) return;
    const cancelled = await this.repo.cancelActive();
    if (cancelled > 0) logger.info('PrefetchWorker cancelled active jobs on startup', { cancelled });
    this.running = true;
    this.stopRequested = false;
    logger.info('PrefetchWorker started');
  }

  /** Request graceful shutdown. The in-flight job finishes its current
   *  page batch, then the loop exits before claiming the next job. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.stopRequested = true;
    this.inflightAbort?.abort();
    logger.info('PrefetchWorker stop requested');
  }

  /**
   * Abort the in-flight job when it matches one of the given ids. Called
   * synchronously from the cancel routes so "Stop downloads" interrupts
   * the running chapter within its current page batch instead of letting
   * it run to completion. Pending jobs need no abort — the DB flip alone
   * keeps them unclaimable. The worker's DB-cancel checks below are the
   * backstop when this in-memory signal misses (e.g. multi-process).
   */
  cancelInflight(jobIds: readonly string[]): void {
    if (this.inflightJobId && jobIds.includes(this.inflightJobId)) {
      this.inflightAbort?.abort();
    }
  }

  /** Called from the API's setInterval. No-ops when the worker has
   *  nothing to do, is shutting down, is backing off, or is already
   *  processing a job. */
  async tick(): Promise<void> {
    if (!this.running || this.stopRequested || this.processing) return;
    if (!this.performanceMode && Date.now() < this.pausedUntil) return;
    this.processing = true;
    try {
      // Throttled reap of jobs wedged in `running` (claimed but never
      // settled). Without this one stuck row freezes every client
      // tracking it: the claim query only picks `pending` rows and the
      // UI's batch promise resolves only when all tracked chapters
      // settle — the classic "bulk download stopped with no toast".
      const now = Date.now();
      if (now - this.lastWatchdogAt >= WATCHDOG_INTERVAL_MS) {
        this.lastWatchdogAt = now;
        try {
          const reaped = await this.repo.failStaleRunning(STALE_RUNNING_MS);
          if (reaped > 0) {
            this.consecutiveFailures = 0;
            logger.warn('PrefetchWorker reaped stale running jobs', { reaped });
          }
        } catch (error) {
          logger.warn('PrefetchWorker watchdog scan failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      let claimed: Awaited<ReturnType<PrefetchJobRepository['claimNext']>>;
      try {
        claimed = await this.repo.claimNext();
        this.claimErrors = 0;
      } catch (error) {
        // A persistently throwing claim (DB hiccup) must not hot-loop
        // every 500ms forever — pause briefly, then self-heal on retry.
        // Performance mode skips the pause for throughput (retries next tick).
        if (this.performanceMode) return;
        this.claimErrors += 1;
        if (this.claimErrors >= CLAIM_ERROR_BACKOFF_AFTER) {
          this.claimErrors = 0;
          this.pausedUntil = Date.now() + CLAIM_ERROR_BACKOFF_MS;
          logger.error('PrefetchWorker claim failed repeatedly, pausing', {
            error: error instanceof Error ? error.message : String(error),
            pauseMs: CLAIM_ERROR_BACKOFF_MS,
          });
        }
        return;
      }
      if (!claimed) return;
      await this.process(claimed);
    } finally {
      this.processing = false;
    }
  }

  /**
   * Record a job-level failure (the whole chapter errored, not just
   * some pages). Past the threshold, pause claiming with an escalating
   * backoff so an unpaced bulk run against a throttling source backs
   * off instead of burning every remaining chapter into `failed`.
   */
  private noteJobFailure(): void {
    this.consecutiveFailures += 1;
    // Performance mode never pauses claiming for throughput — failures
    // still count, but the batch keeps draining instead of backing off.
    if (this.performanceMode) return;
    if (this.consecutiveFailures >= FAILURE_BACKOFF_AFTER) {
      const step = Math.min(this.consecutiveFailures - FAILURE_BACKOFF_AFTER, 2);
      const pauseMs = Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** step, FAILURE_BACKOFF_MAX_MS);
      this.pausedUntil = Date.now() + pauseMs;
      logger.warn('PrefetchWorker backing off after consecutive job failures', {
        consecutiveFailures: this.consecutiveFailures,
        pauseMs,
      });
    }
  }

  /** A chapter settled (completed, even with per-page failures): the upstream is alive. */
  private noteJobSuccess(): void {
    this.consecutiveFailures = 0;
  }

  private async process(job: PrefetchJobRow): Promise<void> {
    const controller = new AbortController();
    this.inflightAbort = controller;
    this.inflightJobId = job.id;
    const jobId = job.id;
    const chapterId = job.chapterId;
    const log = (msg: string, ctx?: Record<string, unknown>) =>
      logger.info(`[prefetch ${jobId.slice(0, 8)}] ${msg}`, { chapterId, ...ctx });

    log('claimed', { batchId: job.batchId, onlyMissing: job.onlyMissing, pageConcurrency: job.pageConcurrency });

    // `0` until the page list resolves. Doubles as the "did we learn the
    // chapter size" flag for the pacing decision below: a job-level
    // failure leaves it at 0, which correctly still paces the batch.
    let total = 0;
    let cachedPages = 0;
    let failedPages = 0;
    /** Successful upstream fetches (excludes pages skipped as cached). */
    let _fetched = 0;
    const failed: number[] = [];
    let lastPersist = 0;

    const isCancelRequested = async (): Promise<boolean> => {
      if (controller.signal.aborted) return true;
      // DB flip from the cancel routes (pending/running → cancelled). The
      // in-memory abort covers the single-process fast path; this covers
      // every other path and is cheap on local SQLite.
      try {
        return await this.repo.isCancelled(jobId);
      } catch {
        return controller.signal.aborted;
      }
    };

    try {
      const payload = await this.deps.panelService.getChapterPages(chapterId);
      if (await isCancelRequested()) {
        await this.markCancelled(jobId, { cachedPages, failedPages, failed });
        log('cancelled before start');
        return;
      }
      const chapterTag = payload.chapterId || chapterId;
      const pages = payload.pages;
      total = pages.length;

      if (await isCancelRequested()) {
        await this.markCancelled(jobId, { cachedPages, failedPages, failed });
        log('cancelled before start');
        return;
      }
      await this.repo.setTotalPages(jobId, total);

      if (total === 0) {
        const completed = await this.repo.complete(jobId, { cachedPages: 0, failedPages: 0, failed: [] });
        if (completed) this.noteJobSuccess();
        log(completed ? 'completed (empty chapter)' : 'cancelled (empty chapter)');
        return;
      }

      const fallbackPrefix = chapterId.includes(':') ? chapterId.split(':')[0]! : null;

      // Warm the panel cover too, tagged with the GLOBAL panel id — the
      // same bucket the details page requests
      // (`getProxiedImageUrl(source, coverUrl, 'cover', panelId)`). Without
      // this, "download all → clear image cache → offline" leaves every
      // cover a disk miss, so homepage/detail/bookmark covers break even
      // though the chapter pages themselves read fine. Best-effort: a
      // cover failure never fails the job.
      const panelGlobalId = chapterId.slice(0, chapterId.lastIndexOf('~'));
      if (payload.coverUrl && panelGlobalId && panelGlobalId !== chapterId) {
        try {
          let coverUpstream = payload.coverUrl;
          let coverSource: string | null = fallbackPrefix;
          if (coverUpstream.startsWith('/api/source-image')) {
            const parsed = new URL(coverUpstream, 'http://localhost');
            const u = parsed.searchParams.get('u');
            const s = parsed.searchParams.get('source');
            if (u) coverUpstream = decodeURIComponent(u);
            if (s) coverSource = s;
          }
          const coverUrl = coverUpstream.replace(/[?&]_retry=\d+/, '');
          const source = coverSource ? this.deps.registry.get(coverSource) : null;
          if (source?.fetchImage) {
            await this.deps.imageCache.getOrCreate(
              coverUrl,
              sourceImageFetcher(source, coverUrl),
              'cover',
              panelGlobalId,
              null,
            );
            log('cover warmed', { panelGlobalId });
          }
        } catch (error) {
          logger.warn('prefetch cover failed', {
            jobId,
            chapterId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const targets = pages.map((page, position) => {
        const pageIdx = typeof page.index === 'number' ? page.index : position;
        let sourceName: string | null = page.source ?? fallbackPrefix;
        let upstreamUrl = page.url;
        if (page.url.startsWith('/api/source-image')) {
          try {
            const parsed = new URL(page.url, 'http://localhost');
            const u = parsed.searchParams.get('u');
            const s = parsed.searchParams.get('source');
            if (u) upstreamUrl = u;
            if (s) sourceName = s;
          } catch {
            // Keep raw values — the fetch below will fail and count as failed.
          }
        }
        const cacheUrl = upstreamUrl.replace(/[?&]_retry=\d+/, '');
        return { pageIdx, sourceName, cacheUrl };
      });

      if (await isCancelRequested()) {
        await this.markCancelled(jobId, { cachedPages, failedPages, failed });
        log('cancelled before fetch');
        return;
      }

      let skip = new Set<number>();
      if (job.onlyMissing) {
        const probes = await Promise.all(
          targets.map(async (t) => ({
            pageIdx: t.pageIdx,
            hit: await this.deps.imageCache.hasEntry('chapter', chapterTag, `${chapterTag}#p${t.pageIdx}`),
          })),
        );
        skip = new Set(probes.filter((p) => p.hit).map((p) => p.pageIdx));
        cachedPages = skip.size;
      }

      const toFetch = targets.filter((t) => !skip.has(t.pageIdx));
      log('resolved', {
        total,
        cachedBeforeFetch: cachedPages,
        toFetch: toFetch.length,
      });

      const persist = async () => {
        await this.repo.updateProgress(jobId, { cachedPages, failedPages, failed });
        lastPersist = cachedPages + failedPages;
        // Mid-run cancel check on every progress persist (every few pages)
        // so "Stop downloads" interrupts the running chapter promptly
        // instead of letting it run to completion.
        if (await isCancelRequested()) {
          throw new JobCancelledError();
        }
      };

      let cursor = 0;
      const next = async (): Promise<void> => {
        while (cursor < toFetch.length) {
          if (controller.signal.aborted) throw new JobCancelledError();
          const target = toFetch[cursor++]!;
          try {
            const source = target.sourceName ? this.deps.registry.get(target.sourceName) : null;
            if (!source?.fetchImage) throw new Error(`no fetchImage for ${target.sourceName}`);
            await this.deps.imageCache.getOrCreate(
              target.cacheUrl,
              sourceImageFetcher(source, target.cacheUrl),
              'chapter',
              chapterTag,
              `${chapterTag}#p${target.pageIdx}`,
            );
            cachedPages += 1;
            _fetched += 1;
          } catch (error) {
            failedPages += 1;
            failed.push(target.pageIdx);
            logger.warn('prefetch page failed', {
              jobId,
              chapterId,
              pageIdx: target.pageIdx,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          if (cachedPages + failedPages - lastPersist >= PROGRESS_PERSIST_EVERY) {
            await persist();
          }
        }
      };

      // Per-job width: parallel reader = 8, sequential = preloadAhead,
      // data-saver = 1. Clamped 1–16 at enqueue; legacy rows fall back to 3.
      // The queue itself stays single-flight (one chapter at a time) — only
      // the pages within the chapter fan out wider.
      const rawConcurrency =
        typeof (job as { pageConcurrency?: unknown }).pageConcurrency === 'number'
          ? (job as { pageConcurrency?: number }).pageConcurrency!
          : PREFETCH_PAGE_CONCURRENCY_FALLBACK;
      // Performance mode pins the width at max regardless of the job's
      // stored value (client already sends 16, this covers legacy rows).
      const pageConcurrency = this.performanceMode
        ? 16
        : Math.min(
            16,
            Math.max(1, Math.trunc(rawConcurrency) || PREFETCH_PAGE_CONCURRENCY_FALLBACK),
          );
      try {
        await Promise.all(
          Array.from({ length: Math.min(pageConcurrency, toFetch.length) }, () => next()),
        );
      } catch (error) {
        if (error instanceof JobCancelledError || controller.signal.aborted || (await isCancelRequested())) {
          await this.markCancelled(jobId, { cachedPages, failedPages, failed });
          log('cancelled mid-flight');
          return;
        }
        throw error;
      }

      if (await isCancelRequested()) {
        await this.markCancelled(jobId, { cachedPages, failedPages, failed });
        log('cancelled mid-flight');
        return;
      }

      await persist();
      let completed: boolean;
      try {
        completed = await this.repo.complete(jobId, { cachedPages, failedPages, failed });
      } catch (error) {
        // A failed terminal write must not wedge the job in `running`
        // (one stuck row freezes every tracking client). Retry once;
        // a second failure falls through to the `fail()` path below,
        // and if that fails too the tick watchdog reaps the row.
        logger.warn('prefetch terminal-mark failed, retrying', {
          jobId,
          chapterId,
          error: error instanceof Error ? error.message : String(error),
        });
        completed = await this.repo.complete(jobId, { cachedPages, failedPages, failed });
      }
      if (!completed) {
        log('cancelled at finish (cancel won the race)');
        return;
      }
      this.noteJobSuccess();
      log('completed', { cachedPages, failedPages });
    } catch (error) {
      if (error instanceof JobCancelledError) {
        await this.markCancelled(jobId, { cachedPages, failedPages, failed });
        log('cancelled mid-flight');
        return;
      }
      logger.error('prefetch job errored', {
        jobId,
        chapterId,
        error: error instanceof Error ? error.message : String(error),
      });
      const message = error instanceof Error ? error.message : String(error);
      try {
        await this.repo.fail(jobId, message);
      } catch (failError) {
        logger.error('prefetch terminal-mark failed, retrying', {
          jobId,
          chapterId,
          error: failError instanceof Error ? failError.message : String(failError),
        });
        try {
          await this.repo.fail(jobId, message);
        } catch {
          // Last resort: the tick watchdog reaps stale `running` rows,
          // so the batch still settles instead of freezing forever.
          logger.error('prefetch job left running; watchdog will reap it', { jobId, chapterId });
        }
      }
      this.noteJobFailure();
    } finally {
      this.inflightAbort = null;
      if (this.inflightJobId === jobId) this.inflightJobId = null;
    }

    // Pace the batch after every chapter (success or per-chapter failure)
    // — but never after a user cancel, and never after the batch's last
    // pending chapter (nothing left to wait for). The wait applies even
    // when the chapter needed no upstream work (fully cached): the user
    // explicitly configured the pause, and skipping it made the countdown
    // never appear while chapters chained instantly — "the timer doesn't
    // work". Pushes the remaining pending chapters forward by
    // `intervalMs`. Zero delayed means this was the batch's last pending
    // chapter, so no wait is inserted after the final chapter.
    // NOTE: `_fetched`/`failedPages` below are only assigned on the success
    // path — a job-level `fail()` leaves them at 0/0 with `total` still 0,
    // and that correctly still paces (the source may be struggling, so
    // back off).
    // NOTE: the interval is re-read fresh (not trusted from the claim-time
    // snapshot) so a mid-run preset change (Off → 30s while chapter 1
    // downloads) takes effect on the very next transition. A deleted row
    // falls back to the snapshot.
    // Performance mode no longer suppresses batch pacing: the user set this
    // wait explicitly and expects it to hold (it throttles upstream requests
    // the same way the throughput profile does). Performance mode only
    // leaves pacing alone when no wait is configured (intervalMs = 0).
    if (!controller.signal.aborted && job.batchId) {
      let intervalMs = job.intervalMs;
      try {
        const fresh = await this.repo.getIntervalMs(jobId);
        if (fresh !== null) intervalMs = fresh;
      } catch {
        // Row read failed — pace with the claim-time value.
      }
      if (intervalMs > 0) {
        const delayed = await this.repo.delayBatch(job.batchId, intervalMs);
        if (delayed > 0) log('paced batch', { delayed, intervalMs });
      }
    }
  }

  private async markCancelled(
    jobId: string,
    final: { cachedPages: number; failedPages: number; failed: number[] },
  ): Promise<void> {
    await this.repo.updateProgress(jobId, final);
    await this.repo.cancel(jobId);
  }
}
