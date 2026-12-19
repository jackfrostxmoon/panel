import type { Database } from './client.js';
import { stripSeriesTitlePrefix } from '../sources/hiperdex/parser.js';

/**
 * One-time idempotent repair for Hiperdex chapter ids.
 *
 * HD chapter lists used to emit Madara-style dash decimal tokens ("8-1")
 * while reader links / pages / progress use the site's canonical dot form
 * ("8.1"). That split left duplicate chapter rows, unmatched progress and
 * bookmarks, and chapter_pages rows whose metadata came from Hiperdex's
 * generic fallback page. This routine merges the legacy dash rows into the
 * canonical dot rows (or renames them when no dot row exists), remaps every
 * FK reference, and clears invalid cached chapter pages so they refetch.
 *
 * Safe to call on every startup: after the first pass there is no dash
 * token left to normalize, so it becomes a no-op.
 */
export interface HiperdexChapterRepairResult {
  renamed: number;
  merged: number;
  progressRemapped: number;
  bookmarksRemapped: number;
  pagesRemapped: number;
  pagesDropped: number;
  chapterNumbersFixed: number;
  chapterTitlesFixed: number;
  pageTitlesFixed: number;
  refsFixed: number;
}

interface ChapterRow {
  id: string;
  panel_id: string;
  source_id: string;
  global_id: string;
  title: string | null;
  chapter_number: number | null;
  source_url: string | null;
}

interface ProgressRow {
  id: string;
  updated_at: number | string | null;
}

interface IdRow {
  id: string;
}

const GENERIC_TITLE_RE = /^\s*HIPERDEX\b/i;
const HD_PREFIX = 'hd:';
const LEGACY_DECIMAL_TOKEN_RE = /^\d+(?:-\d+)+$/;

function isGenericTitle(title: string | null | undefined): boolean {
  return !title || title.trim().length === 0 || GENERIC_TITLE_RE.test(title);
}

function parseHdChapterId(globalId: string): { slug: string; token: string } | null {
  if (!globalId.startsWith(HD_PREFIX)) return null;
  const native = globalId.slice(HD_PREFIX.length);
  const tilde = native.lastIndexOf('~');
  if (tilde <= 0 || tilde === native.length - 1) return null;
  return { slug: native.slice(0, tilde), token: native.slice(tilde + 1) };
}

function canonicalToken(token: string): string {
  return LEGACY_DECIMAL_TOKEN_RE.test(token) ? token.replace(/-/g, '.') : token;
}

function tokenNumber(token: string): number | null {
  const normalized = canonicalToken(token);
  const num = Number(normalized);
  return normalized.trim().length > 0 && Number.isFinite(num) ? num : null;
}

function normalizeSourceUrl(url: string | null, legacyToken: string, canonical: string): string | null {
  if (!url) return url;
  const escaped = legacyToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const next = url.replace(new RegExp(`/${escaped}(/?)$`), `/${canonical}$1`);
  return next;
}

function fallbackTitle(token: string): string {
  return `Chapter ${canonicalToken(token)}`;
}

function normalizeHdChapterRef(ref: string | null): string | null {
  if (!ref) return ref;
  const parsed = parseHdChapterId(ref);
  if (!parsed) return ref;
  const canonical = canonicalToken(parsed.token);
  if (canonical === parsed.token) return ref;
  return `${HD_PREFIX}${parsed.slug}~${canonical}`;
}

