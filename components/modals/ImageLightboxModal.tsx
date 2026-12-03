'use client';

import { useEffect, useState, useRef } from 'react';
import { X, Download, ChevronLeft, ChevronRight } from 'lucide-react';
import { ZoomImage } from '../ArtifactZoom';

export interface LightboxImageItem {
  data: string;
  name: string;
}

/** The opened image; `gallery` holds every image of the same message (owner, 2 Oct 2026). */
export interface LightboxImage extends LightboxImageItem {
  gallery?: LightboxImageItem[];
  index?: number;
}

interface ImageLightboxModalProps {
  lightboxImage: LightboxImage | null;
  onClose: () => void;
}

export function ImageLightboxModal({ lightboxImage, onClose }: ImageLightboxModalProps) {
  const gallery = lightboxImage?.gallery && lightboxImage.gallery.length > 0
    ? lightboxImage.gallery
    : lightboxImage ? [lightboxImage] : [];
  const [index, setIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    setIndex(lightboxImage?.index ?? 0);
  }, [lightboxImage]);

  const count = gallery.length;
  const step = (delta: number) => setIndex(i => (i + delta + count) % count);

  useEffect(() => {
    if (!lightboxImage) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (!['Escape', 'ArrowRight', 'ArrowLeft', 'Tab'].includes(e.key)) return;
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); closeRef.current(); }
      if (count > 1 && e.key === 'ArrowRight') { e.preventDefault(); setIndex(i => (i + 1) % count); }
      if (count > 1 && e.key === 'ArrowLeft') { e.preventDefault(); setIndex(i => (i - 1 + count) % count); }
      if (e.key === 'Tab') {
        const buttons = dialogRef.current?.querySelectorAll<HTMLElement>('button, a[href]');
        if (!buttons?.length) return;
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); previous?.focus(); };
  }, [lightboxImage, count]);

  if (!lightboxImage) return null;
  const current = gallery[Math.min(index, count - 1)] ?? lightboxImage;
  const navButton = 'image-preview__nav absolute top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/50 hover:bg-black/70 text-white/70 hover:text-white transition-colors';

  return (
    <div
      className="image-preview__overlay fixed inset-0 z-[70] flex items-center justify-center bg-black/80 backdrop-blur-sm cursor-zoom-out"
      onClick={onClose}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Image preview" tabIndex={-1} className="image-preview__panel relative max-w-[90vw] max-h-[90dvh] flex flex-col items-center overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="image-preview__header flex shrink-0 items-center justify-between w-full px-2 pb-2">
          <span className="image-preview__title text-xs text-white/50 truncate max-w-[60%]">
            {count > 1 && <span className="text-white/70 mr-2">{index + 1} / {count}</span>}
            {current.name}
          </span>
          <div className="flex items-center gap-2">
            <a
              href={current.data}
              download={current.name}
              className="image-preview__action p-1.5 rounded-lg hover:bg-white/10 text-white/50 hover:text-white transition-colors"
              title="Download" aria-label="Download image"
              onClick={e => e.stopPropagation()}
            >
              <Download className="w-4 h-4" />
            </a>
            <button
              onClick={onClose}
              className="image-preview__action p-1.5 rounded-lg hover:bg-white/10 text-white/50 hover:text-white transition-colors"
              title="Close" aria-label="Close image preview"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="image-preview__canvas relative flex min-h-0 flex-col w-[90vw] h-[80dvh]">
          <ZoomImage src={current.data} alt={current.name} className="image-preview__image rounded-lg shadow-2xl" />
          {count > 1 && (
            <>
              <button className={`${navButton} left-2`} onClick={() => step(-1)} title="Previous image (←)" aria-label="Previous image">
                <ChevronLeft className="w-6 h-6" />
              </button>
              <button className={`${navButton} right-2`} onClick={() => step(1)} title="Next image (→)" aria-label="Next image">
                <ChevronRight className="w-6 h-6" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
