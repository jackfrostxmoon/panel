import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseQueryOptions,
} from '@tanstack/react-query';
import { useCallback, useEffect, useReducer } from 'react';
import type {
  AddBookmarkToFolderInput,
  Bookmark,
  BookmarkFolder,
  BookmarkFolderContents,
  BulkMarkChaptersReadInput,
  Chapter,
  ChapterBookmark,
  ChapterBookmarkPanelSummary,
  ChapterPages,
  CreateBookmarkFolderInput,
  CreateBookmarkInput,
  CreateChapterBookmarkInput,
  CreateChapterBookmarksInput,
  GenreCatalog,
  LatestPageSettings,
  DetailsPageSettings,
  SearchPageSettings,
  BookmarksPageSettings,
  CachePageSettings,
  SourceOrderSettings,
  Panel,
  PanelRating,
  PrefetchJob,
  ReadingListEntry,
  ReadingProgress,
  ReadingProgressEntry,
  RecentlyViewedPanel,
  RecordRecentlyViewedInput,
  RemoveBookmarkFromFolderInput,
  SaveProgressInput,
  SearchMode,
  SourceSearchResult,
  SetPanelRatingInput,
  Tag,
  TagWithPanel,
  UpdateBookmarkFolderInput,
  UpsertReadingListInput,
  OptimizeImagesStatus,
} from '@panel/shared';
import { log as rootLog } from '../lib/logger';
import { isIncognito } from '../utils/incognito';
import {
  getLocalProgress,
  recentLocalProgress,
  latestLocalProgressForPanel,
  localProgressForPanel,
  saveLocalProgress,
  clearLocalProgressForPanel,
  bulkMarkLocalProgress,
} from '../utils/incognitoProgress';
import {
  loadRecentlyViewed,
  recordRecentlyViewed,
  clearRecentlyViewed,
} from '../utils/recentlyViewed';
import { ApiClientError } from './client';
import {
  api,
  type ChapterDiskState,
  type DetailedSourceHealth,
  type SourceBenchmarkResult,
  type ImageCacheSizeInfo,
  type ImageConcurrencyInfo,
  type ImageCacheClearResult,
  type ImageCacheLimitInfo,
  type ImageCacheTagSummary,
} from './client';

/**
 * TanStack Query hooks — all server state lives here. Query keys are
 * centralized so mutations can invalidate exactly the right caches.
 */

/** Stable key fragment for a genre list (sorted, so re-renders with a new array reference reuse the cache). */
function genreKey(labels: readonly string[] | undefined): string {
  return [...(labels ?? [])].sort((a, b) => a.localeCompare(b)).join('|');
}

export const queryKeys = {
  search: (q: string, page: number, source?: string, genres?: readonly string[], excludes?: readonly string[], mode?: SearchMode) =>
    ['search', q, page, source ?? 'all', genreKey(genres), genreKey(excludes), mode ?? 'title'] as const,
  latest: (page: number, source?: string, genres?: readonly string[], excludes?: readonly string[], matchAll?: boolean) =>
    ['latest', page, source ?? 'all', genreKey(genres), genreKey(excludes), matchAll ? 'all' : 'any'] as const,
  panel: (id: string) => ['panel', id] as const,
  chapters: (id: string) => ['chapters', id] as const,
  chapterPages: (id: string, mkServer?: string) => ['chapterPages', id, mkServer ?? ''] as const,
  bookmarks: () => ['bookmarks'] as const,
  bookmarkByPanel: (panelId: string) => ['bookmarks', 'by-panel', panelId] as const,
  /** Server-side recently-viewed history backing the home-page rail. */
  recentlyViewed: () => ['recently-viewed'] as const,
  chapterBookmarks: (panelId: string) => ['chapterBookmarks', panelId] as const,
  /** Per-panel bookmarked-chapter counts (bookmarks-page filter dropdown). */
  chapterBookmarkPanels: () => ['chapterBookmarkPanels'] as const,
  progress: (panelId: string, chapterId: string) => ['progress', panelId, chapterId] as const,
  recentProgress: () => ['progress', 'recent'] as const,
  progressLatestByPanel: (panelId: string) => ['progress', 'latest-by-panel', panelId] as const,
  progressByPanel: (panelId: string) => ['progress', 'by-panel', panelId] as const,
  readingList: (status?: 'want_to_read' | 'reading' | 'completed') =>
    ['reading-list', status ?? 'all'] as const,
  readingListByPanel: (panelId: string) => ['reading-list', 'by-panel', panelId] as const,
  bookmarkFolders: () => ['bookmark-folders'] as const,
  bookmarkFolderContents: (folderId: string | null) =>
    ['bookmark-folders', 'contents', folderId ?? 'default'] as const,
  panelRating: (panelId: string) => ['rating', panelId] as const,
  tags: () => ['tags'] as const,
  tagsByPanel: (panelId: string) => ['tags', 'by-panel', panelId] as const,
  imageCacheStats: () => ['imageCache', 'stats'] as const,
  /** Status of the bulk cover re-encode job (polled while it runs). */
  optimizeCoversStatus: () => ['optimizeCovers', 'status'] as const,
  /** Status of the bulk chapter-page re-encode job (polled while it runs). */
  optimizeChaptersStatus: () => ['optimizeChapters', 'status'] as const,
  /** Custom size-limit override for the on-disk image cache. */
  imageCacheLimit: () => ['imageCache', 'limit'] as const,
  /** Upstream-fetch concurrency override for the image proxy. */
  imageConcurrency: () => ['imageCache', 'concurrency'] as const,
  /** Per-panel totals (cover + chapter pages merged) for the "Your panel"
      * rows. The key includes the sorted chapter-tag list as well as the
      * panel-id list: the server only attributes chapter pages to their
      * panel when the client sends the chapter ids, so a cache built with
      * `chapterTags=[]` (e.g. before any chapter has been opened this
      * session) would otherwise be reused after a chapter opens and the
      * "Your panel" rows would silently read as 0 B for the freshly-opened
      * panel's chapter footprint. Sorting keeps the key stable across
      * re-renders that produce a new array reference for the same ids. */
  imageCacheTagsSize: (panelIds: readonly string[], chapterTags: readonly string[]) =>
    [
      'imageCache',
      'tagsSize',
      [...panelIds].sort().join('|'),
      [...chapterTags].sort().join('|'),
    ] as const,
  /** Latest-page preferences persisted to `data/display/latest.json`. */
  latestSettings: () => ['latest-settings'] as const,
  detailsSettings: () => ['details-settings'] as const,
  /** Search-page preferences persisted to `data/display/search.json`. */
  searchSettings: () => ['search-settings'] as const,
  /** Bookmarks-page preferences persisted to `data/display/bookmarks.json`. */
  bookmarksSettings: () => ['bookmarks-settings'] as const,
  /** Cache-page preferences persisted to `data/display/cache.json`. */
  cacheSettings: () => ['cache-settings'] as const,
  /** Source display order persisted to `data/display/sources.json`. */
  sourceOrder: () => ['source-order'] as const,
  /** A source's full genre catalog for the filter dropdowns. */
  genreCatalog: (source: string) => ['genres', 'catalog', source] as const,
  healthDetailed: () => ['health', 'detailed'] as const,
  /** Latest prefetch job per chapter id (any status). Sorted ids keep the
   *  key stable across re-renders that produce a new array reference. */
  prefetchByChapters: (chapterIds: readonly string[]) =>
    ['prefetch', 'by-chapters', [...chapterIds].sort().join('|')] as const,
};

type QueryOpts<T> = Omit<UseQueryOptions<T, ApiClientError>, 'queryKey' | 'queryFn'>;

/**
 * Scoped loggers for the queries and mutations the Sources page leans on.
 * Each lifecycle step (fetch start/ok/fail, mutation save/fail) is traced so a
 * stalled poll or a lost order write is visible without opening devtools.
 */
const healthLog = rootLog.child('query.health');
const benchmarkLog = rootLog.child('query.benchmark');
const orderLog = rootLog.child('query.sourceOrder');

export function useSearch(
  query: string,
  page = 1,
  source?: string,
  genres?: readonly string[],
  excludes?: readonly string[],
  opts?: QueryOpts<SourceSearchResult>,
  mode?: SearchMode,
) {
  return useQuery<SourceSearchResult, ApiClientError>({
    queryKey: queryKeys.search(query, page, source, genres, excludes, mode),
    queryFn: () => api.search(query, page, source, genres, excludes, mode),
    enabled: query.trim().length > 0,
    staleTime: 60_000,
    ...opts,
  });
}

export function useLatest(
  page = 1,
  source?: string,
  genres?: readonly string[],
  excludes?: readonly string[],
  opts?: QueryOpts<SourceSearchResult>,
  matchAll = false,
) {
  return useQuery<SourceSearchResult, ApiClientError>({
    queryKey: queryKeys.latest(page, source, genres, excludes, matchAll),
    queryFn: () => api.latest(page, source, genres, excludes, matchAll),
    staleTime: 60_000,
    ...opts,
  });
}

/**
 * Source-health telemetry (`/api/health/detailed`). Best-effort
 * diagnostics: polled in the background, never retries (a down API must
 * not spin), and failures are ignored by the UI. Backs the Sources page.
 */