export function repairHiperdexChapterIds(db: Database): HiperdexChapterRepairResult {
  const client = db.$client;
  const result: HiperdexChapterRepairResult = {
    renamed: 0,
    merged: 0,
    progressRemapped: 0,
    bookmarksRemapped: 0,
    pagesRemapped: 0,
    pagesDropped: 0,
    chapterNumbersFixed: 0,
    chapterTitlesFixed: 0,
    pageTitlesFixed: 0,
    refsFixed: 0,
  };

  client.exec('BEGIN IMMEDIATE');
  try {
    const chapters = client
      .query(
        `select id, panel_id, source_id, global_id, title, chapter_number, source_url
         from chapters where source = 'hd'`,
      )
      .all() as ChapterRow[];

    for (const row of chapters) {
      const parsed = parseHdChapterId(row.global_id);
      if (!parsed) continue;
      const nextToken = canonicalToken(parsed.token);
      if (nextToken === parsed.token) continue;

      const nextNativeId = `${parsed.slug}~${nextToken}`;
      const nextGlobalId = `${HD_PREFIX}${nextNativeId}`;
      const num = tokenNumber(nextToken);
      const normalizedUrl = normalizeSourceUrl(row.source_url, parsed.token, nextToken);

      const canonicalRow = client
        .query(
          `select id, panel_id, source_id, global_id, title, chapter_number, source_url
           from chapters where source = 'hd' and (global_id = ? or source_id = ?) limit 1`,
        )
        .get(nextGlobalId, nextNativeId) as ChapterRow | undefined;

      if (!canonicalRow) {
        // No canonical row yet: rename in place, keeping every FK stable.
        const title = isGenericTitle(row.title) ? fallbackTitle(nextToken) : row.title;
        client
          .query(
            `update chapters
             set source_id = ?, global_id = ?, title = ?, chapter_number = ?, source_url = ?
             where id = ?`,
          )
          .run(
            nextNativeId,
            nextGlobalId,
            title,
            row.chapter_number ?? num,
            normalizedUrl ?? row.source_url ?? '',
            row.id,
          );
        client
          .query(`update prefetch_jobs set chapter_id = ? where chapter_id = ?`)
          .run(nextGlobalId, row.global_id);
        result.renamed += 1;
        continue;
      }

      // Both rows exist: merge the legacy row into the canonical dot row.
      const canonicalTitle = isGenericTitle(canonicalRow.title)
        ? isGenericTitle(row.title)
          ? fallbackTitle(nextToken)
          : row.title
        : canonicalRow.title;
      const canonicalNumber =
        canonicalRow.chapter_number ?? row.chapter_number ?? num;
      const canonicalUrl = canonicalRow.source_url || normalizedUrl || '';
      client
        .query(
          `update chapters
           set source_id = ?, global_id = ?, title = ?, chapter_number = ?, source_url = ?
           where id = ?`,
        )
        .run(
          nextNativeId,
          nextGlobalId,
          canonicalTitle,
          canonicalNumber,
          canonicalUrl,
          canonicalRow.id,
        );

      // reading_progress: unique (panel_id, chapter_id) — keep the newer row.
      const legacyProgress = client
        .query(`select id, updated_at from reading_progress where panel_id = ? and chapter_id = ?`)
        .get(row.panel_id, row.id) as ProgressRow | undefined;
      const canonicalProgress = client
        .query(`select id, updated_at from reading_progress where panel_id = ? and chapter_id = ?`)
        .get(row.panel_id, canonicalRow.id) as ProgressRow | undefined;
      if (legacyProgress) {
        if (!canonicalProgress) {
          client
            .query(`update reading_progress set chapter_id = ? where id = ?`)
            .run(canonicalRow.id, legacyProgress.id);
          result.progressRemapped += 1;
        } else {
          const legacyAt = Number(legacyProgress.updated_at ?? 0);
          const canonicalAt = Number(canonicalProgress.updated_at ?? 0);
          if (legacyAt > canonicalAt) {
            client
              .query(`update reading_progress set updated_at = ? where id = ?`)
              .run(legacyAt, canonicalProgress.id);
          }
          client.query(`delete from reading_progress where id = ?`).run(legacyProgress.id);
          result.progressRemapped += 1;
        }
      }

      // chapter_bookmarks: unique (panel_id, chapter_id).
      const legacyBookmark = client
        .query(`select id from chapter_bookmarks where panel_id = ? and chapter_id = ?`)
        .get(row.panel_id, row.id) as IdRow | undefined;
      const canonicalBookmark = client
        .query(`select id from chapter_bookmarks where panel_id = ? and chapter_id = ?`)
        .get(row.panel_id, canonicalRow.id) as IdRow | undefined;
      if (legacyBookmark) {
        if (!canonicalBookmark) {
          client
            .query(`update chapter_bookmarks set chapter_id = ? where id = ?`)
            .run(canonicalRow.id, legacyBookmark.id);
        } else {
          client.query(`delete from chapter_bookmarks where id = ?`).run(legacyBookmark.id);
        }
        result.bookmarksRemapped += 1;
      }

      // chapter_pages: unique chapter_id.
      const legacyPages = client
        .query(`select id from chapter_pages where chapter_id = ?`)
        .get(row.id) as IdRow | undefined;
      const canonicalPages = client
        .query(`select id from chapter_pages where chapter_id = ?`)
        .get(canonicalRow.id) as IdRow | undefined;
      if (legacyPages) {
        if (!canonicalPages) {
          client
            .query(`update chapter_pages set chapter_id = ? where id = ?`)
            .run(canonicalRow.id, legacyPages.id);
        } else {
          client.query(`delete from chapter_pages where id = ?`).run(legacyPages.id);
        }
        result.pagesRemapped += 1;
      }

      client
        .query(`update prefetch_jobs set chapter_id = ? where chapter_id = ?`)
        .run(nextGlobalId, row.global_id);
      client.query(`delete from chapters where id = ?`).run(row.id);
      result.merged += 1;
    }

    // Normalize prev/next chapter ids stored as text globally.
    const pageRefs = client
      .query(`select id, prev_chapter_id, next_chapter_id from chapter_pages`)
      .all() as Array<{
      id: string;
      prev_chapter_id: string | null;
      next_chapter_id: string | null;
    }>;
    for (const row of pageRefs) {
      const prev = normalizeHdChapterRef(row.prev_chapter_id);
      const next = normalizeHdChapterRef(row.next_chapter_id);
      if (prev !== row.prev_chapter_id || next !== row.next_chapter_id) {
        client
          .query(`update chapter_pages set prev_chapter_id = ?, next_chapter_id = ? where id = ?`)
          .run(prev, next, row.id);
        result.refsFixed += 1;
      }
    }

    // HD chapter pages cached from a broken dash URL carry the generic site
    // title / og-default cover (and possibly a homepage page list). Drop them
    // so the next open refetches the canonical chapter URL.
    const dropped = client
      .query(
        `delete from chapter_pages
         where panel_id in (select id from panel where source = 'hd')
           and (chapter_title like 'HIPERDEX%' or cover_url like '%og-default%')`,
      )
      .run();
    result.pagesDropped = Number(dropped.changes ?? 0);

    // Backfill missing chapter numbers / generic titles / long series-title
    // prefixes on every HD row.
    const remaining = client
      .query(
        `select c.id, c.global_id, c.title, c.chapter_number, p.title as panel_title
         from chapters c join panel p on p.id = c.panel_id
         where c.source = 'hd'`,
      )
      .all() as Array<
      Pick<ChapterRow, 'id' | 'global_id' | 'title' | 'chapter_number'> & {
        panel_title: string;
      }
    >;
    for (const row of remaining) {
      const parsed = parseHdChapterId(row.global_id);
      if (!parsed) continue;
      const num = tokenNumber(parsed.token);
      const rawTitle = isGenericTitle(row.title) ? fallbackTitle(parsed.token) : row.title;
      const nextTitle =
        stripSeriesTitlePrefix(rawTitle, row.panel_title) ?? fallbackTitle(parsed.token);
      const nextNumber = row.chapter_number ?? num;
      const titleChanged = nextTitle !== row.title;
      const numberChanged = nextNumber !== row.chapter_number;
      if (titleChanged || numberChanged) {
        client
          .query(`update chapters set title = ?, chapter_number = ? where id = ?`)
          .run(nextTitle, nextNumber, row.id);
        if (titleChanged) result.chapterTitlesFixed += 1;
        if (numberChanged) result.chapterNumbersFixed += 1;
      }
    }

    // Normalize cached chapter-page titles too so reopening a chapter (and
    // any progress save echoing that payload) stays concise.
    const pageTitles = client
      .query(
        `select cp.id, cp.chapter_title, p.title as panel_title
         from chapter_pages cp join panel p on p.id = cp.panel_id
         where p.source = 'hd'`,
      )
      .all() as Array<{ id: string; chapter_title: string | null; panel_title: string }>;
    for (const row of pageTitles) {
      const nextTitle = stripSeriesTitlePrefix(row.chapter_title, row.panel_title);
      if (nextTitle !== row.chapter_title) {
        client
          .query(`update chapter_pages set chapter_title = ? where id = ?`)
          .run(nextTitle, row.id);
        result.pageTitlesFixed += 1;
      }
    }

    client.exec('COMMIT');
  } catch (error) {
    try {
      client.exec('ROLLBACK');
    } catch {
      // Already rolled back.
    }
    throw error;
  }

  return result;
}
