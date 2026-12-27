import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import type { CreditKind, PanelPage, PanelStatus, PanelSummary, SourceSearchResult } from '@panel/shared';
import { parseGlobalId, splitNativeChapterId } from '@panel/shared';
import { chapters, chapterPages, listCache, panel, type ChapterRow, type PanelRow, type ListCacheRow } from '../db/schema.js';
import { pickStoredCoverUrl, safeCoverUrl } from '../lib/coverGuard.js';

/**
 * Repository for the panel/chapter metadata cache. Source payloads are
 * upserted here so bookmarks and reading progress keep working even when
 * the external source is unreachable.
 */

export interface UpsertPanelData {
  source: string;
  sourceId: string;
  globalId: string;
  title: string;
  altTitles?: string[];
  description?: string | null;
  authors?: string[];
  artists?: string[];
  genres?: string[];
  status?: string;
  coverUrl?: string | null;
  sourceUrl: string;
}

export interface UpsertChapterData {
  source: string;
  sourceId: string;
  globalId: string;
  title: string;
  chapterNumber?: number | null;
  sourceUrl: string;
  publishedAt?: Date | null;
}

/**
 * Where an image-cache provenance tag belongs on disk: its panel, plus the
 * chapter display label for chapter tags. Produced read-only from existing
 * metadata rows — never written by the cache.
 */
export interface CacheFolderTarget {
  panelGlobalId: string;
  title: string;
  source: string;
  chapterNumber: number | null;
  chapterTitle: string | null;
  isChapter: boolean;
}

export class PanelCacheRepository {
  constructor(private readonly db: Database) {}