export function useSourceImageHealth(opts?: QueryOpts<{ status: string; sources: DetailedSourceHealth[] }>) {
  return useQuery<{ status: string; sources: DetailedSourceHealth[] }, ApiClientError>({
    queryKey: queryKeys.healthDetailed(),
    // This query polls every 60s and drives the Sources page, so each fetch is
    // traced: which pass it was (initial vs background refetch) and what the
    // payload looked like. A failed poll is expected when the API is down, so
    // it logs at warn rather than error — the UI already tolerates it.
    queryFn: async ({ meta }) => {
      const phase = meta?.['phase'] === 'background' ? 'refetch' : 'initial';
      healthLog.debug('fetch start', { phase });
      try {
        const data = await api.getDetailedHealth();
        healthLog.debug('fetch ok', {
          phase,
          status: data.status,
          sourceCount: data.sources.length,
          enabledCount: data.sources.filter((s) => s.enabled).length,
        });
        return data;
      } catch (error) {
        healthLog.warn('fetch failed', {
          phase,
          code: error instanceof ApiClientError ? error.code : 'UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
    ...opts,
  });
}

/**
 * Live per-source fault check (`POST /api/health/benchmark`). Never polled
 * in the background — the probe hits every enabled source's live listing.
 * The Sources page triggers it manually, or once on page open when the user
 * opts into auto-checking missing/stale results.
 */
export function useBenchmarkSources() {
  return useMutation<{ checkedAt: string; results: SourceBenchmarkResult[] }, ApiClientError, string | undefined>({
    // One probe per mutation (the Sources page runs them sequentially). The
    // per-row outcome is logged here so the trace survives even if the page
    // unmounts mid-run.
    mutationFn: async (source) => {
      const startedAt = performance.now();
      benchmarkLog.debug('probe start', { source: source ?? '(all)' });
      try {
        const data = await api.benchmarkSources(source);
        for (const row of data.results) {
          const summary = {
            source: row.name,
            enabled: row.enabled,
            ok: row.ok,
            latencyMs: row.latencyMs,
            items: row.items,
            errorCode: row.errorCode,
          };
          if (row.ok) benchmarkLog.info('probe ok', summary);
          else benchmarkLog.warn('probe down', { ...summary, errorMessage: row.errorMessage });
        }
        return data;
      } catch (error) {
        benchmarkLog.error('probe request failed', {
          source: source ?? '(all)',
          durationMs: Math.round(performance.now() - startedAt),
          code: error instanceof ApiClientError ? error.code : 'UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    retry: false,
  });
}

/**
 * Latest-page preferences (`data/display/latest.json` on the server).
 * OFF by default — classic Previous/Next pagination until the user opts in.
 */
export function useLatestSettings(opts?: QueryOpts<LatestPageSettings>) {
  return useQuery<LatestPageSettings, ApiClientError>({
    queryKey: queryKeys.latestSettings(),
    queryFn: () => api.getLatestSettings(),
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the infinite-scroll toggle; refreshes the settings query on success. */
export function useSaveLatestSettings() {
  const queryClient = useQueryClient();
  return useMutation<LatestPageSettings, ApiClientError, LatestPageSettings>({
    mutationFn: (settings) => api.saveLatestSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.latestSettings(), data);
    },
  });
}

/**
 * Details-page preferences (`data/display/details.json` on the server).
 * Includes the heuristic "Filler" chapter-marker visibility on the
 * details-page chapter list.
 */
export function useDetailsSettings(opts?: QueryOpts<DetailsPageSettings>) {
  return useQuery<DetailsPageSettings, ApiClientError>({
    queryKey: queryKeys.detailsSettings(),
    queryFn: () => api.getDetailsSettings(),
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the details-page preferences; refreshes the settings query on success. */
export function useSaveDetailsSettings() {
  const queryClient = useQueryClient();
  return useMutation<DetailsPageSettings, ApiClientError, DetailsPageSettings>({
    mutationFn: (settings) => api.saveDetailsSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.detailsSettings(), data);
    },
  });
}

/**
 * Search-page preferences (`data/display/search.json` on the server).
 * OFF by default — classic Previous/Next pagination until the user opts in.
 */
export function useSearchSettings(opts?: QueryOpts<SearchPageSettings>) {
  return useQuery<SearchPageSettings, ApiClientError>({
    queryKey: queryKeys.searchSettings(),
    queryFn: () => api.getSearchSettings(),
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the infinite-scroll toggle; refreshes the settings query on success. */
export function useSaveSearchSettings() {
  const queryClient = useQueryClient();
  return useMutation<SearchPageSettings, ApiClientError, SearchPageSettings>({
    mutationFn: (settings) => api.saveSearchSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.searchSettings(), data);
    },
  });
}

/**
 * Bookmarks-page preferences (`data/display/bookmarks.json` on the server).
 * Cards layout by default — the compact list shows a cover preview on
 * title hover instead.
 */
export function useBookmarksSettings(opts?: QueryOpts<BookmarksPageSettings>) {
  return useQuery<BookmarksPageSettings, ApiClientError>({
    queryKey: queryKeys.bookmarksSettings(),
    queryFn: () => api.getBookmarksSettings(),
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the bookmarks card/list layout; refreshes the settings query on success. */
export function useSaveBookmarksSettings() {
  const queryClient = useQueryClient();
  return useMutation<BookmarksPageSettings, ApiClientError, BookmarksPageSettings>({
    mutationFn: (settings) => api.saveBookmarksSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.bookmarksSettings(), data);
    },
  });
}

/**
 * Cache-page preferences (`data/display/cache.json` on the server).
 * Manual refresh by default — live mode polls the stats/size queries.
 */
export function useCacheSettings(opts?: QueryOpts<CachePageSettings>) {
  return useQuery<CachePageSettings, ApiClientError>({
    queryKey: queryKeys.cacheSettings(),
    queryFn: () => api.getCacheSettings(),
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the live-refresh toggle; refreshes the settings query on success. */
export function useSaveCacheSettings() {
  const queryClient = useQueryClient();
  return useMutation<CachePageSettings, ApiClientError, CachePageSettings>({
    mutationFn: (settings) => api.saveCacheSettings(settings),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.cacheSettings(), data);
    },
  });
}

/** Flush server memory (TTL cache + image index). */
export function useFlushMemory() {
  const queryClient = useQueryClient();
  return useMutation<
    { flushed: boolean; panelCacheCleared: boolean; imageIndexDropped: boolean; memoryBeforeBytes?: number; memoryAfterBytes?: number },
    ApiClientError,
    void
  >({
    mutationFn: () => api.flushMemory(),
    onSuccess: () => {
      // After a flush, refresh stats so the UI reflects the cleared state.
      void queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheStats() });
    },
  });
}

/**
 * Source display order (`data/display/sources.json` on the server).
 * Canonical order by default — the Sources page editor writes here.
 */
export function useSourceOrder(opts?: QueryOpts<SourceOrderSettings>) {
  return useQuery<SourceOrderSettings, ApiClientError>({
    queryKey: queryKeys.sourceOrder(),
    queryFn: async () => {
      orderLog.debug('load saved order');
      try {
        const data = await api.getSourceOrder();
        orderLog.debug('loaded saved order', {
          order: data.order,
          custom: data.order.length > 0,
        });
        return data;
      } catch (error) {
        orderLog.warn('could not load saved order — falling back to built-in order', {
          code: error instanceof ApiClientError ? error.code : 'UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    staleTime: 60_000,
    ...opts,
  });
}

/** Persist the source order; refreshes the settings query on success. */
export function useSaveSourceOrder() {
  const queryClient = useQueryClient();
  return useMutation<SourceOrderSettings, ApiClientError, SourceOrderSettings>({
    mutationFn: async (settings) => {
      orderLog.info('saving order', {
        order: settings.order,
        count: settings.order.length,
        reset: settings.order.length === 0,
      });
      try {
        const saved = await api.saveSourceOrder(settings);
        orderLog.info('order saved', { order: saved.order });
        return saved;
      } catch (error) {
        orderLog.error('order save failed', {
          requested: settings.order,
          code: error instanceof ApiClientError ? error.code : 'UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.sourceOrder(), data);
      orderLog.debug('source-order query cache updated', { order: data.order });
    },
  });
}

/**
 * A source's full genre catalog for the filter dropdowns. Empty when the
 * source publishes no genre index (or while loading) — callers fall back
 * to the genres seen on the current result page. Cached client-side for
 * hours; the server caches per source for a day.
 */
export function useGenreList(source: string, opts?: QueryOpts<GenreCatalog>) {
  return useQuery<GenreCatalog, ApiClientError>({
    queryKey: queryKeys.genreCatalog(source),
    queryFn: () => api.getGenreList(source),
    enabled: source.trim().length > 0,
    staleTime: 6 * 60 * 60_000,
    ...opts,
  });
}

/** Resolve a pasted source page url ("https://hiperdex.com/manga/…") to a panel id. */
export function useResolvePanelUrl() {
  return useMutation<{ panelId: string; source: string }, ApiClientError, string>({
    mutationFn: (url) => api.resolvePanelUrl(url),
  });
}

export function usePanel(id: string, opts?: QueryOpts<Panel>) {
  return useQuery<Panel, ApiClientError>({
    queryKey: queryKeys.panel(id),
    queryFn: () => api.getPanel(id),
    staleTime: 5 * 60_000,
    refetchOnMount: 'always',
    ...opts,
  });
}

export function useChapters(id: string, opts?: QueryOpts<Chapter[]>) {
  return useQuery<Chapter[], ApiClientError>({
    queryKey: queryKeys.chapters(id),
    queryFn: () => api.getChapters(id),
    staleTime: 5 * 60_000,
    refetchOnMount: 'always',
    ...opts,
  });
}

/**
 * Fetch the panel's live chapter list (bypassing the server's cached-rows
 * fast path) and update the TanStack cache, so the reader's chapter hop can
 * see chapters added after the cached list was fetched.
 */
export function useRefreshChapters() {
  const queryClient = useQueryClient();
  return useCallback(
    async (id: string): Promise<Chapter[]> => {
      const fresh = await api.getChapters(id, { fresh: true });
      queryClient.setQueryData(queryKeys.chapters(id), fresh);
      return fresh;
    },
    [queryClient],
  );
}

export function useChapterPages(id: string, opts?: QueryOpts<ChapterPages> & { mkServer?: string }) {
  const mkServer = opts?.mkServer;
  return useQuery<ChapterPages, ApiClientError>({
    queryKey: queryKeys.chapterPages(id, mkServer ?? ''),
    // Forward TanStack's signal so closing the reader (or hopping to an
    // already-cached chapter) aborts the in-flight JSON fetch instead of
    // letting the server finish scraping a chapter nobody reads anymore.
    queryFn: ({ signal }) => api.getChapterPages(id, signal, mkServer),
    staleTime: 30 * 60_000,
    refetchOnMount: 'always',
    ...opts,
  });
}

/**
 * Background prefetch for the next chapter (T3-1). The API caches chapter
 * page payloads server-side (and persists them to `chapter_pages`), so a
 * prefetched chapter turns instantly when the user reaches the end of the
 * current one — and stays available offline. Callers should skip this in
 * data-saver mode.
 */
export function usePrefetchChapterPages() {
  const queryClient = useQueryClient();
  const prefetch = useCallback((chapterId: string) => {
    // Skip if it's already in the cache (any state) — no duplicate work.
    if (queryClient.getQueryData(queryKeys.chapterPages(chapterId))) return;
    void queryClient.prefetchQuery({
      queryKey: queryKeys.chapterPages(chapterId),
      // Abortable like the main fetch (see useChapterPages): the reader
      // cancels this on close/hop via cancelPrefetchChapterPages below.
      queryFn: ({ signal }) => api.getChapterPages(chapterId, signal),
      staleTime: 30 * 60_000,
    });
  }, [queryClient]);
  const cancel = useCallback((chapterId: string) => {
    void queryClient.cancelQueries({ queryKey: queryKeys.chapterPages(chapterId) });
  }, [queryClient]);
  // The prefetch callback carries its canceller so the reader can abort
  // an abandoned next-chapter fetch on close/hop with one reference.
  return Object.assign(prefetch, { cancel });
}

export function useBookmarks(opts?: QueryOpts<Bookmark[]>) {
  return useQuery<Bookmark[], ApiClientError>({
    queryKey: queryKeys.bookmarks(),
    queryFn: () => api.getBookmarks(),
    // Shelf data changes rarely (mutations invalidate explicitly) — avoid
    // refetching the whole library on every bookmarks-page visit.
    staleTime: 60_000,
    ...opts,
  });
}

export function useBookmarkByPanel(panelId: string, opts?: QueryOpts<Bookmark | null>) {
  return useQuery<Bookmark | null, ApiClientError>({
    queryKey: queryKeys.bookmarkByPanel(panelId),
    queryFn: () => api.getBookmarkByPanel(panelId),
    ...opts,
  });
}

export function useChapterBookmarks(panelId: string, opts?: QueryOpts<ChapterBookmark[]>) {
  return useQuery<ChapterBookmark[], ApiClientError>({
    queryKey: queryKeys.chapterBookmarks(panelId),
    queryFn: () => api.getChapterBookmarks(panelId),
    enabled: panelId.length > 0,
    ...opts,
  });
}

/** Per-panel bookmarked-chapter counts — joins against the bookmarks shelf
    for the "With/Without bookmarked chapters" filter. Fetched once per
    session; invalidated by the chapter-bookmark mutations. */
export function useChapterBookmarkPanels(opts?: QueryOpts<ChapterBookmarkPanelSummary[]>) {
  return useQuery<ChapterBookmarkPanelSummary[], ApiClientError>({
    queryKey: queryKeys.chapterBookmarkPanels(),
    queryFn: () => api.getChapterBookmarkPanels(),
    ...opts,
  });
}

export function useProgress(
  panelId: string,
  chapterId: string,
  opts?: QueryOpts<ReadingProgress | null>,
) {
  return useQuery<ReadingProgress | null, ApiClientError>({
    queryKey: queryKeys.progress(panelId, chapterId),
    queryFn: () =>
      // Incognito: browser-only progress store, never the network.
      isIncognito() ? Promise.resolve(getLocalProgress(panelId, chapterId)) : api.getProgress(panelId, chapterId),
    staleTime: 30_000,
    ...opts,
  });
}

export function useRecentProgress(opts?: QueryOpts<ReadingProgressEntry[]>) {
  return useQuery<ReadingProgressEntry[], ApiClientError>({
    queryKey: queryKeys.recentProgress(),
    queryFn: () =>
      isIncognito() ? Promise.resolve(recentLocalProgress()) : api.getRecentProgress(),
    ...opts,
  });
}

/**
 * Server-side recently-viewed history (home-page rail). Falls back to the
 * localStorage rail in the page component while loading or offline.
 */
export function useRecentlyViewed(opts?: QueryOpts<RecentlyViewedPanel[]>) {
  return useQuery<RecentlyViewedPanel[], ApiClientError>({
    queryKey: queryKeys.recentlyViewed(),
    queryFn: () => {
      // Incognito: the rail is sourced from localStorage only — the
      // server-side history is not read either, let alone written.
      if (isIncognito()) {
        return Promise.resolve(
          loadRecentlyViewed().map((entry) => ({
            id: entry.id,
            title: entry.title,
            coverUrl: entry.coverUrl,
            source: entry.source,
            sourceUrl: entry.sourceUrl ?? '',
            status: entry.status ?? 'unknown',
            latestChapter: entry.latestChapter ?? null,
            viewedAt: entry.viewedAt,
          })),
        );
      }
      return api.getRecentlyViewed();
    },
    staleTime: 30_000,
    ...opts,
  });
}

/**
 * Latest progress entry for one panel (any chapter), or null. Backs the
 * details page's Continue button, which must not depend on the capped
 * global recent list.
 */
export function useLatestProgressForPanel(panelId: string, opts?: QueryOpts<ReadingProgressEntry | null>) {
  return useQuery<ReadingProgressEntry | null, ApiClientError>({
    queryKey: queryKeys.progressLatestByPanel(panelId),
    queryFn: () =>
      isIncognito()
        ? Promise.resolve(latestLocalProgressForPanel(panelId))
        : api.getLatestProgressByPanel(panelId),
    enabled: panelId.length > 0,
    staleTime: 30_000,
    refetchOnMount: 'always',
    ...opts,
  });
}

/**
 * Every progress entry for one panel (any chapter). Backs the details
 * page's chapter read markers — unlike the capped global recent list,
 * this survives after the panel falls out of the top-N window.
 */
export function useProgressForPanel(panelId: string, opts?: QueryOpts<ReadingProgressEntry[]>) {
  return useQuery<ReadingProgressEntry[], ApiClientError>({
    queryKey: queryKeys.progressByPanel(panelId),
    queryFn: () =>
      isIncognito()
        ? Promise.resolve(localProgressForPanel(panelId))
        : api.getProgressForPanel(panelId),
    enabled: panelId.length > 0,
    staleTime: 30_000,
    refetchOnMount: 'always',
    ...opts,
  });
}

/* ------------------------------------------------------------------------ */
/* Mutations                                                                 */
/* ------------------------------------------------------------------------ */

/* ------------------------------------------------------------------------ */
/* Optimistic cache helpers                                                 */
/* ------------------------------------------------------------------------ */

type QuerySnapshotEntry = { queryKey: QueryKey; data: unknown };

const FOLDER_CONTENTS_KEY = ['bookmark-folders', 'contents'] as const;

function snapshotQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  descriptors: ReadonlyArray<{ key: QueryKey; prefix?: boolean }>,
): QuerySnapshotEntry[] {
  const snapshot: QuerySnapshotEntry[] = [];
  const seen = new Set<string>();
  for (const { key, prefix } of descriptors) {
    if (prefix) {
      for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: key })) {
        const id = JSON.stringify(queryKey);
        if (seen.has(id)) continue;
        seen.add(id);
        snapshot.push({ queryKey, data });
      }
      continue;
    }
    const id = JSON.stringify(key);
    if (seen.has(id)) continue;
    seen.add(id);
    snapshot.push({ queryKey: key, data: queryClient.getQueryData(key) });
  }
  return snapshot;
}

function restoreQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  snapshot: readonly QuerySnapshotEntry[],
): void {
  for (const entry of snapshot) {
    queryClient.setQueryData(entry.queryKey, entry.data);
  }
}

function bookmarkSnapshotKeys(panelId?: string): Array<{ key: QueryKey; prefix?: boolean }> {
  const keys: Array<{ key: QueryKey; prefix?: boolean }> = [
    { key: queryKeys.bookmarks() },
    { key: FOLDER_CONTENTS_KEY, prefix: true },
  ];
  if (panelId) keys.push({ key: queryKeys.bookmarkByPanel(panelId) });
  return keys;
}

async function cancelBookmarkQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  panelId?: string,
): Promise<void> {
  await queryClient.cancelQueries({ queryKey: queryKeys.bookmarks() });
  await queryClient.cancelQueries({ queryKey: FOLDER_CONTENTS_KEY });
  if (panelId) {
    await queryClient.cancelQueries({ queryKey: queryKeys.bookmarkByPanel(panelId) });
  }
}

/** Patch the bookmark list and every cached folder-contents list in place. */
function patchBookmarkItems(
  queryClient: ReturnType<typeof useQueryClient>,
  updater: (items: Bookmark[]) => Bookmark[],
): void {
  queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(), (previous) =>
    previous === undefined ? previous : updater(previous),
  );
  queryClient.setQueriesData<BookmarkFolderContents>(
    { queryKey: FOLDER_CONTENTS_KEY },
    (previous) => (previous ? { ...previous, items: updater(previous.items) } : previous),
  );
}

/** Patch the joined reading progress on every cached bookmark for a panel. */
function patchBookmarkProgress(
  queryClient: ReturnType<typeof useQueryClient>,
  panelId: string,
  progress: Bookmark['progress'],
): void {
  const update = (items: Bookmark[]) =>
    items.map((bookmark) => (bookmark.panelId === panelId ? { ...bookmark, progress } : bookmark));
  patchBookmarkItems(queryClient, update);
  queryClient.setQueryData<Bookmark | null>(queryKeys.bookmarkByPanel(panelId), (previous) =>
    previous ? { ...previous, progress } : previous,
  );
}

function patchBookmarkFolderMembership(
  queryClient: ReturnType<typeof useQueryClient>,
  bookmarkId: string,
  updater: (folderIds: string[]) => string[],
): void {
  const updateItems = (items: Bookmark[]) =>
    items.map((bookmark) =>
      bookmark.id === bookmarkId
        ? { ...bookmark, folderIds: updater(bookmark.folderIds ?? []) }
        : bookmark,
    );
  queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(), (previous) =>
    previous === undefined ? previous : updateItems(previous),
  );
  queryClient.setQueriesData<BookmarkFolderContents>(
    { queryKey: FOLDER_CONTENTS_KEY },
    (previous) => (previous ? { ...previous, items: updateItems(previous.items) } : previous),
  );
  queryClient.setQueriesData<Bookmark | null>(
    { queryKey: ['bookmarks', 'by-panel'] },
    (previous) =>
      previous && previous.id === bookmarkId
        ? { ...previous, folderIds: updater(previous.folderIds ?? []) }
        : previous,
  );
}

function findCachedBookmark(
  queryClient: ReturnType<typeof useQueryClient>,
  bookmarkId: string,
): Bookmark | undefined {
  const list = queryClient.getQueryData<Bookmark[]>(queryKeys.bookmarks());
  const fromList = list?.find((bookmark) => bookmark.id === bookmarkId);
  if (fromList) return fromList;
  for (const [, contents] of queryClient.getQueriesData<BookmarkFolderContents>({
    queryKey: FOLDER_CONTENTS_KEY,
  })) {
    const found = contents?.items.find((bookmark) => bookmark.id === bookmarkId);
    if (found) return found;
  }
  for (const [, bookmark] of queryClient.getQueriesData<Bookmark | null>({
    queryKey: ['bookmarks', 'by-panel'],
  })) {
    if (bookmark?.id === bookmarkId) return bookmark;
  }
  return undefined;
}

function chapterBookmarkSnapshotKeys(panelId: string): Array<{ key: QueryKey }> {
  return [
    { key: queryKeys.chapterBookmarks(panelId) },
    { key: queryKeys.chapterBookmarkPanels() },
  ];
}

function patchChapterBookmarkPanelCount(
  queryClient: ReturnType<typeof useQueryClient>,
  panelId: string,
  delta: number,
): void {
  queryClient.setQueryData<ChapterBookmarkPanelSummary[]>(
    queryKeys.chapterBookmarkPanels(),
    (previous) => {
      if (previous === undefined) return previous;
      const existing = previous.find((row) => row.panelId === panelId);
      if (!existing) {
        return delta > 0 ? [...previous, { panelId, count: delta }] : previous;
      }
      const nextCount = existing.count + delta;
      if (nextCount <= 0) return previous.filter((row) => row.panelId !== panelId);
      return previous.map((row) => (row.panelId === panelId ? { ...row, count: nextCount } : row));
    },
  );
}

export function useAddBookmark() {
  const queryClient = useQueryClient();
  return useMutation<
    Bookmark,
    ApiClientError,
    CreateBookmarkInput,
    { snapshot: QuerySnapshotEntry[]; alreadyBookmarked: boolean }
  >({
    mutationFn: (input) => api.addBookmark(input),
    onMutate: async (input) => {
      await cancelBookmarkQueries(queryClient, input.panelId);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys(input.panelId));
      const byPanel = queryClient.getQueryData<Bookmark | null>(
        queryKeys.bookmarkByPanel(input.panelId),
      );
      const alreadyBookmarked = Boolean(byPanel);
      if (!byPanel) {
        const foldersData = queryClient.getQueryData<{
          folders: BookmarkFolder[];
          defaultId: string | null;
        }>(queryKeys.bookmarkFolders());
        const defaultFolderId =
          foldersData?.defaultId ?? foldersData?.folders.find((folder) => folder.isDefault)?.id;
        const now = new Date().toISOString();
        const optimistic: Bookmark = {
          id: `optimistic:${input.panelId}`,
          panelId: input.panelId,
          title: input.title,
          coverUrl: input.coverUrl ?? null,
          source: input.source,
          sourceUrl: input.sourceUrl,
          createdAt: now,
          updatedAt: now,
          status: 'unknown',
          genres: [],
          summary: null,
          altTitles: [],
          authors: [],
          artists: [],
          latestChapter: null,
          latestChapterCachedAt: null,
          latestChapterPublishedAt: null,
          folderIds: defaultFolderId ? [defaultFolderId] : [],
          progress: null,
        };
        queryClient.setQueryData<Bookmark | null>(
          queryKeys.bookmarkByPanel(input.panelId),
          optimistic,
        );
        const list = queryClient.getQueryData<Bookmark[]>(queryKeys.bookmarks());
        if (list && !list.some((bookmark) => bookmark.panelId === input.panelId)) {
          queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(), [optimistic, ...list]);
        }
        queryClient.setQueriesData<BookmarkFolderContents>(
          { queryKey: FOLDER_CONTENTS_KEY },
          (previous) => {
            if (!previous?.folder?.isDefault) return previous;
            if (previous.items.some((bookmark) => bookmark.panelId === input.panelId)) {
              return previous;
            }
            return { ...previous, items: [optimistic, ...previous.items] };
          },
        );
      }
      return { snapshot, alreadyBookmarked };
    },
    onSuccess: (bookmark) => {
      queryClient.setQueryData(queryKeys.bookmarkByPanel(bookmark.panelId), bookmark);
      const list = queryClient.getQueryData<Bookmark[]>(queryKeys.bookmarks());
      if (list) {
        const exists = list.some(
          (item) => item.id === bookmark.id || item.panelId === bookmark.panelId,
        );
        queryClient.setQueryData<Bookmark[]>(
          queryKeys.bookmarks(),
          exists
            ? list.map((item) =>
                item.id === bookmark.id || item.panelId === bookmark.panelId ? bookmark : item,
              )
            : [bookmark, ...list],
        );
      }
      queryClient.setQueriesData<BookmarkFolderContents>(
        { queryKey: FOLDER_CONTENTS_KEY },
        (previous) => {
          if (!previous) return previous;
          const has = previous.items.some(
            (item) => item.id === bookmark.id || item.panelId === bookmark.panelId,
          );
          if (!has) return previous;
          return {
            ...previous,
            items: previous.items.map((item) =>
              item.id === bookmark.id || item.panelId === bookmark.panelId ? bookmark : item,
            ),
          };
        },
      );
    },
    onError: (_error, _input, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useRemoveBookmark() {
  const queryClient = useQueryClient();
  return useMutation<
    { id: string },
    ApiClientError,
    { id: string; panelId: string },
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: ({ id }) => api.removeBookmark(id),
    onMutate: async ({ id, panelId }) => {
      await cancelBookmarkQueries(queryClient, panelId);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys(panelId));
      queryClient.setQueryData(queryKeys.bookmarkByPanel(panelId), null);
      patchBookmarkItems(queryClient, (items) =>
        items.filter((item) => item.id !== id && item.panelId !== panelId),
      );
      return { snapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

/** Fire-and-forget from the details page — the local rail covers offline. */
export function useRecordRecentlyViewed() {
  const queryClient = useQueryClient();
  return useMutation<RecentlyViewedPanel, ApiClientError, RecordRecentlyViewedInput>({
    mutationFn: (input): Promise<RecentlyViewedPanel> => {
      // Incognito: write the browser-only rail and resolve with a
      // synthesized row — the server is never touched.
      if (isIncognito()) {
        recordRecentlyViewed({
          id: input.panelId,
          title: input.title,
          coverUrl: input.coverUrl ?? null,
          source: input.source,
          sourceUrl: input.sourceUrl,
          status: input.status,
          latestChapter: null,
          updatedAt: null,
        });
        return Promise.resolve({
          id: input.panelId,
          title: input.title,
          coverUrl: input.coverUrl ?? null,
          source: input.source,
          sourceUrl: input.sourceUrl,
          status: input.status ?? 'unknown',
          latestChapter: null,
          viewedAt: new Date().toISOString(),
        });
      }
      return api.recordRecentlyViewed(input);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recentlyViewed() });
    },
  });
}

export function useClearRecentlyViewed() {
  const queryClient = useQueryClient();
  return useMutation<{ count: number }, ApiClientError, void>({
    mutationFn: () => {
      if (isIncognito()) {
        const count = loadRecentlyViewed().length;
        clearRecentlyViewed();
        return Promise.resolve({ count });
      }
      return api.clearRecentlyViewed();
    },
    onSuccess: () => {
      queryClient.setQueryData<RecentlyViewedPanel[]>(queryKeys.recentlyViewed(), []);
    },
  });
}

export function useAddChapterBookmark() {
  const queryClient = useQueryClient();
  return useMutation<
    ChapterBookmark,
    ApiClientError,
    CreateChapterBookmarkInput,
    { snapshot: QuerySnapshotEntry[]; wasBookmarked: boolean; hadList: boolean }
  >({
    mutationFn: (input) => api.addChapterBookmark(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.chapterBookmarks(input.panelId) });
      const snapshot = snapshotQueries(queryClient, chapterBookmarkSnapshotKeys(input.panelId));
      const list = queryClient.getQueryData<ChapterBookmark[]>(
        queryKeys.chapterBookmarks(input.panelId),
      );
      const wasBookmarked = list?.some((item) => item.chapterId === input.chapterId) ?? false;
      if (list !== undefined && !wasBookmarked) {
        const optimistic: ChapterBookmark = {
          id: `optimistic:${input.chapterId}`,
          panelId: input.panelId,
          chapterId: input.chapterId,
          createdAt: new Date().toISOString(),
        };
        queryClient.setQueryData(queryKeys.chapterBookmarks(input.panelId), [optimistic, ...list]);
      }
      if (list !== undefined && !wasBookmarked) {
        patchChapterBookmarkPanelCount(queryClient, input.panelId, 1);
      }
      return { snapshot, wasBookmarked, hadList: list !== undefined };
    },
    onSuccess: (bookmark, input, context) => {
      const list = queryClient.getQueryData<ChapterBookmark[]>(
        queryKeys.chapterBookmarks(input.panelId),
      );
      if (list !== undefined) {
        const exists = list.some((item) => item.chapterId === bookmark.chapterId);
        queryClient.setQueryData<ChapterBookmark[]>(
          queryKeys.chapterBookmarks(input.panelId),
          exists
            ? list.map((item) =>
                item.chapterId === bookmark.chapterId ? bookmark : item,
              )
            : [bookmark, ...list],
        );
      } else if (!context?.hadList) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.chapterBookmarks(input.panelId),
        });
      }
      // Panel counts are a small endpoint, but marking them stale without
      // refetching keeps the current view stable until the next visit.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.chapterBookmarkPanels(),
        refetchType: 'none',
      });
    },
    onError: (_error, _input, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useAddChapterBookmarks() {
  const queryClient = useQueryClient();
  return useMutation<
    ChapterBookmark[],
    ApiClientError,
    CreateChapterBookmarksInput,
    { snapshot: QuerySnapshotEntry[]; addedCount: number; hadList: boolean }
  >({
    mutationFn: (input) => api.addChapterBookmarks(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.chapterBookmarks(input.panelId) });
      const snapshot = snapshotQueries(queryClient, chapterBookmarkSnapshotKeys(input.panelId));
      const list = queryClient.getQueryData<ChapterBookmark[]>(
        queryKeys.chapterBookmarks(input.panelId),
      );
      const existing = new Set((list ?? []).map((item) => item.chapterId));
      const now = new Date().toISOString();
      const newItems = input.chapters
        .filter((chapter) => !existing.has(chapter.chapterId))
        .map<ChapterBookmark>((chapter) => ({
          id: `optimistic:${chapter.chapterId}`,
          panelId: input.panelId,
          chapterId: chapter.chapterId,
          createdAt: now,
        }));
      if (list !== undefined && newItems.length > 0) {
        queryClient.setQueryData(queryKeys.chapterBookmarks(input.panelId), [
          ...newItems,
          ...list,
        ]);
        patchChapterBookmarkPanelCount(queryClient, input.panelId, newItems.length);
      }
      return { snapshot, addedCount: newItems.length, hadList: list !== undefined };
    },
    onSuccess: (bookmarks, input, context) => {
      const list = queryClient.getQueryData<ChapterBookmark[]>(
        queryKeys.chapterBookmarks(input.panelId),
      );
      if (list !== undefined) {
        const byChapter = new Map(bookmarks.map((item) => [item.chapterId, item] as const));
        const knownChapters = new Set(list.map((item) => item.chapterId));
        for (const chapter of input.chapters) {
          if (!byChapter.has(chapter.chapterId) && !knownChapters.has(chapter.chapterId)) {
            // Already in cache optimistically but the server didn't return it
            // (idempotent conflict) — drop the optimistic placeholder.
            byChapter.set(chapter.chapterId, {
              id: `optimistic:${chapter.chapterId}`,
              panelId: input.panelId,
              chapterId: chapter.chapterId,
              createdAt: new Date().toISOString(),
            });
          }
        }
        const merged = list.map((item) => byChapter.get(item.chapterId) ?? item);
        const present = new Set(merged.map((item) => item.chapterId));
        for (const bookmark of bookmarks) {
          if (!present.has(bookmark.chapterId)) merged.unshift(bookmark);
        }
        queryClient.setQueryData(queryKeys.chapterBookmarks(input.panelId), merged);
      } else if (!context?.hadList) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.chapterBookmarks(input.panelId),
        });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.chapterBookmarkPanels(),
        refetchType: 'none',
      });
    },
    onError: (_error, _input, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useRemoveChapterBookmark() {
  const queryClient = useQueryClient();
  return useMutation<
    { panelId: string; chapterId: string },
    ApiClientError,
    { panelId: string; chapterId: string },
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: ({ panelId, chapterId }) => api.removeChapterBookmark(panelId, chapterId),
    onMutate: async ({ panelId, chapterId }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.chapterBookmarks(panelId) });
      const snapshot = snapshotQueries(queryClient, chapterBookmarkSnapshotKeys(panelId));
      const list = queryClient.getQueryData<ChapterBookmark[]>(queryKeys.chapterBookmarks(panelId));
      const existed = list?.some((item) => item.chapterId === chapterId) ?? false;
      if (list !== undefined) {
        queryClient.setQueryData(
          queryKeys.chapterBookmarks(panelId),
          list.filter((item) => item.chapterId !== chapterId),
        );
      }
      if (existed) patchChapterBookmarkPanelCount(queryClient, panelId, -1);
      return { snapshot };
    },
    onSuccess: (_data, variables) => {
      if (
        queryClient.getQueryData<ChapterBookmark[]>(queryKeys.chapterBookmarks(variables.panelId)) ===
        undefined
      ) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.chapterBookmarks(variables.panelId),
        });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.chapterBookmarkPanels(),
        refetchType: 'none',
      });
    },
    onError: (_error, _variables, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useClearChapterBookmarks() {
  const queryClient = useQueryClient();
  return useMutation<
    { count: number },
    ApiClientError,
    string,
    { snapshot: QuerySnapshotEntry[]; hadList: boolean }
  >({
    mutationFn: (panelId) => api.clearChapterBookmarks(panelId),
    onMutate: async (panelId) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.chapterBookmarks(panelId) });
      const snapshot = snapshotQueries(queryClient, chapterBookmarkSnapshotKeys(panelId));
      const list = queryClient.getQueryData<ChapterBookmark[]>(queryKeys.chapterBookmarks(panelId));
      if (list !== undefined && list.length > 0) {
        queryClient.setQueryData<ChapterBookmark[]>(queryKeys.chapterBookmarks(panelId), []);
        patchChapterBookmarkPanelCount(queryClient, panelId, -list.length);
      }
      return { snapshot, hadList: list !== undefined };
    },
    onSuccess: (_data, panelId, context) => {
      if (!context?.hadList) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.chapterBookmarks(panelId) });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.chapterBookmarkPanels(),
        refetchType: 'none',
      });
    },
    onError: (_error, _panelId, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useClearProgress() {
  const queryClient = useQueryClient();
  return useMutation<
    { count: number },
    ApiClientError,
    string,
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: (panelId) =>
      isIncognito()
        ? Promise.resolve({ count: clearLocalProgressForPanel(panelId) })
        : api.clearProgress(panelId),
    onMutate: async (panelId) => {
      await cancelBookmarkQueries(queryClient, panelId);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys(panelId));
      patchBookmarkProgress(queryClient, panelId, null);
      return { snapshot };
    },
    onSuccess: (_data, panelId) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.recentProgress() });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressLatestByPanel(panelId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressByPanel(panelId) });
      queryClient.invalidateQueries({ queryKey: ['progress', panelId] });
    },
    onError: (_error, _panelId, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useSaveProgress() {
  const queryClient = useQueryClient();
  return useMutation<
    ReadingProgress,
    ApiClientError,
    SaveProgressInput,
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: (input): Promise<ReadingProgress> =>
      isIncognito() ? Promise.resolve(saveLocalProgress(input)) : api.saveProgress(input),
    onMutate: async (input) => {
      await cancelBookmarkQueries(queryClient, input.panelId);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys(input.panelId));
      patchBookmarkProgress(queryClient, input.panelId, {
        chapterId: input.chapterId,
        chapterTitle: input.chapterTitle ?? null,
        updatedAt: new Date().toISOString(),
      });
      return { snapshot };
    },
    onSuccess: (progress, input) => {
      queryClient.setQueryData(queryKeys.progress(progress.panelId, progress.chapterId), progress);
      // Patch the bookmark caches in place instead of invalidating the heavy
      // bookmark list / folder-contents queries on every chapter open.
      patchBookmarkProgress(queryClient, progress.panelId, {
        chapterId: progress.chapterId,
        chapterTitle: input.chapterTitle ?? null,
        updatedAt: progress.updatedAt,
      });
      // Keep the home "continue reading" rail fresh (small endpoints).
      queryClient.invalidateQueries({ queryKey: queryKeys.recentProgress() });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressLatestByPanel(progress.panelId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressByPanel(progress.panelId) });
    },
    onError: (_error, _input, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

/* ---------------------------------------------------------------------- */
/* Reading list (T1-5)                                                     */
/* ---------------------------------------------------------------------- */

export function useReadingListByPanel(panelId: string, opts?: QueryOpts<ReadingListEntry | null>) {
  return useQuery<ReadingListEntry | null, ApiClientError>({
    queryKey: queryKeys.readingListByPanel(panelId),
    queryFn: () => api.getReadingListByPanel(panelId),
    staleTime: 60_000,
    ...opts,
  });
}

export function useUpsertReadingList() {
  const queryClient = useQueryClient();
  return useMutation<
    ReadingListEntry,
    ApiClientError,
    UpsertReadingListInput,
    { previous: ReadingListEntry | null | undefined }
  >({
    mutationFn: (input) => api.upsertReadingList(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.readingListByPanel(input.panelId),
      });
      const previous = queryClient.getQueryData<ReadingListEntry | null>(
        queryKeys.readingListByPanel(input.panelId),
      );
      const now = new Date().toISOString();
      const optimistic: ReadingListEntry = {
        id: previous?.id ?? `optimistic:${input.panelId}`,
        panelId: input.panelId,
        status: input.status,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        title: input.title,
        coverUrl: input.coverUrl ?? null,
        source: input.source,
        sourceUrl: input.sourceUrl,
        progress: previous?.progress ?? null,
      };
      queryClient.setQueryData(queryKeys.readingListByPanel(input.panelId), optimistic);
      return { previous };
    },
    onSuccess: (entry) => {
      queryClient.setQueryData(queryKeys.readingListByPanel(entry.panelId), entry);
      queryClient.invalidateQueries({ queryKey: queryKeys.readingList(), refetchType: 'none' });
    },
    onError: (_error, input, context) => {
      queryClient.setQueryData(
        queryKeys.readingListByPanel(input.panelId),
        context?.previous,
      );
    },
  });
}

