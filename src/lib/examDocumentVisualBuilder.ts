import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { extractTextWithOmmlFromDocxBytes, type DocxEmbeddedImage } from './ommlCore.ts';
import { renderDocxToStructuredPdf } from './docxVisualPdfRenderer.ts';

if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;
}

export interface ExamDocumentVisualBuildResult {
  fileKind: 'docx' | 'pdf';
  visualPdfBlob: Blob;
  visualPdfFileName: string;
  pageCount: number;
  attachmentPdfBlob?: Blob;
  attachmentPageCount?: number;
  needsDeepPdfRead: boolean;
  reasonSummary: string;
  extractedTextLength: number;
  ommlCount: number;
  mediaCount: number;
  oleObjectCount: number;
  shapeCount: number;
}

interface LoadedDocxBitmap {
  index: number;
  fileName: string;
  img: HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}

async function canvasToJpegBytes(canvas: HTMLCanvasElement, quality = 0.85): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (out) => {
        if (out) resolve(out);
        else reject(new Error('Không thể nén trang ảnh PDF.'));
      },
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  rawText: string,
  maxWidth: number
): string[] {
  const out: string[] = [];
  const paragraphs = rawText.replace(/\r\n/g, '\n').split('\n');

  for (const para of paragraphs) {
    const trimmed = para.replace(/\s+$/, '');
    if (!trimmed) {
      out.push('');
      continue;
    }

    const words = trimmed.split(/\s+/);
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
        continue;
      }

      if (current) {
        out.push(current);
        current = '';
      }

      if (ctx.measureText(word).width <= maxWidth) {
        current = word;
      } else {
        let chunk = '';
        for (const ch of word) {
          if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
            out.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        current = chunk;
      }
    }

    if (current) {
      out.push(current);
    }
  }

  return out;
}

async function loadDocxBitmaps(
  embeddedImages: DocxEmbeddedImage[]
): Promise<Map<number, LoadedDocxBitmap>> {
  const loadedMap = new Map<number, LoadedDocxBitmap>();
  for (const item of embeddedImages) {
    if (!item.bytes || item.bytes.length === 0) continue;
    const blobBytes = new Uint8Array(item.bytes);
    const blob = new Blob([blobBytes.buffer], { type: item.mimeType || 'image/png' });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('decode_failed'));
        el.src = objectUrl;
      });
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      if (width > 0 && height > 0) {
        loadedMap.set(item.index, {
          index: item.index,
          fileName: item.fileName,
          img,
          width,
          height,
          cleanup: () => URL.revokeObjectURL(objectUrl),
        });
      } else {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      URL.revokeObjectURL(objectUrl);
    }
  }
  return loadedMap;
}