  async upsertPanel(data: UpsertPanelData): Promise<PanelRow> {
    // Null-cover guard: a refresh payload with a missing/empty cover must not
    // wipe the stored cover. Read the existing row first so falsy incoming
    // fields fall back to stored values; inserts (no existing row) keep the
    // previous defaults.
    const existing = await this.findPanelByGlobalId(data.globalId);
    // Chapter-page URLs must never be stored (or kept) as the cover — see
    // coverGuard.ts. A chapter-like incoming value falls back to a good
    // stored cover; a chapter-like stored value never persists forward.
    const coverUrl = pickStoredCoverUrl(data.coverUrl, existing?.coverUrl);
    const title = data.title?.trim() ? data.title : (existing?.title ?? data.title);
    const sourceUrl = data.sourceUrl?.trim() ? data.sourceUrl : (existing?.sourceUrl ?? data.sourceUrl);
    const status = data.status?.trim() ? data.status : (existing?.status ?? 'unknown');
    const genres = data.genres?.length ? data.genres : (existing?.genres ?? []);
    // Credits/alt titles arrive only from full panel fetches (bookmark adds
    // and paid list payloads omit them). Keep the stored lists when the
    // incoming payload is empty so a refresh never wipes them, and write
    // them on conflict so a panel first cached by a bookmark backfills.
    const altTitles = data.altTitles?.length ? data.altTitles : (existing?.altTitles ?? []);
    const authors = data.authors?.length ? data.authors : (existing?.authors ?? []);
    const artists = data.artists?.length ? data.artists : (existing?.artists ?? []);
    const description = data.description !== undefined ? data.description : (existing?.description ?? null);
    const [row] = await this.db
      .insert(panel)
      .values({
        source: data.source,
        sourceId: data.sourceId,
        globalId: data.globalId,
        title,
        altTitles,
        description,
        authors,
        artists,
        genres,
        status,
        coverUrl,
        sourceUrl,
        cachedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [panel.source, panel.sourceId],
        set: {
          title,
          description,
          coverUrl,
          sourceUrl,
          status,
          genres,
          altTitles,
          authors,
          artists,
          cachedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();
    if (!row) throw new Error('Failed to upsert panel row.');
    return row;
  }

  async upsertChapter(panelRowId: string, data: UpsertChapterData): Promise<ChapterRow> {
    return this.upsertChapterWith(this.db, panelRowId, data);
  }

  /**
   * Bulk chapter persist in ONE transaction (one commit instead of N), using
   * batched lookups and multi-row upserts instead of 2–3 statements per row.
   * Used by the detail writer so a 500-chapter list doesn't pay ~1,500
   * sequential round-trips on (or behind) the request path.
   * Best-effort like the single-row form — callers swallow errors.
   *
   * NOTE: the bun-sqlite driver runs `db.transaction()` callbacks
   * synchronously, so an async callback would commit before its queries run.
   * The transaction is driven explicitly (BEGIN/COMMIT) around the awaited
   * queries instead — safe on this single-threaded, single-writer process.
   */
  async upsertChapters(panelRowId: string, items: readonly UpsertChapterData[]): Promise<void> {
    if (items.length === 0) return;
    // Dedupe by globalId (last wins, matching sequential upserts).
    const byGlobalIdInput = new Map<string, UpsertChapterData>();
    for (const item of items) byGlobalIdInput.set(item.globalId, item);
    const all = [...byGlobalIdInput.values()];
    const now = new Date();

    this.db.$client.exec('BEGIN');
    try {
      // Preload existing rows for this panel (the common case) plus any
      // global-id matches outside it (rare legacy rows).
      const existingByGlobal = new Map<string, ChapterRow>();
      const existingBySource = new Map<string, ChapterRow>();
      const remember = (row: ChapterRow): void => {
        existingByGlobal.set(row.globalId, row);
        existingBySource.set(`${row.source}\u0000${row.sourceId}`, row);
      };
      const panelRows = await this.db
        .select()
        .from(chapters)
        .where(eq(chapters.panelId, panelRowId));
      for (const row of panelRows) remember(row);
      const missingGlobalIds = all
        .map((item) => item.globalId)
        .filter((id) => !existingByGlobal.has(id));
      for (let i = 0; i < missingGlobalIds.length; i += 400) {
        const chunk = missingGlobalIds.slice(i, i + 400);
        const rows = await this.db
          .select()
          .from(chapters)
          .where(inArray(chapters.globalId, chunk));
        for (const row of rows) remember(row);
      }
      // Empty incoming sourceUrl preserves a stored URL by (source, sourceId),
      // mirroring the single-row upsert fallback.
      const needSourcePair = all.filter(
        (item) => !item.sourceUrl && !existingByGlobal.has(item.globalId),
      );
      if (needSourcePair.length > 0) {
        const sources = [...new Set(needSourcePair.map((item) => item.source))];
        const sourceIds = [...new Set(needSourcePair.map((item) => item.sourceId))];
        for (let i = 0; i < sourceIds.length; i += 400) {
          const chunk = sourceIds.slice(i, i + 400);
          const rows = await this.db
            .select()
            .from(chapters)
            .where(and(inArray(chapters.source, sources), inArray(chapters.sourceId, chunk)));
          for (const row of rows) remember(row);
        }
      }

      const staleUpdates: Array<{ row: ChapterRow; data: UpsertChapterData }> = [];
      const inserts: Array<typeof chapters.$inferInsert> = [];
      for (const data of all) {
        const byGlobal = existingByGlobal.get(data.globalId);
        // Rows written under an older bug carry a stale sourceId — fix those
        // in place by id, exactly like the single-row path.
        if (byGlobal && byGlobal.sourceId !== data.sourceId) {
          staleUpdates.push({ row: byGlobal, data });
          continue;
        }
        const existingSource = existingBySource.get(`${data.source}\u0000${data.sourceId}`);
        const sourceUrl = data.sourceUrl || byGlobal?.sourceUrl || existingSource?.sourceUrl || '';
        inserts.push({
          id: randomUUID(),
          panelId: panelRowId,
          source: data.source,
          sourceId: data.sourceId,
          globalId: data.globalId,
          title: data.title,
          chapterNumber: data.chapterNumber ?? null,
          sourceUrl,
          publishedAt: data.publishedAt ?? null,
          cachedAt: now,
          createdAt: now,
        });
      }

      for (const { row, data } of staleUpdates) {
        const sourceUrl = data.sourceUrl || row.sourceUrl;
        await this.db
          .update(chapters)
          .set({
            sourceId: data.sourceId,
            title: data.title,
            chapterNumber: data.chapterNumber ?? null,
            sourceUrl,
            cachedAt: now,
          })
          .where(eq(chapters.id, row.id));
      }

      // 11 columns/row × 80 = 880 bind parameters — below even the legacy
      // SQLite 999-variable cap.
      const UPSERT_CHUNK = 80;
      for (let i = 0; i < inserts.length; i += UPSERT_CHUNK) {
        const chunk = inserts.slice(i, i + UPSERT_CHUNK);
        await this.db
          .insert(chapters)
          .values(chunk)
          .onConflictDoUpdate({
            target: [chapters.source, chapters.sourceId],
            set: {
              title: sql`excluded.title`,
              chapterNumber: sql`excluded.chapter_number`,
              sourceUrl: sql`excluded.source_url`,
              cachedAt: sql`excluded.cached_at`,
            },
          });
      }
      this.db.$client.exec('COMMIT');
    } catch (error) {
      try {
        this.db.$client.exec('ROLLBACK');
      } catch {
        // Already rolled back / no transaction — surface the original error.
      }
      throw error;
    }
  }

  private async upsertChapterWith(
    db: Database,
    panelRowId: string,
    data: UpsertChapterData,
  ): Promise<ChapterRow> {
    // Resolve by globalId first. Rows written by an older bug may carry a
    // stale sourceId under this globalId; updating them here corrects that
    // and avoids tripping the unique index on insert.
    const [byGlobalId] = await db
      .select()
      .from(chapters)
      .where(eq(chapters.globalId, data.globalId))
      .limit(1);
    if (byGlobalId) {
      // Never clobber a good cached URL with an empty bookmark fallback —
      // the reader bookmarks before the chapter list loads and sends ''.
      const sourceUrl = data.sourceUrl || byGlobalId.sourceUrl;
      const [row] = await db
        .update(chapters)
        .set({
          sourceId: data.sourceId,
          title: data.title,
          chapterNumber: data.chapterNumber ?? null,
          sourceUrl,
          cachedAt: new Date(),
        })
        .where(eq(chapters.id, byGlobalId.id))
        .returning();
      if (!row) throw new Error('Failed to update chapter row.');
      return row;
    }

    let insertSourceUrl = data.sourceUrl;
    if (!insertSourceUrl) {
      const [bySourceId] = await db
        .select({ sourceUrl: chapters.sourceUrl })
        .from(chapters)
        .where(and(eq(chapters.source, data.source), eq(chapters.sourceId, data.sourceId)))
        .limit(1);
      if (bySourceId?.sourceUrl) insertSourceUrl = bySourceId.sourceUrl;
    }

    const [row] = await db
      .insert(chapters)
      .values({
        panelId: panelRowId,
        source: data.source,
        sourceId: data.sourceId,
        globalId: data.globalId,
        title: data.title,
        chapterNumber: data.chapterNumber ?? null,
        sourceUrl: insertSourceUrl,
        publishedAt: data.publishedAt ?? null,
        cachedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [chapters.source, chapters.sourceId],
        set: {
          title: data.title,
          chapterNumber: data.chapterNumber ?? null,
          sourceUrl: insertSourceUrl,
          cachedAt: new Date(),
        },
      })
      .returning();
    if (!row) throw new Error('Failed to upsert chapter row.');
    return row;
  }

  async findPanelByGlobalId(globalId: string): Promise<PanelRow | undefined> {
    const [row] = await this.db.select().from(panel).where(eq(panel.globalId, globalId)).limit(1);
    return row;
  }

  /** Row id → global id for many panels in one query (tag/panel mapping). */
  async findPanelGlobalIdsByRowIds(rowIds: readonly string[]): Promise<Map<string, string>> {
    if (rowIds.length === 0) return new Map();
    const rows = await this.db
      .select({ id: panel.id, globalId: panel.globalId })
      .from(panel)
      .where(inArray(panel.id, [...rowIds]));
    return new Map(rows.map((row) => [row.id, row.globalId] as const));
  }

  /**
   * Case-insensitive substring search over the cached credit column
   * (`authors` / `artists`), scoped to the given sources. Used to merge
   * already-known matches into author/artist search results — every
   * panel whose detail page was ever opened contributes its credits
   * here, offline and across every source (uniform floor for sources
   * whose own sites can't filter by credit).
   */
  async searchByCredit(
    kind: CreditKind,
    query: string,
    sources: readonly string[],
    limit = 40,
  ): Promise<PanelSummary[]> {
    const q = query.trim();
    if (!q || sources.length === 0) return [];
    const field = kind === 'author' ? 'authors' : 'artists';
    const escaped = escapeLikePattern(q.toLowerCase());
    const placeholders = sources.map(() => '?').join(', ');
    // json_each expands the JSON array into one row per entry; the
    // lower() keeps the match case-insensitive (stored casing varies
    // wildly by source: "ABE Akane", "Oda Eiichiro"…).
    const sql = `
      SELECT global_id AS "globalId", source, title, cover_url AS "coverUrl",
             source_url AS "sourceUrl", status, genres, description
      FROM panel
      WHERE source IN (${placeholders})
        AND EXISTS (
          SELECT 1 FROM json_each(panel.${field}) AS name
          WHERE lower(name.value) LIKE '%' || ? || '%' ESCAPE '\\'
        )
      ORDER BY title
      LIMIT ?`;
    const rows = this.db.$client
      .query(sql)
      .all(...sources, escaped, limit) as Array<{
      globalId: string;
      source: string;
      title: string;
      coverUrl: string | null;
      sourceUrl: string;
      status: string;
      genres: string | null;
      description: string | null;
    }>;
    return rows.map((row) => ({
      id: row.globalId,
      source: row.source,
      title: row.title,
      coverUrl: safeCoverUrl(row.coverUrl),
      sourceUrl: row.sourceUrl,
      status: (row.status || 'unknown') as PanelStatus,
      genres: safeParseStringArray(row.genres),
      summary: row.description ?? null,
      latestChapter: null,
      updatedAt: null,
    }));
  }

  /**
   * Bulk genre lookup for listing enrichment: global panel id → cached
   * genres, one query. Panels with no cached genres are absent (the caller
   * fetches those). Panels never seen have no row and are absent too.
   */
  async findGenresByGlobalIds(globalIds: readonly string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (globalIds.length === 0) return map;
    const rows = await this.db
      .select({ globalId: panel.globalId, genres: panel.genres })
      .from(panel)
      .where(inArray(panel.globalId, [...globalIds]));
    for (const row of rows) {
      if (row.genres.length > 0) map.set(row.globalId, [...row.genres]);
    }
    return map;
  }

  /**
   * Attribute an image-cache provenance tag to its panel (for per-panel
   * cache folders). Cover tags are panel ids already; chapter tags
   * (`<panel>~<token>`) resolve through the chapter's panel row.
   * Returns null when the tag is malformed or has no panel row — the
   * caller then writes flat in the cache root as before.
   */
  async resolveTagToPanel(
    tag: string,
  ): Promise<{ panelGlobalId: string; title: string; source: string } | null> {
    const target = await this.resolveTagToCacheTarget(tag);
    if (!target) return null;
    return { panelGlobalId: target.panelGlobalId, title: target.title, source: target.source };
  }

  /**
   * Target folders for an image-cache provenance tag: the panel it belongs
   * to, plus — for chapter tags — the chapter's display label (number/title)
   * for its subfolder.
   *
   * Strictly read-only: it looks at the existing panel/chapter metadata rows
   * and nothing else. The image cache never stores metadata in the database;
   * folder names are derived from rows that the source sync already wrote.
   * Returns null when the tag is malformed or has no panel row — the caller
   * then writes flat in the cache root as before. A chapter tag whose panel
   * exists but whose chapter row is missing still resolves (with null
   * chapter fields) so its files at least land in the panel folder.
   */
  async resolveTagToCacheTarget(tag: string): Promise<CacheFolderTarget | null> {
    const parsed = parseGlobalId(tag);
    if (!parsed) return null;
    const split = splitNativeChapterId(parsed.nativeId);
    const panelGlobalId = split ? `${parsed.source}:${split.panelId}` : tag;
    const row = await this.findPanelByGlobalId(panelGlobalId);
    if (!row) return null;
    if (!split) {
      return {
        panelGlobalId: row.globalId,
        title: row.title,
        source: row.source,
        chapterNumber: null,
        chapterTitle: null,
        isChapter: false,
      };
    }
    const [chapterRow] = await this.db
      .select({ title: chapters.title, chapterNumber: chapters.chapterNumber })
      .from(chapters)
      .where(eq(chapters.globalId, tag))
      .limit(1);
    return {
      panelGlobalId: row.globalId,
      title: row.title,
      source: row.source,
      chapterNumber: chapterRow?.chapterNumber ?? null,
      chapterTitle: chapterRow?.title ?? null,
      isChapter: true,
    };
  }

  /** Look up a panel row by its internal uuid (handy when joining from a
      repository that stores row ids, e.g. the bookmark folder items table). */
  async findPanelByRowId(panelRowId: string): Promise<PanelRow | undefined> {
    const [row] = await this.db.select().from(panel).where(eq(panel.id, panelRowId)).limit(1);
    return row;
  }

  async findChapterByGlobalId(globalId: string): Promise<ChapterRow | undefined> {
    const [row] = await this.db
      .select()
      .from(chapters)
      .where(eq(chapters.globalId, globalId))
      .limit(1);
    return row;
  }

  /** Resolve many chapter global ids to row ids in one batched lookup. */
  async findChapterRowIdsByGlobalIds(globalIds: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (globalIds.length === 0) return map;
    for (let i = 0; i < globalIds.length; i += 400) {
      const chunk = globalIds.slice(i, i + 400);
      const rows = await this.db
        .select({ id: chapters.id, globalId: chapters.globalId })
        .from(chapters)
        .where(inArray(chapters.globalId, chunk));
      for (const row of rows) map.set(row.globalId, row.id);
    }
    return map;
  }

  /** Look up a chapter row by its internal uuid (handy when joining from a
      repository that stores row ids, e.g. reading_progress). Mirrors
      `findPanelByRowId` above. */
  async findChapterByRowId(chapterRowId: string): Promise<ChapterRow | undefined> {
    const [row] = await this.db.select().from(chapters).where(eq(chapters.id, chapterRowId)).limit(1);
    return row;
  }

  async findChaptersByPanel(globalPanelId: string): Promise<{
    panelRow: PanelRow;
    rows: ChapterRow[];
  } | undefined> {
    const panelRow = await this.findPanelByGlobalId(globalPanelId);
    if (!panelRow) return undefined;
    const rows = await this.db.select().from(chapters).where(eq(chapters.panelId, panelRow.id));
    return { panelRow, rows };
  }

  /**
   * Map every cached chapter global id to the global id of the panel it
   * belongs to. Chapter pages are tagged with the *chapter* id (so they can
   * be cleared per-chapter), but the cache-settings "Your panel" total needs
   * the *panel* id — the two are different strings with different tag hashes,
   * so the per-panel size query has to resolve chapters → panel here.
   *
   * Best-effort: chapters whose panel row is missing (source never fetched)
   * are simply absent from the map, same as a chapter with no cached pages.
   */
  async findPanelGlobalIdByChapterGlobalIds(
    chapterGlobalIds: readonly string[],
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (chapterGlobalIds.length === 0) return map;
    const rows = await this.db
      .select({ chapterId: chapters.globalId, panelId: panel.globalId })
      .from(chapters)
      .innerJoin(panel, eq(chapters.panelId, panel.id))
      .where(inArray(chapters.globalId, chapterGlobalIds));
    for (const row of rows) map.set(row.chapterId, row.panelId);
    return map;
  }

  /**
   * Map every panel global id to the global ids of its cached chapter rows.
   * Used by the cache-settings size query to attribute on-disk chapter files
   * to their panel even when the client didn't send those chapter ids (e.g.
   * chapters opened in a previous session) — the chapter files are hashed by
   * chapter id, so without the id list they can't be matched to any panel.
   *
   * Best-effort like its inverse above: panels/rows that were never cached
   * are simply absent from the map.
   */
  async findChapterGlobalIdsByPanelGlobalIds(
    panelGlobalIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (panelGlobalIds.length === 0) return map;
    const rows = await this.db
      .select({ chapterId: chapters.globalId, panelId: panel.globalId })
      .from(chapters)
      .innerJoin(panel, eq(chapters.panelId, panel.id))
      .where(inArray(panel.globalId, panelGlobalIds));
    for (const row of rows) {
      const list = map.get(row.panelId) ?? [];
      list.push(row.chapterId);
      map.set(row.panelId, list);
    }
    return map;
  }

  async upsertChapterPages(
    chapterId: string,
    panelId: string,
    pages: PanelPage[],
    coverUrl: string | null,
    panelTitle: string | null,
    chapterTitle: string | null,
    prevChapterId: string | null,
    nextChapterId: string | null,
  ): Promise<void> {
    await this.db
      .insert(chapterPages)
      .values({
        chapterId,
        panelId,
        pages,
        coverUrl,
        panelTitle,
        chapterTitle,
        prevChapterId,
        nextChapterId,
      })
      .onConflictDoUpdate({
        target: chapterPages.chapterId,
        set: {
          pages,
          coverUrl,
          panelTitle,
          chapterTitle,
          prevChapterId,
          nextChapterId,
          cachedAt: new Date(),
        },
      });
  }

  async findChapterPagesByChapterGlobalId(globalChapterId: string) {
    // One join instead of a chapter lookup + a second chapter_pages query.
    const [row] = await this.db
      .select({ chapterPages })
      .from(chapterPages)
      .innerJoin(chapters, eq(chapterPages.chapterId, chapters.id))
      .where(eq(chapters.globalId, globalChapterId))
      .limit(1);
    return row?.chapterPages;
  }

  async upsertList(
    kind: 'search' | 'latest',
    key: string,
    source: string,
    page: number,
    results: SourceSearchResult['results'],
    hasMore: boolean,
  ): Promise<void> {
    // Chapter-page URLs must never enter the list cache either — sanitize
    // every persisted summary's cover (see coverGuard.ts).
    const sanitized = results.map((item) => ({ ...item, coverUrl: safeCoverUrl(item.coverUrl) }));
    await this.db
      .insert(listCache)
      .values({ kind, key, source, page, results: sanitized, hasMore })
      .onConflictDoUpdate({
        target: [listCache.kind, listCache.key, listCache.source, listCache.page],
        set: { results, hasMore },
      });
  }

  async findList(
    kind: 'search' | 'latest',
    key: string,
    source: string,
    page: number,
  ): Promise<Pick<ListCacheRow, 'results' | 'page' | 'hasMore'> | undefined> {
    // Only the payload columns callers actually read — skip id/kind/key/source.
    const [row] = await this.db
      .select({
        results: listCache.results,
        page: listCache.page,
        hasMore: listCache.hasMore,
      })
      .from(listCache)
      .where(
        and(
          eq(listCache.kind, kind),
          eq(listCache.key, key),
          eq(listCache.source, source),
          eq(listCache.page, page),
        ),
      )
      .limit(1);
    return row;
  }
}

/**
 * Escape the LIKE wildcards in a raw user query (`\`, `%`, `_`) so a
 * search for "100%" or "a_b" matches literally. The caller binds the
 * escaped string as a parameter and appends `ESCAPE '\'` to the LIKE.
 */
function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** Parse a JSON string-array column; [] on anything unexpected. */
function safeParseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === 'string') : [];
  } catch {
    return [];
  }
}
