import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { ClassName, QuestionId, SubmissionAttachmentScope } from '../types.ts';

export interface DraftImageItem {
  id: string;
  blob: Blob;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  pageOrder: number;
}

export interface DraftDocumentItem {
  id: string;
  blob: Blob;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'word' | 'pdf';
}

export interface StudentDraft {
  key: 'current';
  className: ClassName;
  studentId: number;
  studentName: string;
  examId: string;
  examTitle: string;
  clientSubmissionKey: string;
  remainingSeconds: number;
  typedAnswers: Record<QuestionId, string>;
  imagesByQuestion: Record<QuestionId, DraftImageItem[]>;
  documentsByQuestion?: Record<QuestionId, DraftDocumentItem[]>;
  fullPaperImages?: DraftImageItem[];
  documentFiles?: DraftDocumentItem[];
  updatedAt: string;
}

export interface StudentReceiptRecord {
  submissionId: string;
  accessToken: string;
  className: ClassName;
  studentName: string;
  examId: string;
  examTitle: string;
  submittedAt: string;
}

export interface OutboxUploadFileItem {
  id: string;
  blob: Blob;
  name: string;
  mimeType: string;
  pageOrder: number;
  questionId: SubmissionAttachmentScope;
}

export interface OutboxUploadRecord {
  submissionId: string;
  clientSubmissionKey: string;
  className: ClassName;
  orderIndex: number;
  studentId: number;
  studentName: string;
  examId: string;
  examTitle: string;
  submittedAt: string;
  files: OutboxUploadFileItem[];
  retryCount: number;
  lastError?: string | null;
  updatedAt: string;
}

export interface TempGradingPdfRecord {
  submissionId: string;
  fileName: string;
  blob: Blob;
  pageCount: number;
  photoCount: number;
  rotatedCount: number;
  mergedPdfCount: number;
  packageVersion?: number;
  lastAccessedAt: string;
}

export interface ExamVisualPdfRecord {
  examId: string;
  fileName: string;
  blob: Blob;
  pageCount: number;
  sourceFilename: string;
  updatedAt: string;
}

interface ToanThcsDB extends DBSchema {
  drafts: {
    key: string;
    value: StudentDraft;
  };
  receipts: {
    key: string;
    value: StudentReceiptRecord;
  };
  outbox_uploads: {
    key: string;
    value: OutboxUploadRecord;
  };
  temp_grading_pdfs: {
    key: string;
    value: TempGradingPdfRecord;
  };
  exam_visual_pdfs: {
    key: string;
    value: ExamVisualPdfRecord;
  };
}

const DB_NAME = 'toan_thcs_store';
const LEGACY_DB_NAME = 'nguvan7_student_store';
const MAX_TEMP_GRADING_PDFS = 5;
const MAX_EXAM_VISUAL_PDFS = 30;

let dbPromise: Promise<IDBPDatabase<ToanThcsDB>> | null = null;
let legacyMigrated = false;

async function migrateLegacyStoreIfNeeded(targetDb: IDBPDatabase<ToanThcsDB>): Promise<void> {
  if (legacyMigrated || typeof indexedDB === 'undefined') return;
  legacyMigrated = true;
  try {
    const existingDraft = await targetDb.get('drafts', 'current');
    const existingReceipts = await targetDb.getAll('receipts');
    if (existingDraft || existingReceipts.length > 0) return;

    const legacyDb = await openDB(LEGACY_DB_NAME, 1);
    try {
      if (legacyDb.objectStoreNames.contains('drafts')) {
        const oldDraft = (await legacyDb.get('drafts', 'current')) as StudentDraft | undefined;
        if (oldDraft) {
          await targetDb.put('drafts', oldDraft);
        }
      }
      if (legacyDb.objectStoreNames.contains('receipts')) {
        const oldReceipts = (await legacyDb.getAll('receipts')) as StudentReceiptRecord[];
        for (const rec of oldReceipts) {
          await targetDb.put('receipts', rec);
        }
      }
    } finally {
      legacyDb.close();
    }
  } catch {
    // Legacy DB does not exist or cannot be opened; ignore safely.
  }
}