export function useRemoveReadingList() {
  const queryClient = useQueryClient();
  return useMutation<
    { panelId: string },
    ApiClientError,
    string,
    { previous: ReadingListEntry | null | undefined }
  >({
    mutationFn: (panelId) => api.removeReadingList(panelId),
    onMutate: async (panelId) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.readingListByPanel(panelId) });
      const previous = queryClient.getQueryData<ReadingListEntry | null>(
        queryKeys.readingListByPanel(panelId),
      );
      queryClient.setQueryData(queryKeys.readingListByPanel(panelId), null);
      return { previous };
    },
    onSuccess: (_data, panelId) => {
      queryClient.setQueryData(queryKeys.readingListByPanel(panelId), null);
      queryClient.invalidateQueries({ queryKey: queryKeys.readingList(), refetchType: 'none' });
    },
    onError: (_error, panelId, context) => {
      queryClient.setQueryData(queryKeys.readingListByPanel(panelId), context?.previous);
    },
  });
}

/* ---------------------------------------------------------------------- */
/* ---------------------------------------------------------------------- */
/* Bulk chapter mark read / unread (T1-6)                                  */
/* ---------------------------------------------------------------------- */

export function useBulkMarkChaptersRead() {
  const queryClient = useQueryClient();
  return useMutation<{ markedRead: number; markedUnread: number }, ApiClientError, BulkMarkChaptersReadInput>({
    mutationFn: (input) =>
      isIncognito()
        ? Promise.resolve(bulkMarkLocalProgress(input.panelId, input.chapters))
        : api.bulkMarkChaptersRead(input),
    onSuccess: (_data, variables) => {
      // The read-marker set is derived from the per-panel progress cache
      // (with the `recent` list as a fallback while it loads).
      queryClient.invalidateQueries({ queryKey: queryKeys.recentProgress() });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressLatestByPanel(variables.panelId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.progressByPanel(variables.panelId) });
      // Per-chapter progress caches (reader resume state) go stale after a
      // bulk mark/unmark — invalidate by panel prefix so open readers refresh.
      queryClient.invalidateQueries({ queryKey: ['progress', variables.panelId] });
      // Do NOT refetch the multi-MB bookmark library / folder contents here
      // just to update joined progress; mark them stale so the next visit
      // refreshes without blocking the bulk action.
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarks(), refetchType: 'none' });
      queryClient.invalidateQueries({ queryKey: FOLDER_CONTENTS_KEY, refetchType: 'none' });
      // Reading-list entries may have progress joined in.
      queryClient.invalidateQueries({ queryKey: queryKeys.readingList() });
      // The single-panel bookmark lookup is tiny — refresh it immediately.
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkByPanel(variables.panelId) });
    },
  });
}

