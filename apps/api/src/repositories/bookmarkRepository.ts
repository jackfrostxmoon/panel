import {
  and,
  desc,
  eq,
  inArray,
  sql,
} from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  bookmarkFolderItems,
  bookmarkFolders,
  bookmarks,
  chapters,
  panel,
  panelRatings,
  panelTags,
  readingProgress,
  tags,
  type BookmarkFolderItemRow,
  type BookmarkFolderRow,
  type BookmarkRow,
  type PanelRatingRow,
  type PanelRow,
  type TagRow,
} from '../db/schema.js';

/** Bookmark row joined with everything the UI needs to render it. */
export interface BookmarkWithDetails {
  bookmark: BookmarkRow;
  panel: PanelRow;
  progress: {
    chapterId: string;
    chapterGlobalId: string;
    chapterTitle: string;
    updatedAt: Date;
  } | null;
}

/** Latest progress per panel, resolved to the chapter's global id + title. */
export interface LatestProgress {
  panelId: string;
  chapterId: string;
  chapterTitle: string;
  updatedAt: Date;
}

/**
 * Timestamps flowing through a CTE/subquery come back as raw driver values
 * (integer ms) instead of mapped Dates — normalize at the boundary.
 */
function toDate(value: unknown, fallback: Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  return fallback;
}

export class BookmarkRepository {
  constructor(private readonly db: Database) {}

  /**
   * Latest progress row per panel, shared by the flat list and the
   * folder-contents batch lookup below. Implemented with
   * `row_number() OVER (PARTITION BY panel ...)` + `rn = 1` (SQLite has no
   * `DISTINCT ON`) — one round-trip, same shape as before.
   */
  private latestProgressCte() {
    const ranked = this.db
      .select({
        panelId: readingProgress.panelId,
        chapterId: readingProgress.chapterId,
        updatedAt: readingProgress.updatedAt,
        rn: sql<number>`row_number() over (partition by ${readingProgress.panelId} order by ${readingProgress.updatedAt} desc)`.as(
          'rn',
        ),
      })
      .from(readingProgress)
      .as('ranked');
    return this.db.$with('latest_progress').as(
      this.db
        .select({
          panelId: ranked.panelId,
          chapterId: ranked.chapterId,
          updatedAt: ranked.updatedAt,
        })
        .from(ranked)
        .where(sql`"rn" = 1`),
    );
  }

  async listWithDetails(): Promise<BookmarkWithDetails[]> {
    const latest = this.latestProgressCte();

    const rows = await this.db
      .with(latest)
      .select({
        bookmark: bookmarks,
        panel: panel,
        progressChapterRowId: latest.chapterId,
        progressUpdatedAt: latest.updatedAt,
        chapterGlobalId: chapters.globalId,
        chapterTitle: chapters.title,
      })
      .from(bookmarks)
      .innerJoin(panel, eq(bookmarks.panelId, panel.id))
      .leftJoin(latest, eq(latest.panelId, panel.id))
      .leftJoin(chapters, eq(chapters.id, latest.chapterId))
      .orderBy(desc(bookmarks.updatedAt));

    return rows.map((row) => ({
      bookmark: row.bookmark,
      panel: row.panel,
      progress:
        row.progressChapterRowId && row.chapterGlobalId && row.chapterTitle
          ? {
              chapterId: row.chapterGlobalId,
              chapterGlobalId: row.chapterGlobalId,
              chapterTitle: row.chapterTitle,
              updatedAt: toDate(row.progressUpdatedAt, new Date(0)),
            }
          : null,
    }));
  }

  /**
   * Latest progress for many panel rows at once — one round-trip for the
   * folder-contents view (which can't reuse listWithDetails). Panel without
   * progress, or whose progress chapter left the chapter cache, are absent
   * from the map; callers render those as "Not started yet".
   */
  async latestProgressForPanelRowIds(
    panelRowIds: readonly string[],
  ): Promise<Map<string, LatestProgress>> {
    const map = new Map<string, LatestProgress>();
    if (panelRowIds.length === 0) return map;
    const latest = this.latestProgressCte();
    const rows = await this.db
      .with(latest)
      .select({
        panelId: latest.panelId,
        updatedAt: latest.updatedAt,
        chapterGlobalId: chapters.globalId,
        chapterTitle: chapters.title,
      })
      .from(latest)
      .innerJoin(chapters, eq(chapters.id, latest.chapterId))
      .where(inArray(latest.panelId, [...panelRowIds]));
    for (const row of rows) {
      map.set(row.panelId, {
        panelId: row.panelId,
        chapterId: row.chapterGlobalId,
        chapterTitle: row.chapterTitle,
        updatedAt: toDate(row.updatedAt, new Date(0)),
      });
    }
    return map;
  }