function getDraftDb(): Promise<IDBPDatabase<ToanThcsDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ToanThcsDB>(DB_NAME, 2, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('drafts')) {
          db.createObjectStore('drafts', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('receipts')) {
          db.createObjectStore('receipts', { keyPath: 'submissionId' });
        }
        if (!db.objectStoreNames.contains('outbox_uploads')) {
          db.createObjectStore('outbox_uploads', { keyPath: 'submissionId' });
        }
        if (!db.objectStoreNames.contains('temp_grading_pdfs')) {
          db.createObjectStore('temp_grading_pdfs', { keyPath: 'submissionId' });
        }
        if (!db.objectStoreNames.contains('exam_visual_pdfs')) {
          db.createObjectStore('exam_visual_pdfs', { keyPath: 'examId' });
        }
      },
    }).then(async (db) => {
      await migrateLegacyStoreIfNeeded(db);
      return db;
    });
  }
  return dbPromise;
}

export async function saveStudentDraft(draft: StudentDraft): Promise<void> {
  const db = await getDraftDb();
  await db.put('drafts', { ...draft, key: 'current', updatedAt: new Date().toISOString() });
}

export async function loadStudentDraft(): Promise<StudentDraft | null> {
  const db = await getDraftDb();
  const found = await db.get('drafts', 'current');
  return found ?? null;
}

export async function clearStudentDraft(): Promise<void> {
  const db = await getDraftDb();
  await db.delete('drafts', 'current');
}

export async function saveSubmissionReceipt(receipt: StudentReceiptRecord): Promise<void> {
  const db = await getDraftDb();
  await db.put('receipts', receipt);
}

