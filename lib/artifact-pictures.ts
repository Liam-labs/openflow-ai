/**
 * Make the large pictures inside a published HTML page smaller, so the page opens faster on a phone (SG-1-PSS7M-1429).
 *
 * The pictures stay inside the page. The page runs sandboxed with no cookies, so it could not fetch them as separate files without
 * a link that skips the sign-in check.
 *
 * Only pictures the page shows (src= and url(...)) are touched: a download link keeps its original bytes. A page that needs exact
 * pixels says so with <meta name="devflow-pictures" content="original">.
 */
import sharp from 'sharp';

/** Smaller pictures than this (in base64 characters, about 150 KB) are left alone. */
const LARGE = 200_000;
const MAX_WIDTH = 2560;
const KEEP_ORIGINAL = /<meta[^>]+name=["']devflow-pictures["'][^>]+content=["']original["']/i;
const PICTURE = /(\bsrc\s*=\s*["']|url\(\s*["']?)data:image\/(?:png|jpe?g);base64,([A-Za-z0-9+/]+={0,2})/gi;

/** A smaller WebP as base64, or null to keep the original. */
async function smaller(base64: string): Promise<string | null> {
  const bytes = Buffer.from(base64, 'base64');
  // An animated PNG would lose all but its first frame.
  if (bytes.includes('acTL')) return null;
  try {
    const out = (await sharp(bytes).rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality: 90 }).toBuffer()).toString('base64');
    return out.length < base64.length * 0.7 ? out : null;
  } catch {
    return null; // Not a picture we can read, or too tall for WebP: publish it as it is.
  }
}

/** The page with its large pictures made smaller, or the same string when there is nothing to gain. */
export async function shrinkPagePictures(html: string): Promise<string> {
  if (html.length < LARGE || KEEP_ORIGINAL.test(html)) return html;
  const done = new Map<string, string | null>();
  for (const [, , base64] of html.matchAll(PICTURE)) {
    if (base64.length >= LARGE && !done.has(base64)) done.set(base64, await smaller(base64));
  }
  return html.replace(PICTURE, (whole: string, lead: string, base64: string) => {
    const out = done.get(base64);
    return out ? `${lead}data:image/webp;base64,${out}` : whole;
  });
}