  /**
   * Latest cached chapter per panel row id (for bookmark card footers).
   * Returns `{ title, cachedAt, publishedAt }` so callers can either show the
   * title or sort by recency (the bookmarks page uses both). `publishedAt`
   * is the source's release date when known; `cachedAt` is when the row was
   * written. The shelf prefers `publishedAt` so cache re-writes don't imply
   * a fresh release.
   */
  async latestChapterTitles(
    panelRowIds: string[],
  ): Promise<Map<string, { title: string; cachedAt: Date; publishedAt: Date | null }>> {
    if (panelRowIds.length === 0) return new Map();
    // Newest chapter per panel (window function — SQLite has no DISTINCT ON).
    // `desc nulls last` matches the old ordering for unnumbered chapters.
    const ranked = this.db
      .select({
        panelId: chapters.panelId,
        title: chapters.title,
        cachedAt: chapters.cachedAt,
        publishedAt: chapters.publishedAt,
        rn: sql<number>`row_number() over (partition by ${chapters.panelId} order by ${chapters.chapterNumber} desc nulls last, ${chapters.cachedAt} desc)`.as(
          'rn',
        ),
      })
      .from(chapters)
      .where(inArray(chapters.panelId, panelRowIds))
      .as('ranked');
    const rows = await this.db
      .select({
        panelId: ranked.panelId,
        title: ranked.title,
        cachedAt: ranked.cachedAt,
        publishedAt: ranked.publishedAt,
      })
      .from(ranked)
      .where(sql`"rn" = 1`);
    return new Map(
      rows.map((row) => [
        row.panelId,
        {
          title: row.title,
          cachedAt: toDate(row.cachedAt, new Date(0)),
          publishedAt: row.publishedAt ? toDate(row.publishedAt, new Date(0)) : null,
        },
      ]),
    );
  }

  async findById(id: string): Promise<BookmarkRow | undefined> {
    const [row] = await this.db.select().from(bookmarks).where(eq(bookmarks.id, id)).limit(1);
    return row;
  }

  async findByPanelRowId(panelRowId: string): Promise<BookmarkRow | undefined> {
    const [row] = await this.db
      .select()
      .from(bookmarks)
      .where(eq(bookmarks.panelId, panelRowId))
      .limit(1);
    return row;
  }

  /** Insert; returns the existing row when the panel is already bookmarked. */
  async insert(panelRowId: string): Promise<{ row: BookmarkRow; created: boolean }> {
    const [row] = await this.db
      .insert(bookmarks)
      .values({ panelId: panelRowId })
      .onConflictDoNothing({ target: bookmarks.panelId })
      .returning();

    if (row) return { row, created: true };

    const existing = await this.findByPanelRowId(panelRowId);
    if (!existing) throw new Error('Failed to insert bookmark.');
    return { row: existing, created: false };
  }

  async remove(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(bookmarks)
      .where(eq(bookmarks.id, id))
      .returning({ id: bookmarks.id });
    return deleted.length > 0;
  }

  /**
   * Bulk fetch bookmarks joined with their panel rows. Folder contents used
   * to call findById/findPanelByRowId once per item (N+1); this replaces the
   * whole loop with one query.
   */
  async listWithPanelsByIds(
    ids: readonly string[],
  ): Promise<Array<{ bookmark: BookmarkRow; panel: PanelRow }>> {
    if (ids.length === 0) return [];
    return this.db
      .select({ bookmark: bookmarks, panel: panel })
      .from(bookmarks)
      .innerJoin(panel, eq(bookmarks.panelId, panel.id))
      .where(inArray(bookmarks.id, [...ids]));
  }

  /** Fetch a bookmark joined with its panel row (folder contents helper). */
  async findWithPanel(id: string): Promise<{ bookmark: BookmarkRow; panel: PanelRow } | undefined> {
    const [row] = await this.db
      .select({ bookmark: bookmarks, panel: panel })
      .from(bookmarks)
      .innerJoin(panel, eq(bookmarks.panelId, panel.id))
      .where(eq(bookmarks.id, id))
      .limit(1);
    return row;
  }
}