function buildVisualPdfFileName(originalName: string): string {
  const cleanBase = (originalName || 'de_thi')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${cleanBase || 'de_thi'}_ban_anh_pdf.pdf`;
}

/**
 * Converts a Word (.docx) file into a visual paginated Image-PDF preserving all text,
 * LaTeX-normalized OMML expressions, textboxes, and inline embedded media/diagrams.
 */
export async function buildVisualPdfFromDocx(
  file: File | Blob,
  filename: string
): Promise<ExamDocumentVisualBuildResult> {
  if (typeof document === 'undefined') {
    throw new Error('Chỉ hỗ trợ tạo bản ảnh PDF trên trình duyệt.');
  }

  // Primary: Structured Word -> A4 PDF preserving tables (answer keys & rubrics), formatting, inline diagrams & readable math
  try {
    const structured = await renderDocxToStructuredPdf(file, filename);
    const needsDeepPdfRead =
      !structured.isDetailedText ||
      structured.extractedTextLength < 500 ||
      structured.imageCount > 0 ||
      structured.oleObjectCount > 0 ||
      structured.shapeCount > 0 ||
      structured.tableCount > 0;
    const reasons: string[] = [];
    if (structured.tableCount > 0) reasons.push(`${structured.tableCount} bảng đề/ĐA`);
    if (structured.imageCount > 0) reasons.push(`${structured.imageCount} hình minh họa`);
    if (structured.mathCount > 0) reasons.push(`${structured.mathCount} công thức toán`);
    if (structured.oleObjectCount > 0) reasons.push(`${structured.oleObjectCount} đối tượng MathType/OLE`);
    if (structured.shapeCount > 0) reasons.push(`${structured.shapeCount} hộp chữ/hình vẽ`);

    return {
      fileKind: 'docx',
      visualPdfBlob: structured.pdfBlob,
      visualPdfFileName: buildVisualPdfFileName(filename),
      pageCount: structured.pageCount,
      attachmentPdfBlob: structured.pdfBlob,
      attachmentPageCount: structured.pageCount,
      needsDeepPdfRead,
      reasonSummary: `Đã chuyển Word sang PDF cấu trúc ${structured.pageCount} trang (${reasons.join(', ') || 'giữ nguyên định dạng'}) phục vụ chấm AI chi tiết.`,
      extractedTextLength: structured.extractedTextLength,
      ommlCount: structured.mathCount,
      mediaCount: structured.imageCount,
      oleObjectCount: structured.oleObjectCount,
      shapeCount: structured.shapeCount,
    };
  } catch {
    // Fall back safely to plain OMML extraction + image rendering below
  }

  const buffer = await file.arrayBuffer();
  const ommlRes = await extractTextWithOmmlFromDocxBytes(new Uint8Array(buffer));
  const bitmaps = await loadDocxBitmaps(ommlRes.embeddedImages || []);

  const PAGE_W = 1240;
  const PAGE_H = 1754;
  const PAD_X = 56;
  const PAD_TOP = 54;
  const PAD_BOTTOM = 54;
  const CONTENT_W = PAGE_W - PAD_X * 2;
  const BODY_FONT = '21px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const HEADER_FONT = 'bold 20px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const CAPTION_FONT = 'bold 17px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const LINE_H = 31;

  const pageCanvases: HTMLCanvasElement[] = [];
  let curCanvas: HTMLCanvasElement | null = null;
  let curCtx: CanvasRenderingContext2D | null = null;
  let curY = PAD_TOP;

  const startNewPage = (isFirstPage = false) => {
    const canvas = document.createElement('canvas');
    canvas.width = PAGE_W;
    canvas.height = PAGE_H;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Trình duyệt không khởi tạo được khung dựng trang ảnh PDF.');
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);

    if (isFirstPage) {
      ctx.fillStyle = '#1E3A8A';
      ctx.fillRect(PAD_X, PAD_TOP, CONTENT_W, 48);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = HEADER_FONT;
      ctx.textBaseline = 'middle';
      ctx.fillText(
        `BẢN ẢNH PDF ĐỀ THI & ĐÁP ÁN · ${filename}`.slice(0, 95),
        PAD_X + 16,
        PAD_TOP + 24
      );
      curY = PAD_TOP + 66;
    } else {
      curY = PAD_TOP;
    }

    ctx.fillStyle = '#0F172A';
    ctx.font = BODY_FONT;
    ctx.textBaseline = 'top';
    pageCanvases.push(canvas);
    curCanvas = canvas;
    curCtx = ctx;
  };

  startNewPage(true);

  const drawnImageIndices = new Set<number>();

  const drawEmbeddedBitmap = (bitmap: LoadedDocxBitmap) => {
    const maxImgW = CONTENT_W;
    const maxImgH = 660;
    const scale = Math.min(1.5, maxImgW / bitmap.width, maxImgH / bitmap.height);
    const drawW = Math.max(80, Math.round(bitmap.width * scale));
    const drawH = Math.max(60, Math.round(bitmap.height * scale));
    const needed = drawH + 44;

    if (!curCtx || curY + needed > PAGE_H - PAD_BOTTOM) {
      startNewPage(false);
    }

    const ctx = curCtx!;
    ctx.fillStyle = '#334155';
    ctx.font = CAPTION_FONT;
    ctx.textBaseline = 'top';
    ctx.fillText(`Hình minh họa #${bitmap.index} (${bitmap.fileName})`, PAD_X, curY);
    curY += 24;

    ctx.drawImage(bitmap.img, PAD_X, curY, drawW, drawH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(PAD_X, curY, drawW, drawH);
    curY += drawH + 20;

    ctx.fillStyle = '#0F172A';
    ctx.font = BODY_FONT;
    drawnImageIndices.add(bitmap.index);
  };

  try {
    const rawLines = (ommlRes.text || '').split('\n');
    const measureCtx = curCtx!;
    measureCtx.font = BODY_FONT;

    let renderedAny = false;
    for (const rawLine of rawLines) {
      const markerMatch = rawLine.trim().match(/^\[HÌNH ẢNH MINH HỌA #(\d+)\]$/);
      if (markerMatch) {
        const imgIdx = Number(markerMatch[1]);
        const bmp = bitmaps.get(imgIdx);
        if (bmp) {
          drawEmbeddedBitmap(bmp);
          renderedAny = true;
          continue;
        }
      }

      const wrapped = wrapTextLines(measureCtx, rawLine, CONTENT_W);
      if (wrapped.length === 0) {
        curY += Math.round(LINE_H * 0.55);
        continue;
      }

      for (const wLine of wrapped) {
        if (!curCtx || curY + LINE_H > PAGE_H - PAD_BOTTOM) {
          startNewPage(false);
        }
        if (wLine) {
          curCtx!.fillStyle = '#0F172A';
          curCtx!.font = BODY_FONT;
          curCtx!.textBaseline = 'top';
          curCtx!.fillText(wLine, PAD_X, curY);
          renderedAny = true;
        }
        curY += LINE_H;
      }
    }

    // Append any embedded media not inline-referenced in XML paragraphs
    for (const bmp of bitmaps.values()) {
      if (!drawnImageIndices.has(bmp.index)) {
        drawEmbeddedBitmap(bmp);
        renderedAny = true;
      }
    }

    if (!renderedAny) {
      const lastCtx = pageCanvases[pageCanvases.length - 1]?.getContext('2d');
      if (lastCtx) {
        lastCtx.fillStyle = '#475569';
        lastCtx.font = BODY_FONT;
        lastCtx.fillText(`Tệp Word: ${filename} (${file.size} bytes)`, PAD_X, curY);
      }
    }

    // Build output PDF from JPEG pages
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(`Ban anh PDF - ${filename}`);
    const jpgQuality = pageCanvases.length > 14 ? 0.76 : 0.85;

    for (let i = 0; i < pageCanvases.length; i++) {
      const src = pageCanvases[i];
      let targetCanvas = src;
      // Trim trailing blank space on the last page when short
      if (i === pageCanvases.length - 1 && curY > 180 && curY < PAGE_H - 80) {
        const trimmedH = Math.min(PAGE_H, Math.ceil(curY + 40));
        const trimCanvas = document.createElement('canvas');
        trimCanvas.width = PAGE_W;
        trimCanvas.height = trimmedH;
        const trimCtx = trimCanvas.getContext('2d');
        if (trimCtx) {
          trimCtx.drawImage(src, 0, 0, PAGE_W, trimmedH, 0, 0, PAGE_W, trimmedH);
          targetCanvas = trimCanvas;
        }
      }

      const jpgBytes = await canvasToJpegBytes(targetCanvas, jpgQuality);
      const embedded = await pdfDoc.embedJpg(jpgBytes);
      const pdfW = 595.28;
      const pdfH = (targetCanvas.height / targetCanvas.width) * pdfW;
      const page = pdfDoc.addPage([pdfW, pdfH]);
      page.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
    }

    const pdfBytes = await pdfDoc.save();
    const visualPdfBlob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
    const extractedTextLength = ommlRes.text.trim().length;
    const needsDeepPdfRead =
      !ommlRes.isDetailedText ||
      extractedTextLength < 500 ||
      ommlRes.mediaCount > 0 ||
      ommlRes.oleObjectCount > 0 ||
      ommlRes.shapeCount > 0;

    const reasons: string[] = [];
    if (ommlRes.mediaCount > 0) reasons.push(`${ommlRes.mediaCount} ảnh nhúng`);
    if (ommlRes.oleObjectCount > 0) reasons.push(`${ommlRes.oleObjectCount} đối tượng MathType/OLE`);
    if (ommlRes.shapeCount > 0) reasons.push(`${ommlRes.shapeCount} hình vẽ/hộp chữ`);
    if (extractedTextLength < 500) reasons.push('văn bản trích xuất ngắn');

    const reasonSummary = needsDeepPdfRead
      ? `Tự động chuyển sang bản ảnh PDF để Gemini đọc sâu KIE (${reasons.join(', ') || 'bảo toàn công thức & hình vẽ'}).`
      : `Văn bản Word chi tiết (${ommlRes.ommlCount} công thức OMML) + đã xuất bản ảnh PDF song song.`;

    return {
      fileKind: 'docx',
      visualPdfBlob,
      visualPdfFileName: buildVisualPdfFileName(filename),
      pageCount: pdfDoc.getPageCount(),
      needsDeepPdfRead,
      reasonSummary,
      extractedTextLength,
      ommlCount: ommlRes.ommlCount,
      mediaCount: ommlRes.mediaCount,
      oleObjectCount: ommlRes.oleObjectCount,
      shapeCount: ommlRes.shapeCount,
    };
  } finally {
    for (const bmp of bitmaps.values()) {
      bmp.cleanup();
    }
  }
}

/**
 * Rasterizes up to 24 pages of an uploaded PDF in the browser into a crisp Image-PDF
 * and measures selectable text density so scanned/complex PDFs escalate cleanly.
 */
export async function buildVisualPdfFromPdf(
  file: File | Blob,
  filename: string
): Promise<ExamDocumentVisualBuildResult> {
  if (typeof document === 'undefined') {
    throw new Error('Chỉ hỗ trợ tạo bản ảnh PDF trên trình duyệt.');
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data: rawBytes });
  const srcPdf = await loadingTask.promise;

  try {
    const totalPages = srcPdf.numPages;
    const renderCount = Math.min(totalPages, 24);
    const outPdf = await PDFDocument.create();
    outPdf.setTitle(`Ban anh PDF - ${filename}`);

    let extractedTextLength = 0;
    const jpgQuality = renderCount > 12 ? 0.76 : 0.85;

    for (let pageNum = 1; pageNum <= renderCount; pageNum++) {
      const page = await srcPdf.getPage(pageNum);
      try {
        const textContent = await page.getTextContent().catch(() => null);
        if (textContent && Array.isArray(textContent.items)) {
          for (const item of textContent.items) {
            if ('str' in item && typeof item.str === 'string') {
              extractedTextLength += item.str.trim().length;
            }
          }
        }

        const baseVp = page.getViewport({ scale: 1 });
        const scale = Math.min(2.2, Math.max(1.0, 1240 / Math.max(1, baseVp.width)));
        const vp = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvas,
          canvasContext: ctx,
          viewport: vp,
        }).promise;

        const jpgBytes = await canvasToJpegBytes(canvas, jpgQuality);
        const embedded = await outPdf.embedJpg(jpgBytes);
        const pdfW = 595.28;
        const pdfH = (canvas.height / canvas.width) * pdfW;
        const outPage = outPdf.addPage([pdfW, pdfH]);
        outPage.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
      } finally {
        page.cleanup();
      }
    }

    const pdfBytes = await outPdf.save();
    const visualPdfBlob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
    const avgCharsPerPage = renderCount > 0 ? extractedTextLength / renderCount : 0;
    const needsDeepPdfRead =
      avgCharsPerPage < 120 || extractedTextLength < 400 || totalPages >= 2;

    const reasonSummary =
      avgCharsPerPage < 120
        ? `PDF chứa ít văn bản chọn được (${Math.round(avgCharsPerPage)} ký tự/trang) — đã dựng ảnh PDF ${outPdf.getPageCount()} trang để Gemini đọc KIE.`
        : `Đã dựng bản ảnh PDF ${outPdf.getPageCount()} trang (kèm bản văn bản chuẩn hóa LaTeX).`;

    const preserveOriginal = file.size > 0 && file.size <= 18 * 1024 * 1024;
    return {
      fileKind: 'pdf',
      visualPdfBlob,
      visualPdfFileName: buildVisualPdfFileName(filename),
      pageCount: outPdf.getPageCount(),
      attachmentPdfBlob: preserveOriginal ? file : visualPdfBlob,
      attachmentPageCount: preserveOriginal ? totalPages : outPdf.getPageCount(),
      needsDeepPdfRead,
      reasonSummary,
      extractedTextLength,
      ommlCount: 0,
      mediaCount: 0,
      oleObjectCount: 0,
      shapeCount: 0,
    };
  } finally {
    await loadingTask.destroy();
  }
}

export async function prepareExamVisualDocument(
  file: File
): Promise<ExamDocumentVisualBuildResult> {
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
    return buildVisualPdfFromPdf(file, file.name || 'de-thi.pdf');
  }
  return buildVisualPdfFromDocx(file, file.name || 'de-thi.docx');
}
