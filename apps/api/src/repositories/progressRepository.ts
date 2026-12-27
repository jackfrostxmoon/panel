import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { chapters, panel, readingProgress, type ReadingProgressRow } from '../db/schema.js';

export interface RecentProgressEntry {
  progress: ReadingProgressRow;
  panelGlobalId: string;
  panelTitle: string;
  coverUrl: string | null;
  sourceUrl: string;
  chapterGlobalId: string;
  chapterTitle: string;
}

export class ProgressRepository {
  constructor(private readonly db: Database) {}

  async get(panelRowId: string, chapterRowId: string): Promise<ReadingProgressRow | undefined> {
    const [row] = await this.db
      .select()
      .from(readingProgress)
      .where(
        and(eq(readingProgress.panelId, panelRowId), eq(readingProgress.chapterId, chapterRowId)),
      )
      .limit(1);
    return row;
  }

  /** Latest progress row for a panel regardless of chapter. */
  async getLatestForPanel(panelRowId: string): Promise<ReadingProgressRow | undefined> {
    const [row] = await this.db
      .select()
      .from(readingProgress)
      .where(eq(readingProgress.panelId, panelRowId))
      .orderBy(desc(readingProgress.updatedAt))
      .limit(1);
    return row;
  }

  /** Record a chapter-level read marker (no page position is stored). */
  async upsert(
    panelRowId: string,
    chapterRowId: string,
  ): Promise<ReadingProgressRow> {
    const now = new Date();
    const [row] = await this.db
      .insert(readingProgress)
      .values({ panelId: panelRowId, chapterId: chapterRowId, updatedAt: now })
      .onConflictDoUpdate({
        target: [readingProgress.panelId, readingProgress.chapterId],
        set: { updatedAt: now },
      })
      .returning();
    if (!row) throw new Error('Failed to save reading progress.');
    return row;
  }

  /** Most recently updated progress entries, joined with display metadata. */
  async listRecent(limit: number): Promise<RecentProgressEntry[]> {
    const rows = await this.db
      .select({
        progress: readingProgress,
        panelGlobalId: panel.globalId,
        panelTitle: panel.title,
        coverUrl: panel.coverUrl,
        sourceUrl: panel.sourceUrl,
        chapterGlobalId: chapters.globalId,
        chapterTitle: chapters.title,
      })
      .from(readingProgress)
      .innerJoin(panel, eq(readingProgress.panelId, panel.id))
      .innerJoin(chapters, eq(readingProgress.chapterId, chapters.id))
      .orderBy(desc(readingProgress.updatedAt))
      .limit(limit);

    return rows;
  }

  /**
   * Every progress row for one panel, resolved to global chapter ids.
   * Powers the details-page chapter read markers, which must not depend
   * on the capped global `recent` list (a panel read days ago falls out
   * of the top-N window and its markers silently vanish even though the
   * rows are intact).
   */
  async listByPanel(panelRowId: string): Promise<RecentProgressEntry[]> {
    const rows = await this.db
      .select({
        progress: readingProgress,
        panelGlobalId: panel.globalId,
        panelTitle: panel.title,
        coverUrl: panel.coverUrl,
        sourceUrl: panel.sourceUrl,
        chapterGlobalId: chapters.globalId,
        chapterTitle: chapters.title,
      })
      .from(readingProgress)
      .innerJoin(panel, eq(readingProgress.panelId, panel.id))
      .innerJoin(chapters, eq(readingProgress.chapterId, chapters.id))
      .where(eq(readingProgress.panelId, panelRowId))
      .orderBy(desc(readingProgress.updatedAt));
    return rows;
  }

  /** Delete all reading progress for a panel. Returns count of deleted rows. */
  async clearByPanelId(panelRowId: string): Promise<number> {
    const deleted = await this.db
      .delete(readingProgress)
      .where(eq(readingProgress.panelId, panelRowId))
      .returning({ id: readingProgress.id });
    return deleted.length;
  }

  /**
   * Bulk upsert or delete progress rows. `read` = false deletes the row
   * (unread); otherwise it upserts a chapter-level marker. Returns counts.
   */
  async bulkMark(
    panelRowId: string,
    chapterRowIds: Array<{ chapterRowId: string; read: boolean }>,
  ): Promise<{ markedRead: number; markedUnread: number }> {
    if (chapterRowIds.length === 0) return { markedRead: 0, markedUnread: 0 };

    // Dedupe by chapter (last state wins) so one multi-row upsert can't touch
    // the same conflict target twice.
    const stateByChapter = new Map<string, boolean>();
    for (const { chapterRowId, read } of chapterRowIds) {
      stateByChapter.set(chapterRowId, read);
    }
    const readIds: string[] = [];
    const unreadIds: string[] = [];
    for (const [chapterRowId, read] of stateByChapter) {
      (read ? readIds : unreadIds).push(chapterRowId);
    }

    let markedRead = 0;
    let markedUnread = 0;
    const now = new Date();
    // Explicit transaction: bun-sqlite transactions are synchronous, so the
    // async drizzle calls are bracketed by BEGIN/COMMIT instead of nested.
    // One commit for the whole batch instead of one per chapter.
    this.db.$client.exec('BEGIN');
    try {
      // SQLite caps bound parameters per statement; chunk well below both
      // the legacy 999 limit and the modern 32766 one.
      const DELETE_CHUNK = 400;
      for (let i = 0; i < unreadIds.length; i += DELETE_CHUNK) {
        const chunk = unreadIds.slice(i, i + DELETE_CHUNK);
        const deleted = await this.db
          .delete(readingProgress)
          .where(
            and(
              eq(readingProgress.panelId, panelRowId),
              inArray(readingProgress.chapterId, chunk),
            ),
          )
          .returning({ id: readingProgress.id });
        markedUnread += deleted.length;
      }

      const UPSERT_CHUNK = 100;
      for (let i = 0; i < readIds.length; i += UPSERT_CHUNK) {
        const chunk = readIds.slice(i, i + UPSERT_CHUNK);
        const rows = await this.db
          .insert(readingProgress)
          .values(
            chunk.map((chapterId) => ({
              id: randomUUID(),
              panelId: panelRowId,
              chapterId,
              updatedAt: now,
            })),
          )
          .onConflictDoUpdate({
            target: [readingProgress.panelId, readingProgress.chapterId],
            set: { updatedAt: now },
          })
          .returning({ id: readingProgress.id });
        markedRead += rows.length;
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
    return { markedRead, markedUnread };
  }

  /**
   * Unread chapter counts per panel (T2-6). "Read" = a progress row exists
   * for that chapter (partially-read chapters count as started, so the
   * badge means "chapters you haven't opened yet").
   */
  async unreadCounts(panelGlobalIds: string[]): Promise<Record<string, number>> {
    if (panelGlobalIds.length === 0) return {};
    const rows = await this.db
      .select({
        globalId: panel.globalId,
        total: sql<number>`count(distinct ${chapters.id})`,
        read: sql<number>`count(distinct ${readingProgress.chapterId})`,
      })
      .from(panel)
      .innerJoin(chapters, eq(chapters.panelId, panel.id))
      .leftJoin(
        readingProgress,
        and(
          eq(readingProgress.panelId, panel.id),
          eq(readingProgress.chapterId, chapters.id),
        ),
      )
      .where(inArray(panel.globalId, panelGlobalIds))
      .groupBy(panel.id, panel.globalId);

    const result: Record<string, number> = {};
    for (const row of rows) {
      result[row.globalId] = Math.max(0, row.total - row.read);
    }
    return result;
  }
}
