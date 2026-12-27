import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { OptimizeImagesStatus } from '@panel/shared';
import type { ImageCache, ImageKind } from './imageCache.js';
import { logger } from './logger.js';
import { optimizeImageFile } from './imageOptimize.js';

const EMPTY_STATUS: OptimizeImagesStatus = {
  state: 'idle',
  startedAt: null,
  finishedAt: null,
  etaMs: null,
  total: 0,
  processed: 0,
  converted: 0,
  skippedOptimal: 0,
  skippedAnimated: 0,
  skippedError: 0,
  bytesBefore: 0,
  bytesAfter: 0,
  currentFile: null,
  error: null,
};

/**
 * Bulk re-encoder for one kind of cached image (`cover` or `chapter`).
 * Rewrites every file of that kind to WebP — losslessly for lossless
 * sources (PNG/GIF/TIFF/AVIF), at q85 for lossy ones (JPEG, or anything
 * else) — and replaces the originals in place.
 *
 * Quality contract:
 *   - PNG-ish files are pixel-identical (WebP lossless).
 *   - JPEG files are re-encoded at q85, which is visually indistinguishable.
 *   - Animated files (pages > 1) are skipped, never flattened.
 *   - Undecodable files are skipped and reported, never corrupted.
 *   - A re-encode that would not save bytes keeps the original — so the
 *     operation is always monotonically space-neutral-or-better, and
 *     re-running it is cheap (already-WebP entries are skipped up front).
 *
 * The job runs in the background (fire-and-forget from `start()`); the
 * cache-settings page polls `getStatus()` to render a progress line. The
 * job holds no database state — the cache remains a pure cache; covers
 * fetched after a run are picked up by the next run, while chapter pages
 * are optimized automatically as they are fetched.
 */
export class ImageOptimizer {
  private job: OptimizeImagesStatus = { ...EMPTY_STATUS };

  constructor(
    private readonly imageCache: ImageCache,
    private readonly dir: string,
    private readonly kind: ImageKind,
    private readonly concurrency = 1,
  ) {}

  private get label(): string {
    return this.kind === 'cover' ? 'Cover' : 'Chapter';
  }

  /** Snapshot of the current (or last) run. */
  getStatus(): OptimizeImagesStatus {
    return { ...this.job, etaMs: this.computeEtaMs() };
  }

  /**
   * Linear projection from the run's own clock: elapsed / processed gives the
   * average per-file cost, multiplied by the files left. Kept out of `job` so
   * every poll reflects the latest progress instead of a stale sample. Null
   * until a handful of files are done — the first few timings are noise.
   */
  private computeEtaMs(): number | null {
    const { state, startedAt, processed, total } = this.job;
    if (state !== 'running' || startedAt === null) return null;
    const remaining = total - processed;
    // `processed < 20` hides the estimate during warm-up; `remaining <= 0`
    // covers the last file still in flight.
    if (processed < 20 || remaining <= 0) return null;
    const elapsedMs = Date.now() - Date.parse(startedAt);
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
    return Math.max(0, Math.round((elapsedMs / processed) * remaining));
  }

  isRunning(): boolean {
    return this.job.state === 'running';
  }

  /**
   * Kick off a run. Synchronous state transition (fail fast when one is
   * already in flight); the heavy lifting continues in the background.
   */
  start(): void {
    if (this.job.state === 'running') {
      throw new Error(`${this.label.toLowerCase()} optimization is already running`);
    }
    this.job = {
      ...EMPTY_STATUS,
      state: 'running',
      startedAt: new Date().toISOString(),
    };
    void this.run();
  }

  private async run(): Promise<void> {
    let files: string[] = [];
    try {
      files = await this.imageCache.listFilesByKind(this.kind);
      this.job.total = files.length;
    } catch (error) {
      this.fail(error);
      return;
    }

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        const rel = files[index];
        if (rel === undefined) return;
        // No cancel endpoint in v1 — a run always completes its batch.
        this.job.currentFile = basename(rel);
        await this.processFile(rel);
        this.job.processed += 1;
      }
    };

    const workerCount = Math.max(1, Math.min(this.concurrency, files.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    this.job.currentFile = null;
    this.job.state = 'done';
    this.job.finishedAt = new Date().toISOString();
    logger.info(`${this.label} optimization finished`, {
      total: this.job.total,
      converted: this.job.converted,
      skippedOptimal: this.job.skippedOptimal,
      skippedAnimated: this.job.skippedAnimated,
      skippedError: this.job.skippedError,
      bytesBefore: this.job.bytesBefore,
      bytesAfter: this.job.bytesAfter,
    });
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`${this.label} optimization failed`, { error: message });
    this.job.state = 'error';
    this.job.error = message;
    this.job.currentFile = null;
    this.job.finishedAt = new Date().toISOString();
  }

  private addBytes(before: number, after: number): void {
    this.job.bytesBefore += before;
    this.job.bytesAfter += after;
  }

  private async processFile(rel: string): Promise<void> {
    const absOld = join(this.dir, rel);
    const stem = basename(rel, extname(rel));
    const staging = join(this.dir, dirname(rel), `.staging-${randomUUID()}.webp`);
    const result = await optimizeImageFile(absOld, staging);

    if (result.status === 'converted') {
      const newRel = join(dirname(rel), `${stem}.webp`);
      try {
        await this.imageCache.swapFile(rel, newRel, staging);
        this.addBytes(result.bytesBefore, result.bytesAfter);
        this.job.converted += 1;
      } catch (error) {
        await rm(staging, { force: true }).catch(() => {});
        logger.warn(`${this.label} optimization skipped a file`, {
          file: rel,
          error: error instanceof Error ? error.message : String(error),
        });
        this.addBytes(result.bytesBefore, result.bytesBefore);
        this.job.skippedError += 1;
      }
      return;
    }

    if (result.status === 'error') {
      logger.warn(`${this.label} optimization skipped a file`, {
        file: rel,
        error: result.error,
      });
      this.addBytes(result.bytesBefore, result.bytesBefore);
      this.job.skippedError += 1;
      return;
    }

    this.addBytes(result.bytesBefore, result.bytesBefore);
    if (result.status === 'animated') this.job.skippedAnimated += 1;
    else this.job.skippedOptimal += 1;
  }
}

/** Backwards-compatible alias for the cover-only optimizer name. */
export { ImageOptimizer as CoverOptimizer };