/**
 * Global ids of every chapter the user has already opened (and thus cached
 * on disk). Derived from the TanStack `chapterPages` cache — no polling,
 * no network, just a cache read.
 *
 * Sent to the per-panel tags-size endpoint so the server can attribute each
 * cached chapter's pages to the panel that owns it (a chapter id and its
 * panel id are different provenance strings with different tag hashes).
 */
export function useCachedChapterIds(): string[] {
  const queryClient = useQueryClient();
  const [, forceRender] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let lastKey = '';
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] !== 'chapterPages') return;
      // Only re-render when the id SET actually changes — previously every
      // chapterPages cache event (fetch state, progress save, prefetch
      // tick) force-rendered the whole cache page and its heavy panel list,
      // keeping the main thread busy while the user just focuses an input.
      const ids: string[] = [];
      for (const query of queryClient.getQueryCache().getAll()) {
        if (query.queryKey[0] !== 'chapterPages') continue;
        const data = query.state.data as ChapterPages | undefined;
        if (data?.chapterId) ids.push(data.chapterId);
      }
      const key = ids.sort().join('|');
      if (key !== lastKey) {
        lastKey = key;
        forceRender();
      }
    });
    return unsubscribe;
  }, [queryClient]);

  const ids: string[] = [];
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.queryKey[0] !== 'chapterPages') continue;
    const data = query.state.data as ChapterPages | undefined;
    if (data?.chapterId) ids.push(data.chapterId);
  }
  return ids;
}

