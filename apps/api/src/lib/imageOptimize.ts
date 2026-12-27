import { rm, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import sharp from 'sharp';

/**
 * Outcome of attempting to replace an image with a WebP counterpart.
 *
 * Shared by the automatic chapter-fetch write path and the bulk image
 * optimizers so both honour the exact same quality/safety contract:
 *
 *   - Already-WebP images are left alone (`already-webp`).
 *   - Animated images (pages > 1) are never flattened (`animated`).
 *   - PNG/GIF/TIFF/AVIF sources are encoded losslessly; JPEGs use q85.
 *   - EXIF orientation is baked into the pixels and metadata is stripped.
 *   - A result that would not be smaller keeps the original (`not-smaller`).
 *   - Undecodable/failed conversions keep the original (`error`).
 *
 * Only `converted` leaves bytes at `destAbs`; every other outcome leaves
 * `destAbs` absent so callers can safely ignore or remove it.
 */
export type ImageOptimizeResult =
  | { status: 'converted'; bytesBefore: number; bytesAfter: number }
  | { status: 'already-webp'; bytesBefore: number; bytesAfter: number }
  | { status: 'not-smaller'; bytesBefore: number; bytesAfter: number }
  | { status: 'animated'; bytesBefore: number; bytesAfter: number }
  | { status: 'error'; bytesBefore: number; bytesAfter: number; error: string };

/**
 * Re-encode `sourceAbs` to WebP at `destAbs` when it saves space.
 *
 * `destAbs` must be a fresh path on the same volume as the source. The
 * helper never throws for per-file problems: it returns an `error` result
 * after cleaning up any partial destination so one bad file cannot abort a
 * batch or break an image fetch.
 */
export async function optimizeImageFile(
  sourceAbs: string,
  destAbs: string,
): Promise<ImageOptimizeResult> {
  let bytesBefore = 0;
  try {
    const oldStat = await stat(sourceAbs);
    bytesBefore = oldStat.size;

    // Already WebP — nothing to gain; leave it untouched.
    if (extname(sourceAbs).toLowerCase() === '.webp') {
      return { status: 'already-webp', bytesBefore, bytesAfter: bytesBefore };
    }

    const meta = await sharp(sourceAbs, { animated: false }).metadata();

    // Staged fetch files carry a generic `.bin` name, so also detect WebP by
    // its actual format rather than relying only on the extension.
    if (meta.format === 'webp') {
      return { status: 'already-webp', bytesBefore, bytesAfter: bytesBefore };
    }

    // Animated images must never be flattened to a single frame.
    if ((meta.pages ?? 1) > 1) {
      return { status: 'animated', bytesBefore, bytesAfter: bytesBefore };
    }

    // JPEG is the only lossy format images realistically carry here
    // (AVIF/HEIF decode to pixels re-encoded losslessly) — it gets q85.
    // Everything else is pixel-exact.
    const lossless = meta.format !== 'jpeg';
    await sharp(sourceAbs, { animated: false })
      // Bake EXIF orientation into the pixels, then strip metadata —
      // pixel-identical display everywhere, smaller file.
      .rotate()
      .webp(lossless ? { lossless: true } : { quality: 85 })
      .toFile(destAbs);

    const newStat = await stat(destAbs);
    if (newStat.size >= bytesBefore) {
      await rm(destAbs, { force: true }).catch(() => {});
      return { status: 'not-smaller', bytesBefore, bytesAfter: bytesBefore };
    }

    return { status: 'converted', bytesBefore, bytesAfter: newStat.size };
  } catch (error) {
    await rm(destAbs, { force: true }).catch(() => {});
    return {
      status: 'error',
      bytesBefore,
      bytesAfter: bytesBefore,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