/**
 * Bookmark folder repository (T2-8). Folders are a many-to-many grouping
 * of panel bookmarks. The default folder is created lazily and is never
 * deletable — it's the home for every bookmark until the user moves it.
 */
export class BookmarkFolderRepository {
  constructor(private readonly db: Database) {}

  async list(): Promise<BookmarkFolderRow[]> {
    return this.db.select().from(bookmarkFolders).orderBy(bookmarkFolders.name);
  }

  async findByName(name: string): Promise<BookmarkFolderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(bookmarkFolders)
      .where(eq(bookmarkFolders.name, name))
      .limit(1);
    return row;
  }

  async findDefault(): Promise<BookmarkFolderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(bookmarkFolders)
      .where(eq(bookmarkFolders.isDefault, true))
      .limit(1);
    return row;
  }

  async ensureDefault(name = 'All bookmarks'): Promise<BookmarkFolderRow> {
    const existing = await this.findDefault();
    if (existing) return existing;
    const [row] = await this.db
      .insert(bookmarkFolders)
      .values({ name, isDefault: true })
      .onConflictDoNothing()
      .returning();
    if (row) return row;
    const again = await this.findDefault();
    if (!again) throw new Error('Failed to create default bookmark folder.');
    return again;
  }

  async insert(name: string): Promise<BookmarkFolderRow> {
    const [row] = await this.db
      .insert(bookmarkFolders)
      .values({ name })
      .returning();
    if (!row) throw new Error('Failed to create bookmark folder.');
    return row;
  }

  async update(id: string, name: string): Promise<BookmarkFolderRow | undefined> {
    const [row] = await this.db
      .update(bookmarkFolders)
      .set({ name, updatedAt: new Date() })
      .where(eq(bookmarkFolders.id, id))
      .returning();
    return row;
  }

  async remove(id: string): Promise<boolean> {
    // Default folder is never deletable — guarded by the service too.
    const existing = await this.findById(id);
    if (!existing || existing.isDefault) return false;
    const deleted = await this.db
      .delete(bookmarkFolders)
      .where(eq(bookmarkFolders.id, id))
      .returning({ id: bookmarkFolders.id });
    return deleted.length > 0;
  }

  async findById(id: string): Promise<BookmarkFolderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(bookmarkFolders)
      .where(eq(bookmarkFolders.id, id))
      .limit(1);
    return row;
  }

  async addItem(folderId: string, bookmarkId: string): Promise<{ created: boolean }> {
    const [row] = await this.db
      .insert(bookmarkFolderItems)
      .values({ folderId, bookmarkId })
      .onConflictDoNothing()
      .returning();
    return { created: !!row };
  }

  async removeItem(folderId: string, bookmarkId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(bookmarkFolderItems)
      .where(
        and(
          eq(bookmarkFolderItems.folderId, folderId),
          eq(bookmarkFolderItems.bookmarkId, bookmarkId),
        ),
      )
      .returning({ id: bookmarkFolderItems.id });
    return deleted.length > 0;
  }

  async listByFolder(folderId: string): Promise<BookmarkFolderItemRow[]> {
    return this.db
      .select()
      .from(bookmarkFolderItems)
      .where(eq(bookmarkFolderItems.folderId, folderId));
  }

  async listByBookmark(bookmarkId: string): Promise<BookmarkFolderItemRow[]> {
    return this.db
      .select()
      .from(bookmarkFolderItems)
      .where(eq(bookmarkFolderItems.bookmarkId, bookmarkId));
  }

  /**
   * Folder memberships for many bookmarks at once. Returns a map from
   * bookmark id → folder id[] so callers can stamp `folderIds` on every
   * row in a single round-trip (used by the bookmark list + folder
   * contents responses so the picker can pre-check the right rows).
   */
  async listFoldersForBookmarks(
    bookmarkIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (bookmarkIds.length === 0) return map;
    const rows = await this.db
      .select({
        bookmarkId: bookmarkFolderItems.bookmarkId,
        folderId: bookmarkFolderItems.folderId,
      })
      .from(bookmarkFolderItems)
      .where(inArray(bookmarkFolderItems.bookmarkId, [...bookmarkIds]));
    for (const row of rows) {
      const list = map.get(row.bookmarkId);
      if (list) list.push(row.folderId);
      else map.set(row.bookmarkId, [row.folderId]);
    }
    return map;
  }
}

/**
 * Star-rating repository (T3-3). One row per panel — upsert semantics.
 */