/* ---------------------------------------------------------------------- */
/* User ratings (T3-3)                                                    */
/* ---------------------------------------------------------------------- */

export function usePanelRating(panelId: string, opts?: QueryOpts<PanelRating | null>) {
  return useQuery<PanelRating | null, ApiClientError>({
    queryKey: queryKeys.panelRating(panelId),
    queryFn: () => api.getPanelRating(panelId),
    staleTime: 60_000,
    ...opts,
  });
}

export function useSetPanelRating() {
  const queryClient = useQueryClient();
  return useMutation<
    PanelRating,
    ApiClientError,
    SetPanelRatingInput,
    { previous: PanelRating | null | undefined }
  >({
    mutationFn: (input) => api.setPanelRating(input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.panelRating(input.panelId) });
      const previous = queryClient.getQueryData<PanelRating | null>(
        queryKeys.panelRating(input.panelId),
      );
      queryClient.setQueryData<PanelRating>(queryKeys.panelRating(input.panelId), {
        panelId: input.panelId,
        rating: input.rating,
        updatedAt: new Date().toISOString(),
      });
      return { previous };
    },
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.panelRating(data.panelId), data);
    },
    onError: (_error, input, context) => {
      queryClient.setQueryData(queryKeys.panelRating(input.panelId), context?.previous);
    },
  });
}