export async function listSubmissionReceipts(): Promise<StudentReceiptRecord[]> {
  const db = await getDraftDb();
  const all = await db.getAll('receipts');
  return all.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

export async function saveOutboxUpload(record: OutboxUploadRecord): Promise<void> {
  const db = await getDraftDb();
  await db.put('outbox_uploads', {
    ...record,
    updatedAt: new Date().toISOString(),
  });
}

export async function listOutboxUploads(): Promise<OutboxUploadRecord[]> {
  const db = await getDraftDb();
  const all = await db.getAll('outbox_uploads');
  return all.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

export async function deleteOutboxUpload(submissionId: string): Promise<void> {
  const db = await getDraftDb();
  await db.delete('outbox_uploads', submissionId);
}

export async function saveTempGradingPdf(
  record: Omit<TempGradingPdfRecord, 'lastAccessedAt'>
): Promise<void> {
  const db = await getDraftDb();
  const nowIso = new Date().toISOString();
  await db.put('temp_grading_pdfs', {
    ...record,
    lastAccessedAt: nowIso,
  });
  // Enforce LRU cap of max 5 temp grading PDFs in browser memory/IndexedDB
  const all = await db.getAll('temp_grading_pdfs');
  if (all.length > MAX_TEMP_GRADING_PDFS) {
    const sortedOldestFirst = [...all].sort((a, b) =>
      a.lastAccessedAt.localeCompare(b.lastAccessedAt)
    );
    const excess = sortedOldestFirst.slice(0, all.length - MAX_TEMP_GRADING_PDFS);
    for (const item of excess) {
      await db.delete('temp_grading_pdfs', item.submissionId);
    }
  }
}

export async function getTempGradingPdf(submissionId: string): Promise<TempGradingPdfRecord | null> {
  const db = await getDraftDb();
  const found = await db.get('temp_grading_pdfs', submissionId);
  if (!found) return null;
  const refreshed: TempGradingPdfRecord = {
    ...found,
    lastAccessedAt: new Date().toISOString(),
  };
  await db.put('temp_grading_pdfs', refreshed);
  return refreshed;
}

export async function deleteTempGradingPdf(submissionId: string): Promise<void> {
  const db = await getDraftDb();
  await db.delete('temp_grading_pdfs', submissionId);
}

export async function clearAllTempGradingPdfs(): Promise<void> {
  const db = await getDraftDb();
  await db.clear('temp_grading_pdfs');
}

export async function saveExamVisualPdf(
  record: Omit<ExamVisualPdfRecord, 'updatedAt'>
): Promise<void> {
  const db = await getDraftDb();
  await db.put('exam_visual_pdfs', {
    ...record,
    updatedAt: new Date().toISOString(),
  });
  const all = await db.getAll('exam_visual_pdfs');
  if (all.length > MAX_EXAM_VISUAL_PDFS) {
    const sortedOldestFirst = [...all].sort((a, b) =>
      a.updatedAt.localeCompare(b.updatedAt)
    );
    const excess = sortedOldestFirst.slice(0, all.length - MAX_EXAM_VISUAL_PDFS);
    for (const item of excess) {
      await db.delete('exam_visual_pdfs', item.examId);
    }
  }
}

export async function getExamVisualPdf(examId: string): Promise<ExamVisualPdfRecord | null> {
  if (!examId) return null;
  const db = await getDraftDb();
  const found = await db.get('exam_visual_pdfs', examId);
  return found ?? null;
}

export async function listExamVisualPdfs(): Promise<ExamVisualPdfRecord[]> {
  const db = await getDraftDb();
  return await db.getAll('exam_visual_pdfs');
}

export async function deleteExamVisualPdf(examId: string): Promise<void> {
  if (!examId) return;
  const db = await getDraftDb();
  await db.delete('exam_visual_pdfs', examId);
}

export function createEmptyTypedAnswers(): Record<QuestionId, string> {
  return {
    reading_1: '',
    reading_2: '',
    reading_3: '',
    reading_4: '',
    writing_paragraph: '',
    writing_essay: '',
  };
}

export function createEmptyImagesMap(): Record<QuestionId, DraftImageItem[]> {
  return {
    reading_1: [],
    reading_2: [],
    reading_3: [],
    reading_4: [],
    writing_paragraph: [],
    writing_essay: [],
  };
}

export function createEmptyDocumentsMap(): Record<QuestionId, DraftDocumentItem[]> {
  return {
    reading_1: [],
    reading_2: [],
    reading_3: [],
    reading_4: [],
    writing_paragraph: [],
    writing_essay: [],
  };
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

export async function blobToBase64Strict(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(new Error('Không thể đọc dữ liệu nhị phân tệp.'));
    reader.readAsDataURL(blob);
  });
}

export async function compressImageForBatchUpload(
  blob: Blob,
  maxLongEdge = 1600,
  quality = 0.8
): Promise<{
  blob: Blob;
  base64Data: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  sizeBytes: number;
}> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không đọc được tệp ảnh để nén.'));
      el.src = url;
    });
    const origW = img.naturalWidth || img.width || 1200;
    const origH = img.naturalHeight || img.height || 1200;
    let targetW = origW;
    let targetH = origH;
    if (origW > maxLongEdge || origH > maxLongEdge) {
      const ratio = Math.min(maxLongEdge / origW, maxLongEdge / origH);
      targetW = Math.max(120, Math.round(origW * ratio));
      targetH = Math.max(120, Math.round(origH * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      const base64Data = await blobToBase64Strict(blob);
      return {
        blob,
        base64Data,
        mimeType: 'image/jpeg',
        width: origW,
        height: origH,
        sizeBytes: blob.size,
      };
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const compressedBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (out) => {
          if (out) resolve(out);
          else reject(new Error('Không thể nén ảnh JPEG.'));
        },
        'image/jpeg',
        quality
      );
    });
    const base64Data = await blobToBase64Strict(compressedBlob);
    return {
      blob: compressedBlob,
      base64Data,
      mimeType: 'image/jpeg',
      width: targetW,
      height: targetH,
      sizeBytes: compressedBlob.size,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function computeSha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer;
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Lightweight deterministic fallback hash if WebCrypto subtle is unavailable
  let h1 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
  }
  return `fallback-${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

export async function validateAndPrepareImage(file: File | Blob, fallbackName = 'anh-bai-lam.jpg'): Promise<{
  ok: boolean;
  error?: string;
  item?: Omit<DraftImageItem, 'pageOrder'>;
}> {
  const mime = (file.type || 'image/jpeg').toLowerCase();
  if (!ALLOWED_TYPES.has(mime)) {
    return {
      ok: false,
      error: 'Định dạng ảnh không hỗ trợ. Vui lòng chọn ảnh JPG, PNG hoặc WEBP.',
    };
  }
  if (file.size === 0) {
    return { ok: false, error: 'Tệp ảnh bị rỗng, vui lòng chụp lại.' };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: 'Dung lượng ảnh vượt quá 10MB. Vui lòng chọn ảnh nhỏ hơn.',
    };
  }

  // Resize long edge <= 1600px and JPEG quality 0.80 so photos stay crisp for Math OCR
  // while transferring reliably in 4-photo batches directly to Google Drive.
  const prepared = await new Promise<{
    blob: Blob;
    mimeType: string;
    width: number;
    height: number;
  } | null>((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const origW = img.naturalWidth;
      const origH = img.naturalHeight;
      if (origW < 120 || origH < 120) {
        URL.revokeObjectURL(url);
        resolve(null);
        return;
      }

      const maxDim = 1600;
      const needsResize = origW > maxDim || origH > maxDim;
      const needsCompress = file.size > 480 * 1024;
      if (!needsResize && !needsCompress && mime === 'image/jpeg') {
        URL.revokeObjectURL(url);
        resolve({ blob: file, mimeType: mime, width: origW, height: origH });
        return;
      }

      let targetW = origW;
      let targetH = origH;
      if (needsResize) {
        const ratio = Math.min(maxDim / origW, maxDim / origH);
        targetW = Math.max(120, Math.round(origW * ratio));
        targetH = Math.max(120, Math.round(origH * ratio));
      }

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        resolve({ blob: file, mimeType: mime, width: origW, height: origH });
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);
      URL.revokeObjectURL(url);

      canvas.toBlob(
        (compressedBlob) => {
          if (!compressedBlob) {
            resolve({ blob: file, mimeType: mime, width: origW, height: origH });
            return;
          }
          resolve({
            blob: compressedBlob,
            mimeType: 'image/jpeg',
            width: targetW,
            height: targetH,
          });
        },
        'image/jpeg',
        0.8
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });

  if (!prepared) {
    return {
      ok: false,
      error: 'Ảnh quá nhỏ hoặc không đọc được (tối thiểu 120×120px). Vui lòng chụp lại rõ nét.',
    };
  }

  const rawName = 'name' in file && file.name ? file.name : fallbackName;
  const name =
    prepared.mimeType === 'image/jpeg' && !/\.jpe?g$/i.test(rawName)
      ? rawName.replace(/\.[^.]+$/, '') + '.jpg'
      : rawName;
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  return {
    ok: true,
    item: {
      id,
      blob: prepared.blob,
      name,
      mimeType: prepared.mimeType,
      sizeBytes: prepared.blob.size,
      width: prepared.width,
      height: prepared.height,
    },
  };
}

const MAX_DOC_BYTES = 15 * 1024 * 1024; // 15MB

export function validateDocumentFile(file: File): {
  ok: boolean;
  error?: string;
  item?: DraftDocumentItem;
} {
  const lowerName = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  const isPdf = mime === 'application/pdf' || lowerName.endsWith('.pdf');
  const isWord =
    mime.includes('wordprocessingml') ||
    mime === 'application/msword' ||
    lowerName.endsWith('.docx') ||
    lowerName.endsWith('.doc');

  if (!isPdf && !isWord) {
    return {
      ok: false,
      error: 'Chỉ hỗ trợ đính kèm tệp Word (.docx, .doc) hoặc PDF (.pdf).',
    };
  }
  if (file.size === 0) {
    return { ok: false, error: 'Tệp đính kèm bị rỗng, vui lòng chọn lại.' };
  }
  if (file.size > MAX_DOC_BYTES) {
    return { ok: false, error: 'Dung lượng tệp vượt quá 15MB. Vui lòng chọn tệp nhỏ hơn.' };
  }

  const normalizedMime = isPdf
    ? 'application/pdf'
    : lowerName.endsWith('.doc')
      ? 'application/msword'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  return {
    ok: true,
    item: {
      id,
      blob: file,
      name: file.name || (isPdf ? 'bai-lam.pdf' : 'bai-lam.docx'),
      mimeType: normalizedMime,
      sizeBytes: file.size,
      kind: isPdf ? 'pdf' : 'word',
    },
  };
}

export function formatVnScore(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '';
  return val.toFixed(2).replace('.', ',');
}

export function formatVnDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}
