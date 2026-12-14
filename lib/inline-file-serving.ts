/**
 * Which stored chat files the serving route may show inline, and how to answer a Range request.
 *
 * The route used to force every non-image to a download. That blocked scripts from running on DevFlow's own address,
 * and it also stopped a video from playing or seeking in the chat. The rule now is an allow-list: only types a browser
 * cannot run as a page are shown inline. HTML, SVG, JavaScript, CSS and XML stay downloads.
 */

export type ServingKind = 'image' | 'media' | 'pdf' | 'text' | 'download';

export interface Serving {
  contentType: string;
  kind: ServingKind;
  /** false: the response carries a download header and the generic binary type. */
  inline: boolean;
}

/** Types that can run script when opened as a page, whatever else they are. Never inline. */
export const NEVER_INLINE = new Set([
  'image/svg+xml', 'text/html', 'text/javascript', 'application/javascript', 'text/css', 'application/xml', 'text/xml',
]);

const IMAGES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
};
/** Video and audio browsers play natively. .mov is left out: browsers do not play it reliably, so it downloads. */
const MEDIA: Record<string, string> = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};
/** Shown as plain text, never as markup. Markdown is rendered by the viewer, not by the browser. */
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.log', '.json', '.jsonl', '.yml', '.yaml', '.toml', '.ini', '.diff', '.patch',
  '.ts', '.tsx', '.jsx', '.py', '.sh', '.sql', '.rs', '.go', '.java', '.c', '.h', '.cpp',
]);

/** Largest text file shown inline. A bigger one downloads (a viewer cannot show it usefully anyway). */
export const MAX_INLINE_TEXT_BYTES = 5 * 1024 * 1024;

const DOWNLOAD_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf', '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.xml': 'application/xml',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed', '.rar': 'application/x-rar-compressed', '.mov': 'video/quicktime',
};

/** How to serve a stored file with this extension (lower case, with the dot) and size in bytes. */
export function classifyServing(ext: string, size: number): Serving {
  const e = ext.toLowerCase();
  if (IMAGES[e]) {
    const contentType = IMAGES[e];
    return NEVER_INLINE.has(contentType) ? { contentType, kind: 'download', inline: false } : { contentType, kind: 'image', inline: true };
  }
  if (MEDIA[e]) return { contentType: MEDIA[e], kind: 'media', inline: true };
  if (e === '.pdf') return { contentType: 'application/pdf', kind: 'pdf', inline: true };
  if (TEXT_EXTS.has(e) && size <= MAX_INLINE_TEXT_BYTES) return { contentType: 'text/plain; charset=utf-8', kind: 'text', inline: true };
  return { contentType: DOWNLOAD_TYPES[e] || 'application/octet-stream', kind: 'download', inline: false };
}

export type RangeResult =
  | { kind: 'none' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * Read a Range header against a file of `size` bytes. One range only: a request for several ranges, or a unit that is not
 * bytes, is answered with the whole file (the standard allows that). `end` is inclusive.
 */
export function parseRange(header: string | null | undefined, size: number): RangeResult {
  if (!header) return { kind: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { kind: 'none' };
  const [, a, b] = m;
  if (a === '' && b === '') return { kind: 'none' };
  let start: number, end: number;
  if (a === '') {                       // the last N bytes
    const n = Number(b);
    if (n === 0) return { kind: 'unsatisfiable' };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: 'unsatisfiable' };
  if (size === 0 || start >= size || start > end) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end };
}