export function useClearPanelRating() {
  const queryClient = useQueryClient();
  return useMutation<
    { cleared: boolean },
    ApiClientError,
    string,
    { previous: PanelRating | null | undefined }
  >({
    mutationFn: (panelId) => api.clearPanelRating(panelId),
    onMutate: async (panelId) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.panelRating(panelId) });
      const previous = queryClient.getQueryData<PanelRating | null>(
        queryKeys.panelRating(panelId),
      );
      queryClient.setQueryData(queryKeys.panelRating(panelId), null);
      return { previous };
    },
    onSuccess: (_data, panelId) => {
      queryClient.setQueryData(queryKeys.panelRating(panelId), null);
    },
    onError: (_error, panelId, context) => {
      queryClient.setQueryData(queryKeys.panelRating(panelId), context?.previous);
    },
  });
}

/* ---------------------------------------------------------------------- */
/* Custom tags (T3-4)                                                     */
/* ---------------------------------------------------------------------- */

export function useTags(opts?: QueryOpts<TagWithPanel[]>) {
  return useQuery<TagWithPanel[], ApiClientError>({
    queryKey: queryKeys.tags(),
    queryFn: () => api.getTags(),
    staleTime: 60_000,
    ...opts,
  });
}

export function useTagsByPanel(panelId: string, opts?: QueryOpts<Tag[]>) {
  return useQuery<Tag[], ApiClientError>({
    queryKey: queryKeys.tagsByPanel(panelId),
    queryFn: () => api.getTagsByPanel(panelId),
    staleTime: 60_000,
    ...opts,
  });
}

