import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import katex from 'katex';
import { Minus, Plus, RotateCcw, X, ZoomIn } from 'lucide-react';
import {
  normalizePlainMathToLatex,
  stripFigureDescriptionNotes,
  tokenizeMathText,
} from '../../lib/mathRenderer.ts';

interface MathTextProps {
  text: string;
  className?: string;
  autoNormalize?: boolean;
  hideFigureNotes?: boolean;
}

function renderKatexHtml(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    return latex;
  }
}

function buildImageCandidates(url: string): string[] {
  const candidates: string[] = [url];
  const fileIdMatch =
    url.match(/[?&]fileId=([a-zA-Z0-9_-]{10,120})/) ||
    url.match(/\/d\/([a-zA-Z0-9_-]{10,120})/) ||
    url.match(/[?&]id=([a-zA-Z0-9_-]{10,120})/);
  if (fileIdMatch) {
    const fileId = fileIdMatch[1];
    const directLh3 = `https://lh3.googleusercontent.com/d/${fileId}=w2000`;
    const directUc = `https://drive.google.com/uc?export=view&id=${fileId}`;
    if (!candidates.includes(directLh3)) candidates.push(directLh3);
    if (!candidates.includes(directUc)) candidates.push(directUc);
  }
  return candidates;
}

function ExamInlineImage({
  url,
  alt,
  onOpenZoom,
}: {
  url: string;
  alt: string;
  onOpenZoom: (resolvedUrl: string, alt: string) => void;
}) {
  const candidates = useMemo(() => buildImageCandidates(url), [url]);
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [allFailed, setAllFailed] = useState(false);

  useEffect(() => {
    setCandidateIdx(0);
    setAllFailed(false);
  }, [url]);

  const activeUrl = candidates[candidateIdx] || url;

  if (allFailed) {
    return (
      <span className="block my-2 text-center">
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setCandidateIdx(0);
            setAllFailed(false);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-dashed border-amber-300 bg-amber-50/80 text-xs font-medium text-amber-900 cursor-pointer"
        >
          <span>Chưa tải được {alt} · Chạm để thử lại</span>
        </button>
      </span>
    );
  }

  return (
    <span className="block my-2.5 text-center">
      <span
        role="button"
        tabIndex={0}
        aria-label={`Phóng to ${alt}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenZoom(activeUrl, alt);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            onOpenZoom(activeUrl, alt);
          }
        }}
        className="inline-flex flex-col items-center gap-1.5 max-w-full rounded-xl border border-slate-200 bg-white p-1.5 sm:p-2 shadow-2xs active:scale-[0.99] transition-transform cursor-zoom-in"
      >
        <img
          src={activeUrl}
          alt={alt}
          loading="eager"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => {
            if (candidateIdx + 1 < candidates.length) {
              setCandidateIdx((i) => i + 1);
            } else {
              setAllFailed(true);
            }
          }}
          className="block max-w-full max-h-[380px] sm:max-h-[420px] w-auto h-auto rounded-lg bg-white object-contain"
        />
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-800/85 leading-none pb-0.5">
          <ZoomIn className="w-3 h-3 shrink-0" />
          <span>Chạm để phóng to</span>
        </span>
      </span>
    </span>
  );
}

/**
 * Renders Vietnamese prose mixed with inline ($...$) and display ($$...$$) LaTeX
 * math formulas using KaTeX (XSS-safe with trust: false), plus mobile-friendly
 * embedded exam images at their exact original positions with tap-to-zoom modal.
 */
export function MathText({
  text,
  className = '',
  autoNormalize = true,
  hideFigureNotes = true,
}: MathTextProps) {
  const [zoomedImage, setZoomedImage] = useState<{ url: string; alt: string } | null>(null);
  const [zoomScale, setZoomScale] = useState<number>(1);

  const segments = useMemo(() => {
    const cleaned = hideFigureNotes ? stripFigureDescriptionNotes(text || '') : text || '';
    const normalized = autoNormalize ? normalizePlainMathToLatex(cleaned) : cleaned;
    return tokenizeMathText(normalized);
  }, [text, autoNormalize, hideFigureNotes]);

  useEffect(() => {
    if (!zoomedImage) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomedImage(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [zoomedImage]);

  if (!text) return null;

  const openZoom = (url: string, alt: string) => {
    setZoomScale(1);
    setZoomedImage({ url, alt });
  };

  return (
    <span className={`math-text-root ${className}`}>
      {segments.map((seg, idx) => {
        if (seg.type === 'text') {
          return (
            <span key={idx} className="whitespace-pre-wrap">
              {seg.content}
            </span>
          );
        }

        if (seg.type === 'image') {
          return (
            <ExamInlineImage
              key={`${idx}-${seg.url}`}
              url={seg.url}
              alt={seg.alt}
              onOpenZoom={openZoom}
            />
          );
        }

        if (seg.type === 'imagePlaceholder') {
          return (
            <span
              key={idx}
              className="block my-2 px-3 py-2 rounded-lg border border-dashed border-amber-300 bg-amber-50/70 text-xs text-amber-800 text-center"
            >
              Hình minh họa #{seg.index} (vui lòng nạp lại tệp Word gốc để hiện ảnh thật)
            </span>
          );
        }

        const html = renderKatexHtml(seg.content, seg.type === 'display');
        if (seg.type === 'display') {
          return (
            <span
              key={idx}
              className="block my-2 overflow-x-auto overflow-y-hidden text-center"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }

        return (
          <span
            key={idx}
            className="inline mx-0.5"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}

      {zoomedImage &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={zoomedImage.alt}
            onClick={(e) => {
              e.stopPropagation();
              setZoomedImage(null);
            }}
            className="fixed inset-0 z-[9999] bg-slate-950/90 flex flex-col"
          >
            {/* Top Mobile-Friendly Control Bar */}
            <div
              onClick={(e) => e.stopPropagation()}
              className="px-3 sm:px-4 py-2.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2 shrink-0"
            >
              <span className="text-sm font-semibold text-slate-900 truncate min-w-0">
                {zoomedImage.alt}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  aria-label="Thu nhỏ"
                  disabled={zoomScale <= 1}
                  onClick={(e) => {
                    e.stopPropagation();
                    setZoomScale((s) => Math.max(1, Number((s - 0.5).toFixed(1))));
                  }}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <span className="text-xs font-bold tabular-nums text-slate-700 w-11 text-center">
                  {Math.round(zoomScale * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Phóng to"
                  disabled={zoomScale >= 3}
                  onClick={(e) => {
                    e.stopPropagation();
                    setZoomScale((s) => Math.min(3, Number((s + 0.5).toFixed(1))));
                  }}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                </button>
                {zoomScale > 1 && (
                  <button
                    type="button"
                    aria-label="Đặt lại kích thước"
                    onClick={(e) => {
                      e.stopPropagation();
                      setZoomScale(1);
                    }}
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Đóng xem ảnh"
                  onClick={(e) => {
                    e.stopPropagation();
                    setZoomedImage(null);
                  }}
                  className="min-h-[40px] min-w-[40px] ml-1 flex items-center justify-center rounded-lg bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Scrollable & Zoomable Image Canvas */}
            <div
              onClick={(e) => {
                e.stopPropagation();
                setZoomedImage(null);
              }}
              className={`flex-1 overflow-auto p-3 sm:p-5 flex [-webkit-overflow-scrolling:touch] ${
                zoomScale > 1 ? 'items-start justify-start' : 'items-center justify-center'
              }`}
            >
              <img
                src={zoomedImage.url}
                alt={zoomedImage.alt}
                referrerPolicy="no-referrer"
                onClick={(e) => {
                  e.stopPropagation();
                  setZoomScale((s) => (s < 2 ? Number((s + 0.5).toFixed(1)) : 1));
                }}
                style={{
                  width: zoomScale > 1 ? `${Math.round(zoomScale * 100)}%` : undefined,
                  maxWidth: zoomScale > 1 ? 'none' : '100%',
                  maxHeight: zoomScale > 1 ? 'none' : 'calc(100vh - 96px)',
                }}
                className="block rounded-lg bg-white p-2 object-contain shadow-lg shrink-0 cursor-zoom-in"
              />
            </div>

            <div
              onClick={(e) => e.stopPropagation()}
              className="px-3 py-2 bg-slate-900/90 text-center text-[11px] text-slate-200 shrink-0"
            >
              {zoomScale > 1
                ? 'Kéo tay để xem các góc của hình · Chạm ảnh để thu gọn'
                : 'Chạm trực tiếp vào ảnh hoặc bấm dấu + để phóng to rõ hơn'}
            </div>
          </div>,
          document.body
        )}
    </span>
  );
}
