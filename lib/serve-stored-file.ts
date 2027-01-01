/**
 * Serve a stored file (a chat attachment or an artifact) by the rules in lib/inline-file-serving.ts:
 * inline only for types a browser cannot run as a page, Range support for video, audio and PDF, everything else a download.
 */
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import { Readable } from 'stream';
import path from 'path';
import { sanitizeDownloadFilename, buildContentDisposition } from '@/lib/download-filename';
import { classifyServing, parseRange } from '@/lib/inline-file-serving';

export interface ServeOptions {
  /** Serve as a download whatever the type says (an HTML artifact's /content route). */
  forceDownload?: boolean;
  /** The name offered when the file is downloaded and the request has no ?name=. */
  downloadName?: string;
  /** Cache-Control for the response. */
  cacheControl?: string;
  /** Send an ETag and answer "not changed" (304) when the reader's copy is current. For files that can be replaced. */
  revalidate?: boolean;
}

export async function serveStoredFile(request: NextRequest, filePath: string, filename: string, opts: ServeOptions = {}): Promise<NextResponse> {
  const stat = await fs.stat(filePath);
  const serving = classifyServing(path.extname(filename), stat.size);
  // ?download=1 turns any file into a download (the Download button), also one that would show inline.
  const forceDownload = !serving.inline || opts.forceDownload === true || request.nextUrl.searchParams.get('download') === '1';

  const headers: Record<string, string> = {
    'Content-Type': forceDownload ? 'application/octet-stream' : serving.contentType,
    'Cache-Control': opts.cacheControl ?? 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  };

  // A replaced file has a new size or time, so it gets a new tag and the old copy is never reused.
  const etag = opts.revalidate ? `"${stat.size}-${Math.trunc(stat.mtimeMs)}"` : null;
  if (etag) {
    headers.ETag = etag;
    const held = request.headers.get('if-none-match')?.split(',').map(t => t.trim().replace(/^W\//, ''));
    if (held?.includes(etag)) {
      return new NextResponse(null, { status: 304, headers: { ETag: etag, 'Cache-Control': headers['Cache-Control'], 'X-Content-Type-Options': 'nosniff' } });
    }
  }

  // Non-inline files (scriptable types, archives, documents) get a download disposition.
  // Honour ?name=<original> when the UI passes the user-visible filename;
  // sanitize it before it lands in the header. If absent or unsafe, omit
  // filename entirely and let the client-side `download` attr decide.
  if (forceDownload) {
    const safeName = sanitizeDownloadFilename(request.nextUrl.searchParams.get('name')) ?? sanitizeDownloadFilename(opts.downloadName);
    headers['Content-Disposition'] = buildContentDisposition(safeName);
  }
  // Text is shown as text and can never run: the sandbox directive turns off scripts even if a browser were to treat it as a page.
  if (!forceDownload && serving.kind === 'text') headers['Content-Security-Policy'] = "sandbox; default-src 'none'";

  // Video, audio and PDF are read in pieces (seeking, large files), so they are streamed and honour Range.
  if (!forceDownload && (serving.kind === 'media' || serving.kind === 'pdf')) {
    headers['Accept-Ranges'] = 'bytes';
    // If-Range names the copy the reader already has part of. When the file has since changed, send all of it, not a piece of the new one.
    const ifRange = request.headers.get('if-range');
    const range = parseRange(etag && ifRange && ifRange !== etag ? null : request.headers.get('range'), stat.size);
    if (range.kind === 'unsatisfiable') {
      return new NextResponse(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${stat.size}` } });
    }
    const start = range.kind === 'range' ? range.start : 0;
    const end = range.kind === 'range' ? range.end : stat.size - 1;
    headers['Content-Length'] = String(stat.size === 0 ? 0 : end - start + 1);
    if (range.kind === 'range') headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    const body = stat.size === 0 ? null : (Readable.toWeb(createReadStream(filePath, { start, end })) as unknown as ReadableStream);
    return new NextResponse(body, { status: range.kind === 'range' ? 206 : 200, headers });
  }

  return new NextResponse(await fs.readFile(filePath), { headers });
}