/** Replace a panel's tag set; patches its cache immediately and marks the tag list stale. */
export function useSetPanelTags() {
  const queryClient = useQueryClient();
  return useMutation<
    Tag[],
    ApiClientError,
    { panelId: string; names: string[] },
    { previous: Tag[] | undefined }
  >({
    mutationFn: ({ panelId, names }) => api.setPanelTags(panelId, names),
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tagsByPanel(variables.panelId) });
      const previous = queryClient.getQueryData<Tag[]>(queryKeys.tagsByPanel(variables.panelId));
      const previousByName = new Map(
        (previous ?? []).map((tag) => [tag.name.toLowerCase(), tag] as const),
      );
      const optimistic = variables.names.map<Tag>((name, index) => {
        const existing = previousByName.get(name.toLowerCase());
        return existing ?? { id: `optimistic:${name.toLowerCase()}:${index}`, name };
      });
      queryClient.setQueryData(queryKeys.tagsByPanel(variables.panelId), optimistic);
      return { previous };
    },
    onSuccess: (data, variables) => {
      queryClient.setQueryData(queryKeys.tagsByPanel(variables.panelId), data);
      queryClient.invalidateQueries({ queryKey: queryKeys.tags(), refetchType: 'none' });
    },
    onError: (_error, variables, context) => {
      queryClient.setQueryData(queryKeys.tagsByPanel(variables.panelId), context?.previous);
    },
  });
}

/* ---------------------------------------------------------------------- */
/* Bookmark folders / collections (T2-8)                                  */
/* ---------------------------------------------------------------------- */

export function useBookmarkFolders() {
  return useQuery<{ folders: BookmarkFolder[]; defaultId: string | null }, ApiClientError>({
    queryKey: queryKeys.bookmarkFolders(),
    queryFn: () => api.getBookmarkFolders(),
    staleTime: 60_000,
  });
}

export function useBookmarkFolderContents(folderId: string | null) {
  return useQuery<BookmarkFolderContents, ApiClientError>({
    queryKey: queryKeys.bookmarkFolderContents(folderId),
    queryFn: () => api.getBookmarkFolderContents(folderId),
    staleTime: 60_000,
    // Skip the contents fetch when no folder is selected (the "all
    // bookmarks" view uses useBookmarks instead, so the contents query
    // result is unused and would just be a wasted round trip).
    enabled: folderId !== null,
  });
}

export function useCreateBookmarkFolder() {
  const queryClient = useQueryClient();
  return useMutation<BookmarkFolder, ApiClientError, CreateBookmarkFolderInput>({
    mutationFn: (input) => api.createBookmarkFolder(input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkFolders() });
    },
  });
}

export function useRenameBookmarkFolder() {
  const queryClient = useQueryClient();
  return useMutation<BookmarkFolder, ApiClientError, UpdateBookmarkFolderInput>({
    mutationFn: (input) => api.renameBookmarkFolder(input),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkFolderContents(variables.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkFolders() });
    },
  });
}

export function useDeleteBookmarkFolder() {
  const queryClient = useQueryClient();
  return useMutation<{ deleted: boolean }, ApiClientError, string>({
    mutationFn: (folderId) => api.deleteBookmarkFolder(folderId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkFolders() });
      queryClient.invalidateQueries({ queryKey: queryKeys.bookmarkFolderContents(null) });
    },
  });
}

export function useAddBookmarkToFolder() {
  const queryClient = useQueryClient();
  return useMutation<
    { added: boolean },
    ApiClientError,
    AddBookmarkToFolderInput,
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: (input) => api.addBookmarkToFolder(input),
    onMutate: async ({ folderId, bookmarkId }) => {
      await cancelBookmarkQueries(queryClient);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys());
      patchBookmarkFolderMembership(queryClient, bookmarkId, (folderIds) =>
        folderIds.includes(folderId) ? folderIds : [...folderIds, folderId],
      );
      const bookmark = findCachedBookmark(queryClient, bookmarkId);
      if (bookmark) {
        queryClient.setQueriesData<BookmarkFolderContents>(
          { queryKey: FOLDER_CONTENTS_KEY },
          (previous) => {
            if (!previous || previous.folder?.id !== folderId) return previous;
            if (previous.items.some((item) => item.id === bookmarkId)) return previous;
            const nextBookmark: Bookmark = {
              ...bookmark,
              folderIds: bookmark.folderIds?.includes(folderId)
                ? bookmark.folderIds
                : [...(bookmark.folderIds ?? []), folderId],
            };
            return { ...previous, items: [nextBookmark, ...previous.items] };
          },
        );
      }
      return { snapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

export function useRemoveBookmarkFromFolder() {
  const queryClient = useQueryClient();
  return useMutation<
    { removed: boolean },
    ApiClientError,
    RemoveBookmarkFromFolderInput,
    { snapshot: QuerySnapshotEntry[] }
  >({
    mutationFn: (input) => api.removeBookmarkFromFolder(input),
    onMutate: async ({ folderId, bookmarkId }) => {
      await cancelBookmarkQueries(queryClient);
      const snapshot = snapshotQueries(queryClient, bookmarkSnapshotKeys());
      patchBookmarkFolderMembership(queryClient, bookmarkId, (folderIds) =>
        folderIds.filter((id) => id !== folderId),
      );
      queryClient.setQueriesData<BookmarkFolderContents>(
        { queryKey: FOLDER_CONTENTS_KEY },
        (previous) => {
          if (!previous || previous.folder?.id !== folderId) return previous;
          return {
            ...previous,
            items: previous.items.filter((item) => item.id !== bookmarkId),
          };
        },
      );
      return { snapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) restoreQueries(queryClient, context.snapshot);
    },
  });
}

/* ---------------------------------------------------------------------- */
/* Image cache management (T-?)                                           */
/* ---------------------------------------------------------------------- */

/**
 * Live size of the on-disk image cache. Refreshes only on a manual
 * refetch or after a clear mutation — no background polling, so the
 * page stays quiet while idle.
 */
export function useImageCacheStats() {
  return useQuery<ImageCacheSizeInfo, ApiClientError>({
    queryKey: queryKeys.imageCacheStats(),
    // Abortable: leaving the cache page (Back to home) cancels the walk
    // instead of letting it block the homepage's own size read on Bun's
    // single-threaded loop.
    queryFn: ({ signal }) => api.getImageCacheSize('both', signal),
    staleTime: 2_000,
  });
}

/**
 * Read the cache size limit triple (custom override / computed / effective).
 */
export function useImageCacheLimit() {
  return useQuery<ImageCacheLimitInfo, ApiClientError>({
    queryKey: queryKeys.imageCacheLimit(),
    queryFn: () => api.getImageCacheLimit(),
    staleTime: 5_000,
  });
}

/**
 * Set (`maxBytes`) or clear (`null`, back to automatic) the custom cache
 * size limit. Invalidates the limit query and the stats query (the Usage
 * bar reads the effective cap) on success.
 */
export function useSetImageCacheLimit() {
  const queryClient = useQueryClient();
  return useMutation<ImageCacheLimitInfo, ApiClientError, number | null>({
    mutationFn: (maxBytes) => api.setImageCacheLimit(maxBytes),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheLimit() });
      queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheStats() });
    },
  });
}

/**
 * Start the bulk cover re-encode job. The server does the work in the
 * background; poll `useOptimizeCoversStatus` until it reports `done` (or
 * `error`). Invalidating the status query makes the poll see the fresh
 * `running` snapshot immediately instead of after the next interval.
 */
export function useOptimizeCovers() {
  const queryClient = useQueryClient();
  return useMutation<{ started: true }, ApiClientError, void>({
    mutationFn: () => api.startOptimizeCovers(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.optimizeCoversStatus() });
    },
  });
}