export class PanelRatingRepository {
  constructor(private readonly db: Database) {}

  async getByPanelRowId(panelRowId: string): Promise<PanelRatingRow | undefined> {
    const [row] = await this.db
      .select()
      .from(panelRatings)
      .where(eq(panelRatings.panelId, panelRowId))
      .limit(1);
    return row;
  }

  async upsert(panelRowId: string, rating: number): Promise<PanelRatingRow> {
    const [row] = await this.db
      .insert(panelRatings)
      .values({ panelId: panelRowId, rating })
      .onConflictDoUpdate({
        target: panelRatings.panelId,
        set: { rating, updatedAt: new Date() },
      })
      .returning();
    if (!row) throw new Error('Failed to upsert rating.');
    return row;
  }

  async remove(panelRowId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(panelRatings)
      .where(eq(panelRatings.panelId, panelRowId))
      .returning({ id: panelRatings.id });
    return deleted.length > 0;
  }
}

/**
 * Custom-tag repository (T3-4). Tags are matched case-insensitively through
 * a lowercase `name` key, while `displayName` preserves the user's casing.
 */
export class TagRepository {
  constructor(private readonly db: Database) {}

  async list(): Promise<TagRow[]> {
    return this.db.select().from(tags).orderBy(tags.name);
  }

  async findByName(name: string): Promise<TagRow | undefined> {
    const [row] = await this.db
      .select()
      .from(tags)
      .where(eq(tags.name, name.trim().toLowerCase()))
      .limit(1);
    return row;
  }

  /** Idempotent insert by case-insensitive name; keeps the given casing for display. */
  async ensure(name: string): Promise<TagRow> {
    const displayName = name.trim();
    const key = displayName.toLowerCase();
    const existing = await this.findByName(key);
    if (existing) {
      // Backfill legacy rows created before display_name existed: the first
      // time the tag is re-applied, adopt the casing the user just typed.
      if (existing.displayName == null) {
        const [updated] = await this.db
          .update(tags)
          .set({ displayName })
          .where(eq(tags.id, existing.id))
          .returning();
        if (updated) return updated;
      }
      return existing;
    }
    const [row] = await this.db
      .insert(tags)
      .values({ name: key, displayName })
      .onConflictDoNothing()
      .returning();
    if (row) return row;
    const again = await this.findByName(key);
    if (!again) throw new Error('Failed to create tag.');
    return again;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(tags)
      .where(eq(tags.id, id))
      .returning({ id: tags.id });
    return deleted.length > 0;
  }

  async listByPanelRowId(panelRowId: string): Promise<TagRow[]> {
    return this.db
      .select({
        id: tags.id,
        name: tags.name,
        displayName: tags.displayName,
        createdAt: tags.createdAt,
      })
      .from(panelTags)
      .innerJoin(tags, eq(panelTags.tagId, tags.id))
      .where(eq(panelTags.panelId, panelRowId))
      .orderBy(tags.name);
  }

  /** Tag → panel row ids, for the "tags with panel" listing. */
  async listPanelRowIdsByTag(): Promise<Array<{ tagId: string; panelId: string }>> {
    return this.db
      .select({ tagId: panelTags.tagId, panelId: panelTags.panelId })
      .from(panelTags);
  }

  /** Replace a panel's tag set with the given tag row ids. */
  async setPanelTags(panelRowId: string, tagRowIds: string[]): Promise<void> {
    await this.db.delete(panelTags).where(eq(panelTags.panelId, panelRowId));
    if (tagRowIds.length === 0) return;
    await this.db
      .insert(panelTags)
      .values(tagRowIds.map((tagId) => ({ panelId: panelRowId, tagId })))
      .onConflictDoNothing();
  }

  /** Orphan cleanup: delete tags no longer applied to any panel. */
  async pruneOrphans(): Promise<number> {
    const all = await this.db.select({ id: tags.id }).from(tags);
    if (all.length === 0) return 0;
    const used = await this.db
      .select({ tagId: panelTags.tagId })
      .from(panelTags)
      .where(
        inArray(
          panelTags.tagId,
          all.map((t) => t.id),
        ),
      );
    const usedIds = new Set(used.map((u) => u.tagId));
    const orphans = all.filter((t) => !usedIds.has(t.id)).map((t) => t.id);
    if (orphans.length === 0) return 0;
    const deleted = await this.db
      .delete(tags)
      .where(inArray(tags.id, orphans))
      .returning({ id: tags.id });
    return deleted.length;
  }
}