/**
 * Status of the cover-optimization job. Self-polls every 1.5s while the
 * last-known state is `running` (and goes quiet otherwise) — TanStack
 * Query evaluates `refetchInterval` against the freshest data, so the
 * page doesn't need to thread a `running` flag down.
 */
export function useOptimizeCoversStatus() {
  return useQuery<OptimizeImagesStatus, ApiClientError>({
    queryKey: queryKeys.optimizeCoversStatus(),
    queryFn: ({ signal }) => api.getOptimizeCoversStatus(signal),
    refetchInterval: (query) => (query.state.data?.state === 'running' ? 1_500 : false),
    staleTime: 0,
  });
}

/**
 * Start the bulk chapter-page re-encode job. Same server-side background
 * model as `useOptimizeCovers`; poll `useOptimizeChaptersStatus` until it
 * reports `done` (or `error`).
 */
export function useOptimizeChapters() {
  const queryClient = useQueryClient();
  return useMutation<{ started: true }, ApiClientError, void>({
    mutationFn: () => api.startOptimizeChapters(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.optimizeChaptersStatus() });
    },
  });
}

/**
 * Status of the chapter-page optimization job. Self-polls every 1.5s while
 * the last-known state is `running` (and goes quiet otherwise).
 */
export function useOptimizeChaptersStatus() {
  return useQuery<OptimizeImagesStatus, ApiClientError>({
    queryKey: queryKeys.optimizeChaptersStatus(),
    queryFn: ({ signal }) => api.getOptimizeChaptersStatus(signal),
    refetchInterval: (query) => (query.state.data?.state === 'running' ? 1_500 : false),
    staleTime: 0,
  });
}

/**
 * Read the upstream-fetch concurrency (effective / persisted-override /
 * startup-default triple plus bounds).
 */
export function useImageConcurrency() {
  return useQuery<ImageConcurrencyInfo, ApiClientError>({
    queryKey: queryKeys.imageConcurrency(),
    queryFn: () => api.getImageConcurrency(),
    staleTime: 5_000,
  });
}

/**
 * Set (`concurrency`) or clear (`null`, back to the env default) the
 * upstream-fetch concurrency. Invalidates the concurrency query on success
 * so the reader panel re-reads immediately.
 */
export function useSetImageConcurrency() {
  const queryClient = useQueryClient();
  return useMutation<ImageConcurrencyInfo, ApiClientError, number | null>({
    mutationFn: (concurrency) => api.setImageConcurrency(concurrency),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.imageConcurrency() });
    },
  });
}

/**
 * Clear the on-disk image cache for covers, chapter pages, or both.
 * Invalidates `imageCacheStats` on success so the UI re-reads immediately.
 */
export function useClearImageCache() {
  const queryClient = useQueryClient();
  return useMutation<ImageCacheClearResult, ApiClientError, 'cover' | 'chapter' | 'both'>({
    mutationFn: (what) => api.clearImageCache(what),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheStats() });
    },
  });
}

/**
 * Prune LEGACY cache entries — files written before the provenance-tag
 * format existed. They never show up in the per-tag views (so they're
 * invisible weight on the disk cap) and their URL keys are usually stale.
 * Invalidates the same queries as the clear mutations.
 */
export function usePruneLegacyImageCache() {
  const queryClient = useQueryClient();
  return useMutation<ImageCacheClearResult, ApiClientError, void>({
    mutationFn: () => api.pruneLegacyImageCache(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheStats() });
      queryClient.invalidateQueries({ queryKey: ['imageCache', 'tags'] });
    },
  });
}

/**
 * Per-tag breakdown for one kind. Returns the list of provenance tags
 * (8-hex hashes) with their size. Refetched manually or on invalidation,
 * never polled in the background.
 */
export function useImageCacheTags(kind: 'cover' | 'chapter') {
  return useQuery<ImageCacheTagSummary[], ApiClientError>({
    queryKey: ['imageCache', 'tags', kind],
    queryFn: async ({ signal }) => (await api.listImageCacheTags(kind, signal)).tags,
    staleTime: 5_000,
  });
}

/**
 * Last inventory size snapshot, persisted across full page reloads so the
 * cache-settings "Your panel" list shows its previous counts immediately
 * instead of flashing every title as uncached while the server revalidates.
 * The server returns the same snapshot instantly unless the on-disk cache
 * changed, so the background revalidation is cheap and corrects any staleness.
 */
const INVENTORY_SIZES_STORAGE_KEY = 'panel-cache:inventory-sizes:v1';

function loadCachedInventorySizes(): ImageCacheTagSummary[] | undefined {
  try {
    const raw = window.localStorage.getItem(INVENTORY_SIZES_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const rows = parsed.filter((row): row is ImageCacheTagSummary => {
      if (!row || typeof row !== 'object') return false;
      const candidate = row as Record<string, unknown>;
      return (
        typeof candidate.tag === 'string' &&
        typeof candidate.entryCount === 'number' &&
        Number.isFinite(candidate.entryCount) &&
        typeof candidate.totalBytes === 'number' &&
        Number.isFinite(candidate.totalBytes)
      );
    });
    return rows.length > 0 ? rows : undefined;
  } catch {
    // Storage unavailable / corrupt snapshot — fall back to a fresh fetch.
    return undefined;
  }
}

function saveCachedInventorySizes(rows: readonly ImageCacheTagSummary[]): void {
  try {
    window.localStorage.setItem(INVENTORY_SIZES_STORAGE_KEY, JSON.stringify(rows));
  } catch {
    // Best-effort: storage may be full/blocked; the live query still works.
  }
}

/**
 * Total cached footprint (cover + chapter pages merged) for a set of panel,
 * in a single round-trip. Panel ids are sent as-is (covers are tagged with
 * the panel id); the global list of cached chapter ids is sent alongside so
 * the server can attribute chapter pages to the panel that owns them (a
 * chapter id and its panel id are different provenance strings with
 * different tag hashes). Returns one row per panel — zeroed for panel with
 * no cached files — so the cache-settings "Your panel" rows can show "X MB /
 * Y files" next to each title. Refreshed via the page's manual Refresh
 * button or after a clear mutation — never polled in the background.
 */
export function useImageCacheTagsSize(
  panelIds: readonly string[],
  chapterTags: readonly string[] = [],
) {
  const query = useQuery<ImageCacheTagSummary[], ApiClientError>({
    queryKey: queryKeys.imageCacheTagsSize(panelIds, chapterTags),
    queryFn: async ({ signal }) =>
      (await api.getImageCacheTagsSize(panelIds, chapterTags, signal)).sizes,
    enabled: panelIds.length > 0,
    staleTime: 2_000,
    placeholderData: (previous) => previous ?? loadCachedInventorySizes(),
  });

  useEffect(() => {
    if (query.data) saveCachedInventorySizes(query.data);
  }, [query.data]);

  return query;
}

/**
 * Latest prefetch job per chapter id (any status). The details page uses
 * this to render persisted per-row badges ("12 / 37 cached") after a
 * browser restart, when the downloader's in-memory progress map is gone.
 * Refreshed on invalidation (a run settling) — never polled.
 */
export function usePrefetchJobsByChapters(chapterIds: readonly string[]) {
  return useQuery<Record<string, PrefetchJob>, ApiClientError>({
    queryKey: queryKeys.prefetchByChapters(chapterIds),
    queryFn: async () => (await api.getPrefetchJobsByChapters(chapterIds)).jobs,
    enabled: chapterIds.length > 0,
    staleTime: 30_000,
  });
}

/**
 * Disk truth for chapters whose snapshots claim `completed`: how many of
 * each chapter's pages are actually on disk right now. A job row is a
 * historical record — it still says `completed 31/31` after its files
 * were cleared, evicted, or deleted — so the "done" badge must verify
 * against this instead of trusting the snapshot alone.
 *
 * Keyed under the `prefetch` prefix so a settled download run (which
 * invalidates that prefix) refreshes the verification automatically.
 * Window-focus refetch stays on: alt-tabbing back from Explorer after
 * deleting files re-checks without a manual reload.
 */
export function useChaptersDiskState(
  requests: readonly { chapterId: string; totalPages: number }[],
) {
  return useQuery<Record<string, ChapterDiskState>, ApiClientError>({
    queryKey: [
      'prefetch',
      'disk-state',
      requests.map((r) => `${r.chapterId}:${r.totalPages}`).sort().join('|'),
    ] as const,
    queryFn: () =>
      api.getChaptersDiskState(
        requests.map((r) => ({ chapterTag: r.chapterId, totalPages: r.totalPages })),
      ),
    enabled: requests.length > 0,
    staleTime: 15_000,
  });
}

/**
 * Clear every file matching a provenance tag. Used for "clear this
 * panel's chapter pages" / "clear this source's covers" actions.
 * Invalidates the stats query and the tag-list query on success.
 */
export function useClearImageCacheByTag() {
  const queryClient = useQueryClient();
  return useMutation<
    ImageCacheClearResult,
    ApiClientError,
    { what: 'cover' | 'chapter' | 'both'; tag: string }
  >({
    mutationFn: ({ what, tag }) => api.clearImageCacheByTag(what, tag),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.imageCacheStats() });
      queryClient.invalidateQueries({ queryKey: ['imageCache', 'tags'] });
      queryClient.invalidateQueries({ queryKey: ['imageCache', 'tagSize'] });
    },
  });
}
