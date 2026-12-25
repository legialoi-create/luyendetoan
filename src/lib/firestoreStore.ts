import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import type {
  AiFeedbackPayload,
  AnalyticsSummary,
  AuditLogEntry,
  ClassExamStats,
  ClassInfo,
  DriveFileMeta,
  ExamQuestion,
  GradebookRow,
  GradeHistoryEntry,
  GradingResult,
  IntegrityIssue,
  IntegrityReport,
  OcrResult,
  PublicCatalogExamSummary,
  PublicCatalogV1,
  PublicExam,
  QuestionId,
  SettingsMetaDoc,
  StudentRecord,
  StudentsByClassDoc,
  SubmissionAttachmentScope,
  SubmissionDetail,
  SubmissionImageMeta,
  SubmissionMcqDetail,
  SubmissionStatus,
  SummaryGradebookRow,
  TeacherExam,
} from '../types.ts';
import {
  isSubmissionConfirmedStatus,
  isSubmissionPendingReviewStatus,
  QUESTION_DEFINITIONS,
} from '../types.ts';
import { auth, db, handleFirestoreError, OperationType } from './firebase.ts';
import type { ExamDocumentVisualBuildResult } from './examDocumentVisualBuilder.ts';
import {
  blobToBase64Strict,
  compressImageForBatchUpload,
  computeSha256Hex,
  deleteExamVisualPdf,
  deleteOutboxUpload,
  listExamVisualPdfs,
  listOutboxUploads,
  saveExamVisualPdf,
  saveOutboxUpload,
} from './draftDb.ts';
import { extractIntegrityAlert } from './integrityUtils.ts';
import { inferGradeLevelFromClassName, normalizeClassCode } from './classUtils.ts';
import { evaluateMcqSubmission, parseMcqTypedAnswers } from './mcqSubmissionParser.ts';
import {
  DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL,
  type BatchUploadInputFile,
  type DriveStorageConfig,
  type ExamVisualMeta,
  checkAppsScriptHealth,
  deleteDriveFilesViaWebhook,
  deleteDriveSubmissionFromServer,
  deleteExamVisualMetaOnServer,
  extractGoogleDriveFileId,
  fetchDriveSubmissionById,
  fetchExamVisualMetaFromServer,
  fetchPublicCatalogSnapshotFromServer,
  getCachedExamVisualMeta,
  getCachedExamVisualMetas,
  getCatalogSnapshotDirect,
  isLegacyGoogleDriveWebhookUrl,
  isValidGoogleDriveWebhookUrl,
  listDriveSubmissionsFromServer,
  listExamVisualMetasFromServer,
  listPendingFirestoreSyncDirect,
  loadLocalDriveConfig,
  markSyncedFirestoreDirect,
  mirrorSubmissionToDriveServer,
  normalizeGoogleDriveWebhookUrl,
  pushPublicCatalogSnapshotToServer,
  saveCatalogSnapshotDirect,
  saveExamVisualMetaOnServer,
  saveLocalDriveConfig,
  saveSubmissionMetaDirect,
  toProxiedDriveFileUrl,
  toProxiedDriveImageUrl,
  uploadExamVisualPdfDirect,
  uploadImageToGoogleDrive,
  uploadStudentBatchesDirect,
} from './googleDriveStorage.ts';
import { enqueueDriveBackup } from './driveBackupQueue.ts';

export { inferGradeLevelFromClassName, normalizeClassCode };

const SCHOOL_NAME = 'Trường THCS Nam Cửa Việt';
const SCHOOL_YEAR = '2026–2027';

// ============================================================================
// Helpers & Blueprint Constraint Sanitizers
// ============================================================================

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (!input || maxBytes <= 0) return '';
  if (!utf8Encoder) return input.slice(0, Math.floor(maxBytes / 3) || maxBytes);
  if (utf8Encoder.encode(input).length <= maxBytes) return input;
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Encoder.encode(input.slice(0, mid)).length <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return input.slice(0, lo);
}

function clampStr(val: unknown, maxBytes: number): string {
  return truncateUtf8Bytes(String(val ?? ''), maxBytes);
}

function clampOptStr(val: unknown, maxBytes: number): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s ? truncateUtf8Bytes(s, maxBytes) : null;
}

function normalizeGradeLevel(raw: unknown, fallback = 7): number {
  const n = Number(raw);
  return [6, 7, 8, 9].includes(n) ? n : fallback;
}

function generateRandomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function timestampToIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && val !== null && 'toDate' in val && typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  return new Date().toISOString();
}

function getCurrentTeacherLabel(): string {
  return (
    auth.currentUser?.displayName ||
    auth.currentUser?.email ||
    'Giáo viên'
  ).slice(0, 120);
}

async function getCurrentTeacherIdToken(): Promise<string | null> {
  try {
    if (!auth.currentUser) return null;
    return await auth.currentUser.getIdToken();
  } catch {
    return null;
  }
}

export function isQuotaOrNetworkFirestoreError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('quota') ||
    msg.includes('exceeded') ||
    msg.includes('unavailable') ||
    msg.includes('deadline-exceeded') ||
    msg.includes('offline') ||
    msg.includes('429')
  );
}

function hydrateSubmissionAttachments(
  images: SubmissionImageMeta[],
  webhookUrl?: string | null
): SubmissionImageMeta[] {
  return (Array.isArray(images) ? images : []).map((img) => {
    if (!img.url || !extractGoogleDriveFileId(img.url)) return img;
    const isPdfOrFile =
      img.mimeType === 'application/pdf' || !String(img.mimeType || '').startsWith('image/');
    return {
      ...img,
      url: isPdfOrFile
        ? toProxiedDriveFileUrl(img.url, webhookUrl)
        : toProxiedDriveImageUrl(img.url, webhookUrl),
    };
  });
}

function sanitizeTypedAnswers(raw: unknown): Record<QuestionId, string> {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    reading_1: clampStr(src.reading_1 ?? '', 8000),
    reading_2: clampStr(src.reading_2 ?? '', 8000),
    reading_3: clampStr(src.reading_3 ?? '', 8000),
    reading_4: clampStr(src.reading_4 ?? '', 8000),
    writing_paragraph: clampStr(src.writing_paragraph ?? '', 15000),
    writing_essay: clampStr(src.writing_essay ?? '', 30000),
  };
}

function sanitizeQuestions(raw: unknown): ExamQuestion[] {
  const arr = Array.isArray(raw) ? (raw as ExamQuestion[]) : [];
  if (arr.length > 0) {
    return arr.slice(0, 10).map((q, idx) => {
      const id = q.id || QUESTION_DEFINITIONS[idx]?.id || 'reading_1';
      const canonicalDef = QUESTION_DEFINITIONS.find((d) => d.id === id) || QUESTION_DEFINITIONS[idx];
      const explicitMax = Number(q.maxScore);
      const safeMaxScore =
        Number.isFinite(explicitMax) && explicitMax > 0 && explicitMax <= 10
          ? Math.round(explicitMax * 100) / 100
          : canonicalDef?.defaultMaxScore ?? 1;
      return {
        id,
        section: q.section === 'writing' ? 'writing' : 'reading',
        label: clampStr(q.label || canonicalDef?.label || `Câu ${idx + 1}`, 200),
        promptText: clampStr(q.promptText || '', 8000),
        maxScore: safeMaxScore,
      };
    });
  }
  return QUESTION_DEFINITIONS.map((def) => ({
    id: def.id,
    section: def.section,
    label: def.label,
    promptText: '',
    maxScore: def.defaultMaxScore,
  }));
}

function sanitizeScoreSummary(raw: unknown): {
  reading: number | null;
  paragraph: number | null;
  essay: number | null;
  total: number | null;
} {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const toOptNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n * 100) / 100)) : null;
  };
  return {
    reading: toOptNum(s.reading),
    paragraph: toOptNum(s.paragraph),
    essay: toOptNum(s.essay),
    total: toOptNum(s.total),
  };
}

export interface DocSplitterAiStatus {
  quotaExhausted: boolean;
  isAuthOrKeyError: boolean;
  httpStatus?: number;
  retryAtIso: string | null;
  retryAtDisplay: string | null;
  retryAfterText: string | null;
  reason: string;
}

export class ServerJsonError extends Error {
  readonly status: number;
  readonly aiStatus?: DocSplitterAiStatus | null;
  constructor(message: string, status: number, aiStatus?: DocSplitterAiStatus | null) {
    super(message);
    this.name = 'ServerJsonError';
    this.status = status;
    this.aiStatus = aiStatus;
  }
}

export class NonJsonApiError extends Error {
  readonly status: number;
  readonly contentType: string;
  constructor(url: string, status: number, contentType: string) {
    super(
      `Máy chủ API (${url}) không trả về dữ liệu JSON (HTTP ${status}, định dạng ${contentType || 'không xác định'}).`
    );
    this.name = 'NonJsonApiError';
    this.status = status;
    this.contentType = contentType;
  }
}

async function rawServerJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs, ...fetchOptions } = options;
  const headers = new Headers(fetchOptions.headers || {});
  if (fetchOptions.body && !(fetchOptions.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const controller = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response: Response;
  try {
    response = await fetch(url, {
      ...fetchOptions,
      headers,
      signal: controller ? controller.signal : fetchOptions.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    if (!response.ok) {
      const msg =
        response.status === 413
          ? 'Dung lượng tệp gửi lên máy chủ vượt giới hạn (mã 413). Hệ thống sẽ tự xử lý cục bộ đối với Word (.docx), hoặc cô/thầy nén tệp PDF nhỏ hơn 4 MB.'
          : `Yêu cầu thất bại (mã ${response.status}).`;
      throw new ServerJsonError(msg, response.status, null);
    }
    throw new NonJsonApiError(url, response.status, contentType);
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    throw new NonJsonApiError(url, response.status, contentType);
  }
  if (!response.ok) {
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    const errMsg =
      (obj && typeof obj.error === 'string' && obj.error) ||
      `Yêu cầu thất bại (mã ${response.status}).`;
    const aiStatus =
      obj && typeof obj.aiStatus === 'object' && obj.aiStatus
        ? (obj.aiStatus as DocSplitterAiStatus)
        : null;
    throw new ServerJsonError(errMsg, response.status, aiStatus);
  }
  if (data === null || data === undefined) {
    throw new NonJsonApiError(url, response.status, contentType);
  }
  return data as T;
}

export async function getDocSplitterAiStatusFirestore(): Promise<DocSplitterAiStatus | null> {
  try {
    const res = await rawServerJson<{ cooldown: DocSplitterAiStatus | null }>(
      '/api/ai/parse-exams/status',
      { method: 'GET', timeoutMs: 8000 }
    );
    return res.cooldown || null;
  } catch {
    return null;
  }
}

async function writeAuditLog(
  actorType: 'teacher' | 'student' | 'system',
  actorName: string,
  action: string,
  targetType?: string | null,
  targetId?: string | null,
  details?: Record<string, unknown> | string | null
): Promise<void> {
  if (!auth.currentUser) return;
  const logId = `log_${Date.now()}_${generateRandomHex(4)}`;
  const detailsStr =
    details === null || details === undefined
      ? null
      : typeof details === 'string'
        ? details.slice(0, 2000)
        : JSON.stringify(details).slice(0, 2000);
  try {
    await setDoc(doc(db, 'auditLogs', logId), {
      numericId: Date.now(),
      actorType,
      actorName: clampStr(actorName || 'Giáo viên', 120),
      action: clampStr(action, 80),
      targetType: clampOptStr(targetType ?? null, 64),
      targetId: clampOptStr(targetId ?? null, 128),
      details: detailsStr,
      createdAt: serverTimestamp(),
    });
  } catch {
    // Non-fatal audit log failure
  }
}

interface FirestoreSettingsDoc {
  schoolName: string;
  schoolYear: string;
  isActive: boolean;
  isPublic: boolean;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  wordFilename?: string | null;
  declaredExamCountInTitle?: number | null;
  importWarnings?: string[];
  driveStorageEnabled?: boolean;
  driveWebhookUrl?: string | null;
  driveBackupWebhookUrl?: string | null;
  catalogVersion?: number;
  updatedAt?: unknown;
}

interface FirestoreClassDoc {
  name: string;
  gradeLevel: number;
  sortOrder: number;
  sourceFilename?: string | null;
  studentCount: number;
  isPublic: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

interface FirestoreStudentDoc {
  numericId: number;
  className: string;
  gradeLevel: number;
  orderIndex: number;
  fullName: string;
  isPublic: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

interface FirestoreExamDoc {
  id: string;
  gradeLevel: number;
  examNumber: number;
  title: string;
  fullText: string;
  readingPassage: string;
  questions: ExamQuestion[];
  isValid: boolean;
  hasRubric: boolean;
  encryptedRubric: string;
  sourceFilename: string;
  durationMinutes?: number;
  mcqCount?: number;
  essayCount?: number;
  isPublished: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

interface FirestoreRubricDoc {
  examId: string;
  gradeLevel: number;
  examNumber: number;
  rubricText: string;
  skillPrompt?: string;
  sourceFilename: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

interface FirestoreSubmissionDoc {
  id: string;
  clientSubmissionKey?: string;
  studentDocId: string;
  studentId: number;
  orderIndex?: number;
  gradeLevel: number;
  className: string;
  studentName: string;
  examId: string;
  examTitle: string;
  status: SubmissionStatus;
  progressStep: number;
  progressMessage: string;
  submittedAt: string;
  durationUsedSec: number;
  typedAnswers: Record<QuestionId, string>;
  mcqAnswers?: Record<string, 'A' | 'B' | 'C' | 'D'>;
  mcqScore?: number | null;
  mcqDetail?: SubmissionMcqDetail | null;
  aiEssayScore?: number | null;
  aiTotalScore?: number | null;
  finalEssayScore?: number | null;
  finalTotalScore?: number | null;
  storageProvider?: 'gdrive' | 'firestore' | 'outbox' | 'offline_zip';
  driveFolderId?: string | null;
  driveFiles?: DriveFileMeta[];
  images: SubmissionImageMeta[];
  ocrResult?: OcrResult | null;
  aiResult?: GradingResult | null;
  aiFeedback?: AiFeedbackPayload | null;
  teacherAdjustedResult?: GradingResult | null;
  aiScores: {
    reading: number | null;
    paragraph: number | null;
    essay: number | null;
    total: number | null;
  };
  officialScores: {
    reading: number | null;
    paragraph: number | null;
    essay: number | null;
    total: number | null;
  };
  confirmedBy?: string | null;
  confirmedAt?: string | null;
  teacherConfirmedBy?: string | null;
  teacherConfirmedAt?: string | null;
  needsTeacherReview?: boolean;
  reviewReason?: string | null;
  adjustmentReason?: string | null;
  errorMessage?: string | null;
  aiRetryPending?: boolean;
  aiRetryCount?: number;
  nextAiRetryAt?: string | null;
  lastAiRetryAt?: string | null;
  pendingImageCount?: number;
  packagedPdfUrl?: string | null;
  pendingFirestoreSync?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export const AI_RETRY_INTERVAL_MS = 60 * 60 * 1000; // 60 phút
export const MAX_AUTO_AI_RETRIES = 3;

interface PendingImageDoc {
  id: string;
  questionId: SubmissionAttachmentScope;
  pageOrder: number;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  originalName: string;
  base64Data: string;
  createdAt?: unknown;
}

const VALID_ATTACHMENT_SCOPES = new Set<SubmissionAttachmentScope>([
  'reading_1',
  'reading_2',
  'reading_3',
  'reading_4',
  'writing_paragraph',
  'writing_essay',
  'full_submission',
]);

async function compressImageBlobForPendingQueue(
  blob: Blob
): Promise<{ base64Data: string; mimeType: 'image/jpeg' } | null> {
  if (!blob.type || !blob.type.startsWith('image/')) return null;
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image_load_failed'));
      el.src = objectUrl;
    });

    // Fallback Firestore compression: cap at 1800px & ~260KB to conserve daily Firestore write quota
    const maxDim = 1800;
    let width = img.naturalWidth || img.width || 1000;
    let height = img.naturalHeight || img.height || 1000;
    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    for (const quality of [0.84, 0.75, 0.66, 0.56]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const commaIdx = dataUrl.indexOf(',');
      const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
      if (b64.length >= 10 && b64.length <= 260000) {
        return { base64Data: b64, mimeType: 'image/jpeg' };
      }
    }

    for (const scale of [0.78, 0.62]) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const fallbackUrl = canvas.toDataURL('image/jpeg', 0.65);
      const fallbackB64 = fallbackUrl.slice(fallbackUrl.indexOf(',') + 1);
      if (fallbackB64.length >= 10 && fallbackB64.length <= 260000) {
        return { base64Data: fallbackB64, mimeType: 'image/jpeg' };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function getSettingsDoc(): Promise<FirestoreSettingsDoc> {
  try {
    const snap = await getDoc(doc(db, 'settings', 'public'));
    if (snap.exists()) {
      return snap.data() as FirestoreSettingsDoc;
    }
    return {
      schoolName: SCHOOL_NAME,
      schoolYear: SCHOOL_YEAR,
      isActive: false,
      isPublic: true,
      confirmedAt: null,
      confirmedBy: null,
      wordFilename: null,
      declaredExamCountInTitle: null,
      importWarnings: [],
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'settings/public');
  }
}

async function upsertSettingsDoc(patch: Partial<FirestoreSettingsDoc>): Promise<void> {
  const existing = await getSettingsDoc();
  const warnings = Array.isArray(patch.importWarnings ?? existing.importWarnings)
    ? (patch.importWarnings ?? existing.importWarnings ?? []).slice(0, 20).map((w) => clampStr(w, 500))
    : [];

  const localDrive = loadLocalDriveConfig();
  const rawExistingPrimary = normalizeGoogleDriveWebhookUrl(existing.driveWebhookUrl);
  const safeExistingPrimary = isLegacyGoogleDriveWebhookUrl(rawExistingPrimary)
    ? DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL
    : rawExistingPrimary;
  const resolvedPrimaryWebhook = normalizeGoogleDriveWebhookUrl(
    patch.driveWebhookUrl !== undefined
      ? patch.driveWebhookUrl
      : safeExistingPrimary || localDrive.webhookUrl || DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL
  );
  const resolvedBackupWebhook = normalizeGoogleDriveWebhookUrl(
    patch.driveBackupWebhookUrl !== undefined
      ? patch.driveBackupWebhookUrl
      : existing.driveBackupWebhookUrl ?? localDrive.backupWebhookUrl ?? ''
  );

  const payload = {
    schoolName: clampStr(patch.schoolName ?? existing.schoolName ?? SCHOOL_NAME, 200),
    schoolYear: clampStr(patch.schoolYear ?? existing.schoolYear ?? SCHOOL_YEAR, 50),
    isActive: Boolean(patch.isActive ?? existing.isActive),
    isPublic: true,
    confirmedAt: clampOptStr(
      patch.confirmedAt !== undefined ? patch.confirmedAt : existing.confirmedAt ?? null,
      64
    ),
    confirmedBy: clampOptStr(
      patch.confirmedBy !== undefined ? patch.confirmedBy : existing.confirmedBy ?? null,
      120
    ),
    wordFilename: clampOptStr(
      patch.wordFilename !== undefined ? patch.wordFilename : existing.wordFilename ?? null,
      255
    ),
    declaredExamCountInTitle:
      patch.declaredExamCountInTitle !== undefined
        ? patch.declaredExamCountInTitle
        : existing.declaredExamCountInTitle ?? null,
    importWarnings: warnings,
    driveStorageEnabled:
      patch.driveStorageEnabled !== undefined
        ? Boolean(patch.driveStorageEnabled)
        : existing.driveStorageEnabled !== false,
    driveWebhookUrl: isValidGoogleDriveWebhookUrl(resolvedPrimaryWebhook)
      ? resolvedPrimaryWebhook
      : '',
    driveBackupWebhookUrl: isValidGoogleDriveWebhookUrl(resolvedBackupWebhook)
      ? resolvedBackupWebhook
      : '',
    catalogVersion:
      patch.catalogVersion !== undefined
        ? Math.max(0, Math.round(Number(patch.catalogVersion) || 0))
        : Math.max(0, Math.round(Number(existing.catalogVersion) || 0)),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'settings', 'public'), payload);
    invalidatePublicStatusCache();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'settings/public');
  }
}

export async function getDriveStorageConfigFirestore(): Promise<DriveStorageConfig> {
  const local = loadLocalDriveConfig();
  try {
    const snap = await getDoc(doc(db, 'settings', 'public'));
    if (snap.exists()) {
      const data = snap.data() as FirestoreSettingsDoc;
      const primary = normalizeGoogleDriveWebhookUrl(data.driveWebhookUrl);
      const backup = normalizeGoogleDriveWebhookUrl(data.driveBackupWebhookUrl);
      const merged: DriveStorageConfig = {
        enabled: data.driveStorageEnabled !== undefined ? Boolean(data.driveStorageEnabled) : local.enabled,
        webhookUrl:
          isValidGoogleDriveWebhookUrl(primary) && !isLegacyGoogleDriveWebhookUrl(primary)
            ? primary
            : local.webhookUrl,
        backupWebhookUrl: isValidGoogleDriveWebhookUrl(backup)
          ? backup
          : local.backupWebhookUrl || '',
      };
      saveLocalDriveConfig(merged);
      return merged;
    }
  } catch {
    // Fall back to localStorage config
  }
  return local;
}

export async function saveDriveStorageConfigFirestore(
  config: DriveStorageConfig
): Promise<{ config: DriveStorageConfig }> {
  const cleanWebhook =
    normalizeGoogleDriveWebhookUrl(config.webhookUrl) || DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
  const cleanBackup = normalizeGoogleDriveWebhookUrl(config.backupWebhookUrl);
  if (config.enabled && !isValidGoogleDriveWebhookUrl(cleanWebhook)) {
    throw new Error(
      'Đường dẫn Apps Script chính không hợp lệ (phải có dạng https://script.google.com/macros/s/.../exec).'
    );
  }
  if (cleanBackup && !isValidGoogleDriveWebhookUrl(cleanBackup)) {
    throw new Error(
      'Đường dẫn Apps Script dự phòng không hợp lệ (phải có dạng https://script.google.com/macros/s/.../exec).'
    );
  }
  const normalized: DriveStorageConfig = {
    enabled: Boolean(config.enabled) && isValidGoogleDriveWebhookUrl(cleanWebhook),
    webhookUrl: cleanWebhook,
    backupWebhookUrl: cleanBackup,
  };
  saveLocalDriveConfig(normalized);
  if (auth.currentUser) {
    try {
      await upsertSettingsDoc({
        driveStorageEnabled: normalized.enabled,
        driveWebhookUrl: normalized.webhookUrl,
        driveBackupWebhookUrl: normalized.backupWebhookUrl || '',
      });
    } catch {
      // Non-fatal if Firestore settings update fails
    }
  }
  return { config: normalized };
}

function mapClassDoc(d: FirestoreClassDoc): ClassInfo {
  return {
    name: d.name,
    gradeLevel: normalizeGradeLevel(d.gradeLevel, inferGradeLevelFromClassName(d.name)),
    sortOrder: Number(d.sortOrder) || 1,
    sourceFilename: d.sourceFilename || null,
    studentCount: Number(d.studentCount) || 0,
  };
}

function mapPublicExamDoc(d: FirestoreExamDoc): PublicExam {
  return {
    id: d.id,
    gradeLevel: normalizeGradeLevel(d.gradeLevel, 7),
    examNumber: Number(d.examNumber) || 1,
    title: d.title,
    fullText: d.fullText,
    readingPassage: d.readingPassage,
    questions: sanitizeQuestions(d.questions),
    isValid: Boolean(d.isValid),
    hasRubric: Boolean(d.hasRubric),
    durationMinutes: Number(d.durationMinutes) || 90,
    mcqCount: Number(d.mcqCount) || 16,
    essayCount: Number(d.essayCount) || 4,
    updatedAt: d.updatedAt ? timestampToIso(d.updatedAt) : undefined,
  };
}

function mapSubmissionDetail(
  d: FirestoreSubmissionDoc,
  options?: {
    teacherPrivateNote?: string;
    rubricText?: string;
    examFullText?: string;
    examVisualPdfUrl?: string | null;
    examVisualPdfPageCount?: number | null;
    hydratedImages?: SubmissionImageMeta[];
    packagedPdfUrl?: string | null;
    pendingFirestoreSync?: boolean;
  }
): SubmissionDetail {
  const driveFiles = Array.isArray(d.driveFiles) ? d.driveFiles : [];
  const rawImages = options?.hydratedImages
    ? options.hydratedImages
    : Array.isArray(d.images) && d.images.length > 0
      ? d.images
      : driveFiles.map((df, i) => ({
          id: `df_${i + 1}`,
          questionId: (df.questionId || 'full_submission') as SubmissionAttachmentScope,
          pageOrder: Number(df.pageOrder) || i + 1,
          mimeType: df.mimeType || 'image/jpeg',
          sizeBytes: 0,
          originalName: df.name,
          url: df.url || (df.fileId ? `https://lh3.googleusercontent.com/d/${df.fileId}` : ''),
        }));
  return {
    id: d.id,
    clientSubmissionKey: d.clientSubmissionKey,
    studentId: Number(d.studentId) || 1,
    orderIndex: d.orderIndex !== undefined ? Number(d.orderIndex) : undefined,
    className: d.className,
    studentName: d.studentName,
    examId: d.examId,
    examTitle: d.examTitle,
    status: d.status,
    progressStep: Number(d.progressStep) || 5,
    progressMessage: d.progressMessage || 'Hoàn thành.',
    submittedAt: d.submittedAt,
    durationUsedSec: Number(d.durationUsedSec) || 0,
    typedAnswers: sanitizeTypedAnswers(d.typedAnswers),
    mcqAnswers: d.mcqAnswers,
    mcqScore: d.mcqScore ?? null,
    mcqDetail: d.mcqDetail ?? null,
    aiEssayScore: d.aiEssayScore ?? null,
    aiTotalScore: d.aiTotalScore ?? null,
    finalEssayScore: d.finalEssayScore ?? null,
    finalTotalScore: d.finalTotalScore ?? null,
    storageProvider: d.storageProvider,
    driveFolderId: d.driveFolderId ?? null,
    driveFiles,
    images: rawImages,
    ocrResult: d.ocrResult ?? null,
    aiResult: d.aiResult ?? null,
    aiFeedback: d.aiFeedback ?? null,
    teacherAdjustedResult: d.teacherAdjustedResult ?? null,
    aiScores: sanitizeScoreSummary(d.aiScores),
    officialScores: sanitizeScoreSummary(d.officialScores),
    teacherPrivateNote: options?.teacherPrivateNote,
    confirmedBy: d.confirmedBy ?? d.teacherConfirmedBy ?? null,
    confirmedAt: d.confirmedAt ?? d.teacherConfirmedAt ?? null,
    teacherConfirmedBy: d.teacherConfirmedBy ?? d.confirmedBy ?? null,
    teacherConfirmedAt: d.teacherConfirmedAt ?? d.confirmedAt ?? null,
    needsTeacherReview: Boolean(d.needsTeacherReview),
    reviewReason: d.reviewReason ?? null,
    adjustmentReason: d.adjustmentReason ?? null,
    errorMessage: d.errorMessage ?? null,
    aiRetryPending: Boolean(d.aiRetryPending),
    aiRetryCount: Number(d.aiRetryCount) || 0,
    nextAiRetryAt: d.nextAiRetryAt ?? null,
    lastAiRetryAt: d.lastAiRetryAt ?? null,
    pendingImageCount: Number(d.pendingImageCount) || 0,
    packagedPdfUrl: options?.packagedPdfUrl ?? d.packagedPdfUrl ?? null,
    pendingFirestoreSync: options?.pendingFirestoreSync ?? Boolean(d.pendingFirestoreSync),
    rubricText: options?.rubricText,
    examFullText: options?.examFullText,
    examVisualPdfUrl: options?.examVisualPdfUrl ?? null,
    examVisualPdfPageCount: options?.examVisualPdfPageCount ?? null,
  };
}

// ============================================================================
// 1. PUBLIC / STUDENT OPERATIONS (Firestore FIRST <300ms + localStorage Cache + Drive Failover)
// ============================================================================

export interface PublicCatalogSnapshot {
  version: number;
  updatedAt: string;
  schoolName: string;
  schoolYear: string;
  isActive: boolean;
  classes: ClassInfo[];
  studentsByClass: Record<string, StudentRecord[]>;
  exams: PublicExam[];
}

type PublicStatusPayload = {
  schoolName: string;
  schoolYear: string;
  isActive: boolean;
  catalogVersion?: number;
  classes: ClassInfo[];
  exams: Array<{ id: string; gradeLevel: number; examNumber: number; title: string }>;
};

const PUBLIC_STATUS_CACHE_KEY = 'toan_thcs_public_status_cache_v3';
const PUBLIC_CATALOG_V1_KEY = 'toan_thcs_public_catalog_v1';
const STUDENTS_BY_CLASS_KEY_PREFIX = 'toan_thcs_students_by_class_v1_';
const EXAM_DETAIL_KEY_PREFIX = 'toan_thcs_exam_detail_v1_';
const SETTINGS_META_MEM_TTL_MS = 30_000;

let publicStatusMemCache: { ts: number; data: PublicStatusPayload } | null = null;
let settingsMetaMemCache: { ts: number; meta: SettingsMetaDoc } | null = null;

export function invalidatePublicStatusCache(): void {
  publicStatusMemCache = null;
  settingsMetaMemCache = null;
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage?.removeItem(PUBLIC_STATUS_CACHE_KEY);
      window.localStorage?.removeItem(PUBLIC_CATALOG_V1_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function readLocalCatalogV1(): PublicCatalogV1 | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(PUBLIC_CATALOG_V1_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PublicCatalogV1;
    if (!parsed || !Array.isArray(parsed.classes) || !Array.isArray(parsed.exams)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveLocalCatalogV1(catalog: PublicCatalogV1): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PUBLIC_CATALOG_V1_KEY, JSON.stringify(catalog));
    }
  } catch {
    // ignore quota errors
  }
}

function readLocalStudentsByClass(className: string): StudentsByClassDoc | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`${STUDENTS_BY_CLASS_KEY_PREFIX}${className}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StudentsByClassDoc;
    return parsed && Array.isArray(parsed.students) ? parsed : null;
  } catch {
    return null;
  }
}

function saveLocalStudentsByClass(docData: StudentsByClassDoc): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        `${STUDENTS_BY_CLASS_KEY_PREFIX}${docData.className}`,
        JSON.stringify(docData)
      );
    }
  } catch {
    // ignore
  }
}

function readLocalExamDetail(examId: string): PublicExam | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`${EXAM_DETAIL_KEY_PREFIX}${examId}`);
    if (!raw) return null;
    return JSON.parse(raw) as PublicExam;
  } catch {
    return null;
  }
}

function saveLocalExamDetail(exam: PublicExam): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(`${EXAM_DETAIL_KEY_PREFIX}${exam.id}`, JSON.stringify(exam));
    }
  } catch {
    // ignore
  }
}

function catalogV1ToStatusPayload(catalog: PublicCatalogV1): PublicStatusPayload {
  return {
    schoolName: catalog.schoolName || SCHOOL_NAME,
    schoolYear: catalog.schoolYear || SCHOOL_YEAR,
    isActive: Boolean(catalog.isActive),
    catalogVersion: catalog.catalogVersion,
    classes: catalog.classes,
    exams: catalog.exams
      .filter((e) => e.isActive !== false)
      .map((e) => ({
        id: e.id,
        gradeLevel: e.gradeLevel,
        examNumber: e.examNumber,
        title: e.title,
      })),
  };
}

export async function publishPublicCatalogSnapshotFirestore(): Promise<{
  ok: boolean;
  syncedToDrive: boolean;
  catalogVersion: number;
}> {
  invalidateAdminCatalogCaches();
  try {
    const [settings, existingMetaSnap, classSnap, examSnap, studentSnap] = await Promise.all([
      getSettingsDoc(),
      getDoc(doc(db, 'settings', 'meta')).catch(() => null),
      getDocs(query(collection(db, 'classes'), where('isPublic', '==', true), limit(150))),
      getDocs(query(collection(db, 'exams'), where('isPublished', '==', true), limit(200))),
      getDocs(query(collection(db, 'students'), where('isPublic', '==', true), limit(800))),
    ]);

    const prevVersion = existingMetaSnap?.exists()
      ? Number((existingMetaSnap.data() as SettingsMetaDoc).catalogVersion || 0)
      : Number(settings.catalogVersion || 0);
    const catalogVersion = Math.max(1, prevVersion + 1);
    const nowIso = new Date().toISOString();

    const classes = classSnap.docs
      .map((s) => mapClassDoc(s.data() as FirestoreClassDoc))
      .sort(
        (a, b) =>
          a.gradeLevel - b.gradeLevel || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
      );

    // Strictly map lightweight summaries ONLY (NO rubrics, NO encryptedRubric!)
    const validExams = examSnap.docs
      .map((s) => s.data() as FirestoreExamDoc)
      .filter(
        (e) =>
          Boolean(e.isValid) ||
          (e.fullText || '').trim().length >= 50 ||
          (Array.isArray(e.questions) && e.questions.some((q) => (q.promptText || '').trim().length > 0))
      )
      .sort((a, b) => a.gradeLevel - b.gradeLevel || a.examNumber - b.examNumber);

    const examSummaries: PublicCatalogExamSummary[] = validExams.map((e) => ({
      id: e.id,
      gradeLevel: normalizeGradeLevel(e.gradeLevel, 7),
      examNumber: Number(e.examNumber) || 1,
      title: clampStr(e.title, 300),
      durationMinutes: Number(e.durationMinutes) || 90,
      isActive: Boolean(e.isPublished),
      isValid: Boolean(e.isValid),
      hasRubric: Boolean(e.hasRubric),
      mcqCount: Number(e.mcqCount) || 16,
      essayCount: Number(e.essayCount) || 4,
      updatedAt: e.updatedAt ? timestampToIso(e.updatedAt) : nowIso,
    }));

    const activeExamIds = examSummaries.filter((e) => e.isActive).map((e) => e.id).slice(0, 100);

    const studentsByClassMap: Record<string, StudentRecord[]> = {};
    for (const sDoc of studentSnap.docs) {
      const d = sDoc.data() as FirestoreStudentDoc;
      const cls = normalizeClassCode(d.className);
      if (!studentsByClassMap[cls]) studentsByClassMap[cls] = [];
      studentsByClassMap[cls].push({
        id: Number(d.numericId) || 1,
        className: cls,
        orderIndex: Number(d.orderIndex) || 1,
        fullName: d.fullName,
      });
    }
    for (const cls of Object.keys(studentsByClassMap)) {
      studentsByClassMap[cls].sort(
        (a, b) => a.orderIndex - b.orderIndex || a.fullName.localeCompare(b.fullName, 'vi')
      );
    }

    const publicCatalogV1: PublicCatalogV1 = {
      catalogVersion,
      schoolName: clampStr(settings.schoolName || SCHOOL_NAME, 200),
      schoolYear: clampStr(settings.schoolYear || SCHOOL_YEAR, 50),
      isActive: Boolean(settings.isActive),
      classes,
      exams: examSummaries,
      updatedAt: nowIso,
    };

    const metaPayload = {
      catalogVersion,
      isActive: Boolean(settings.isActive),
      activeExamIds,
      updatedAt: serverTimestamp(),
    };

    // Persist aggregated fast-read docs in Firestore when signed in as admin
    if (auth.currentUser) {
      const batch = writeBatch(db);
      batch.set(doc(db, 'settings', 'meta'), metaPayload);
      batch.set(doc(db, 'publicCatalog', 'v1'), {
        catalogVersion,
        schoolName: publicCatalogV1.schoolName,
        schoolYear: publicCatalogV1.schoolYear,
        isActive: publicCatalogV1.isActive,
        classes,
        exams: examSummaries,
        updatedAt: serverTimestamp(),
      });
      for (const clsInfo of classes) {
        const stuList = (studentsByClassMap[clsInfo.name] || []).slice(0, 200).map((s) => ({
          id: s.id,
          orderIndex: s.orderIndex,
          fullName: s.fullName,
        }));
        const stuDocPayload: StudentsByClassDoc = {
          className: clsInfo.name,
          gradeLevel: clsInfo.gradeLevel,
          catalogVersion,
          students: stuList,
          updatedAt: nowIso,
        };
        saveLocalStudentsByClass(stuDocPayload);
        batch.set(doc(db, 'studentsByClass', clsInfo.name), {
          ...stuDocPayload,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }

    saveLocalCatalogV1(publicCatalogV1);
    publicStatusMemCache = { ts: Date.now(), data: catalogV1ToStatusPayload(publicCatalogV1) };
    settingsMetaMemCache = {
      ts: Date.now(),
      meta: { catalogVersion, isActive: Boolean(settings.isActive), activeExamIds, updatedAt: nowIso },
    };

    // Also mirror lightweight backup snapshot (NO rubrics!) to Drive + server
    const snapshotForDrive: PublicCatalogSnapshot = {
      version: catalogVersion,
      updatedAt: nowIso,
      schoolName: publicCatalogV1.schoolName,
      schoolYear: publicCatalogV1.schoolYear,
      isActive: publicCatalogV1.isActive,
      classes,
      studentsByClass: studentsByClassMap,
      exams: validExams.map((e) => mapPublicExamDoc(e)),
    };
    const [driveDirectOk, serverPushRes] = await Promise.all([
      saveCatalogSnapshotDirect(snapshotForDrive as unknown as Record<string, unknown>),
      pushPublicCatalogSnapshotToServer(snapshotForDrive as unknown as Record<string, unknown>).catch(
        () => ({ ok: false, syncedToDrive: false })
      ),
    ]);

    return {
      ok: true,
      syncedToDrive: driveDirectOk || Boolean(serverPushRes.syncedToDrive),
      catalogVersion,
    };
  } catch (err) {
    console.warn('publishPublicCatalogSnapshotFirestore warning:', err);
    return { ok: false, syncedToDrive: false, catalogVersion: 0 };
  }
}

async function fetchSettingsMetaFirestoreFirst(): Promise<SettingsMetaDoc | null> {
  const now = Date.now();
  if (settingsMetaMemCache && now - settingsMetaMemCache.ts < SETTINGS_META_MEM_TTL_MS) {
    return settingsMetaMemCache.meta;
  }
  const snap = await getDoc(doc(db, 'settings', 'meta'));
  if (!snap.exists()) return null;
  const raw = snap.data() as SettingsMetaDoc;
  const meta: SettingsMetaDoc = {
    catalogVersion: Number(raw.catalogVersion) || 0,
    isActive: Boolean(raw.isActive),
    activeExamIds: Array.isArray(raw.activeExamIds) ? raw.activeExamIds : [],
    updatedAt: timestampToIso(raw.updatedAt),
  };
  settingsMetaMemCache = { ts: now, meta };
  return meta;
}

export async function getPublicStatusFirestore(): Promise<PublicStatusPayload> {
  const now = Date.now();
  const cachedCatalog = readLocalCatalogV1();

  // FIRESTORE FIRST (< 300ms): read tiny settings/meta doc (1 read), fetch publicCatalog/v1 only if version changed!
  try {
    const meta = await fetchSettingsMetaFirestoreFirst();
    if (meta) {
      if (
        cachedCatalog &&
        cachedCatalog.catalogVersion === meta.catalogVersion &&
        cachedCatalog.isActive === meta.isActive &&
        (cachedCatalog.exams.length > 0 || cachedCatalog.classes.length > 0)
      ) {
        const payload = catalogV1ToStatusPayload(cachedCatalog);
        publicStatusMemCache = { ts: now, data: payload };
        return payload;
      }

      const catSnap = await getDoc(doc(db, 'publicCatalog', 'v1'));
      if (catSnap.exists()) {
        const rawCat = catSnap.data() as PublicCatalogV1;
        const normalizedCat: PublicCatalogV1 = {
          catalogVersion: Number(rawCat.catalogVersion) || meta.catalogVersion,
          schoolName: rawCat.schoolName || SCHOOL_NAME,
          schoolYear: rawCat.schoolYear || SCHOOL_YEAR,
          isActive: Boolean(rawCat.isActive),
          classes: Array.isArray(rawCat.classes) ? rawCat.classes : [],
          exams: Array.isArray(rawCat.exams) ? rawCat.exams : [],
          updatedAt: timestampToIso(rawCat.updatedAt),
        };
        saveLocalCatalogV1(normalizedCat);
        const payload = catalogV1ToStatusPayload(normalizedCat);
        publicStatusMemCache = { ts: now, data: payload };
        return payload;
      }
    }

    // Legacy fallback if teacher hasn't published publicCatalog/v1 yet: query Firestore directly
    const [settings, classSnap, examSnap] = await Promise.all([
      getSettingsDoc(),
      getDocs(query(collection(db, 'classes'), where('isPublic', '==', true), limit(100))),
      getDocs(query(collection(db, 'exams'), where('isPublished', '==', true), limit(200))),
    ]);

    const classes = classSnap.docs
      .map((s) => mapClassDoc(s.data() as FirestoreClassDoc))
      .sort(
        (a, b) =>
          a.gradeLevel - b.gradeLevel || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
      );

    const fullPublicExams = examSnap.docs
      .map((s) => s.data() as FirestoreExamDoc)
      .filter(
        (e) =>
          Boolean(e.isValid) ||
          (e.fullText || '').trim().length >= 50 ||
          (Array.isArray(e.questions) && e.questions.some((q) => (q.promptText || '').trim().length > 0))
      )
      .sort((a, b) => a.gradeLevel - b.gradeLevel || a.examNumber - b.examNumber)
      .map((e) => mapPublicExamDoc(e));

    const derivedCat: PublicCatalogV1 = {
      catalogVersion: Number(settings.catalogVersion) || 1,
      schoolName: settings.schoolName || SCHOOL_NAME,
      schoolYear: settings.schoolYear || SCHOOL_YEAR,
      isActive: Boolean(settings.isActive),
      classes,
      exams: fullPublicExams.map((e) => ({
        id: e.id,
        gradeLevel: e.gradeLevel,
        examNumber: e.examNumber,
        title: e.title,
        durationMinutes: e.durationMinutes || 90,
        isActive: true,
        isValid: e.isValid,
        hasRubric: e.hasRubric,
        mcqCount: e.mcqCount || 16,
        essayCount: e.essayCount || 4,
        updatedAt: e.updatedAt || new Date().toISOString(),
      })),
      updatedAt: new Date().toISOString(),
    };
    saveLocalCatalogV1(derivedCat);
    const result = catalogV1ToStatusPayload(derivedCat);
    publicStatusMemCache = { ts: now, data: result };
    return result;
  } catch (err) {
    // Drive failover ONLY when Firestore fails
    if (cachedCatalog) {
      return catalogV1ToStatusPayload(cachedCatalog);
    }
    const driveFallback = await getCatalogSnapshotDirect();
    if (driveFallback.available && driveFallback.catalog) {
      const raw = driveFallback.catalog as unknown as PublicCatalogSnapshot;
      return {
        schoolName: raw.schoolName || SCHOOL_NAME,
        schoolYear: raw.schoolYear || SCHOOL_YEAR,
        isActive: Boolean(raw.isActive),
        classes: Array.isArray(raw.classes) ? raw.classes : [],
        exams: Array.isArray(raw.exams)
          ? raw.exams.map((e) => ({
              id: e.id,
              gradeLevel: e.gradeLevel,
              examNumber: e.examNumber,
              title: e.title,
            }))
          : [],
      };
    }
    const serverFallback = await fetchPublicCatalogSnapshotFromServer();
    if (serverFallback.available && serverFallback.catalog) {
      const raw = serverFallback.catalog as unknown as PublicCatalogSnapshot;
      return {
        schoolName: raw.schoolName || SCHOOL_NAME,
        schoolYear: raw.schoolYear || SCHOOL_YEAR,
        isActive: Boolean(raw.isActive),
        classes: Array.isArray(raw.classes) ? raw.classes : [],
        exams: Array.isArray(raw.exams)
          ? raw.exams.map((e) => ({
              id: e.id,
              gradeLevel: e.gradeLevel,
              examNumber: e.examNumber,
              title: e.title,
            }))
          : [],
      };
    }
    handleFirestoreError(err, OperationType.LIST, 'exams');
  }
}

const STUDENTS_BY_CLASS_MEM_TTL_MS = 60_000;
const studentsByClassMemCache = new Map<string, { ts: number; students: StudentRecord[] }>();

function mapRosterStudents(
  cleanClass: string,
  list: Array<{ id: number; orderIndex: number; fullName: string }>
): StudentRecord[] {
  return list.map((s) => ({
    id: s.id,
    className: cleanClass,
    orderIndex: s.orderIndex,
    fullName: s.fullName,
  }));
}

export async function getPublicStudentsByClassFirestore(
  className: string
): Promise<{ students: StudentRecord[] }> {
  const cleanClass = normalizeClassCode(className);
  const now = Date.now();
  const memHit = studentsByClassMemCache.get(cleanClass);
  if (memHit && now - memHit.ts < STUDENTS_BY_CLASS_MEM_TTL_MS) {
    return { students: memHit.students };
  }

  const localRoster = readLocalStudentsByClass(cleanClass);
  // Instant return from localStorage cache when available; refresh from Firebase silently in background
  if (localRoster && localRoster.students.length > 0) {
    const mapped = mapRosterStudents(cleanClass, localRoster.students);
    studentsByClassMemCache.set(cleanClass, { ts: now, students: mapped });
    void fetchSettingsMetaFirestoreFirst()
      .then(async (meta) => {
        if (!meta || localRoster.catalogVersion === meta.catalogVersion) return;
        const rosterSnap = await getDoc(doc(db, 'studentsByClass', cleanClass));
        if (!rosterSnap.exists()) return;
        const data = rosterSnap.data() as StudentsByClassDoc;
        const normalized: StudentsByClassDoc = {
          className: cleanClass,
          gradeLevel: normalizeGradeLevel(data.gradeLevel, inferGradeLevelFromClassName(cleanClass)),
          catalogVersion: Number(data.catalogVersion) || meta.catalogVersion || 1,
          students: Array.isArray(data.students) ? data.students : [],
          updatedAt: timestampToIso(data.updatedAt),
        };
        saveLocalStudentsByClass(normalized);
        studentsByClassMemCache.set(cleanClass, {
          ts: Date.now(),
          students: mapRosterStudents(cleanClass, normalized.students),
        });
      })
      .catch(() => {
        // Non-fatal background refresh
      });
    return { students: mapped };
  }

  // FIRESTORE FIRST when no local cache yet
  try {
    const meta = await fetchSettingsMetaFirestoreFirst().catch(() => null);
    const rosterSnap = await getDoc(doc(db, 'studentsByClass', cleanClass));
    if (rosterSnap.exists()) {
      const data = rosterSnap.data() as StudentsByClassDoc;
      const normalized: StudentsByClassDoc = {
        className: cleanClass,
        gradeLevel: normalizeGradeLevel(data.gradeLevel, inferGradeLevelFromClassName(cleanClass)),
        catalogVersion: Number(data.catalogVersion) || meta?.catalogVersion || 1,
        students: Array.isArray(data.students) ? data.students : [],
        updatedAt: timestampToIso(data.updatedAt),
      };
      saveLocalStudentsByClass(normalized);
      const mapped = mapRosterStudents(cleanClass, normalized.students);
      studentsByClassMemCache.set(cleanClass, { ts: Date.now(), students: mapped });
      return { students: mapped };
    }

    // Fallback to querying /students collection when studentsByClass hasn't been generated yet
    const snap = await getDocs(
      query(
        collection(db, 'students'),
        where('className', '==', cleanClass),
        where('isPublic', '==', true),
        limit(200)
      )
    );
    const students: StudentRecord[] = snap.docs
      .map((s) => {
        const d = s.data() as FirestoreStudentDoc;
        return {
          id: Number(d.numericId) || 1,
          className: d.className,
          orderIndex: Number(d.orderIndex) || 1,
          fullName: d.fullName,
        };
      })
      .sort((a, b) => a.orderIndex - b.orderIndex || a.fullName.localeCompare(b.fullName, 'vi'));

    saveLocalStudentsByClass({
      className: cleanClass,
      gradeLevel: inferGradeLevelFromClassName(cleanClass),
      catalogVersion: meta?.catalogVersion || 1,
      students: students.map((s) => ({ id: s.id, orderIndex: s.orderIndex, fullName: s.fullName })),
      updatedAt: new Date().toISOString(),
    });
    return { students };
  } catch (err) {
    if (localRoster?.students?.length) {
      return {
        students: localRoster.students.map((s) => ({
          id: s.id,
          className: cleanClass,
          orderIndex: s.orderIndex,
          fullName: s.fullName,
        })),
      };
    }
    const driveFallback = await getCatalogSnapshotDirect();
    const rawCatalog = driveFallback.catalog as unknown as PublicCatalogSnapshot | undefined;
    if (driveFallback.available && rawCatalog?.studentsByClass?.[cleanClass]) {
      return { students: rawCatalog.studentsByClass[cleanClass] };
    }
    handleFirestoreError(err, OperationType.LIST, 'students');
  }
}

export async function getPublicExamDetailFirestore(
  examId: string
): Promise<{ exam: PublicExam }> {
  const cachedDetail = readLocalExamDetail(examId);
  const cachedCatalog = readLocalCatalogV1();
  const catalogSummary = cachedCatalog?.exams?.find((e) => e.id === examId);

  if (
    cachedDetail &&
    (cachedDetail.fullText || cachedDetail.questions?.length) &&
    (!catalogSummary?.updatedAt || cachedDetail.updatedAt === catalogSummary.updatedAt)
  ) {
    return { exam: cachedDetail };
  }

  try {
    const snap = await getDoc(doc(db, 'exams', examId));
    if (!snap.exists()) {
      if (cachedDetail) return { exam: cachedDetail };
      throw new Error('Không tìm thấy đề ôn luyện này.');
    }
    const exam = mapPublicExamDoc(snap.data() as FirestoreExamDoc);
    saveLocalExamDetail(exam);
    return { exam };
  } catch (err) {
    if (cachedDetail) return { exam: cachedDetail };
    const driveFallback = await getCatalogSnapshotDirect();
    const rawCatalog = driveFallback.catalog as unknown as PublicCatalogSnapshot | undefined;
    const driveExam = rawCatalog?.exams?.find((e) => e.id === examId);
    if (driveExam) return { exam: driveExam };
    if (err instanceof Error && err.message.includes('Không tìm thấy')) throw err;
    handleFirestoreError(err, OperationType.GET, `exams/${examId}`);
  }
}

export interface SubmitResilienceResult {
  submissionId: string;
  accessToken: string;
  storageProvider: 'gdrive' | 'firestore' | 'outbox' | 'offline_zip';
  pendingMediaSync?: boolean;
  firestoreFailed?: boolean;
  driveFolderId?: string | null;
}

export class OfflineZipRecommendedError extends Error {
  readonly canExportOfflineZip = true;
  constructor(message: string) {
    super(message);
    this.name = 'OfflineZipRecommendedError';
  }
}

export async function submitStudentExamFirestore(
  formData: FormData,
  onProgress?: (info: { step: number; label: string; detail?: string }) => void
): Promise<SubmitResilienceResult> {
  const className = normalizeClassCode(String(formData.get('className') || ''));
  const studentNumericId = Number(formData.get('studentId') || 0);
  const examId = String(formData.get('examId') || '').trim();
  const rawKey = String(formData.get('clientSubmissionKey') || '').trim();
  const clientSubmissionKey =
    rawKey ||
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${generateRandomHex(8)}`);
  const rawDuration = Number(formData.get('durationUsedSec') || 0);
  const durationUsedSec = Number.isFinite(rawDuration)
    ? Math.max(0, Math.min(86400, Math.round(rawDuration)))
    : 0;
  const typedAnswersRaw = String(formData.get('typedAnswers') || '{}');
  const manifestRaw = String(formData.get('imageManifest') || '[]');

  let typedAnswers: Record<QuestionId, string>;
  let manifest: Array<{ questionId: SubmissionAttachmentScope; pageOrder: number }> = [];
  try {
    typedAnswers = sanitizeTypedAnswers(JSON.parse(typedAnswersRaw));
  } catch {
    typedAnswers = sanitizeTypedAnswers({});
  }
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    manifest = [];
  }

  onProgress?.({ step: 1, label: 'Đang xác thực thông tin học sinh và đề thi...' });

  let settingsIsActive = false;
  let classGradeLevel = inferGradeLevelFromClassName(className);
  let examTitle = examId;
  let examGradeLevel = classGradeLevel;
  let examMcqCount = 16;
  let matchedStudentDocId = `${className}_${studentNumericId}`;
  let matchedStudentName = '';
  let matchedStudentOrderIndex = 1;
  let matchedStudentNumericId = Math.max(1, Math.round(studentNumericId || 1));

  const cachedCatalog = readLocalCatalogV1();
  const cachedRoster = readLocalStudentsByClass(className);
  const cachedExam = readLocalExamDetail(examId);
  const cachedCatalogExam = cachedCatalog?.exams?.find((e) => e.id === examId);
  const cachedClass = cachedCatalog?.classes?.find((c) => normalizeClassCode(c.name) === className);
  const cachedStu = cachedRoster?.students?.find((s) => Number(s.id) === studentNumericId);

  if (cachedCatalog && cachedClass && cachedStu && (cachedExam || cachedCatalogExam)) {
    settingsIsActive = Boolean(cachedCatalog.isActive);
    classGradeLevel = normalizeGradeLevel(
      cachedClass.gradeLevel ?? cachedRoster?.gradeLevel,
      inferGradeLevelFromClassName(className)
    );
    examGradeLevel = normalizeGradeLevel(
      cachedExam?.gradeLevel ?? cachedCatalogExam?.gradeLevel,
      classGradeLevel
    );
    examTitle = cachedExam?.title || cachedCatalogExam?.title || examId;
    examMcqCount = Number(cachedExam?.mcqCount ?? cachedCatalogExam?.mcqCount) || 16;
    matchedStudentName = cachedStu.fullName;
    matchedStudentOrderIndex = Number(cachedStu.orderIndex) || 1;
    matchedStudentNumericId = Number(cachedStu.id) || matchedStudentNumericId;
    matchedStudentDocId = `${className}_${matchedStudentNumericId}`.slice(0, 64);
  } else {
    try {
      const [meta, settingsFallback, classSnap, examSnap, rosterResult] = await Promise.all([
        fetchSettingsMetaFirestoreFirst().catch(() => null),
        getSettingsDoc().catch(() => null),
        getDoc(doc(db, 'classes', className)).catch(() => null),
        getDoc(doc(db, 'exams', examId)).catch(() => null),
        getPublicStudentsByClassFirestore(className).catch(() => ({ students: [] as StudentRecord[] })),
      ]);

      settingsIsActive = meta ? Boolean(meta.isActive) : Boolean(settingsFallback?.isActive);
      if (!examSnap?.exists()) {
        if (!cachedExam) throw new Error('Không tìm thấy đề ôn luyện đã chọn.');
        examGradeLevel = normalizeGradeLevel(cachedExam.gradeLevel, classGradeLevel);
        examTitle = cachedExam.title || examId;
        examMcqCount = Number(cachedExam.mcqCount) || 16;
      } else {
        const examData = examSnap.data() as FirestoreExamDoc;
        examGradeLevel = normalizeGradeLevel(examData.gradeLevel, classGradeLevel);
        examTitle = examData.title || examId;
        examMcqCount = Number(examData.mcqCount) || 16;
      }

      if (classSnap?.exists()) {
        const classData = classSnap.data() as FirestoreClassDoc;
        classGradeLevel = normalizeGradeLevel(classData.gradeLevel, inferGradeLevelFromClassName(className));
      } else {
        if (!cachedClass) throw new Error(`Không tìm thấy lớp ${className}.`);
        classGradeLevel = normalizeGradeLevel(cachedClass.gradeLevel, inferGradeLevelFromClassName(className));
      }

      const matchedStu = rosterResult.students.find((s) => Number(s.id) === studentNumericId);
      if (!matchedStu) {
        throw new Error('Không tìm thấy thông tin học sinh trong danh sách lớp.');
      }
      matchedStudentName = matchedStu.fullName;
      matchedStudentOrderIndex = Number(matchedStu.orderIndex) || 1;
      matchedStudentNumericId = Number(matchedStu.id) || matchedStudentNumericId;
      matchedStudentDocId = `${className}_${matchedStudentNumericId}`.slice(0, 64);
    } catch (err) {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        throw err;
      }
      if (!cachedCatalog || !cachedCatalogExam || !cachedStu) {
        throw err;
      }
      settingsIsActive = Boolean(cachedCatalog.isActive);
      classGradeLevel = normalizeGradeLevel(cachedRoster?.gradeLevel, inferGradeLevelFromClassName(className));
      examGradeLevel = normalizeGradeLevel(cachedCatalogExam.gradeLevel, classGradeLevel);
      examTitle = cachedCatalogExam.title || examId;
      examMcqCount = Number(cachedCatalogExam.mcqCount) || 16;
      matchedStudentName = cachedStu.fullName;
      matchedStudentOrderIndex = Number(cachedStu.orderIndex) || 1;
      matchedStudentNumericId = Number(cachedStu.id) || matchedStudentNumericId;
    }
  }

  if (!settingsIsActive) {
    throw new Error('Hệ thống hiện chưa được giáo viên mở cho học sinh nộp bài.');
  }
  if (classGradeLevel !== examGradeLevel) {
    throw new Error(
      `Lớp ${className} (Khối ${classGradeLevel}) không được phép nộp bài cho đề của Khối ${examGradeLevel}.`
    );
  }

  // Extract structured MCQ answers (1..N) from typedAnswers
  const parsedMcq = parseMcqTypedAnswers(typedAnswers);
  const mcqAnswers: Record<string, 'A' | 'B' | 'C' | 'D'> = {};
  for (const [k, v] of Object.entries(parsedMcq.answersByNumber)) {
    mcqAnswers[String(k)] = v;
  }
  const mcqDetail: SubmissionMcqDetail = {
    correct: 0,
    total: examMcqCount,
    answered: Object.keys(mcqAnswers).length,
  };

  // Deterministic idempotent submissionId derived from clientSubmissionKey
  const cleanKeyHex = clientSubmissionKey.replace(/[^a-zA-Z0-9]/g, '');
  const submissionId =
    cleanKeyHex.length >= 20
      ? `sub_${cleanKeyHex.slice(0, 28)}`
      : `sub_${generateRandomHex(12)}`;

  // 2. Collect & compress uploaded photos (1600px, JPEG 0.80) + student documents
  onProgress?.({ step: 2, label: 'Đang nén ảnh bài làm...' });
  const uploadedFiles = formData
    .getAll('images')
    .filter((f): f is File => typeof f !== 'string' && f instanceof Blob)
    .slice(0, 20);

  const preparedFiles: Array<{
    id: string;
    blob: Blob;
    base64Data: string;
    name: string;
    mimeType: string;
    scope: SubmissionAttachmentScope;
    pageOrder: number;
    sizeBytes: number;
  }> = [];

  for (let idx = 0; idx < uploadedFiles.length; idx += 1) {
    const fileEntry = uploadedFiles[idx];
    const rawName =
      'name' in fileEntry && typeof fileEntry.name === 'string' && fileEntry.name.trim()
        ? fileEntry.name.trim()
        : `trang_${idx + 1}.jpg`;
    const meta = manifest[idx] || {
      questionId: 'full_submission' as SubmissionAttachmentScope,
      pageOrder: idx + 1,
    };
    const safeScope: SubmissionAttachmentScope = VALID_ATTACHMENT_SCOPES.has(meta.questionId)
      ? meta.questionId
      : 'full_submission';
    const pageOrder = Math.max(1, Math.min(30, Number(meta.pageOrder) || idx + 1));
    const isImageFile = (fileEntry.type || '').startsWith('image/');

    if (isImageFile) {
      const compressed = await compressImageForBatchUpload(fileEntry, 1600, 0.8);
      const safeName = `${String(pageOrder).padStart(2, '0')}_${rawName.replace(/\.[^.]+$/, '')}.jpg`.slice(0, 100);
      preparedFiles.push({
        id: `img_${idx + 1}`,
        blob: compressed.blob,
        base64Data: compressed.base64Data,
        name: safeName,
        mimeType: 'image/jpeg',
        scope: safeScope,
        pageOrder,
        sizeBytes: compressed.sizeBytes,
      });
    } else {
      const base64Data = await blobToBase64Strict(fileEntry);
      preparedFiles.push({
        id: `img_${idx + 1}`,
        blob: fileEntry,
        base64Data,
        name: `${String(pageOrder).padStart(2, '0')}_${rawName}`.slice(0, 100),
        mimeType: fileEntry.type || (/\.pdf$/i.test(rawName) ? 'application/pdf' : 'application/octet-stream'),
        scope: safeScope,
        pageOrder,
        sizeBytes: fileEntry.size,
      });
    }
  }

  // 3. Direct browser 4-photo batch upload to Google Drive (Tier 1/2)
  const localDriveCfg = loadLocalDriveConfig();
  const effectiveDriveWebhook = isValidGoogleDriveWebhookUrl(localDriveCfg.webhookUrl)
    ? localDriveCfg.webhookUrl
    : DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
  const driveEnabled = localDriveCfg.enabled && isValidGoogleDriveWebhookUrl(effectiveDriveWebhook);

  let driveFolderId: string | null = null;
  let driveFiles: DriveFileMeta[] = [];
  let imagesMeta: SubmissionImageMeta[] = preparedFiles.map((f) => ({
    id: f.id,
    questionId: f.scope,
    pageOrder: f.pageOrder,
    mimeType: f.mimeType,
    sizeBytes: f.sizeBytes,
    originalName: f.name,
    url: '',
  }));

  let driveUploadSucceeded = preparedFiles.length === 0;
  let outboxSaved = false;

  if (preparedFiles.length > 0 && driveEnabled) {
    try {
      const batchInputs: BatchUploadInputFile[] = preparedFiles.map((f) => ({
        name: f.name,
        mimeType: f.mimeType,
        pageOrder: f.pageOrder,
        questionId: f.scope,
        base64Data: f.base64Data,
      }));
      const batchResult = await uploadStudentBatchesDirect({
        className,
        examId,
        orderIndex: matchedStudentOrderIndex,
        studentName: matchedStudentName,
        submissionId,
        files: batchInputs,
        webhookUrl: effectiveDriveWebhook,
        backupWebhookUrl: localDriveCfg.backupWebhookUrl,
        onProgress: ({ batchIndex, totalBatches, completedFiles, totalFiles }) => {
          onProgress?.({
            step: 3,
            label: `Đang gửi ảnh lô ${batchIndex}/${totalBatches} (${completedFiles}/${totalFiles} tệp)...`,
          });
        },
      });
      driveFolderId = batchResult.driveFolderId;
      driveFiles = batchResult.driveFiles.map((df) => ({
        fileId: df.fileId,
        name: df.name,
        mimeType: df.mimeType,
        pageOrder: df.pageOrder,
        questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
        url: df.url,
      }));
      imagesMeta = batchResult.driveFiles.map((df, i) => ({
        id: `img_${i + 1}`,
        questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
        pageOrder: df.pageOrder,
        mimeType: df.mimeType,
        sizeBytes: preparedFiles[i]?.sizeBytes || 0,
        originalName: df.name,
        url: df.url,
      }));
      driveUploadSucceeded = true;
    } catch (driveErr) {
      console.warn('Direct Google Drive batch upload failed; saving to IndexedDB outbox:', driveErr);
    }
  }

  const nowIso = new Date().toISOString();
  const safeStudentNumericId = Math.max(1, Math.round(matchedStudentNumericId || 1));

  // Tier 3 Outbox fallback if Drive upload failed for media attachments (NEVER store base64 in Firestore!)
  if (preparedFiles.length > 0 && !driveUploadSucceeded) {
    await saveOutboxUpload({
      submissionId,
      clientSubmissionKey,
      className,
      orderIndex: matchedStudentOrderIndex,
      studentId: safeStudentNumericId,
      studentName: clampStr(matchedStudentName, 170),
      examId,
      examTitle: clampStr(examTitle, 380),
      submittedAt: nowIso,
      files: preparedFiles.map((f) => ({
        id: f.id,
        blob: f.blob,
        name: f.name,
        mimeType: f.mimeType,
        pageOrder: f.pageOrder,
        questionId: f.scope,
      })),
      retryCount: 0,
      lastError: 'Không thể gửi ảnh lên Google Drive lúc nộp bài.',
      updatedAt: nowIso,
    });
    outboxSaved = true;
  }

  const status: SubmissionStatus =
    preparedFiles.length > 0 && !driveUploadSucceeded ? 'pending_media_sync' : 'submitted';
  const storageProvider: 'gdrive' | 'firestore' | 'outbox' =
    preparedFiles.length > 0 && !driveUploadSucceeded ? 'outbox' : 'gdrive';

  const docPayload = {
    id: submissionId,
    clientSubmissionKey,
    studentDocId: clampStr(matchedStudentDocId, 64),
    studentId: safeStudentNumericId,
    orderIndex: matchedStudentOrderIndex,
    gradeLevel: classGradeLevel,
    className,
    studentName: clampStr(matchedStudentName, 170),
    examId,
    examTitle: clampStr(examTitle, 380),
    status,
    progressStep: 5,
    progressMessage:
      status === 'pending_media_sync'
        ? 'Đã ghi nhận phiếu nộp bài lên Google Drive; ảnh bài làm đang chờ đồng bộ tự động.'
        : 'Đã nộp bài thành công lên Google Drive — Giáo viên đang kiểm duyệt điểm.',
    submittedAt: nowIso,
    durationUsedSec,
    typedAnswers,
    mcqAnswers,
    mcqScore: null,
    mcqDetail,
    aiEssayScore: null,
    aiTotalScore: null,
    finalEssayScore: null,
    finalTotalScore: null,
    storageProvider,
    driveFolderId,
    driveFiles,
    images: imagesMeta,
    ocrResult: null,
    aiResult: null,
    aiFeedback: null,
    teacherAdjustedResult: null,
    aiScores: { reading: null, paragraph: null, essay: null, total: null },
    officialScores: { reading: null, paragraph: null, essay: null, total: null },
    confirmedBy: null,
    confirmedAt: null,
    teacherConfirmedBy: null,
    teacherConfirmedAt: null,
    needsTeacherReview: false,
    reviewReason: null,
    adjustmentReason: null,
    errorMessage: null,
    aiRetryPending: false,
    aiRetryCount: 0,
    nextAiRetryAt: null,
    lastAiRetryAt: null,
    pendingImageCount: status === 'pending_media_sync' ? preparedFiles.length : 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // 4. FIREBASE-FIRST: Save compact text/metadata to Firestore FIRST (instant, NO base64 images).
  // Handwritten images & PDFs are already stored on Google Drive above.
  onProgress?.({ step: 4, label: 'Đang lưu phiếu nộp bài vào hệ thống...' });
  let firestoreSaved = false;
  let firestoreFailed = false;
  try {
    const cleanFsPayload = buildFirestoreSubmissionCreatePayload(
      {
        ...docPayload,
        status: status === 'pending_media_sync' ? 'pending_media_sync' : 'submitted',
        aiEssayScore: null,
        aiTotalScore: null,
        finalEssayScore: null,
        finalTotalScore: null,
        confirmedBy: null,
        confirmedAt: null,
        teacherConfirmedBy: null,
        teacherConfirmedAt: null,
      },
      nowIso
    );
    const lookupId = buildSubmissionLookupId(className, safeStudentNumericId, examId);
    await setDoc(doc(db, 'submissions', submissionId), cleanFsPayload);
    firestoreSaved = true;
    try {
      await setDoc(doc(db, 'submissionLookup', lookupId), {
        id: lookupId,
        submissionId,
        className: normalizeClassCode(className),
        studentId: safeStudentNumericId,
        examId,
        submittedAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    } catch (lookupErr) {
      console.warn('Best-effort Firestore submissionLookup skipped:', lookupErr);
    }
  } catch (fsErr) {
    firestoreFailed = true;
    console.warn('Firestore primary submit failed; falling back to direct Google Drive save:', fsErr);
  }

  // 5. Queue non-blocking background backup to Google Drive (if Firestore succeeded),
  // OR await direct Drive backup (if Firestore failed) so zero student submissions are ever lost.
  const metaForDrive: Record<string, unknown> = {
    ...docPayload,
    submissionId,
    storageTarget: firestoreSaved ? 'firestore_primary_drive_backup' : 'gdrive_only',
    firestoreFailed,
    pendingFirestoreSync: !firestoreSaved,
  };

  if (firestoreSaved) {
    enqueueDriveBackup(metaForDrive);
  } else {
    const directMetaRes = driveEnabled
      ? await saveSubmissionMetaDirect(
          metaForDrive,
          effectiveDriveWebhook,
          localDriveCfg.backupWebhookUrl
        )
      : { ok: false };

    const serverMirrorRes = await mirrorSubmissionToDriveServer(metaForDrive, {
      skipDrivePut: Boolean(directMetaRes.ok),
    }).catch(() => ({ ok: false }));

    const driveMetaSaved = Boolean(directMetaRes.ok || serverMirrorRes.ok);
    if (!driveMetaSaved) {
      enqueueDriveBackup(metaForDrive);
      throw new OfflineZipRecommendedError(
        outboxSaved
          ? 'Không thể kết nối Firebase hoặc Google Drive lúc nộp bài. Ảnh đã lưu an toàn vào hàng đợi trình duyệt — em hãy tải ngay Gói nộp bài khẩn cấp (.zip) để gửi cô/thầy phòng hờ!'
          : 'Không thể kết nối Firebase hoặc Google Drive để lưu bài nộp. Em hãy tải Gói nộp bài khẩn cấp (.zip) để nộp trực tiếp cho giáo viên.'
      );
    }
  }

  invalidateAdminSubmissionsCache();
  onProgress?.({ step: 5, label: 'Hoàn tất nộp bài!' });

  return {
    submissionId,
    accessToken: submissionId,
    storageProvider,
    pendingMediaSync: status === 'pending_media_sync',
    firestoreFailed,
    driveFolderId,
  };
}

export function buildSubmissionLookupId(
  className: string,
  studentId: number,
  examId: string
): string {
  const cleanClass = normalizeClassCode(className);
  const safeSid = Math.max(1, Math.round(Number(studentId) || 1));
  const safeExam = String(examId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return `${cleanClass}__${safeSid}__${safeExam}`.slice(0, 128);
}

export interface PublicSubmissionLookupResult {
  found: boolean;
  submissionId?: string;
  status?: SubmissionStatus;
  submittedAt?: string;
  confirmedAt?: string | null;
  officialTotal?: number | null;
  aiTotal?: number | null;
}

export async function getPublicSubmissionLookupFirestore(
  className: string,
  studentId: number,
  examId: string
): Promise<PublicSubmissionLookupResult> {
  const cleanClass = normalizeClassCode(className);
  const safeSid = Math.max(1, Math.round(Number(studentId) || 0));
  const cleanExamId = String(examId || '').trim();
  if (!cleanClass || safeSid < 1 || !cleanExamId) {
    return { found: false };
  }
  const lookupId = buildSubmissionLookupId(cleanClass, safeSid, cleanExamId);
  try {
    const lookupSnap = await getDoc(doc(db, 'submissionLookup', lookupId));
    if (lookupSnap.exists()) {
      const lookupData = lookupSnap.data() as {
        submissionId?: string;
        submittedAt?: string;
      };
      if (lookupData.submissionId) {
        const subSnap = await getDoc(doc(db, 'submissions', lookupData.submissionId));
        if (subSnap.exists()) {
          const subData = subSnap.data() as FirestoreSubmissionDoc;
          return {
            found: true,
            submissionId: subData.id,
            status: subData.status,
            submittedAt: subData.submittedAt,
            confirmedAt: subData.confirmedAt ?? null,
            officialTotal: subData.officialScores?.total ?? null,
            aiTotal: subData.aiScores?.total ?? null,
          };
        }
      }
    }
  } catch {
    // Fallback to Drive submissions mirror below
  }

  // Fallback: check fast server/client cache mirror only (never block student lookup for 52s)
  try {
    const { submissions } = await listDriveSubmissionsFromServer({ cacheOnly: true });
    const matched = submissions
      .map((s) => s as unknown as FirestoreSubmissionDoc)
      .filter(
        (s) =>
          normalizeClassCode(s.className) === cleanClass &&
          Number(s.studentId) === safeSid &&
          s.examId === cleanExamId
      )
      .sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''))[0];
    if (matched) {
      return {
        found: true,
        submissionId: matched.id,
        status: matched.status,
        submittedAt: matched.submittedAt,
        confirmedAt: matched.confirmedAt ?? null,
        officialTotal: matched.officialScores?.total ?? null,
        aiTotal: matched.aiScores?.total ?? null,
      };
    }
  } catch {
    // ignore
  }
  return { found: false };
}

export async function getPublicSubmissionFirestore(
  submissionId: string
): Promise<{ submission: SubmissionDetail }> {
  const driveCfg = loadLocalDriveConfig();
  let subData: FirestoreSubmissionDoc | null = null;
  let driveMirror: (FirestoreSubmissionDoc & { packagedPdfUrl?: string; pendingFirestoreSync?: boolean }) | null = null;

  try {
    const snap = await getDoc(doc(db, 'submissions', submissionId));
    if (snap.exists()) {
      subData = snap.data() as FirestoreSubmissionDoc;
    }
  } catch (err) {
    if (!isQuotaOrNetworkFirestoreError(err)) {
      handleFirestoreError(err, OperationType.GET, `submissions/${submissionId}`);
    }
  }

  if (!subData) {
    const rawDrive = await fetchDriveSubmissionById(submissionId);
    if (rawDrive) {
      driveMirror = rawDrive as unknown as FirestoreSubmissionDoc & {
        packagedPdfUrl?: string;
        pendingFirestoreSync?: boolean;
      };
      subData = driveMirror;
    }
  }

  if (!subData) {
    throw new Error('Không tìm thấy bài nộp này.');
  }

  let examFullText: string | undefined;
  if (subData.examId) {
    const cachedExam = readLocalExamDetail(subData.examId);
    if (cachedExam?.fullText) {
      examFullText = cachedExam.fullText;
    } else {
      try {
        const examSnap = await getDoc(doc(db, 'exams', subData.examId));
        if (examSnap.exists()) {
          examFullText = (examSnap.data() as FirestoreExamDoc).fullText || undefined;
        }
      } catch {
        // Non-fatal: student result view falls back cleanly
      }
    }
  }

  const hydratedImages = hydrateSubmissionAttachments(
    Array.isArray(subData.images) ? subData.images : [],
    driveCfg.webhookUrl
  );

  // Security gate: students MUST NEVER receive AI scores, AI feedback, or official scores
  // until the teacher has explicitly published the grades ('confirmed_published' or legacy 'confirmed').
  const isPublished = isSubmissionConfirmedStatus(subData.status);
  const gatedSubDoc: FirestoreSubmissionDoc = isPublished
    ? subData
    : {
        ...subData,
        aiResult: null,
        aiFeedback: null,
        teacherAdjustedResult: null,
        aiEssayScore: null,
        aiTotalScore: null,
        finalEssayScore: null,
        finalTotalScore: null,
        aiScores: { reading: null, paragraph: null, essay: null, total: null },
        officialScores: { reading: null, paragraph: null, essay: null, total: null },
        progressMessage: 'Đã nộp bài thành công — Giáo viên đang kiểm duyệt điểm.',
      };

  return {
    submission: mapSubmissionDetail(gatedSubDoc, {
      examFullText,
      hydratedImages,
      pendingFirestoreSync: Boolean(driveMirror?.pendingFirestoreSync),
    }),
  };
}

// ============================================================================
// 2. TEACHER / ADMIN OPERATIONS (Requires Firebase Google Auth)
// ============================================================================

const ADMIN_CATALOG_MEM_TTL_MS = 60_000;
let adminClassesMemCache: { ts: number; data: ClassInfo[] } | null = null;
let adminExamsMemCache: { ts: number; data: TeacherExam[] } | null = null;

function invalidateAdminCatalogCaches(): void {
  adminClassesMemCache = null;
  adminExamsMemCache = null;
  studentsByClassMemCache.clear();
}

async function fetchAllAdminClasses(): Promise<ClassInfo[]> {
  const now = Date.now();
  if (adminClassesMemCache && now - adminClassesMemCache.ts < ADMIN_CATALOG_MEM_TTL_MS) {
    return adminClassesMemCache.data;
  }
  try {
    const snap = await getDocs(query(collection(db, 'classes'), limit(150)));
    const classes = snap.docs
      .map((s) => mapClassDoc(s.data() as FirestoreClassDoc))
      .sort((a, b) => a.gradeLevel - b.gradeLevel || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    adminClassesMemCache = { ts: now, data: classes };
    return classes;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'classes');
  }
}

async function fetchAllAdminExams(): Promise<TeacherExam[]> {
  const now = Date.now();
  if (adminExamsMemCache && now - adminExamsMemCache.ts < ADMIN_CATALOG_MEM_TTL_MS) {
    return adminExamsMemCache.data;
  }
  let examDocs: FirestoreExamDoc[] = [];
  let rubricMap = new Map<string, FirestoreRubricDoc>();
  const visualMetaMap = new Map<string, ExamVisualMeta>();
  const localVisualMap = new Map<string, { pageCount: number }>();

  // Read cached Drive PDF metadata immediately (0ms) and warm in background without blocking UI
  for (const vm of getCachedExamVisualMetas()) {
    if (vm?.examId) visualMetaMap.set(vm.examId, vm);
  }

  try {
    const [examSnap, rubricSnap, localVisuals] = await Promise.all([
      getDocs(query(collection(db, 'exams'), limit(200))),
      getDocs(query(collection(db, 'examRubrics'), limit(200))),
      listExamVisualPdfs().catch(() => []),
    ]);
    examDocs = examSnap.docs.map((s) => s.data() as FirestoreExamDoc);
    for (const r of rubricSnap.docs) {
      const data = r.data() as FirestoreRubricDoc;
      rubricMap.set(data.examId || r.id, data);
    }
    for (const lv of localVisuals) {
      if (lv?.examId) localVisualMap.set(lv.examId, { pageCount: lv.pageCount });
    }
    // Non-blocking background refresh of Drive exam visual metadata
    void getCurrentTeacherIdToken()
      .then((idToken) => (idToken ? listExamVisualMetasFromServer(idToken) : []))
      .catch(() => []);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'exams');
  }

  const webhookUrl = loadLocalDriveConfig().webhookUrl;

  const exams = examDocs
    .sort((a, b) => a.gradeLevel - b.gradeLevel || a.examNumber - b.examNumber)
    .map((e) => {
      const rub = rubricMap.get(e.id);
      const vm = visualMetaMap.get(e.id);
      const lv = localVisualMap.get(e.id);
      const rawUrl = vm?.pdfUrl || null;
      const proxiedUrl =
        rawUrl && extractGoogleDriveFileId(rawUrl)
          ? toProxiedDriveFileUrl(rawUrl, webhookUrl)
          : rawUrl;
      return {
        ...mapPublicExamDoc(e),
        rubricText: rub?.rubricText || '',
        skillPrompt: rub?.skillPrompt || '',
        sourceFilename: e.sourceFilename || '',
        updatedAt: timestampToIso(e.updatedAt),
        hasVisualPdf: Boolean(vm || lv),
        visualPdfPageCount: vm?.pageCount || lv?.pageCount || undefined,
        visualPdfUrl: proxiedUrl,
        visualPdfFileId: vm?.pdfFileId ?? null,
        extractionMode: vm?.extractionMode,
      };
    });
  adminExamsMemCache = { ts: now, data: exams };
  return exams;
}

export interface BackgroundDriveSyncState {
  running: boolean;
  recoveredCount: number;
  driveOnlyCount: number;
  lastError: string | null;
  lastCompletedAt: number | null;
}

const ADMIN_SUBMISSIONS_CACHE_TTL_MS = 60_000;
const BG_DRIVE_SYNC_INTERVAL_MS = 180_000;
let adminSubmissionsMemCache: { ts: number; data: FirestoreSubmissionDoc[] } | null = null;
const memRecoveredDriveSubs = new Map<string, FirestoreSubmissionDoc>();
let bgDriveSyncLastRunMs = 0;
let bgDriveSyncInFlight: Promise<void> | null = null;
let bgDriveSyncState: BackgroundDriveSyncState = {
  running: false,
  recoveredCount: 0,
  driveOnlyCount: 0,
  lastError: null,
  lastCompletedAt: null,
};
const bgDriveSyncListeners = new Set<(recoveredCount: number) => void>();
const bgDriveSyncStateListeners = new Set<(state: BackgroundDriveSyncState) => void>();

function emitBgDriveSyncState(partial: Partial<BackgroundDriveSyncState>): void {
  bgDriveSyncState = { ...bgDriveSyncState, ...partial };
  for (const listener of bgDriveSyncStateListeners) {
    try {
      listener(bgDriveSyncState);
    } catch {
      // ignore UI listener errors
    }
  }
}

export function subscribeBackgroundDriveSync(
  listener: (recoveredCount: number) => void
): () => void {
  bgDriveSyncListeners.add(listener);
  return () => {
    bgDriveSyncListeners.delete(listener);
  };
}

export function subscribeBackgroundDriveSyncState(
  listener: (state: BackgroundDriveSyncState) => void
): () => void {
  bgDriveSyncStateListeners.add(listener);
  try {
    listener(bgDriveSyncState);
  } catch {
    // ignore
  }
  return () => {
    bgDriveSyncStateListeners.delete(listener);
  };
}

export function triggerBackgroundDriveCatchupNowFirestore(): void {
  bgDriveSyncLastRunMs = 0;
  const base = adminSubmissionsMemCache?.data || [];
  scheduleBackgroundDriveToFirestoreSync(base, { force: true });
}

const BG_DRIVE_SYNC_DONE_KEY = 'ltt_bg_drive_catchup_done_ts_v1';
const SUBMISSION_DETAIL_MEM_TTL_MS = 30_000;
const submissionDetailMemCache = new Map<
  string,
  { ts: number; result: { submission: SubmissionDetail; history: GradeHistoryEntry[] } }
>();

export function invalidateAdminSubmissionsCache(): void {
  adminSubmissionsMemCache = null;
  submissionDetailMemCache.clear();
}

function getSubmissionLifecycleRank(status: unknown): number {
  const s = String(status || '');
  if (isSubmissionConfirmedStatus(s as SubmissionStatus)) return 3;
  if (isSubmissionPendingReviewStatus(s as SubmissionStatus) || s === 'needs_teacher_review') return 2;
  return 1;
}

function backupSubmissionToDriveOnce(
  payload: Record<string, unknown>,
  options: { awaitDrive: boolean }
): Promise<boolean> {
  // Firebase-First default: enqueue into persistent auto-retrying background Drive backup queue
  if (!options.awaitDrive) {
    enqueueDriveBackup(payload);
    return Promise.resolve(true);
  }

  // Fallback path when Firestore failed: await immediate Drive backup AND enqueue on failure
  const cacheUpdate = mirrorSubmissionToDriveServer(payload, { skipDrivePut: true }).catch(() => ({
    ok: false,
  }));

  const runDriveBackup = async (): Promise<boolean> => {
    try {
      const directRes = await saveSubmissionMetaDirect(payload);
      if (directRes?.ok) {
        return true;
      }
    } catch {
      // Fallback to server proxy below
    }
    try {
      const proxyRes = await mirrorSubmissionToDriveServer(payload, { skipDrivePut: false });
      if (proxyRes?.ok) return true;
    } catch {
      // Enqueue for persistent retry below
    }
    enqueueDriveBackup(payload);
    return false;
  };

  return Promise.all([cacheUpdate, runDriveBackup()]).then(([, ok]) => ok);
}

function mergeSubmissionListsPreferBetter(
  primary: FirestoreSubmissionDoc[],
  secondary: Array<Record<string, unknown>>
): FirestoreSubmissionDoc[] {
  const byId = new Map<string, FirestoreSubmissionDoc>();
  for (const s of primary) {
    if (s && s.id) byId.set(s.id, s);
  }
  for (const raw of secondary) {
    const d = raw as unknown as FirestoreSubmissionDoc & { pendingFirestoreSync?: boolean };
    if (!d || !d.id) continue;
    const existing = byId.get(d.id);
    if (!existing) {
      byId.set(d.id, d);
      continue;
    }
    const existingRank = getSubmissionLifecycleRank(existing.status);
    const driveRank = getSubmissionLifecycleRank(d.status);
    if (driveRank > existingRank) {
      byId.set(d.id, d);
    } else if (driveRank === existingRank) {
      const driveTs = timestampToIso(d.updatedAt || d.confirmedAt || d.submittedAt);
      const existingTs = timestampToIso(existing.updatedAt || existing.confirmedAt || existing.submittedAt);
      if (d.pendingFirestoreSync || driveTs > existingTs) {
        byId.set(d.id, d);
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    (b.submittedAt || '').localeCompare(a.submittedAt || '')
  );
}

function applyRecoveredOverlay(baseList: FirestoreSubmissionDoc[]): FirestoreSubmissionDoc[] {
  if (memRecoveredDriveSubs.size === 0) return baseList;
  return mergeSubmissionListsPreferBetter(
    baseList,
    Array.from(memRecoveredDriveSubs.values()) as unknown as Array<Record<string, unknown>>
  );
}

function scheduleBackgroundDriveToFirestoreSync(
  currentFirestoreList: FirestoreSubmissionDoc[],
  options?: { force?: boolean }
): void {
  const now = Date.now();
  const force = Boolean(options?.force);
  if (bgDriveSyncInFlight) return;
  if (!force) {
    if (now - bgDriveSyncLastRunMs < BG_DRIVE_SYNC_INTERVAL_MS) return;
    // Skip automatic background Drive scan for 15 minutes after a clean catch-up so reloads stay pure Firebase-First
    if (typeof window !== 'undefined') {
      try {
        const lastDone = Number(window.localStorage.getItem(BG_DRIVE_SYNC_DONE_KEY) || '0');
        if (lastDone > 0 && now - lastDone < 15 * 60_000) {
          return;
        }
      } catch {
        // ignore storage errors
      }
    }
  }
  bgDriveSyncLastRunMs = now;
  emitBgDriveSyncState({ running: true, lastError: null });
  bgDriveSyncInFlight = (async () => {
    try {
      const cfg = loadLocalDriveConfig();
      const [driveOutcome, v3Pending] = await Promise.all([
        listDriveSubmissionsFromServer({ force }).catch(() => ({
          ok: false,
          submissions: [] as Array<Record<string, unknown>>,
          driveCount: 0,
          timedOutOrFailed: true,
        })),
        listPendingFirestoreSyncDirect(cfg.webhookUrl, cfg.backupWebhookUrl).catch(() => []),
      ]);

      const driveSubs = driveOutcome.submissions || [];
      if (driveSubs.length === 0 && v3Pending.length === 0) {
        emitBgDriveSyncState({
          running: false,
          lastError: driveOutcome.timedOutOrFailed
            ? 'Không thể rà soát Google Drive lúc này (mạng chậm hoặc quá giờ).'
            : null,
          lastCompletedAt: Date.now(),
        });
        return;
      }

      const latestBase = adminSubmissionsMemCache?.data || currentFirestoreList;
      const byId = new Map<string, FirestoreSubmissionDoc>();
      for (const s of latestBase) {
        if (s?.id) byId.set(s.id, s);
      }

      const candidates = new Map<string, Record<string, unknown>>();
      for (const entry of v3Pending) {
        const item = entry.data;
        const subId = String(item?.submissionId || item?.id || '').trim();
        if (subId) candidates.set(subId, { ...item, id: subId, _v3Queue: true });
      }
      for (const raw of driveSubs) {
        const subId = String((raw as { id?: unknown }).id || '').trim();
        if (subId && !candidates.has(subId)) {
          candidates.set(subId, raw);
        }
      }

      let recoveredCount = 0;
      let driveOnlyCount = 0;
      let firstPushError: string | null = null;
      const mergedUpdated: FirestoreSubmissionDoc[] = [];

      for (const [subId, rawItem] of candidates.entries()) {
        const item = rawItem as Record<string, unknown> & {
          pendingFirestoreSync?: boolean;
          _v3Queue?: boolean;
        };
        const existing = byId.get(subId);
        const existingRank = existing ? getSubmissionLifecycleRank(existing.status) : 0;
        const driveRank = getSubmissionLifecycleRank(item.status);
        const isV3 = Boolean(item._v3Queue);
        const needsPush =
          !existing ||
          driveRank > existingRank ||
          (Boolean(item.pendingFirestoreSync) && driveRank >= existingRank) ||
          isV3;
        if (!needsPush) continue;

        const cleanCopy: Record<string, unknown> = { ...item, id: subId };
        delete cleanCopy._v3Queue;
        const docForOverlay = cleanCopy as unknown as FirestoreSubmissionDoc;

        // Always keep visible in memory overlay so student submissions NEVER disappear
        memRecoveredDriveSubs.set(subId, docForOverlay);
        mergedUpdated.push(docForOverlay);
        if (!existing) driveOnlyCount++;

        try {
          const nowIso = new Date().toISOString();
          const payload = buildFirestoreSubmissionCreatePayload(
            { ...cleanCopy, pendingFirestoreSync: false },
            nowIso
          );
          const subRef = doc(db, 'submissions', subId);
          if (existing) {
            delete payload.id;
            delete payload.createdAt;
            await updateDoc(subRef, payload);
          } else {
            await setDoc(subRef, payload);
          }
          // Write submissionLookup separately so lookup issues never block saving the submission
          const lookupId = buildSubmissionLookupId(
            String(cleanCopy.className || ''),
            Number(cleanCopy.studentId) || 1,
            String(cleanCopy.examId || '')
          );
          try {
            await setDoc(doc(db, 'submissionLookup', lookupId), {
              id: lookupId,
              submissionId: subId,
              className: normalizeClassCode(String(cleanCopy.className || '')),
              studentId: Math.max(1, Math.round(Number(cleanCopy.studentId) || 1)),
              examId: String(cleanCopy.examId || ''),
              submittedAt: String(cleanCopy.submittedAt || nowIso),
              updatedAt: serverTimestamp(),
            });
          } catch (lookupErr) {
            console.warn('Background submissionLookup update skipped:', subId, lookupErr);
          }
          if (isV3) {
            await markSyncedFirestoreDirect(subId, cfg.webhookUrl, cfg.backupWebhookUrl).catch(
              () => {}
            );
          }
          recoveredCount++;
        } catch (pushErr) {
          const msg = pushErr instanceof Error ? pushErr.message : String(pushErr);
          console.warn('Background Drive->Firestore sync warning for', subId, msg);
          if (!firstPushError) firstPushError = msg;
        }
      }

      if (recoveredCount > 0 || mergedUpdated.length > 0) {
        const nextList = mergeSubmissionListsPreferBetter(
          adminSubmissionsMemCache?.data || currentFirestoreList,
          mergedUpdated as unknown as Array<Record<string, unknown>>
        );
        adminSubmissionsMemCache = { ts: Date.now(), data: nextList };
        for (const listener of bgDriveSyncListeners) {
          try {
            listener(Math.max(recoveredCount, driveOnlyCount));
          } catch {
            // ignore UI listener errors
          }
        }
      }

      const hasErrors = Boolean(firstPushError && recoveredCount < mergedUpdated.length);
      if (!hasErrors && typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(BG_DRIVE_SYNC_DONE_KEY, String(Date.now()));
        } catch {
          // ignore
        }
      }

      emitBgDriveSyncState({
        running: false,
        recoveredCount,
        driveOnlyCount,
        lastError: hasErrors
          ? `Đã hiển thị tạm ${mergedUpdated.length} bài từ Google Drive (${recoveredCount} bài đã lưu sang Firestore).`
          : null,
        lastCompletedAt: Date.now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('Background Drive sync failed:', msg);
      emitBgDriveSyncState({
        running: false,
        lastError: 'Không thể rà soát ngầm Google Drive lúc này.',
        lastCompletedAt: Date.now(),
      });
    } finally {
      bgDriveSyncInFlight = null;
    }
  })();
}

async function fetchAllAdminSubmissions(): Promise<FirestoreSubmissionDoc[]> {
  const now = Date.now();
  if (adminSubmissionsMemCache && now - adminSubmissionsMemCache.ts < ADMIN_SUBMISSIONS_CACHE_TTL_MS) {
    return applyRecoveredOverlay(adminSubmissionsMemCache.data);
  }

  // Fast primary read: lightweight text/metadata stored in Firestore (~0.2-0.5s)
  let firestoreList: FirestoreSubmissionDoc[] = [];
  let firestoreFailed = false;
  try {
    const snap = await getDocs(query(collection(db, 'submissions'), limit(500)));
    firestoreList = snap.docs.map((s) => s.data() as FirestoreSubmissionDoc);
  } catch (err) {
    if (!isQuotaOrNetworkFirestoreError(err)) {
      handleFirestoreError(err, OperationType.LIST, 'submissions');
    }
    firestoreFailed = true;
  }

  if (!firestoreFailed && firestoreList.length > 0) {
    // Clean up overlay entries that are now confirmed present in Firestore with equal/better rank
    for (const fsDoc of firestoreList) {
      const overlay = memRecoveredDriveSubs.get(fsDoc.id);
      if (overlay && getSubmissionLifecycleRank(fsDoc.status) >= getSubmissionLifecycleRank(overlay.status)) {
        memRecoveredDriveSubs.delete(fsDoc.id);
      }
    }
    const merged = applyRecoveredOverlay(firestoreList).sort((a, b) =>
      (b.submittedAt || '').localeCompare(a.submittedAt || '')
    );
    adminSubmissionsMemCache = { ts: now, data: merged };
    // Non-blocking background safety net: catch any Drive-only submissions into Firestore
    scheduleBackgroundDriveToFirestoreSync(merged);
    return merged;
  }

  // Fallback only when Firestore failed or is completely empty (e.g. cold migration)
  const driveOutcome = await listDriveSubmissionsFromServer().catch(() => ({
    ok: false,
    submissions: [] as Array<Record<string, unknown>>,
    driveCount: 0,
    timedOutOrFailed: true,
  }));
  const driveList = driveOutcome.submissions || [];

  if (firestoreFailed && driveList.length === 0 && memRecoveredDriveSubs.size === 0) {
    throw new Error('Không thể tải danh sách bài nộp từ Firestore hoặc Google Drive.');
  }

  const merged = applyRecoveredOverlay(mergeSubmissionListsPreferBetter(firestoreList, driveList));
  if (merged.length > 0) {
    adminSubmissionsMemCache = { ts: now, data: merged };
    if (!firestoreFailed && driveList.length > 0) {
      scheduleBackgroundDriveToFirestoreSync(merged);
    }
  }
  return merged;
}

async function buildIntegrityReportFirestore(): Promise<IntegrityReport> {
  const [settings, classes, exams] = await Promise.all([
    getSettingsDoc(),
    fetchAllAdminClasses(),
    fetchAllAdminExams(),
  ]);

  const isExamValidWithContent = (e: TeacherExam) =>
    Boolean(e.isValid) ||
    (e.fullText || '').trim().length >= 50 ||
    e.questions.some((q) => (q.promptText || '').trim().length > 0);
  const validExamsCount = exams.filter(isExamValidWithContent).length;
  const rubricsExtracted = exams.filter((e) => e.hasRubric || e.rubricText.trim().length > 0).length;
  const c7A5 = classes.find((c) => c.name === '7A5');
  const c7A6 = classes.find((c) => c.name === '7A6');
  const totalStudents = classes.reduce((sum, c) => sum + c.studentCount, 0);

  const issues: IntegrityIssue[] = [];
  if (validExamsCount === 0) {
    issues.push({
      severity: 'error',
      code: 'NO_VALID_EXAMS',
      message: 'Chưa có đề ôn luyện nào hợp lệ trong Firebase Firestore. Vui lòng tải tệp Word đề hoặc thêm đề thủ công.',
    });
  }
  if (totalStudents === 0) {
    issues.push({
      severity: 'warning',
      code: 'NO_STUDENTS',
      message: 'Chưa có danh sách học sinh trong các lớp. Vẫn có thể kích hoạt để xem và làm thử đề, nhưng cô/thầy cần tải tệp Excel danh sách lớp để thu bài nộp chính thức.',
    });
  }
  if (validExamsCount > 0 && rubricsExtracted < validExamsCount) {
    issues.push({
      severity: 'warning',
      code: 'MISSING_SOME_RUBRICS',
      message: `Có ${validExamsCount - rubricsExtracted} đề chưa có hướng dẫn chấm kèm theo.`,
    });
  }
  for (const w of settings.importWarnings || []) {
    issues.push({ severity: 'warning', code: 'IMPORT_WARNING', message: w });
  }

  const isReadyForActivation = validExamsCount > 0;

  return {
    examsExtracted: exams.length,
    validExamsCount,
    rubricsExtracted,
    declaredExamCountInTitle: settings.declaredExamCountInTitle ?? null,
    students7A5: c7A5?.studentCount || 0,
    students7A6: c7A6?.studentCount || 0,
    classes,
    wordFilename: settings.wordFilename || null,
    excel7A5Filename: c7A5?.sourceFilename || null,
    excel7A6Filename: c7A6?.sourceFilename || null,
    isReadyForActivation,
    isConfirmedActive: Boolean(settings.isActive),
    confirmedAt: settings.confirmedAt || null,
    confirmedBy: settings.confirmedBy || null,
    issues,
  };
}

export async function getTeacherDashboardFirestore() {
  const [integrity, submissions] = await Promise.all([
    buildIntegrityReportFirestore(),
    fetchAllAdminSubmissions(),
  ]);

  const totalStudents = integrity.classes.reduce((sum, c) => sum + c.studentCount, 0);
  const confirmedCount = submissions.filter((s) => isSubmissionConfirmedStatus(s.status)).length;
  const ungradedList = submissions.filter((s) => !isSubmissionConfirmedStatus(s.status));
  const awaitingConfirmationCount = submissions.filter((s) =>
    isSubmissionPendingReviewStatus(s.status)
  ).length;
  const aiGradedCount = submissions.filter(
    (s) =>
      (s.aiTotalScore !== null && s.aiTotalScore !== undefined) ||
      (s.aiScores?.total !== null && s.aiScores?.total !== undefined)
  ).length;

  return {
    integrity,
    kpis: {
      students7A5: integrity.students7A5,
      students7A6: integrity.students7A6,
      totalStudents,
      totalSubmissions: submissions.length,
      gradingCount: 0,
      aiGradedCount,
      awaitingConfirmationCount,
      confirmedCount,
      ungradedCount: ungradedList.length,
    },
    congestedSubmissions: [],
    ungradedSubmissions: ungradedList.map((s) => {
      const activeRes = s.teacherAdjustedResult || s.aiResult;
      const alertInfo = extractIntegrityAlert({
        ocrWarnings: [
          ...(s.ocrResult?.warnings || []),
          ...(activeRes?.ocr?.warnings || []),
        ],
        mistakes: activeRes?.summary?.mistakes,
        questionImprovements: activeRes?.questions?.map((q) => q.improvements),
      });
      return {
        id: s.id,
        student_name: s.studentName,
        class_name: s.className,
        exam_id: s.examId,
        exam_title: s.examTitle,
        status: s.status,
        ai_score_total: s.aiTotalScore ?? s.aiScores?.total ?? null,
        official_score_total: s.finalTotalScore ?? s.officialScores?.total ?? null,
        submitted_at: s.submittedAt,
        confirmed_at: s.teacherConfirmedAt ?? s.confirmedAt ?? null,
        pending_image_count: Number(s.pendingImageCount) || 0,
        error_message: s.errorMessage ?? null,
        needs_teacher_review: Boolean(s.needsTeacherReview || alertInfo.hasAlert),
        review_reason: s.reviewReason ?? (alertInfo.hasAlert ? alertInfo.shortLabel : null),
        confidence: s.aiFeedback?.confidence ?? null,
        has_ai_alert: alertInfo.hasAlert,
        integrity_alert_label: alertInfo.hasAlert ? alertInfo.shortLabel : null,
      };
    }),
    recentSubmissions: submissions.slice(0, 20).map((s) => {
      const activeRes = s.teacherAdjustedResult || s.aiResult;
      const alertInfo = extractIntegrityAlert({
        ocrWarnings: [
          ...(s.ocrResult?.warnings || []),
          ...(activeRes?.ocr?.warnings || []),
        ],
        mistakes: activeRes?.summary?.mistakes,
        questionImprovements: activeRes?.questions?.map((q) => q.improvements),
      });
      return {
        id: s.id,
        student_name: s.studentName,
        class_name: s.className,
        exam_id: s.examId,
        exam_title: s.examTitle,
        status: s.status,
        ai_score_total: s.aiTotalScore ?? s.aiScores?.total ?? null,
        official_score_total: s.finalTotalScore ?? s.officialScores?.total ?? null,
        submitted_at: s.submittedAt,
        confirmed_at: s.teacherConfirmedAt ?? s.confirmedAt ?? null,
        ai_retry_pending: false,
        ai_retry_count: 0,
        next_ai_retry_at: null,
        pending_image_count: Number(s.pendingImageCount) || 0,
        error_message: s.errorMessage ?? null,
        needs_teacher_review: Boolean(s.needsTeacherReview || alertInfo.hasAlert),
        review_reason: s.reviewReason ?? (alertInfo.hasAlert ? alertInfo.shortLabel : null),
        confidence: s.aiFeedback?.confidence ?? null,
        has_ai_alert: alertInfo.hasAlert,
        integrity_alert_label: alertInfo.hasAlert ? alertInfo.shortLabel : null,
      };
    }),
  };
}

export async function listTeacherExamsFirestore(): Promise<{ exams: TeacherExam[] }> {
  const exams = await fetchAllAdminExams();
  return { exams };
}

export async function createClassFirestore(
  rawName: string,
  rawGradeLevel?: number
): Promise<{ classes: ClassInfo[] }> {
  const name = normalizeClassCode(rawName);
  if (name.length < 2) {
    throw new Error('Tên lớp phải gồm ít nhất 2 ký tự (ví dụ: 6A1, 7A5, 8A2, 9A1).');
  }
  const gradeLevel = normalizeGradeLevel(rawGradeLevel, inferGradeLevelFromClassName(name));
  const existingClasses = await fetchAllAdminClasses();
  const already = existingClasses.find((c) => c.name === name);

  try {
    if (already) {
      await updateDoc(doc(db, 'classes', name), {
        gradeLevel,
        updatedAt: serverTimestamp(),
      });
    } else {
      const nextSort =
        existingClasses.reduce((max, c) => Math.max(max, c.sortOrder || 0), 0) + 1;
      await setDoc(doc(db, 'classes', name), {
        name,
        gradeLevel,
        sortOrder: nextSort,
        sourceFilename: null,
        studentCount: 0,
        isPublic: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `classes/${name}`);
  }

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'class_created', 'class', name, {
    gradeLevel,
  });

  const classes = await fetchAllAdminClasses();
  return { classes };
}

export async function deleteClassFirestore(className: string): Promise<{ ok: boolean }> {
  const cleanClass = normalizeClassCode(className);
  try {
    // 1. Delete all students belonging to this class (bounded paginated chunks)
    while (true) {
      const stuSnap = await getDocs(
        query(collection(db, 'students'), where('className', '==', cleanClass), limit(300))
      );
      if (stuSnap.empty) break;
      const batch = writeBatch(db);
      for (const s of stuSnap.docs) {
        batch.delete(s.ref);
      }
      await batch.commit();
      if (stuSnap.docs.length < 300) break;
    }

    // 2. Delete submissions (and subcollections) belonging to this class
    while (true) {
      const subSnap = await getDocs(
        query(collection(db, 'submissions'), where('className', '==', cleanClass), limit(100))
      );
      if (subSnap.empty) break;
      for (const subDoc of subSnap.docs) {
        const [imgSnap, privSnap] = await Promise.all([
          getDocs(query(collection(db, 'submissions', subDoc.id, 'pendingImages'), limit(100))),
          getDocs(query(collection(db, 'submissions', subDoc.id, 'private'), limit(20))),
        ]);
        const subBatch = writeBatch(db);
        for (const img of imgSnap.docs) subBatch.delete(img.ref);
        for (const priv of privSnap.docs) subBatch.delete(priv.ref);
        subBatch.delete(subDoc.ref);
        await subBatch.commit();
      }
      if (subSnap.docs.length < 100) break;
    }

    // 3. Delete the class document itself
    await deleteDoc(doc(db, 'classes', cleanClass));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `classes/${cleanClass}`);
  }

  invalidatePublicStatusCache();
  invalidateAdminSubmissionsCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'class_deleted', 'class', cleanClass);
  return { ok: true };
}

export async function listClassStudentsAdminFirestore(
  className: string
): Promise<{ students: StudentRecord[] }> {
  return getPublicStudentsByClassFirestore(className);
}

export async function importStudentsExcelFirestore(
  className: string,
  formData: FormData
): Promise<{ importedCount: number; warnings: string[] }> {
  const cleanClass = normalizeClassCode(className);
  formData.set('className', cleanClass);

  const parsed = await rawServerJson<{
    students: Array<{ orderIndex: number; fullName: string }>;
    warnings: string[];
    sourceFilename: string;
  }>('/api/ai/parse-students', {
    method: 'POST',
    body: formData,
  });

  const classRef = doc(db, 'classes', cleanClass);
  const classSnap = await getDoc(classRef);
  const gradeLevel = classSnap.exists()
    ? normalizeGradeLevel((classSnap.data() as FirestoreClassDoc).gradeLevel, inferGradeLevelFromClassName(cleanClass))
    : inferGradeLevelFromClassName(cleanClass);

  // Delete old students of this class first in its own batch (so Firestore rules evaluate
  // new student writes as CREATE rather than UPDATE against old immutable fields), then
  // upsert the class document and insert the fresh student list in a second batch.
  try {
    const oldSnap = await getDocs(
      query(collection(db, 'students'), where('className', '==', cleanClass), limit(250))
    );
    if (!oldSnap.empty) {
      const deleteBatch = writeBatch(db);
      for (const oldDoc of oldSnap.docs) {
        deleteBatch.delete(oldDoc.ref);
      }
      await deleteBatch.commit();
    }

    const writeStudentsBatch = writeBatch(db);
    if (classSnap.exists()) {
      writeStudentsBatch.update(classRef, {
        studentCount: Math.min(200, parsed.students.length),
        sourceFilename: clampOptStr(parsed.sourceFilename, 255),
        updatedAt: serverTimestamp(),
      });
    } else {
      writeStudentsBatch.set(classRef, {
        name: cleanClass,
        gradeLevel,
        sortOrder: 10,
        sourceFilename: clampOptStr(parsed.sourceFilename, 255),
        studentCount: Math.min(200, parsed.students.length),
        isPublic: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    const batchStamp = Date.now();
    const baseId = Math.floor(batchStamp / 1000) * 1000;
    const limitedStudents = parsed.students.slice(0, 200);
    limitedStudents.forEach((stu, idx) => {
      const orderIdx = Math.max(1, Math.min(200, Number(stu.orderIndex) || idx + 1));
      const numericId = ((baseId + idx + 1) % 900000000) + 1000;
      const stuDocId = `${cleanClass}_${batchStamp}_${idx + 1}`;
      writeStudentsBatch.set(doc(db, 'students', stuDocId), {
        numericId,
        className: cleanClass,
        gradeLevel,
        orderIndex: orderIdx,
        fullName: clampStr(stu.fullName.trim() || `Học sinh ${orderIdx}`, 120),
        isPublic: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

    await writeStudentsBatch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `classes/${cleanClass}`);
  }

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'students_imported_excel', 'class', cleanClass, {
    importedCount: parsed.students.length,
    filename: parsed.sourceFilename,
  });

  return {
    importedCount: parsed.students.length,
    warnings: parsed.warnings || [],
  };
}

export async function addStudentFirestore(
  className: string,
  body: { fullName: string; orderIndex?: number }
): Promise<{ student: StudentRecord }> {
  const cleanClass = normalizeClassCode(className);
  const fullName = clampStr((body.fullName || '').trim(), 120);
  if (!fullName) throw new Error('Vui lòng nhập họ và tên học sinh.');

  const classSnap = await getDoc(doc(db, 'classes', cleanClass));
  if (!classSnap.exists()) throw new Error(`Lớp ${cleanClass} chưa tồn tại.`);
  const classData = classSnap.data() as FirestoreClassDoc;

  const existing = await getPublicStudentsByClassFirestore(cleanClass);
  const orderIndex = Math.max(
    1,
    Math.min(
      200,
      Number(body.orderIndex) ||
        existing.students.reduce((m, s) => Math.max(m, s.orderIndex), 0) + 1
    )
  );
  const numericId = (Math.floor(Date.now() / 10) % 800000000) + 1000;
  const stuDocId = `${cleanClass}_${numericId}`;

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'students', stuDocId), {
      numericId,
      className: cleanClass,
      gradeLevel: normalizeGradeLevel(classData.gradeLevel, inferGradeLevelFromClassName(cleanClass)),
      orderIndex,
      fullName,
      isPublic: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'classes', cleanClass), {
      studentCount: Math.min(200, existing.students.length + 1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `students/${stuDocId}`);
  }

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  return {
    student: {
      id: numericId,
      className: cleanClass,
      orderIndex,
      fullName,
    },
  };
}

export async function updateStudentFirestore(
  studentNumericId: number,
  body: { fullName?: string; orderIndex?: number; className?: string }
): Promise<{ ok: boolean }> {
  try {
    const snap = await getDocs(
      query(collection(db, 'students'), where('numericId', '==', Number(studentNumericId)), limit(1))
    );
    if (snap.empty) throw new Error('Không tìm thấy học sinh.');
    const docSnap = snap.docs[0];
    const current = docSnap.data() as FirestoreStudentDoc;
    await updateDoc(docSnap.ref, {
      fullName: clampStr((body.fullName ?? current.fullName).trim(), 120),
      orderIndex: Math.max(1, Math.min(200, Number(body.orderIndex ?? current.orderIndex) || 1)),
      updatedAt: serverTimestamp(),
    });
    invalidatePublicStatusCache();
    void publishPublicCatalogSnapshotFirestore();
    return { ok: true };
  } catch (err) {
    if (err instanceof Error && err.message.includes('Không tìm thấy')) throw err;
    handleFirestoreError(err, OperationType.UPDATE, `students/${studentNumericId}`);
  }
}

export async function deleteStudentFirestore(studentNumericId: number): Promise<{ ok: boolean }> {
  try {
    const snap = await getDocs(
      query(collection(db, 'students'), where('numericId', '==', Number(studentNumericId)), limit(1))
    );
    if (snap.empty) return { ok: true };
    const docSnap = snap.docs[0];
    const current = docSnap.data() as FirestoreStudentDoc;
    const classRef = doc(db, 'classes', current.className);
    const classSnap = await getDoc(classRef);

    const batch = writeBatch(db);
    batch.delete(docSnap.ref);
    if (classSnap.exists()) {
      const cnt = Math.max(0, Number((classSnap.data() as FirestoreClassDoc).studentCount || 1) - 1);
      batch.update(classRef, {
        studentCount: cnt,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    invalidatePublicStatusCache();
    void publishPublicCatalogSnapshotFirestore();
    return { ok: true };
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `students/${studentNumericId}`);
  }
}

type ParsedExamsApiPayload = {
  exams: Array<{
    id: string;
    gradeLevel: number;
    examNumber: number;
    title: string;
    fullText: string;
    readingPassage: string;
    questions: ExamQuestion[];
    isValid: boolean;
    hasRubric: boolean;
    rubricText: string;
    encryptedRubric: string;
    sourceFilename: string;
  }>;
  declaredExamCountInTitle: number | null;
  warnings: string[];
  wordFilename: string;
  analysisMode?: 'ai' | 'fallback';
  extractionMode?: 'xml' | 'xml_plus_visual_pdf' | 'visual_pdf';
  aiSummary?: string;
};

export async function importExamsDocxFirestore(formData: FormData): Promise<{
  gradeLevel: number;
  extractedCount: number;
  rubricsCount: number;
  analysisMode: 'ai' | 'fallback';
  extractionMode?: 'xml' | 'xml_plus_visual_pdf' | 'visual_pdf';
  visualPdfPageCount?: number;
  visualPdfSaved?: boolean;
  importMode?: 'append' | 'overwrite';
  remappedCount?: number;
  aiSummary: string;
  warnings: string[];
}> {
  const gradeLevel = normalizeGradeLevel(formData.get('gradeLevel'), 7);
  const rawImportMode = String(formData.get('importMode') || 'append').trim().toLowerCase();
  const importMode: 'append' | 'overwrite' = rawImportMode === 'overwrite' ? 'overwrite' : 'append';
  const uploadedFile = formData.get('file');
  const uploadedFilename =
    uploadedFile && typeof uploadedFile === 'object' && 'name' in uploadedFile
      ? String((uploadedFile as File).name || 'de-toan.docx')
      : 'de-toan.docx';
  const isDocxFile = /\.docx$/i.test(uploadedFilename);
  const isPdfFile = /\.pdf$/i.test(uploadedFilename);
  const warningsExtra: string[] = [];

  // Build dual-format visual Image-PDF of the exam + answer key in browser before sending to server AI
  let visualDoc: ExamDocumentVisualBuildResult | null = null;
  let didAttachVisualPdf = false;
  const isVercelHost =
    typeof window !== 'undefined' && /\.vercel\.app$/i.test(window.location.hostname);
  const maxServerPayloadBytes = isVercelHost ? 3.5 * 1024 * 1024 : 18 * 1024 * 1024;
  const baseFileSize = uploadedFile instanceof Blob ? uploadedFile.size : 0;

  if (uploadedFile instanceof File && (isDocxFile || isPdfFile)) {
    try {
      const { prepareExamVisualDocument } = await import('./examDocumentVisualBuilder.ts');
      visualDoc = await prepareExamVisualDocument(uploadedFile);
      const visualSize = visualDoc.visualPdfBlob?.size || 0;
      if (visualDoc.visualPdfBlob && baseFileSize + visualSize <= maxServerPayloadBytes) {
        formData.append('visualPdf', visualDoc.visualPdfBlob, visualDoc.visualPdfFileName);
        didAttachVisualPdf = true;
      } else if (visualDoc.visualPdfBlob && isVercelHost) {
        warningsExtra.push(
          'Bản ảnh PDF đề gốc lớn hơn giới hạn tải máy chủ Vercel (~4,5 MB) nên đã được lưu cục bộ trên máy & Google Drive để chấm AI; máy chủ chỉ tách từ tệp gốc nhẹ hơn.'
        );
      }
      formData.append('needsDeepPdfRead', String(visualDoc.needsDeepPdfRead));
    } catch (visErr) {
      warningsExtra.push(
        `Chưa dựng được bản ảnh PDF đề thi cục bộ (${visErr instanceof Error ? visErr.message : 'lỗi trình duyệt'}); hệ thống vẫn tiếp tục trích xuất LaTeX.`
      );
    }
  }

  let parsed!: ParsedExamsApiPayload;
  try {
    parsed = await rawServerJson<ParsedExamsApiPayload>('/api/ai/parse-exams', {
      method: 'POST',
      body: formData,
    });
  } catch (err) {
    let activeErr: unknown = err;

    // If the server rejected the payload as too large (413) while visualPdf was attached,
    // immediately retry with only the original Word/PDF file.
    if (
      activeErr instanceof ServerJsonError &&
      activeErr.status === 413 &&
      didAttachVisualPdf &&
      uploadedFile instanceof Blob
    ) {
      const slimForm = new FormData();
      slimForm.append('file', uploadedFile, uploadedFilename);
      slimForm.append('gradeLevel', String(gradeLevel));
      if (visualDoc) {
        slimForm.append('needsDeepPdfRead', String(visualDoc.needsDeepPdfRead));
      }
      try {
        parsed = await rawServerJson<ParsedExamsApiPayload>('/api/ai/parse-exams', {
          method: 'POST',
          body: slimForm,
        });
        warningsExtra.push(
          'Đã tự động gửi lại tệp gốc không kèm bản ảnh PDF nặng để tránh lỗi dung lượng 413; bản ảnh PDF vẫn được giữ đầy đủ cho bước chấm AI.'
        );
        activeErr = null;
      } catch (retryErr) {
        activeErr = retryErr;
      }
    }

    if (activeErr !== null) {
      const canFallbackToBrowserDocx =
        activeErr instanceof NonJsonApiError ||
        (activeErr instanceof ServerJsonError &&
          !activeErr.aiStatus &&
          (activeErr.status === 404 ||
            activeErr.status === 405 ||
            activeErr.status === 413 ||
            activeErr.status >= 500)) ||
        (activeErr instanceof TypeError && !('status' in activeErr));

      if (canFallbackToBrowserDocx) {
        if (isDocxFile && uploadedFile instanceof Blob) {
          const { parseExamsFromDocxClient } = await import('./docxClientParser.ts');
          parsed = await parseExamsFromDocxClient(uploadedFile, uploadedFilename, gradeLevel);
          if (activeErr instanceof ServerJsonError && activeErr.status === 413) {
            warningsExtra.push(
              'Tệp Word vượt giới hạn tải máy chủ (~4,5 MB) nên hệ thống đã tự tách trực tiếp trên trình duyệt và giữ nguyên toàn bộ công thức OMML.'
            );
          }
        } else if (isPdfFile) {
          throw new Error(
            activeErr instanceof ServerJsonError && activeErr.status === 413
              ? 'Tệp PDF vượt quá giới hạn tải của máy chủ (~4,5 MB trên Vercel). Cô/thầy vui lòng nén nhẹ tệp PDF hoặc tải lên tệp Word (.docx) để hệ thống tách trực tiếp ngay trên trình duyệt.'
              : 'Trích xuất PDF cần máy chủ AI (/api/ai/parse-exams). Trên bản xem trước tĩnh hoặc khi máy chủ AI tạm gián đoạn, cô/thầy vui lòng tải tệp Word (.docx) để hệ thống đọc trực tiếp công thức OMML và tách đề ngay.'
          );
        } else {
          throw activeErr;
        }
      } else {
        throw activeErr;
      }
    }
  }

  if (!parsed || !Array.isArray(parsed.exams) || parsed.exams.length === 0) {
    throw new Error(
      parsed?.warnings?.[0] || 'Không trích xuất được đề nào từ tệp đã tải lên.'
    );
  }

  // Extract real embedded images from uploaded .docx and replace [HÌNH ẢNH MINH HỌA #N] markers
  // in place so the exam structure remains unchanged while images appear at their exact positions.
  if (isDocxFile && uploadedFile instanceof Blob) {
    const IMAGE_PLACEHOLDER_RE = /\[HÌNH\s+ẢNH\s+MINH\s+HỌA\s*#\s*(\d+)\]/gi;
    const referencedIndices = new Set<number>();
    const collectRefs = (text: string | undefined) => {
      if (!text) return;
      IMAGE_PLACEHOLDER_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMAGE_PLACEHOLDER_RE.exec(text)) !== null) {
        const idx = Number(match[1]);
        if (Number.isInteger(idx) && idx > 0) {
          referencedIndices.add(idx);
        }
      }
    };

    for (const exam of parsed.exams) {
      collectRefs(exam.fullText);
      collectRefs(exam.readingPassage);
      if (Array.isArray(exam.questions)) {
        for (const q of exam.questions) {
          collectRefs(q?.promptText);
        }
      }
    }

    if (referencedIndices.size > 0) {
      try {
        const { extractTextWithOmmlFromDocxBytes } = await import('./ommlCore.ts');
        const docxBytes = new Uint8Array(await uploadedFile.arrayBuffer());
        const ommlInfo = await extractTextWithOmmlFromDocxBytes(docxBytes);
        const imageMap = new Map(
          (ommlInfo.embeddedImages || []).map((img) => [img.index, img])
        );

        const uint8ToBase64 = (bytes: Uint8Array): string => {
          const chunkSize = 0x8000;
          let binary = '';
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
          }
          return btoa(binary);
        };
        const extFromMime = (mimeType: string): string => {
          if (/jpeg|jpg/i.test(mimeType)) return 'jpg';
          if (/webp/i.test(mimeType)) return 'webp';
          if (/gif/i.test(mimeType)) return 'gif';
          return 'png';
        };

        const driveConfig = loadLocalDriveConfig();
        const canUploadDrive = isValidGoogleDriveWebhookUrl(driveConfig.webhookUrl);
        const safeStem = uploadedFilename
          .replace(/\.[^.]+$/, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .slice(0, 48) || `de_khoi_${gradeLevel}`;

        const resolvedUrls = new Map<number, string>();
        let failedCount = 0;
        let driveUploadedCount = 0;
        let inlineFallbackCount = 0;

        for (const idx of Array.from(referencedIndices).sort((a, b) => a - b)) {
          const img = imageMap.get(idx);
          if (!img || !img.bytes || img.bytes.length === 0) {
            failedCount++;
            continue;
          }
          const mimeType = img.mimeType || 'image/png';
          const base64Data = uint8ToBase64(img.bytes);
          let resolvedUrl = '';

          if (canUploadDrive && img.bytes.length <= 2.5 * 1024 * 1024) {
            try {
              const up = await uploadImageToGoogleDrive({
                webhookUrl: driveConfig.webhookUrl,
                base64Data,
                mimeType,
                fileName: `${safeStem}_fig_${idx}.${extFromMime(mimeType)}`,
                className: `Khoi_${gradeLevel}`,
                folder: '04_DeThi_HinhMinhHoa',
              });
              const proxied = toProxiedDriveImageUrl(
                up.url || `https://lh3.googleusercontent.com/d/${up.fileId}`,
                driveConfig.webhookUrl
              );
              if (proxied) {
                resolvedUrl = proxied;
                driveUploadedCount++;
              }
            } catch {
              // Fall back to compact inline data URI below when possible
            }
          }

          if (!resolvedUrl && img.bytes.length <= 30 * 1024) {
            resolvedUrl = `data:${mimeType};base64,${base64Data}`;
            inlineFallbackCount++;
          }

          if (resolvedUrl) {
            resolvedUrls.set(idx, resolvedUrl);
          } else {
            failedCount++;
          }
        }

        const replacePlaceholdersSafely = (text: string, maxLen: number): string => {
          if (!text || resolvedUrls.size === 0) return text;
          const next = text.replace(IMAGE_PLACEHOLDER_RE, (fullMatch, numStr: string) => {
            const idx = Number(numStr);
            const url = resolvedUrls.get(idx);
            if (!url) return fullMatch;
            return `![Hình minh họa ${idx}](${url})`;
          });
          // Never overflow Firestore field clampStr limits (would truncate base64 data URIs)
          if (next.length <= maxLen) return next;
          // Try replacing only non-data URLs so short Drive proxy links still work
          return text.replace(IMAGE_PLACEHOLDER_RE, (fullMatch, numStr: string) => {
            const idx = Number(numStr);
            const url = resolvedUrls.get(idx);
            if (!url || url.startsWith('data:')) return fullMatch;
            return `![Hình minh họa ${idx}](${url})`;
          });
        };

        if (resolvedUrls.size > 0) {
          for (const exam of parsed.exams) {
            exam.fullText = replacePlaceholdersSafely(exam.fullText || '', 48500);
            exam.readingPassage = replacePlaceholdersSafely(exam.readingPassage || '', 33500);
            if (Array.isArray(exam.questions)) {
              for (const q of exam.questions) {
                if (q && typeof q.promptText === 'string') {
                  q.promptText = replacePlaceholdersSafely(q.promptText, 7800);
                }
              }
            }
          }
        }

        if (driveUploadedCount > 0 || inlineFallbackCount > 0) {
          warningsExtra.push(
            `Đã chèn ${driveUploadedCount + inlineFallbackCount} hình ảnh minh họa thật từ tệp Word đúng vị trí` +
              (driveUploadedCount > 0 ? ` (${driveUploadedCount} ảnh lưu Google Drive)` : '') +
              '.'
          );
        }
        if (failedCount > 0) {
          warningsExtra.push(
            `Có ${failedCount} hình minh họa chưa thể tải/nhúng trực tiếp (${canUploadDrive ? 'ảnh quá lớn hoặc lỗi mạng Google Drive' : 'chưa cấu hình Google Drive cho ảnh lớn > 30 KB'}).`
          );
        }
      } catch (imgErr) {
        warningsExtra.push(
          `Chưa trích xuất được hình ảnh minh họa từ tệp Word (${imgErr instanceof Error ? imgErr.message : 'lỗi không xác định'}).`
        );
      }
    }
  }

  // In default 'append' mode, never overwrite existing exams in this grade level:
  // remap any colliding examNumber/id to the next unused exam number & fresh id.
  let remappedCount = 0;
  if (importMode === 'append') {
    const existingSnap = await getDocs(
      query(collection(db, 'exams'), where('gradeLevel', '==', gradeLevel))
    );
    const usedIds = new Set<string>();
    const usedNumbers = new Set<number>();
    let maxNum = 0;
    existingSnap.forEach((docSnap) => {
      usedIds.add(docSnap.id);
      const data = docSnap.data();
      const num = Number(data?.examNumber);
      if (Number.isFinite(num) && num >= 1) {
        usedNumbers.add(Math.floor(num));
        if (num > maxNum) maxNum = Math.floor(num);
      }
    });

    const allocateNextExamSlot = (): { examNumber: number; id: string } => {
      let candidateNum = Math.max(1, maxNum + 1);
      while (usedNumbers.has(candidateNum) && candidateNum < 50) {
        candidateNum += 1;
      }
      if (usedNumbers.has(candidateNum)) {
        for (let n = 1; n <= 50; n += 1) {
          if (!usedNumbers.has(n)) {
            candidateNum = n;
            break;
          }
        }
      }
      const numStr = String(Math.min(50, candidateNum)).padStart(2, '0');
      let candidateId = gradeLevel === 7 ? `de-${numStr}` : `k${gradeLevel}-de-${numStr}`;
      if (usedIds.has(candidateId)) {
        const suffix = Math.random().toString(36).slice(2, 6);
        candidateId = `${candidateId}-${Date.now().toString(36)}-${suffix}`;
      }
      usedNumbers.add(candidateNum);
      usedIds.add(candidateId);
      if (candidateNum > maxNum) maxNum = candidateNum;
      return { examNumber: Math.min(50, candidateNum), id: candidateId };
    };

    for (const exam of parsed.exams) {
      const requestedNum = Math.max(1, Math.min(50, Number(exam.examNumber) || 1));
      const requestedId = String(exam.id || '').trim();
      const collides = !requestedId || usedIds.has(requestedId) || usedNumbers.has(requestedNum);
      if (collides) {
        const slot = allocateNextExamSlot();
        const prevTitle = String(exam.title || '').trim();
        const isGenericTitle =
          !prevTitle ||
          /^Đề\s+(?:ôn\s+luyện|ôn\s+tập|luyện\s+thi|kiểm\s+tra|số)?\s*(?:số\s*)?0?\d+(?:\s*[-–—]\s*Toán\s*[6-9])?$/i.test(
            prevTitle
          );
        exam.id = slot.id;
        exam.examNumber = slot.examNumber;
        if (isGenericTitle) {
          exam.title = `Đề ôn luyện số ${String(slot.examNumber).padStart(2, '0')} – Toán ${gradeLevel}`;
        }
        remappedCount += 1;
      } else {
        usedIds.add(requestedId);
        usedNumbers.add(requestedNum);
        if (requestedNum > maxNum) maxNum = requestedNum;
      }
    }

    if (remappedCount > 0) {
      warningsExtra.push(
        `Đã tự động chèn nối tiếp ${remappedCount} đề mới với số đề tiếp theo để KHÔNG ghi đè lên các đề cũ của Khối ${gradeLevel}.`
      );
    }
  }

  // Save each exam + its isolated teacher-only rubric atomically in Firestore (chunked <= 200 exams per batch)
  let rubricsCount = 0;
  try {
    const CHUNK_SIZE = 200;
    for (let offset = 0; offset < parsed.exams.length; offset += CHUNK_SIZE) {
      const slice = parsed.exams.slice(offset, offset + CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const exam of slice) {
        const examRef = doc(db, 'exams', exam.id);
        const existingExam = await getDoc(examRef);
        const rubricRef = doc(db, 'examRubrics', exam.id);
        const existingRubric = await getDoc(rubricRef);

        const safeQuestions = sanitizeQuestions(exam.questions);
        const cleanRubric = clampStr(exam.rubricText || '', 60000);
        if (cleanRubric.trim().length > 0) rubricsCount++;

        const examPayload = {
          id: exam.id,
          gradeLevel,
          examNumber: Math.max(1, Math.min(50, Number(exam.examNumber) || 1)),
          title: clampStr(exam.title || `Đề ôn luyện số ${exam.examNumber}`, 300),
          fullText: clampStr(exam.fullText || '', 50000),
          readingPassage: clampStr(exam.readingPassage || '', 35000),
          questions: safeQuestions,
          isValid: Boolean(exam.isValid),
          hasRubric: cleanRubric.trim().length > 0,
          encryptedRubric: clampStr(exam.encryptedRubric || '', 90000),
          sourceFilename: clampStr(exam.sourceFilename || parsed.wordFilename || uploadedFilename, 255),
          isPublished: true,
          updatedAt: serverTimestamp(),
        };

        if (existingExam.exists()) {
          batch.update(examRef, {
            gradeLevel: examPayload.gradeLevel,
            examNumber: examPayload.examNumber,
            title: examPayload.title,
            fullText: examPayload.fullText,
            readingPassage: examPayload.readingPassage,
            questions: examPayload.questions,
            isValid: examPayload.isValid,
            hasRubric: examPayload.hasRubric,
            encryptedRubric: examPayload.encryptedRubric,
            sourceFilename: examPayload.sourceFilename,
            isPublished: examPayload.isPublished,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(examRef, {
            ...examPayload,
            createdAt: serverTimestamp(),
          });
        }

        if (existingRubric.exists()) {
          batch.update(rubricRef, {
            gradeLevel,
            examNumber: examPayload.examNumber,
            rubricText: cleanRubric,
            sourceFilename: examPayload.sourceFilename,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(rubricRef, {
            examId: exam.id,
            gradeLevel,
            examNumber: examPayload.examNumber,
            rubricText: cleanRubric,
            sourceFilename: examPayload.sourceFilename,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'exams');
  }

  // Save dual-format visual / original exam PDF off-Firestore: IndexedDB cache + Google Drive (04_DeThi_AnhPDF)
  let visualPdfSaved = false;
  let visualPdfPageCount: number | undefined;
  const effectiveExtractionMode = parsed.extractionMode || (visualDoc?.needsDeepPdfRead ? 'xml_plus_visual_pdf' : 'xml');
  const storedPdfBlob = visualDoc?.attachmentPdfBlob || visualDoc?.visualPdfBlob || null;
  const storedPdfPageCount = visualDoc?.attachmentPageCount || visualDoc?.pageCount || 0;
  const storedPdfFileName =
    visualDoc?.fileKind === 'pdf' && visualDoc.attachmentPdfBlob === uploadedFile
      ? uploadedFilename
      : visualDoc?.visualPdfFileName || `${uploadedFilename.replace(/\.[^.]+$/, '')}_anh.pdf`;

  if (storedPdfBlob && storedPdfBlob.size > 0) {
    visualPdfPageCount = storedPdfPageCount;
    try {
      await Promise.all(
        parsed.exams.map((exam) =>
          saveExamVisualPdf({
            examId: exam.id,
            fileName: storedPdfFileName,
            blob: storedPdfBlob,
            pageCount: storedPdfPageCount,
            sourceFilename: parsed.wordFilename || uploadedFilename,
          })
        )
      );
      visualPdfSaved = true;
    } catch {
      // Non-fatal IndexedDB error
    }

    // Upload the combined original / visual PDF ONCE to Google Drive, then store lightweight metadata pointer per exam
    let uploadedFileId: string | null = null;
    let uploadedPdfUrl: string | null = null;
    try {
      const uploaded = await uploadExamVisualPdfDirect(
        storedPdfBlob,
        storedPdfFileName
      );
      uploadedFileId = uploaded.fileId;
      uploadedPdfUrl = uploaded.url;
      visualPdfSaved = true;
    } catch (driveErr) {
      warningsExtra.push(
        `Đã lưu bản PDF gốc/ảnh đề vào bộ nhớ máy để chấm ngay; chưa tải được lên Google Drive (${driveErr instanceof Error ? driveErr.message : 'lỗi mạng'}).`
      );
    }

    const idToken = await getCurrentTeacherIdToken();
    if (idToken) {
      const nowIso = new Date().toISOString();
      await Promise.all(
        parsed.exams.map((exam) =>
          saveExamVisualMetaOnServer(idToken, {
            examId: exam.id,
            gradeLevel,
            pdfFileId: uploadedFileId,
            pdfUrl: uploadedPdfUrl,
            pageCount: storedPdfPageCount,
            sourceFilename: parsed.wordFilename || uploadedFilename,
            hasLaTeX: true,
            extractionMode: effectiveExtractionMode,
            updatedAt: nowIso,
          }).catch(() => undefined)
        )
      );
    }
  }

  await upsertSettingsDoc({
    wordFilename: parsed.wordFilename || uploadedFilename,
    declaredExamCountInTitle: parsed.declaredExamCountInTitle ?? null,
    importWarnings: [...(parsed.warnings || []), ...warningsExtra],
  });

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'exams_imported_docx', 'grade', String(gradeLevel), {
    extractedCount: parsed.exams.length,
    rubricsCount,
    importMode,
    remappedCount,
    wordFilename: parsed.wordFilename || uploadedFilename,
    extractionMode: effectiveExtractionMode,
    visualPdfPageCount: visualPdfPageCount ?? 0,
  });

  return {
    gradeLevel,
    extractedCount: parsed.exams.length,
    rubricsCount,
    analysisMode: parsed.analysisMode || 'ai',
    extractionMode: effectiveExtractionMode,
    visualPdfPageCount,
    visualPdfSaved,
    importMode,
    remappedCount,
    aiSummary:
      parsed.aiSummary ||
      `Đã lưu ${parsed.exams.length} đề (${importMode === 'append' ? 'chèn thêm, giữ nguyên đề cũ' : 'cho phép ghi đè trùng số'}) và ${rubricsCount} hướng dẫn chấm của Khối ${gradeLevel} lên Firebase Firestore${visualPdfPageCount ? ` kèm bản PDF đề & ĐA (${visualPdfPageCount} trang)` : ''}.`,
    warnings: [...(parsed.warnings || []), ...warningsExtra],
  };
}

export async function attachExamVisualPdfFirestore(params: {
  examId: string;
  gradeLevel: number;
  file: File;
}): Promise<{
  examId: string;
  pageCount: number;
  fileName: string;
  pdfUrl: string | null;
  syncedToDrive: boolean;
  convertedFromWord?: boolean;
  warning?: string;
}> {
  const { examId, gradeLevel, file } = params;
  if (!examId) throw new Error('Thiếu mã đề thi.');
  const lower = (file.name || '').toLowerCase();
  const isPdf = lower.endsWith('.pdf') || file.type === 'application/pdf';
  const isDocx =
    lower.endsWith('.docx') ||
    file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (!isPdf && !isDocx) {
    throw new Error('Vui lòng chọn tệp PDF (.pdf) hoặc Word (.docx) gốc của đề bài và đáp án.');
  }
  if (file.size === 0) {
    throw new Error('Tệp tải lên bị rỗng.');
  }
  if (file.size > 19 * 1024 * 1024) {
    throw new Error('Tệp vượt quá 19MB. Vui lòng nén nhỏ hơn trước khi đính kèm.');
  }

  let pdfBlob: Blob = file;
  let pageCount = 1;
  let fileName = file.name || `${examId}_de_dap_an_goc.pdf`;
  let convertedFromWord = false;

  if (isDocx) {
    const { prepareExamVisualDocument } = await import('./examDocumentVisualBuilder.ts');
    const converted = await prepareExamVisualDocument(file);
    pdfBlob = converted.attachmentPdfBlob || converted.visualPdfBlob;
    pageCount = converted.attachmentPageCount || converted.pageCount || 1;
    fileName = converted.visualPdfFileName || `${file.name.replace(/\.[^.]+$/, '')}_de_dap_an.pdf`;
    convertedFromWord = true;
  } else {
    try {
      const { PDFDocument } = await import('pdf-lib');
      const bytes = await file.arrayBuffer();
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
      pageCount = Math.max(1, doc.getPageCount());
    } catch {
      throw new Error('Không đọc được cấu trúc tệp PDF. Vui lòng kiểm tra lại tệp.');
    }
  }

  await saveExamVisualPdf({
    examId,
    fileName,
    blob: pdfBlob,
    pageCount,
    sourceFilename: file.name || fileName,
  });

  let pdfFileId: string | null = null;
  let rawPdfUrl: string | null = null;
  let syncedToDrive = false;
  let warning: string | undefined;

  try {
    const uploaded = await uploadExamVisualPdfDirect(pdfBlob, fileName);
    pdfFileId = uploaded.fileId;
    rawPdfUrl = uploaded.url;
    syncedToDrive = true;
  } catch (err) {
    warning = `Đã lưu PDF trên máy để chấm ngay; chưa đồng bộ được lên Google Drive (${err instanceof Error ? err.message : 'lỗi mạng'}).`;
  }

  const idToken = await getCurrentTeacherIdToken();
  if (idToken) {
    await saveExamVisualMetaOnServer(idToken, {
      examId,
      gradeLevel: normalizeGradeLevel(gradeLevel, 7),
      pdfFileId,
      pdfUrl: rawPdfUrl,
      pageCount,
      sourceFilename: file.name || fileName,
      hasLaTeX: true,
      extractionMode: 'visual_pdf',
      updatedAt: new Date().toISOString(),
    }).catch(() => undefined);
  }

  const proxiedUrl =
    rawPdfUrl && extractGoogleDriveFileId(rawPdfUrl)
      ? toProxiedDriveFileUrl(rawPdfUrl, loadLocalDriveConfig().webhookUrl)
      : rawPdfUrl;

  return {
    examId,
    pageCount,
    fileName,
    pdfUrl: proxiedUrl,
    syncedToDrive,
    convertedFromWord,
    warning,
  };
}

export async function saveManualExamFirestore(body: {
  id?: string | null;
  examId?: string | null;
  gradeLevel?: number;
  examNumber: number;
  title: string;
  readingPassage?: string;
  fullText?: string;
  questions?: ExamQuestion[];
  rubricText?: string;
}): Promise<{ examId: string }> {
  const gradeLevel = normalizeGradeLevel(body.gradeLevel, 7);
  const examNumber = Math.max(1, Math.min(50, Number(body.examNumber) || 1));
  const numStr = String(examNumber).padStart(2, '0');
  const providedId = body.examId || body.id || '';
  const examId =
    providedId && /^[a-zA-Z0-9_-]{2,64}$/.test(providedId)
      ? providedId
      : gradeLevel === 7
        ? `de-${numStr}`
        : `k${gradeLevel}-de-${numStr}`;

  const rubricText = clampStr((body.rubricText || '').trim(), 60000);
  let encryptedRubric = '';
  try {
    const encRes = await rawServerJson<{ encryptedRubric: string }>(
      '/api/ai/encrypt-rubric',
      {
        method: 'POST',
        body: JSON.stringify({ rubricText }),
      }
    );
    encryptedRubric = encRes?.encryptedRubric || '';
  } catch {
    encryptedRubric = '';
  }

  const safeQuestions = sanitizeQuestions(body.questions);
  const readingPassage = clampStr(body.readingPassage || '', 35000);
  const fullText = clampStr(
    body.fullText ||
      [
        body.title,
        readingPassage ? `PHẦN I. ĐỌC HIỂU\n${readingPassage}` : '',
        safeQuestions.map((q) => `${q.label}: ${q.promptText}`).join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n'),
    50000
  );

  const examRef = doc(db, 'exams', examId);
  const rubricRef = doc(db, 'examRubrics', examId);

  try {
    const [existingExam, existingRubric] = await Promise.all([
      getDoc(examRef),
      getDoc(rubricRef),
    ]);
    const batch = writeBatch(db);

    const commonExam = {
      gradeLevel,
      examNumber,
      title: clampStr((body.title || `Đề ôn luyện số ${examNumber}`).trim(), 300),
      fullText,
      readingPassage,
      questions: safeQuestions,
      isValid: true,
      hasRubric: rubricText.length > 0,
      encryptedRubric: clampStr(encryptedRubric || '', 90000),
      sourceFilename: 'nhap-thu-cong',
      isPublished: true,
      updatedAt: serverTimestamp(),
    };

    if (existingExam.exists()) {
      batch.update(examRef, commonExam);
    } else {
      batch.set(examRef, {
        id: examId,
        ...commonExam,
        createdAt: serverTimestamp(),
      });
    }

    if (existingRubric.exists()) {
      batch.update(rubricRef, {
        gradeLevel,
        examNumber,
        rubricText,
        sourceFilename: 'nhap-thu-cong',
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(rubricRef, {
        examId,
        gradeLevel,
        examNumber,
        rubricText,
        sourceFilename: 'nhap-thu-cong',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `exams/${examId}`);
  }

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'exam_saved_manual', 'exam', examId, {
    gradeLevel,
    examNumber,
  });

  return { examId };
}

export async function deleteExamFirestore(examId: string): Promise<{ ok: boolean }> {
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'exams', examId));
    batch.delete(doc(db, 'examRubrics', examId));
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `exams/${examId}`);
  }
  try {
    await deleteExamVisualPdf(examId).catch(() => undefined);
    const idToken = await getCurrentTeacherIdToken();
    if (idToken) {
      await deleteExamVisualMetaOnServer(idToken, examId).catch(() => undefined);
    }
  } catch {
    // Non-fatal visual PDF metadata cleanup
  }
  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'exam_deleted', 'exam', examId);
  return { ok: true };
}

export async function confirmIntegrityFirestore(
  active = true
): Promise<{ integrity: IntegrityReport }> {
  const report = await buildIntegrityReportFirestore();
  if (active && report.validExamsCount === 0) {
    throw new Error('Cần có ít nhất 1 đề ôn luyện hợp lệ trước khi kích hoạt hệ thống.');
  }

  const nowIso = new Date().toISOString();
  await upsertSettingsDoc({
    isActive: Boolean(active),
    confirmedAt: active ? nowIso : null,
    confirmedBy: active ? getCurrentTeacherLabel() : null,
  });

  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog(
    'teacher',
    getCurrentTeacherLabel(),
    active ? 'system_activated' : 'system_paused'
  );
  return { integrity: await buildIntegrityReportFirestore() };
}

export async function listSubmissionsAdminFirestore(params: URLSearchParams) {
  const className = params.get('className') || '';
  const examId = params.get('examId') || '';
  const status = params.get('status') || '';
  const search = (params.get('search') || '').trim().toLowerCase();
  const date = params.get('date') || '';

  let sourceList: FirestoreSubmissionDoc[];
  const now = Date.now();
  const hasWarmCache =
    adminSubmissionsMemCache && now - adminSubmissionsMemCache.ts < ADMIN_SUBMISSIONS_CACHE_TTL_MS;

  if (!hasWarmCache && (className || examId)) {
    // Targeted Firestore-first query reduces read quota and avoids slow Drive scans
    let firestoreSlice: FirestoreSubmissionDoc[] = [];
    let fsError = false;
    try {
      const filters = [];
      if (className) filters.push(where('className', '==', normalizeClassCode(className)));
      if (examId) filters.push(where('examId', '==', examId));
      const snap = await getDocs(query(collection(db, 'submissions'), ...filters, limit(250)));
      firestoreSlice = snap.docs.map((s) => s.data() as FirestoreSubmissionDoc);
    } catch {
      fsError = true;
    }
    if (!fsError) {
      sourceList = applyRecoveredOverlay(firestoreSlice).sort((a, b) =>
        (b.submittedAt || '').localeCompare(a.submittedAt || '')
      );
    } else {
      sourceList = await fetchAllAdminSubmissions();
    }
  } else {
    sourceList = await fetchAllAdminSubmissions();
  }

  const cleanClassFilter = className ? normalizeClassCode(className) : '';
  const filtered = sourceList.filter((s) => {
    if (cleanClassFilter && normalizeClassCode(s.className) !== cleanClassFilter) return false;
    if (examId && s.examId !== examId) return false;
    if (status === 'ungraded') {
      if (isSubmissionConfirmedStatus(s.status)) return false;
    } else if (status === 'ai_graded_pending_review') {
      if (!isSubmissionPendingReviewStatus(s.status)) return false;
    } else if (status === 'confirmed_published') {
      if (!isSubmissionConfirmedStatus(s.status)) return false;
    } else if (status === 'needs_teacher_review_flag') {
      if (!s.needsTeacherReview && s.status !== 'needs_teacher_review') return false;
    } else if (status === 'congested') {
      if (!s.aiRetryPending) return false;
    } else if (status && s.status !== status) {
      return false;
    }
    if (date && !(s.submittedAt || '').startsWith(date)) return false;
    if (search) {
      const hay = `${s.studentName} ${s.className} ${s.examTitle}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  return {
    submissions: filtered.map((s) => {
      const activeRes = s.teacherAdjustedResult || s.aiResult;
      const alertInfo = extractIntegrityAlert({
        ocrWarnings: [
          ...(s.ocrResult?.warnings || []),
          ...(activeRes?.ocr?.warnings || []),
        ],
        mistakes: activeRes?.summary?.mistakes,
        questionImprovements: activeRes?.questions?.map((q) => q.improvements),
      });
      return {
        id: s.id,
        student_name: s.studentName,
        class_name: s.className,
        exam_id: s.examId,
        exam_title: s.examTitle,
        status: s.status,
        ai_score_total: s.aiTotalScore ?? s.aiScores?.total ?? null,
        official_score_total: s.finalTotalScore ?? s.officialScores?.total ?? null,
        submitted_at: s.submittedAt,
        ai_retry_pending: Boolean(s.aiRetryPending),
        ai_retry_count: Number(s.aiRetryCount) || 0,
        next_ai_retry_at: s.nextAiRetryAt ?? null,
        last_ai_retry_at: s.lastAiRetryAt ?? null,
        pending_image_count: Number(s.pendingImageCount) || 0,
        error_message: s.errorMessage ?? null,
        needs_teacher_review: Boolean(s.needsTeacherReview || alertInfo.hasAlert),
        review_reason: s.reviewReason ?? (alertInfo.hasAlert ? alertInfo.shortLabel : null),
        confidence: s.aiFeedback?.confidence ?? null,
        has_ai_alert: alertInfo.hasAlert,
        integrity_alert_label: alertInfo.hasAlert ? alertInfo.shortLabel : null,
      };
    }),
  };
}

export async function getSubmissionDetailAdminFirestore(
  submissionId: string
): Promise<{ submission: SubmissionDetail; history: GradeHistoryEntry[] }> {
  const cachedDetail = submissionDetailMemCache.get(submissionId);
  if (cachedDetail && Date.now() - cachedDetail.ts < SUBMISSION_DETAIL_MEM_TTL_MS) {
    return cachedDetail.result;
  }
  const driveCfg = loadLocalDriveConfig();
  let subDoc: FirestoreSubmissionDoc | null = null;
  let driveMirror:
    | (FirestoreSubmissionDoc & {
        packagedPdfUrl?: string | null;
        pendingFirestoreSync?: boolean;
      })
    | null = null;

  // Fast primary read from Firestore (~150ms). Only fall back to Drive JSON if missing/incomplete.
  const firestoreAttempt = await getDoc(doc(db, 'submissions', submissionId))
    .then((snap) => (snap.exists() ? (snap.data() as FirestoreSubmissionDoc) : null))
    .catch((err) => {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        handleFirestoreError(err, OperationType.GET, `submissions/${submissionId}`);
      }
      return null;
    });

  const fsHasImageUrls = Boolean(
    firestoreAttempt &&
      ((Array.isArray(firestoreAttempt.images) && firestoreAttempt.images.some((im) => im && im.url)) ||
        (Array.isArray(firestoreAttempt.driveFiles) && firestoreAttempt.driveFiles.some((df) => df && (df.url || df.fileId))))
  );
  const needDriveJsonFallback =
    !firestoreAttempt ||
    Boolean((firestoreAttempt as { pendingFirestoreSync?: boolean }).pendingFirestoreSync) ||
    (!fsHasImageUrls && (Number(firestoreAttempt.pendingImageCount) > 0 || Boolean(firestoreAttempt.driveFolderId)));

  if (needDriveJsonFallback) {
    const driveAttempt = await fetchDriveSubmissionById(submissionId).catch(() => null);
    if (driveAttempt) {
      driveMirror = driveAttempt as unknown as FirestoreSubmissionDoc & {
        packagedPdfUrl?: string | null;
        pendingFirestoreSync?: boolean;
      };
    }
  }

  if (firestoreAttempt && driveMirror?.pendingFirestoreSync) {
    subDoc =
      isSubmissionConfirmedStatus(driveMirror.status) && !isSubmissionConfirmedStatus(firestoreAttempt.status)
        ? driveMirror
        : firestoreAttempt;
  } else {
    subDoc = firestoreAttempt || driveMirror;
  }

  if (!subDoc) {
    throw new Error('Không tìm thấy bài làm.');
  }

  let teacherPrivateNote = '';
  let rubricText = '';
  let examFullText = '';
  let history: GradeHistoryEntry[] = [];
  const rawSubImages = Array.isArray(subDoc.images) ? subDoc.images : [];
  const rawMirrorImages = Array.isArray(driveMirror?.images) ? driveMirror.images : [];
  const rawDriveFiles =
    Array.isArray(subDoc.driveFiles) && subDoc.driveFiles.length > 0
      ? subDoc.driveFiles
      : Array.isArray(driveMirror?.driveFiles)
        ? driveMirror.driveFiles
        : [];
  const chosenImages =
    rawSubImages.some((im) => im && im.url)
      ? rawSubImages
      : rawMirrorImages.some((im) => im && im.url)
        ? rawMirrorImages
        : rawDriveFiles.map((df, i) => ({
            id: `df_${i + 1}`,
            questionId: (df.questionId || 'full_submission') as SubmissionAttachmentScope,
            pageOrder: Number(df.pageOrder) || i + 1,
            mimeType: df.mimeType || 'image/jpeg',
            sizeBytes: 0,
            originalName: df.name,
            url: df.url || (df.fileId ? `https://lh3.googleusercontent.com/d/${df.fileId}` : ''),
          }));
  let hydratedImages: SubmissionImageMeta[] = [...chosenImages];

  const cachedLocalExam = readLocalExamDetail(subDoc.examId);
  try {
    const [noteSnap, rubricSnap, examSnap, pendingImgSnap, histSnap] = await Promise.all([
      getDoc(doc(db, 'submissions', submissionId, 'private', 'teacher')).catch(() => null),
      getDoc(doc(db, 'examRubrics', subDoc.examId)).catch(() => null),
      cachedLocalExam?.fullText
        ? Promise.resolve(null)
        : getDoc(doc(db, 'exams', subDoc.examId)).catch(() => null),
      getDocs(query(collection(db, 'submissions', submissionId, 'pendingImages'), limit(25))).catch(
        () => null
      ),
      getDocs(
        query(collection(db, 'gradeHistory'), where('submissionId', '==', submissionId), limit(50))
      ).catch(() => null),
    ]);

    if (noteSnap?.exists()) {
      teacherPrivateNote = String(noteSnap.data()?.teacherPrivateNote || '');
    }
    if (rubricSnap?.exists()) {
      rubricText = String((rubricSnap.data() as FirestoreRubricDoc).rubricText || '');
    }
    if (cachedLocalExam?.fullText) {
      examFullText = cachedLocalExam.fullText;
    } else if (examSnap?.exists()) {
      examFullText = String((examSnap.data() as FirestoreExamDoc).fullText || '');
    }

    const pendingImgs = pendingImgSnap
      ? pendingImgSnap.docs
          .map((d) => d.data() as PendingImageDoc)
          .sort((a, b) => (a.pageOrder || 1) - (b.pageOrder || 1))
      : [];

    if (pendingImgs.length > 0) {
      const usedPendingIds = new Set<string>();
      hydratedImages = hydratedImages.map((img) => {
        if (img.url) return img;
        const match =
          pendingImgs.find(
            (p) =>
              !usedPendingIds.has(p.id) &&
              p.questionId === img.questionId &&
              p.pageOrder === img.pageOrder
          ) ||
          pendingImgs.find((p) => !usedPendingIds.has(p.id) && p.questionId === img.questionId);
        if (!match) return img;
        usedPendingIds.add(match.id);
        return {
          ...img,
          mimeType: match.mimeType || img.mimeType || 'image/jpeg',
          url: `data:${match.mimeType || 'image/jpeg'};base64,${match.base64Data}`,
        };
      });

      for (const orphan of pendingImgs) {
        if (usedPendingIds.has(orphan.id)) continue;
        hydratedImages.push({
          id: orphan.id,
          questionId: orphan.questionId,
          pageOrder: orphan.pageOrder,
          mimeType: orphan.mimeType || 'image/jpeg',
          sizeBytes: Math.round((orphan.base64Data.length * 3) / 4),
          originalName: orphan.originalName,
          url: `data:${orphan.mimeType || 'image/jpeg'};base64,${orphan.base64Data}`,
        });
      }
    }

    if (histSnap) {
      history = histSnap.docs
        .map((h) => {
          const d = h.data();
          return {
            id: Number(d.numericId) || 1,
            submissionId: String(d.submissionId || submissionId),
            action: String(d.action || 'confirmed'),
            aiTotal: d.aiTotal ?? null,
            previousOfficialTotal: d.previousOfficialTotal ?? null,
            newOfficialTotal: d.newOfficialTotal ?? null,
            actor: String(d.actor || ''),
            reason: d.reason ?? null,
            createdAt: timestampToIso(d.createdAt),
          };
        })
        .sort((a, b) => b.id - a.id);
    }
  } catch (err) {
    if (!isQuotaOrNetworkFirestoreError(err)) {
      handleFirestoreError(err, OperationType.GET, `submissions/${submissionId}/private/teacher`);
    }
  }

  hydratedImages = hydrateSubmissionAttachments(hydratedImages, driveCfg.webhookUrl);

  const rawPackagedUrl = driveMirror?.packagedPdfUrl || null;
  const proxiedPackagedPdfUrl =
    rawPackagedUrl && extractGoogleDriveFileId(rawPackagedUrl)
      ? toProxiedDriveFileUrl(rawPackagedUrl, driveCfg.webhookUrl)
      : rawPackagedUrl;

  let examVisualPdfUrl: string | null = null;
  let examVisualPdfPageCount: number | null = null;
  if (subDoc.examId) {
    const cachedVm = getCachedExamVisualMeta(subDoc.examId);
    if (cachedVm) {
      examVisualPdfPageCount = cachedVm.pageCount || null;
      if (cachedVm.pdfUrl) {
        examVisualPdfUrl = extractGoogleDriveFileId(cachedVm.pdfUrl)
          ? toProxiedDriveFileUrl(cachedVm.pdfUrl, driveCfg.webhookUrl)
          : cachedVm.pdfUrl;
      }
    } else {
      // Warm visual PDF cache in background without slowing down opening the submission
      void getCurrentTeacherIdToken()
        .then((idToken) => (idToken ? fetchExamVisualMetaFromServer(idToken, subDoc!.examId) : null))
        .catch(() => null);
    }
  }

  const result = {
    submission: mapSubmissionDetail(subDoc, {
      teacherPrivateNote,
      rubricText,
      examFullText,
      examVisualPdfUrl,
      examVisualPdfPageCount,
      hydratedImages,
      packagedPdfUrl: proxiedPackagedPdfUrl,
      pendingFirestoreSync: Boolean(driveMirror?.pendingFirestoreSync || !firestoreAttempt),
    }),
    history,
  };
  submissionDetailMemCache.set(submissionId, { ts: Date.now(), result });
  return result;
}

export async function confirmSubmissionAdminFirestore(
  submissionId: string,
  body: {
    questions?: GradingResult['questions'];
    summary?: GradingResult['summary'];
    officialScores?: { reading: number; paragraph: number; essay: number; total: number };
    teacherAdjustedResult?: GradingResult | null;
    teacherPrivateNote?: string;
    adjustmentReason?: string | null;
    ocrWarnings?: string[];
  }
): Promise<{
  ok: boolean;
  pendingFirestoreSync?: boolean;
  firestoreSaved?: boolean;
  driveBackupSaved?: boolean;
}> {
  const subRef = doc(db, 'submissions', submissionId);
  let current: FirestoreSubmissionDoc | null = null;
  let existsInFirestore = false;

  let existsCheckInfo = 'server:unknown';
  try {
    let subSnap;
    try {
      subSnap = await getDocFromServer(subRef);
      existsCheckInfo = `server:${subSnap.exists()}`;
    } catch {
      subSnap = await getDoc(subRef);
      existsCheckInfo = `cache_or_default:${subSnap.exists()}`;
    }
    if (subSnap.exists()) {
      current = subSnap.data() as FirestoreSubmissionDoc;
      existsInFirestore = true;
    }
  } catch (err) {
    existsCheckInfo = `err:${err instanceof Error ? err.message : String(err)}`;
    if (!isQuotaOrNetworkFirestoreError(err)) {
      handleFirestoreError(err, OperationType.GET, `submissions/${submissionId}`);
    }
  }

  if (!current) {
    const fromDrive = await fetchDriveSubmissionById(submissionId);
    if (fromDrive) {
      current = fromDrive as unknown as FirestoreSubmissionDoc;
    }
  }

  if (!current) throw new Error('Không tìm thấy bài nộp.');

  const prevOfficial = current.officialScores?.total ?? null;
  const incomingOcrWarnings = Array.isArray(body.ocrWarnings)
    ? body.ocrWarnings.map((w) => clampStr(String(w || ''), 400)).filter(Boolean).slice(0, 10)
    : null;

  let officialScores = sanitizeScoreSummary(body.officialScores || current.aiScores);
  let teacherAdjustedResult: GradingResult | null =
    body.teacherAdjustedResult ?? current.teacherAdjustedResult ?? null;

  if (Array.isArray(body.questions) && body.questions.length > 0) {
    let reading = 0;
    let maxReading = 0;
    let paragraph = 0;
    let maxParagraph = 0;
    let essay = 0;
    let maxEssay = 0;
    for (const q of body.questions) {
      const qMax = Math.max(0, Number(q.maxScore) || 0);
      const val = Math.max(0, Math.min(qMax || 10, Number(q.score) || 0));
      if (q.questionId.startsWith('reading_')) {
        reading += val;
        maxReading += qMax;
      } else if (q.questionId === 'writing_paragraph') {
        paragraph = val;
        maxParagraph = qMax;
      } else if (q.questionId === 'writing_essay') {
        essay = val;
        maxEssay = qMax;
      }
    }
    reading = Math.round(reading * 100) / 100;
    if (maxReading > 0) reading = Math.min(Math.round(maxReading * 100) / 100, reading);
    paragraph = Math.round(paragraph * 100) / 100;
    if (maxParagraph > 0) paragraph = Math.min(Math.round(maxParagraph * 100) / 100, paragraph);
    essay = Math.round(essay * 100) / 100;
    if (maxEssay > 0) essay = Math.min(Math.round(maxEssay * 100) / 100, essay);
    const maxTotal = Math.round((maxReading + maxParagraph + maxEssay) * 100) / 100 || 10;
    const rawTotal = Math.round((reading + paragraph + essay) * 100) / 100;
    const total = Math.min(maxTotal, Math.round(rawTotal * 4) / 4);

    officialScores = { reading, paragraph, essay, total };
    const baseResult = current.teacherAdjustedResult || current.aiResult;
    const resolvedWarnings =
      incomingOcrWarnings !== null
        ? incomingOcrWarnings
        : baseResult?.ocr?.warnings || current.ocrResult?.warnings || [];
    teacherAdjustedResult = {
      student: baseResult?.student || {
        class: current.className,
        fullName: current.studentName,
      },
      exam: baseResult?.exam || {
        examId: current.examId,
        examTitle: current.examTitle,
      },
      ocr: {
        status:
          resolvedWarnings.length > 0
            ? 'warning'
            : baseResult?.ocr?.status || current.ocrResult?.status || 'ok',
        warnings: resolvedWarnings,
        needsTeacherImageCheck:
          resolvedWarnings.length > 0 ||
          Boolean(baseResult?.ocr?.needsTeacherImageCheck ?? current.ocrResult?.needsTeacherImageCheck),
      },
      scores: { reading, paragraph, essay, rawTotal, total },
      questions: body.questions,
      summary: body.summary || baseResult?.summary || {
        strengths: '',
        mistakes: '',
        studySuggestions: '',
        encouragement: '',
      },
      reviewStatus: 'Đã giáo viên xác nhận',
    };
  }

  const actor = getCurrentTeacherLabel();
  const nowIso = new Date().toISOString();
  const reason = clampOptStr(body.adjustmentReason ?? null, 1000);
  const privateNote = clampStr(body.teacherPrivateNote || '', 4000);

  const histId = `gh_${Date.now()}_${generateRandomHex(4)}`;
  const noteRef = doc(db, 'submissions', submissionId, 'private', 'teacher');
  const noteSnap = existsInFirestore ? await getDoc(noteRef).catch(() => null) : null;

  const nextOcrResult =
    incomingOcrWarnings !== null
      ? {
          status:
            incomingOcrWarnings.length > 0
              ? ('warning' as const)
              : current.ocrResult?.status || ('ok' as const),
          warnings: incomingOcrWarnings,
          needsTeacherImageCheck:
            incomingOcrWarnings.length > 0 || Boolean(current.ocrResult?.needsTeacherImageCheck),
          byQuestion: current.ocrResult?.byQuestion || ({} as OcrResult['byQuestion']),
        }
      : current.ocrResult;

  const clampScore010 = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n * 100) / 100)) : null;
  };
  const finalEssayScore =
    clampScore010((officialScores.paragraph ?? 0) + (officialScores.essay ?? 0)) ?? 0;
  const finalTotalScore = clampScore010(officialScores.total) ?? 0;

  const driveMirrorConfirmed: Record<string, unknown> = {
    ...current,
    id: submissionId,
    submissionId,
    status: 'confirmed_published',
    teacherAdjustedResult,
    ...(nextOcrResult !== undefined ? { ocrResult: nextOcrResult } : {}),
    officialScores,
    finalEssayScore,
    finalTotalScore,
    confirmedBy: actor,
    confirmedAt: nowIso,
    teacherConfirmedBy: actor,
    teacherConfirmedAt: nowIso,
    needsTeacherReview: false,
    adjustmentReason: reason,
    aiRetryPending: false,
    nextAiRetryAt: null,
    updatedAt: nowIso,
    pendingFirestoreSync: true,
  };

  let firestoreConfirmed = false;
  let createPayload: Record<string, unknown> | null = null;
  try {
    if (existsInFirestore) {
      await updateDoc(subRef, {
        status: 'confirmed_published',
        teacherAdjustedResult,
        ...(incomingOcrWarnings !== null ? { ocrResult: nextOcrResult } : {}),
        aiScores: sanitizeScoreSummary(current.aiScores),
        officialScores,
        finalEssayScore,
        finalTotalScore,
        confirmedBy: actor,
        confirmedAt: nowIso,
        teacherConfirmedBy: actor,
        teacherConfirmedAt: nowIso,
        needsTeacherReview: false,
        adjustmentReason: reason,
        aiRetryPending: false,
        nextAiRetryAt: null,
        pendingFirestoreSync: false,
        updatedAt: serverTimestamp(),
      });
    } else {
      createPayload = buildFirestoreSubmissionCreatePayload(
        { ...driveMirrorConfirmed, pendingFirestoreSync: false },
        nowIso
      );
      await setDoc(subRef, createPayload);
    }
    firestoreConfirmed = true;
  } catch (err) {
    if (!isQuotaOrNetworkFirestoreError(err)) {
      // If setDoc failed with permission-denied, the document might already exist on server (allow update rejects createdAt)
      let updateFallbackErr: string | null = null;
      if (!existsInFirestore) {
        try {
          await updateDoc(subRef, {
            status: 'confirmed_published',
            teacherAdjustedResult,
            ...(incomingOcrWarnings !== null ? { ocrResult: nextOcrResult } : {}),
            aiScores: sanitizeScoreSummary(current.aiScores),
            officialScores,
            finalEssayScore,
            finalTotalScore,
            confirmedBy: actor,
            confirmedAt: nowIso,
            teacherConfirmedBy: actor,
            teacherConfirmedAt: nowIso,
            needsTeacherReview: false,
            adjustmentReason: reason,
            aiRetryPending: false,
            nextAiRetryAt: null,
            pendingFirestoreSync: false,
            updatedAt: serverTimestamp(),
          });
          firestoreConfirmed = true;
          existsInFirestore = true;
        } catch (updErr) {
          updateFallbackErr = updErr instanceof Error ? updErr.message : String(updErr);
        }
      }
      if (!firestoreConfirmed) {
        // Save a backup copy on Google Drive first so teacher's confirmed grades are never lost
        const fallbackDrivePayload = {
          ...driveMirrorConfirmed,
          firestoreFailed: true,
          pendingFirestoreSync: true,
        };
        await backupSubmissionToDriveOnce(fallbackDrivePayload, { awaitDrive: true });
        invalidateAdminSubmissionsCache();
        let errForHandler: unknown = err;
        if (!existsInFirestore && createPayload) {
          let admProbe = 'unknown';
          let tokInfo = 'none';
          try {
            const tok = await auth.currentUser?.getIdTokenResult(false);
            tokInfo = `${tok?.claims?.email ?? 'missing'}|v=${String(tok?.claims?.email_verified)}`;
          } catch (tErr) {
            tokInfo = `err:${tErr instanceof Error ? tErr.message : String(tErr)}`;
          }
          try {
            await getDocs(query(collection(db, 'submissions'), limit(1)));
            admProbe = 'list_ok';
          } catch (aErr) {
            admProbe = `list_err:${aErr instanceof Error ? aErr.message : String(aErr)}`;
          }
          const issues = diagnoseSubmissionCreatePayload(createPayload, submissionId);
          const diag = {
            submissionId,
            existsCheckInfo,
            admProbe,
            tokInfo,
            updateFallbackErr,
            issues,
            idMatches: createPayload.id === submissionId,
            studentDocId: createPayload.studentDocId,
            studentId: createPayload.studentId,
            orderIndex: createPayload.orderIndex,
            gradeLevel: createPayload.gradeLevel,
            className: createPayload.className,
            examId: createPayload.examId,
            status: createPayload.status,
            progressStep: createPayload.progressStep,
            durationUsedSec: createPayload.durationUsedSec,
            storageProvider: createPayload.storageProvider,
            aiRetryCount: createPayload.aiRetryCount,
            pendingImageCount: createPayload.pendingImageCount,
            imagesCount: Array.isArray(createPayload.images) ? createPayload.images.length : -1,
            driveFilesCount: Array.isArray(createPayload.driveFiles) ? createPayload.driveFiles.length : -1,
          };
          console.error('Submission CREATE rule audit:', JSON.stringify(diag));
          if (err instanceof Error) {
            errForHandler = new Error(
              `${err.message} [exists=${existsCheckInfo}; adm=${admProbe}; tok=${tokInfo}; upd=${updateFallbackErr ?? 'skip'}; issues=${issues.join(',') || 'none'}]`
            );
          }
        }
        handleFirestoreError(
          errForHandler,
          existsInFirestore ? OperationType.UPDATE : OperationType.CREATE,
          `submissions/${submissionId}`
        );
      }
    } else {
      console.warn('Firestore quota reached while confirming grade; saving to Drive mirror:', submissionId);
    }
  }

  if (firestoreConfirmed) {
    try {
      if (noteSnap?.exists()) {
        await updateDoc(noteRef, {
          teacherPrivateNote: privateNote,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(noteRef, {
          teacherPrivateNote: privateNote,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        handleFirestoreError(
          err,
          noteSnap?.exists() ? OperationType.UPDATE : OperationType.CREATE,
          `submissions/${submissionId}/private/teacher`
        );
      }
    }

    try {
      await setDoc(doc(db, 'gradeHistory', histId), {
        numericId: Date.now(),
        submissionId,
        action: prevOfficial === null ? 'confirmed' : 'adjusted',
        aiTotal: clampScore010(current.aiScores?.total ?? current.aiTotalScore ?? null),
        previousOfficialTotal: clampScore010(prevOfficial),
        newOfficialTotal: clampScore010(officialScores.total),
        actor,
        reason,
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        handleFirestoreError(err, OperationType.CREATE, `gradeHistory/${histId}`);
      }
    }

    const cleanLookupClass = normalizeClassCode(current.className) || '7A5';
    const cleanLookupStudentId = Math.max(
      1,
      Math.min(999999999999, Math.round(Number(current.studentId) || 1))
    );
    const cleanLookupExamId =
      String(current.examId || 'de-01')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 64) || 'de-01';
    const lookupId = buildSubmissionLookupId(
      cleanLookupClass,
      cleanLookupStudentId,
      cleanLookupExamId
    );
    try {
      await setDoc(doc(db, 'submissionLookup', lookupId), {
        id: lookupId,
        submissionId,
        className: cleanLookupClass,
        studentId: cleanLookupStudentId,
        examId: cleanLookupExamId,
        submittedAt: clampStr(current.submittedAt || nowIso, 64),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        handleFirestoreError(err, OperationType.WRITE, `submissionLookup/${lookupId}`);
      }
    }
  }

  // Mirror confirmed grade backup copy to Google Drive + Sheet 03_SoDiem_DuPhong
  const confirmedDrivePayload = {
    ...driveMirrorConfirmed,
    firestoreFailed: !firestoreConfirmed,
    pendingFirestoreSync: !firestoreConfirmed,
  };
  const driveBackupSaved = await backupSubmissionToDriveOnce(confirmedDrivePayload, {
    awaitDrive: !firestoreConfirmed,
  });

  invalidateAdminSubmissionsCache();
  if (firestoreConfirmed) {
    await writeAuditLog('teacher', actor, 'submission_confirmed', 'submission', submissionId, {
      officialTotal: officialScores.total,
      keptPendingImages: Number(current.pendingImageCount) || 0,
      driveBackupSaved,
    });
  }

  return {
    ok: true,
    pendingFirestoreSync: !firestoreConfirmed,
    firestoreSaved: firestoreConfirmed,
    driveBackupSaved,
  };
}

export async function saveAiGradingPendingReviewFirestore(
  submissionId: string,
  body: {
    questions: GradingResult['questions'];
    summary: GradingResult['summary'];
    ocrWarnings?: string[];
    needsTeacherReview?: boolean;
    reviewReason?: string | null;
    confidence?: 'high' | 'medium' | 'low';
  }
): Promise<{
  ok: boolean;
  aiTotalScore: number;
  firestoreSaved?: boolean;
  driveBackupSaved?: boolean;
  pendingFirestoreSync?: boolean;
}> {
  const subRef = doc(db, 'submissions', submissionId);
  let current: FirestoreSubmissionDoc | null = null;
  let existsInFirestore = false;

  let existsCheckInfo = 'server:unknown';
  try {
    let subSnap;
    try {
      subSnap = await getDocFromServer(subRef);
      existsCheckInfo = `server:${subSnap.exists()}`;
    } catch {
      subSnap = await getDoc(subRef);
      existsCheckInfo = `cache_or_default:${subSnap.exists()}`;
    }
    if (subSnap.exists()) {
      current = subSnap.data() as FirestoreSubmissionDoc;
      existsInFirestore = true;
    }
  } catch (err) {
    existsCheckInfo = `err:${err instanceof Error ? err.message : String(err)}`;
    if (!isQuotaOrNetworkFirestoreError(err)) {
      handleFirestoreError(err, OperationType.GET, `submissions/${submissionId}`);
    }
  }

  if (!current) {
    const fromDrive = await fetchDriveSubmissionById(submissionId);
    if (fromDrive) {
      current = fromDrive as unknown as FirestoreSubmissionDoc;
    }
  }

  if (!current) throw new Error('Không tìm thấy bài nộp.');

  let reading = 0;
  let paragraph = 0;
  let essay = 0;
  for (const q of body.questions || []) {
    const qMax = Math.max(0, Number(q.maxScore) || 0);
    const val = Math.max(0, Math.min(qMax || 10, Number(q.score) || 0));
    if (q.questionId.startsWith('reading_')) reading += val;
    else if (q.questionId === 'writing_paragraph') paragraph = val;
    else if (q.questionId === 'writing_essay') essay = val;
  }
  reading = Math.round(reading * 100) / 100;
  paragraph = Math.round(paragraph * 100) / 100;
  essay = Math.round(essay * 100) / 100;
  const aiEssayScore = Math.round((paragraph + essay) * 100) / 100;
  const rawTotal = Math.round((reading + aiEssayScore) * 100) / 100;
  const aiTotalScore = Math.min(10, Math.round(rawTotal * 4) / 4);
  const aiScores = { reading, paragraph, essay, total: aiTotalScore };

  const warnings = Array.isArray(body.ocrWarnings)
    ? body.ocrWarnings.map((w) => clampStr(String(w || ''), 400)).filter(Boolean).slice(0, 10)
    : [];

  const aiResult: GradingResult = {
    student: { class: current.className, fullName: current.studentName },
    exam: { examId: current.examId, examTitle: current.examTitle },
    ocr: {
      status: warnings.length > 0 ? 'warning' : 'ok',
      warnings,
      needsTeacherImageCheck: warnings.length > 0 || Boolean(body.needsTeacherReview),
    },
    scores: { reading, paragraph, essay, rawTotal, total: aiTotalScore },
    questions: body.questions,
    summary: body.summary,
    reviewStatus: 'AI đã chấm — Chờ giáo viên xác nhận',
  };

  const aiFeedback: AiFeedbackPayload = {
    essayItems: (body.questions || [])
      .filter((q) => !q.questionId.startsWith('reading_'))
      .map((q) => ({
        question: q.label,
        maxScore: Number(q.maxScore) || 0,
        score: Number(q.score) || 0,
        comment: [q.strengths, q.improvements, q.suggestion].filter(Boolean).join(' · '),
      })),
    overallComment: [body.summary?.strengths, body.summary?.mistakes, body.summary?.studySuggestions]
      .filter(Boolean)
      .join('\n'),
    confidence: body.confidence || (body.needsTeacherReview || warnings.length > 0 ? 'low' : 'high'),
    needsTeacherReview: Boolean(body.needsTeacherReview || warnings.length > 0),
    reviewReason: clampStr(body.reviewReason || warnings.join(' | '), 1000),
  };

  const nowIso = new Date().toISOString();

  // Primary save to Firestore (create document if it only lived on Drive) + 1 backup copy on Google Drive
  const basePendingPayload: Record<string, unknown> = {
    ...current,
    id: submissionId,
    submissionId,
    status: 'ai_graded_pending_review',
    progressStep: 5,
    progressMessage: 'AI đã chấm xong — Chờ giáo viên kiểm tra và xác nhận công bố.',
    aiResult,
    aiFeedback,
    aiScores,
    aiEssayScore,
    aiTotalScore,
    mcqScore: current.mcqScore ?? reading,
    needsTeacherReview: Boolean(aiFeedback.needsTeacherReview),
    reviewReason: clampOptStr(aiFeedback.reviewReason, 1500),
    updatedAt: nowIso,
    pendingFirestoreSync: false,
  };

  let firestoreSaved = false;
  let createPayload: Record<string, unknown> | null = null;
  try {
    if (existsInFirestore) {
      await updateDoc(subRef, {
        status: 'ai_graded_pending_review',
        progressStep: 5,
        progressMessage: 'AI đã chấm xong — Chờ giáo viên kiểm tra và xác nhận công bố.',
        aiResult,
        aiFeedback,
        aiScores,
        aiEssayScore,
        aiTotalScore,
        mcqScore: current.mcqScore ?? reading,
        needsTeacherReview: Boolean(aiFeedback.needsTeacherReview),
        reviewReason: clampOptStr(aiFeedback.reviewReason, 1500),
        pendingFirestoreSync: false,
        updatedAt: serverTimestamp(),
      });
    } else {
      createPayload = buildFirestoreSubmissionCreatePayload(basePendingPayload, nowIso);
      await setDoc(subRef, createPayload);
    }
    firestoreSaved = true;
  } catch (err) {
    if (!isQuotaOrNetworkFirestoreError(err)) {
      // If setDoc failed with permission-denied, the document might already exist on server (allow update rejects createdAt)
      let updateFallbackErr: string | null = null;
      if (!existsInFirestore) {
        try {
          await updateDoc(subRef, {
            status: 'ai_graded_pending_review',
            progressStep: 5,
            progressMessage: 'AI đã chấm xong — Chờ giáo viên kiểm tra và xác nhận công bố.',
            aiResult,
            aiFeedback,
            aiScores,
            aiEssayScore,
            aiTotalScore,
            mcqScore: current.mcqScore ?? reading,
            needsTeacherReview: Boolean(aiFeedback.needsTeacherReview),
            reviewReason: clampOptStr(aiFeedback.reviewReason, 1500),
            pendingFirestoreSync: false,
            updatedAt: serverTimestamp(),
          });
          firestoreSaved = true;
          existsInFirestore = true;
        } catch (updErr) {
          updateFallbackErr = updErr instanceof Error ? updErr.message : String(updErr);
        }
      }
      if (!firestoreSaved) {
        // Save backup copy on Google Drive first so AI grading work is never lost
        const fallbackDrivePayload = {
          ...basePendingPayload,
          firestoreFailed: true,
          pendingFirestoreSync: true,
        };
        await backupSubmissionToDriveOnce(fallbackDrivePayload, { awaitDrive: true });
        invalidateAdminSubmissionsCache();
        let errForHandler: unknown = err;
        if (!existsInFirestore && createPayload) {
          let admProbe = 'unknown';
          let tokInfo = 'none';
          try {
            const tok = await auth.currentUser?.getIdTokenResult(false);
            tokInfo = `${tok?.claims?.email ?? 'missing'}|v=${String(tok?.claims?.email_verified)}`;
          } catch (tErr) {
            tokInfo = `err:${tErr instanceof Error ? tErr.message : String(tErr)}`;
          }
          try {
            await getDocs(query(collection(db, 'submissions'), limit(1)));
            admProbe = 'list_ok';
          } catch (aErr) {
            admProbe = `list_err:${aErr instanceof Error ? aErr.message : String(aErr)}`;
          }
          const issues = diagnoseSubmissionCreatePayload(createPayload, submissionId);
          console.error(
            'Submission CREATE (AI pending) rule audit:',
            JSON.stringify({
              submissionId,
              existsCheckInfo,
              admProbe,
              tokInfo,
              updateFallbackErr,
              issues,
              keys: Object.keys(createPayload).sort(),
            })
          );
          if (err instanceof Error) {
            errForHandler = new Error(
              `${err.message} [exists=${existsCheckInfo}; adm=${admProbe}; tok=${tokInfo}; upd=${updateFallbackErr ?? 'skip'}; issues=${issues.join(',') || 'none'}]`
            );
          }
        }
        handleFirestoreError(
          errForHandler,
          existsInFirestore ? OperationType.UPDATE : OperationType.CREATE,
          `submissions/${submissionId}`
        );
      }
    } else {
      console.warn('Firestore quota reached while saving AI pending grade; saving backup to Google Drive:', submissionId);
    }
  }

  if (firestoreSaved) {
    const cleanLookupClass = normalizeClassCode(current.className) || '7A5';
    const cleanLookupStudentId = Math.max(
      1,
      Math.min(999999999999, Math.round(Number(current.studentId) || 1))
    );
    const cleanLookupExamId =
      String(current.examId || 'de-01')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 64) || 'de-01';
    const lookupId = buildSubmissionLookupId(
      cleanLookupClass,
      cleanLookupStudentId,
      cleanLookupExamId
    );
    try {
      await setDoc(doc(db, 'submissionLookup', lookupId), {
        id: lookupId,
        submissionId,
        className: cleanLookupClass,
        studentId: cleanLookupStudentId,
        examId: cleanLookupExamId,
        submittedAt: clampStr(current.submittedAt || nowIso, 64),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (!isQuotaOrNetworkFirestoreError(err)) {
        handleFirestoreError(err, OperationType.WRITE, `submissionLookup/${lookupId}`);
      }
    }
  }

  // Always save 1 backup copy on Google Drive
  const drivePayload: Record<string, unknown> = {
    ...basePendingPayload,
    firestoreFailed: !firestoreSaved,
    pendingFirestoreSync: !firestoreSaved,
  };
  const driveBackupSaved = await backupSubmissionToDriveOnce(drivePayload, {
    awaitDrive: !firestoreSaved,
  });

  invalidateAdminSubmissionsCache();
  return {
    ok: true,
    aiTotalScore,
    firestoreSaved,
    driveBackupSaved,
    pendingFirestoreSync: !firestoreSaved,
  };
}

export async function batchConfirmHighConfidenceSubmissionsFirestore(
  targetIds?: string[]
): Promise<{ confirmedCount: number; skippedCount: number }> {
  const allSubs = await fetchAllAdminSubmissions();
  const targetSet = Array.isArray(targetIds) && targetIds.length > 0 ? new Set(targetIds) : null;
  const candidates = allSubs.filter((s) => {
    if (targetSet && !targetSet.has(s.id)) return false;
    if (!isSubmissionPendingReviewStatus(s.status)) return false;
    if (s.needsTeacherReview) return false;
    if (s.aiFeedback?.confidence && s.aiFeedback.confidence !== 'high') return false;
    const hasAi = Boolean(s.aiResult) || s.aiScores?.total !== null;
    return hasAi;
  });

  if (candidates.length === 0) {
    return { confirmedCount: 0, skippedCount: allSubs.length };
  }

  const actor = getCurrentTeacherLabel();
  const nowIso = new Date().toISOString();
  let confirmedCount = 0;

  for (let i = 0; i < candidates.length; i += 100) {
    const chunk = candidates.slice(i, i + 100);
    const existenceChecks = await Promise.all(
      chunk.map((item) =>
        getDoc(doc(db, 'submissions', item.id))
          .then((s) => s.exists())
          .catch(() => false)
      )
    );
    const batch = writeBatch(db);
    chunk.forEach((item, idx) => {
      const scores = sanitizeScoreSummary(item.teacherAdjustedResult?.scores || item.aiScores);
      const rawEssay =
        item.aiEssayScore ??
        Math.round(((scores.paragraph ?? 0) + (scores.essay ?? 0)) * 100) / 100;
      const finalEssayScore = Math.min(10, Math.max(0, Math.round((Number(rawEssay) || 0) * 100) / 100));
      const finalTotalScore = Math.min(
        10,
        Math.max(0, Math.round((Number(scores.total ?? item.aiTotalScore ?? 0) || 0) * 100) / 100)
      );
      const subRef = doc(db, 'submissions', item.id);
      const existsInFirestore = Boolean(existenceChecks[idx]);
      if (existsInFirestore) {
        batch.update(subRef, {
          status: 'confirmed_published',
          teacherAdjustedResult: item.teacherAdjustedResult ?? item.aiResult ?? null,
          officialScores: { ...scores, total: finalTotalScore },
          finalEssayScore,
          finalTotalScore,
          confirmedBy: actor,
          confirmedAt: nowIso,
          teacherConfirmedBy: actor,
          teacherConfirmedAt: nowIso,
          needsTeacherReview: false,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(
          subRef,
          buildFirestoreSubmissionCreatePayload(
            {
              ...(item as unknown as Record<string, unknown>),
              id: item.id,
              status: 'confirmed_published',
              teacherAdjustedResult: item.teacherAdjustedResult ?? item.aiResult ?? null,
              officialScores: { ...scores, total: finalTotalScore },
              finalEssayScore,
              finalTotalScore,
              confirmedBy: actor,
              confirmedAt: nowIso,
              teacherConfirmedBy: actor,
              teacherConfirmedAt: nowIso,
              needsTeacherReview: false,
            },
            nowIso
          )
        );
      }

      const cleanBatchClass = normalizeClassCode(item.className) || '7A5';
      const cleanBatchStudentId = Math.max(
        1,
        Math.min(999999999999, Math.round(Number(item.studentId) || 1))
      );
      const cleanBatchExamId =
        String(item.examId || 'de-01')
          .replace(/[^a-zA-Z0-9_-]/g, '')
          .slice(0, 64) || 'de-01';
      const lookupId = buildSubmissionLookupId(
        cleanBatchClass,
        cleanBatchStudentId,
        cleanBatchExamId
      );
      batch.set(doc(db, 'submissionLookup', lookupId), {
        id: lookupId,
        submissionId: item.id,
        className: cleanBatchClass,
        studentId: cleanBatchStudentId,
        examId: cleanBatchExamId,
        submittedAt: clampStr(item.submittedAt || nowIso, 64),
        updatedAt: serverTimestamp(),
      });

      const histId = `gh_${Date.now()}_${generateRandomHex(4)}`;
      batch.set(doc(db, 'gradeHistory', histId), {
        numericId: Date.now(),
        submissionId: item.id,
        action: 'batch_confirmed',
        aiTotal: item.aiTotalScore ?? scores.total ?? null,
        previousOfficialTotal: item.officialScores?.total ?? null,
        newOfficialTotal: finalTotalScore,
        actor,
        reason: 'Xác nhận hàng loạt bài đạt độ tin cậy cao',
        createdAt: serverTimestamp(),
      });
      confirmedCount++;
    });
    await batch.commit();
  }

  for (const item of candidates) {
    const scores = sanitizeScoreSummary(item.teacherAdjustedResult?.scores || item.aiScores);
    const finalTotalScore = scores.total ?? item.aiTotalScore ?? 0;
    const drivePayload = {
      ...item,
      submissionId: item.id,
      status: 'confirmed_published',
      officialScores: { ...scores, total: finalTotalScore },
      finalEssayScore:
        item.aiEssayScore ??
        Math.round(((scores.paragraph ?? 0) + (scores.essay ?? 0)) * 100) / 100,
      finalTotalScore,
      confirmedBy: actor,
      confirmedAt: nowIso,
      teacherConfirmedBy: actor,
      teacherConfirmedAt: nowIso,
      needsTeacherReview: false,
      updatedAt: nowIso,
      pendingFirestoreSync: false,
    };
    void backupSubmissionToDriveOnce(drivePayload, { awaitDrive: false });
  }

  invalidateAdminSubmissionsCache();
  await writeAuditLog('teacher', actor, 'batch_confirm_submissions', 'submissions', 'batch', {
    confirmedCount,
  });
  return { confirmedCount, skippedCount: Math.max(0, allSubs.length - confirmedCount) };
}

export interface ExamImageStorageSummary {
  examId: string;
  examTitle: string;
  submissionCount: number;
  totalImages: number;
  confirmedCount: number;
  unconfirmedCount: number;
  expired30dCount: number;
}

const IMAGE_RETENTION_DAYS = 30;
const AUTO_PURGE_THROTTLE_KEY = 'toan_thcs_last_30d_image_purge_at';
const AUTO_PURGE_THROTTLE_MS = 12 * 60 * 60 * 1000;

function isOlderThanDays(submittedAtIso: string | undefined, createdAtTs: unknown, days: number): boolean {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  if (submittedAtIso) {
    const ms = Date.parse(submittedAtIso);
    if (Number.isFinite(ms)) return ms <= cutoff;
  }
  const tsIso = timestampToIso(createdAtTs);
  if (tsIso) {
    const ms = Date.parse(tsIso);
    if (Number.isFinite(ms)) return ms <= cutoff;
  }
  return false;
}

export async function getExamImageStorageStatsFirestore(): Promise<ExamImageStorageSummary[]> {
  try {
    const subs = await fetchAllAdminSubmissions();
    const byExam = new Map<string, ExamImageStorageSummary>();
    for (const s of subs) {
      const pendingCount = Number(s.pendingImageCount) || 0;
      const driveCount = Array.isArray(s.images)
        ? s.images.filter((i) => Boolean(extractGoogleDriveFileId(i.url))).length
        : 0;
      const imgCount = pendingCount + driveCount;
      if (imgCount <= 0) continue;
      const existing = byExam.get(s.examId) || {
        examId: s.examId,
        examTitle: s.examTitle || s.examId,
        submissionCount: 0,
        totalImages: 0,
        confirmedCount: 0,
        unconfirmedCount: 0,
        expired30dCount: 0,
      };
      existing.submissionCount += 1;
      existing.totalImages += imgCount;
      if (isSubmissionConfirmedStatus(s.status)) existing.confirmedCount += 1;
      else existing.unconfirmedCount += 1;
      if (isOlderThanDays(s.submittedAt, s.createdAt, IMAGE_RETENTION_DAYS)) {
        existing.expired30dCount += 1;
      }
      byExam.set(s.examId, existing);
    }
    return Array.from(byExam.values()).sort((a, b) => b.totalImages - a.totalImages);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'submissions');
  }
}

export async function autoPurgeExpiredPendingImagesFirestore(
  maxAgeDays = IMAGE_RETENTION_DAYS
): Promise<{ ran: boolean; clearedSubmissions: number; clearedImages: number }> {
  if (typeof window !== 'undefined') {
    try {
      const lastRun = Number(window.localStorage.getItem(AUTO_PURGE_THROTTLE_KEY) || '0');
      if (lastRun > 0 && Date.now() - lastRun < AUTO_PURGE_THROTTLE_MS) {
        return { ran: false, clearedSubmissions: 0, clearedImages: 0 };
      }
    } catch {
      // Ignore storage access errors
    }
  }

  let expiredSubs: Array<{ id: string; data: FirestoreSubmissionDoc }> = [];
  try {
    const snap = await getDocs(
      query(collection(db, 'submissions'), where('pendingImageCount', '>', 0), limit(500))
    );
    expiredSubs = snap.docs
      .map((d) => ({ id: d.id, data: d.data() as FirestoreSubmissionDoc }))
      .filter(
        (item) =>
          (Number(item.data.pendingImageCount) || 0) > 0 &&
          isOlderThanDays(item.data.submittedAt, item.data.createdAt, maxAgeDays)
      );
  } catch {
    return { ran: false, clearedSubmissions: 0, clearedImages: 0 };
  }

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(AUTO_PURGE_THROTTLE_KEY, String(Date.now()));
    } catch {
      // Ignore storage quota errors
    }
  }

  if (expiredSubs.length === 0) {
    return { ran: true, clearedSubmissions: 0, clearedImages: 0 };
  }

  let clearedSubmissions = 0;
  let clearedImages = 0;
  let batch = writeBatch(db);
  let opsInBatch = 0;

  const flushBatch = async () => {
    if (opsInBatch === 0) return;
    await batch.commit();
    batch = writeBatch(db);
    opsInBatch = 0;
  };

  try {
    for (const item of expiredSubs) {
      const pendingSnap = await getDocs(
        query(collection(db, 'submissions', item.id, 'pendingImages'), limit(30))
      );
      for (const pDoc of pendingSnap.docs) {
        batch.delete(pDoc.ref);
        opsInBatch += 1;
        clearedImages += 1;
        if (opsInBatch >= 420) await flushBatch();
      }
      batch.update(doc(db, 'submissions', item.id), {
        pendingImageCount: 0,
        updatedAt: serverTimestamp(),
      });
      opsInBatch += 1;
      clearedSubmissions += 1;
      if (opsInBatch >= 420) await flushBatch();
    }
    await flushBatch();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, 'submissions/expired/pendingImages');
  }

  if (clearedSubmissions > 0) {
    invalidateAdminSubmissionsCache();
    await writeAuditLog(
      'system',
      getCurrentTeacherLabel(),
      'auto_purged_30d_images',
      'submissions',
      'retention_30d',
      {
        maxAgeDays,
        clearedSubmissions,
        clearedImages,
      }
    );
  }

  return { ran: true, clearedSubmissions, clearedImages };
}

export async function purgeExamPendingImagesAdminFirestore(
  examId: string
): Promise<{ ok: boolean; clearedSubmissions: number; clearedImages: number }> {
  const cleanExamId = String(examId || '').trim();
  if (!cleanExamId) {
    throw new Error('Thiếu mã đề thi để dọn ảnh.');
  }

  let subDocs: Array<{ id: string; data: FirestoreSubmissionDoc }> = [];
  try {
    const snap = await getDocs(
      query(collection(db, 'submissions'), where('examId', '==', cleanExamId), limit(300))
    );
    subDocs = snap.docs
      .map((d) => ({ id: d.id, data: d.data() as FirestoreSubmissionDoc }))
      .filter((item) => (Number(item.data.pendingImageCount) || 0) > 0 || (item.data.images?.length ?? 0) > 0);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'submissions');
  }

  const driveCfg = loadLocalDriveConfig();
  const driveFileIdsToDelete: string[] = [];

  let clearedSubmissions = 0;
  let clearedImages = 0;
  let batch = writeBatch(db);
  let opsInBatch = 0;

  const flushBatch = async () => {
    if (opsInBatch === 0) return;
    await batch.commit();
    batch = writeBatch(db);
    opsInBatch = 0;
  };

  try {
    for (const item of subDocs) {
      const pendingSnap = await getDocs(
        query(collection(db, 'submissions', item.id, 'pendingImages'), limit(30))
      );
      const itemDriveIds = (item.data.images || [])
        .map((img) => extractGoogleDriveFileId(img.url))
        .filter((fid): fid is string => Boolean(fid));

      if (pendingSnap.empty && (Number(item.data.pendingImageCount) || 0) === 0 && itemDriveIds.length === 0) {
        continue;
      }

      for (const pDoc of pendingSnap.docs) {
        batch.delete(pDoc.ref);
        opsInBatch += 1;
        clearedImages += 1;
        if (opsInBatch >= 420) await flushBatch();
      }

      driveFileIdsToDelete.push(...itemDriveIds);
      clearedImages += itemDriveIds.length;

      const cleanedImages = (item.data.images || []).map((img) =>
        extractGoogleDriveFileId(img.url) ? { ...img, url: '' } : img
      );

      batch.update(doc(db, 'submissions', item.id), {
        pendingImageCount: 0,
        images: cleanedImages,
        updatedAt: serverTimestamp(),
      });
      opsInBatch += 1;
      clearedSubmissions += 1;
      if (opsInBatch >= 420) await flushBatch();
    }

    await flushBatch();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `submissions/exam/${cleanExamId}/pendingImages`);
  }

  if (driveFileIdsToDelete.length > 0 && isValidGoogleDriveWebhookUrl(driveCfg.webhookUrl)) {
    for (let i = 0; i < driveFileIdsToDelete.length; i += 50) {
      await deleteDriveFilesViaWebhook(driveCfg.webhookUrl, driveFileIdsToDelete.slice(i, i + 50));
    }
  }

  invalidateAdminSubmissionsCache();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'exam_images_purged', 'exam', cleanExamId, {
    clearedSubmissions,
    clearedImages,
    driveDeletedCount: driveFileIdsToDelete.length,
  });

  return { ok: true, clearedSubmissions, clearedImages };
}

export async function regradeSubmissionAdminFirestore(
  submissionId: string,
  options?: { isAutoRetry?: boolean }
): Promise<{ ok: boolean; outcome: 'graded' | 'congested'; message?: string; aiTotal?: number | null }> {
  const isAutoRetry = Boolean(options?.isAutoRetry);
  const subRef = doc(db, 'submissions', submissionId);
  const subSnap = await getDoc(subRef).catch(() => null);
  let sub: FirestoreSubmissionDoc | null = subSnap?.exists()
    ? (subSnap.data() as FirestoreSubmissionDoc)
    : null;
  const existsInFirestore = Boolean(subSnap?.exists());
  if (!sub) {
    const fromDrive = await fetchDriveSubmissionById(submissionId);
    if (fromDrive) sub = fromDrive as unknown as FirestoreSubmissionDoc;
  }
  if (!sub) throw new Error('Không tìm thấy bài nộp.');

  const [examSnap, rubricSnap, pendingImgSnap] = await Promise.all([
    getDoc(doc(db, 'exams', sub.examId)),
    getDoc(doc(db, 'examRubrics', sub.examId)),
    existsInFirestore
      ? getDocs(query(collection(db, 'submissions', submissionId, 'pendingImages'), limit(25)))
      : Promise.resolve(null),
  ]);
  if (!examSnap.exists()) throw new Error('Không tìm thấy đề thi gốc của bài nộp này.');
  const exam = examSnap.data() as FirestoreExamDoc;
  const rubricText = rubricSnap.exists()
    ? String((rubricSnap.data() as FirestoreRubricDoc).rubricText || '')
    : '';
  const pendingImages: PendingImageDoc[] = pendingImgSnap
    ? pendingImgSnap.docs
        .map((d) => d.data() as PendingImageDoc)
        .sort((a, b) => (a.pageOrder || 1) - (b.pageOrder || 1))
    : [];

  const hasTypedText = Object.values(sub.typedAnswers || {}).some(
    (v) => typeof v === 'string' && v.trim().length > 0
  );
  if (pendingImages.length === 0 && !hasTypedText) {
    throw new Error(
      'Ảnh bài làm của kỳ thi này đã được dọn sau khi kết thúc thi và bài không có phần gõ chữ, nên hệ thống chặn chấm lại để tránh ghi 0 điểm.'
    );
  }

  type RegradeServerResponse = {
    status: 'awaiting_confirmation' | 'needs_teacher_review' | 'error';
    progressStep: number;
    progressMessage: string;
    ocrResult?: OcrResult | null;
    aiResult: GradingResult | null;
    aiScores: {
      reading: number | null;
      paragraph: number | null;
      essay: number | null;
      total: number | null;
    };
    errorMessage: string | null;
    queuedForRetry?: boolean;
    retryReason?: string | null;
  };

  let aiOutcome: RegradeServerResponse;
  try {
    aiOutcome = await rawServerJson<RegradeServerResponse>('/api/ai/regrade-submission', {
      method: 'POST',
      timeoutMs: 52000,
      body: JSON.stringify({
        className: sub.className,
        studentName: sub.studentName,
        exam: {
          id: exam.id,
          title: exam.title,
          fullText: exam.fullText,
          questions: sanitizeQuestions(exam.questions),
        },
        rubricText,
        encryptedRubric: exam.encryptedRubric || '',
        typedAnswers: sub.typedAnswers || {},
        ocrResult: sub.ocrResult || null,
        pendingImages: pendingImages.map((img) => ({
          id: img.id,
          questionId: img.questionId,
          pageOrder: img.pageOrder,
          mimeType: img.mimeType,
          originalName: img.originalName,
          base64Data: img.base64Data,
        })),
      }),
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || '');
    if (/API_KEY_INVALID|PERMISSION_DENIED|GEMINI_API_KEY/i.test(rawMsg)) {
      throw err;
    }
    aiOutcome = {
      status: 'needs_teacher_review',
      progressStep: 2,
      progressMessage: 'AI vẫn đang nghẽn tạm thời.',
      aiResult: null,
      aiScores: { reading: null, paragraph: null, essay: null, total: null },
      errorMessage: 'AI miễn phí mới nhất vẫn đang nghẽn tạm thời. Hệ thống đã dời lịch tự chấm lại thêm 60 phút.',
      queuedForRetry: true,
      retryReason: 'AI miễn phí mới nhất vẫn đang nghẽn tạm thời. Hệ thống đã dời lịch tự chấm lại thêm 60 phút.',
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (aiOutcome.queuedForRetry) {
    const prevCount = Number(sub.aiRetryCount) || 0;
    const nextCount = isAutoRetry ? Math.min(5, prevCount + 1) : prevCount;
    const reachedLimit = nextCount >= MAX_AUTO_AI_RETRIES;
    const nextRetryAt = reachedLimit ? null : new Date(nowMs + AI_RETRY_INTERVAL_MS).toISOString();
    const reasonMsg = reachedLimit
      ? `Đã tự động thử chấm lại ${MAX_AUTO_AI_RETRIES} lần nhưng AI vẫn nghẽn. Giáo viên vui lòng bấm "Chấm lại ngay" hoặc "Chấm lại các bài bị nghẽn".`
      : clampOptStr(aiOutcome.retryReason || aiOutcome.errorMessage, 1000) ||
        'AI đang tạm nghẽn — đã hẹn tự động chấm lại sau 60 phút.';

    const retryDrivePayload: Record<string, unknown> = {
      ...sub,
      id: submissionId,
      submissionId,
      status: 'needs_teacher_review',
      progressStep: 2,
      progressMessage: clampStr(reasonMsg, 300),
      errorMessage: clampOptStr(reasonMsg, 1000),
      aiRetryPending: true,
      aiRetryCount: nextCount,
      nextAiRetryAt: nextRetryAt,
      lastAiRetryAt: nowIso,
      updatedAt: nowIso,
    };
    await backupSubmissionToDriveOnce(retryDrivePayload, { awaitDrive: !existsInFirestore });

    if (existsInFirestore) {
      try {
        await updateDoc(subRef, {
          status: 'needs_teacher_review',
          progressStep: 2,
          progressMessage: clampStr(reasonMsg, 300),
          errorMessage: clampOptStr(reasonMsg, 1000),
          aiRetryPending: true,
          aiRetryCount: nextCount,
          nextAiRetryAt: nextRetryAt,
          lastAiRetryAt: nowIso,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `submissions/${submissionId}`);
      }
    }

    return { ok: false, outcome: 'congested', message: reasonMsg };
  }

  const gradedDrivePayload: Record<string, unknown> = {
    ...sub,
    id: submissionId,
    submissionId,
    status: aiOutcome.status,
    progressStep: 5,
    progressMessage: clampStr(aiOutcome.progressMessage || 'Đã chấm lại bằng AI miễn phí mới nhất.', 300),
    ocrResult: aiOutcome.ocrResult ?? sub.ocrResult ?? null,
    aiResult: aiOutcome.aiResult ?? null,
    aiScores: sanitizeScoreSummary(aiOutcome.aiScores),
    errorMessage: clampOptStr(aiOutcome.errorMessage, 1000),
    aiRetryPending: false,
    aiRetryCount: isAutoRetry ? Math.min(5, (Number(sub.aiRetryCount) || 0) + 1) : Number(sub.aiRetryCount) || 0,
    nextAiRetryAt: null,
    lastAiRetryAt: nowIso,
    updatedAt: nowIso,
  };
  await backupSubmissionToDriveOnce(gradedDrivePayload, { awaitDrive: !existsInFirestore });

  if (existsInFirestore) {
    try {
      await updateDoc(subRef, {
        status: aiOutcome.status,
        progressStep: 5,
        progressMessage: clampStr(aiOutcome.progressMessage || 'Đã chấm lại bằng AI miễn phí mới nhất.', 300),
        ocrResult: aiOutcome.ocrResult ?? sub.ocrResult ?? null,
        aiResult: aiOutcome.aiResult ?? null,
        aiScores: sanitizeScoreSummary(aiOutcome.aiScores),
        errorMessage: clampOptStr(aiOutcome.errorMessage, 1000),
        aiRetryPending: false,
        aiRetryCount: isAutoRetry ? Math.min(5, (Number(sub.aiRetryCount) || 0) + 1) : Number(sub.aiRetryCount) || 0,
        nextAiRetryAt: null,
        lastAiRetryAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `submissions/${submissionId}`);
    }
  }

  invalidateAdminSubmissionsCache();
  await writeAuditLog(
    'teacher',
    getCurrentTeacherLabel(),
    isAutoRetry ? 'submission_auto_regraded' : 'submission_regraded',
    'submission',
    submissionId,
    {
      aiTotal: aiOutcome.aiScores?.total ?? null,
    }
  );

  return { ok: true, outcome: 'graded', aiTotal: aiOutcome.aiScores?.total ?? null };
}

export async function deleteSubmissionAdminFirestore(submissionId: string): Promise<{ ok: boolean }> {
  let driveIdsToDelete: string[] = [];
  try {
    const subRef = doc(db, 'submissions', submissionId);
    const [subSnap, pendingSnap] = await Promise.all([
      getDoc(subRef).catch(() => null),
      getDocs(query(collection(db, 'submissions', submissionId, 'pendingImages'), limit(25))).catch(
        () => null
      ),
    ]);
    let matchingLookupRef: ReturnType<typeof doc> | null = null;
    if (subSnap?.exists()) {
      const subData = subSnap.data() as FirestoreSubmissionDoc;
      driveIdsToDelete = (subData.images || [])
        .map((img) => extractGoogleDriveFileId(img.url))
        .filter((fid): fid is string => Boolean(fid));
      const lookupId = buildSubmissionLookupId(subData.className, subData.studentId, subData.examId);
      const lRef = doc(db, 'submissionLookup', lookupId);
      const lSnap = await getDoc(lRef).catch(() => null);
      if (lSnap?.exists() && (lSnap.data() as { submissionId?: string }).submissionId === submissionId) {
        matchingLookupRef = lRef;
      }
    } else {
      const driveSub = await fetchDriveSubmissionById(submissionId).catch(() => null);
      if (driveSub && Array.isArray((driveSub as { images?: SubmissionImageMeta[] }).images)) {
        driveIdsToDelete = ((driveSub as { images?: SubmissionImageMeta[] }).images || [])
          .map((img) => extractGoogleDriveFileId(img.url))
          .filter((fid): fid is string => Boolean(fid));
      }
    }

    if (subSnap?.exists() || (pendingSnap && !pendingSnap.empty) || matchingLookupRef) {
      const batch = writeBatch(db);
      if (pendingSnap) {
        for (const pDoc of pendingSnap.docs) {
          batch.delete(pDoc.ref);
        }
      }
      if (subSnap?.exists()) {
        batch.delete(doc(db, 'submissions', submissionId, 'private', 'teacher'));
        batch.delete(subRef);
      }
      if (matchingLookupRef) {
        batch.delete(matchingLookupRef);
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `submissions/${submissionId}`);
  }

  const idToken = await getCurrentTeacherIdToken();
  void deleteDriveSubmissionFromServer(idToken, submissionId).catch(() => false);

  if (driveIdsToDelete.length > 0) {
    const cfg = loadLocalDriveConfig();
    if (isValidGoogleDriveWebhookUrl(cfg.webhookUrl)) {
      void deleteDriveFilesViaWebhook(cfg.webhookUrl, driveIdsToDelete).catch(() => undefined);
    }
  }
  invalidateAdminSubmissionsCache();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'submission_deleted', 'submission', submissionId);
  return { ok: true };
}

const LOOKUP_BACKFILL_FLAG_KEY = 'math_submission_lookup_backfill_v1';

export async function backfillSubmissionLookupAdminFirestore(): Promise<{ synced: number }> {
  try {
    if (typeof window !== 'undefined' && window.localStorage.getItem(LOOKUP_BACKFILL_FLAG_KEY) === '1') {
      return { synced: 0 };
    }
  } catch {
    // Ignore storage access errors
  }

  let fsSubs: FirestoreSubmissionDoc[] = [];
  try {
    const snap = await getDocs(query(collection(db, 'submissions'), limit(500)));
    fsSubs = snap.docs.map((d) => d.data() as FirestoreSubmissionDoc);
  } catch {
    return { synced: 0 };
  }

  if (fsSubs.length === 0) {
    try {
      if (typeof window !== 'undefined') window.localStorage.setItem(LOOKUP_BACKFILL_FLAG_KEY, '1');
    } catch {
      // ignore
    }
    return { synced: 0 };
  }

  const bestByKey = new Map<string, FirestoreSubmissionDoc>();
  for (const sub of fsSubs) {
    const key = buildSubmissionLookupId(sub.className, sub.studentId, sub.examId);
    const prev = bestByKey.get(key);
    if (!prev) {
      bestByKey.set(key, sub);
      continue;
    }
    const prevConfirmed = isSubmissionConfirmedStatus(prev.status);
    const currConfirmed = isSubmissionConfirmedStatus(sub.status);
    if (currConfirmed && !prevConfirmed) {
      bestByKey.set(key, sub);
    } else if (currConfirmed === prevConfirmed && (sub.submittedAt || '') > (prev.submittedAt || '')) {
      bestByKey.set(key, sub);
    }
  }

  const entries = Array.from(bestByKey.entries());
  let synced = 0;
  for (let i = 0; i < entries.length; i += 350) {
    const slice = entries.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const [lookupId, sub] of slice) {
      batch.set(doc(db, 'submissionLookup', lookupId), {
        id: lookupId,
        submissionId: sub.id,
        className: normalizeClassCode(sub.className),
        studentId: Math.max(1, Math.round(Number(sub.studentId) || 1)),
        examId: sub.examId,
        submittedAt: sub.submittedAt || new Date().toISOString(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    synced += slice.length;
  }

  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(LOOKUP_BACKFILL_FLAG_KEY, '1');
  } catch {
    // ignore
  }
  return { synced };
}

// ============================================================================
// 3. GRADEBOOK, ANALYTICS, AUDIT LOGS, EXCEL EXPORT & BACKUP
// ============================================================================

function toDisplayStatus(
  subStatus: SubmissionStatus | null,
  officialScore: number | null
): GradebookRow['displayStatus'] {
  if (!subStatus) return 'Chưa thi';
  if (isSubmissionConfirmedStatus(subStatus) && officialScore !== null) return 'Đã xác nhận';
  if (subStatus === 'needs_teacher_review' || subStatus === 'error') return 'Cần GV kiểm tra';
  if (
    subStatus === 'ai_graded_pending_review' ||
    subStatus === 'awaiting_confirmation' ||
    subStatus === 'submitted' ||
    subStatus === 'pending_media_sync'
  ) {
    return 'Chờ xác nhận';
  }
  return 'Đang chấm';
}

async function fetchSubmissionsForClassScope(
  cleanClass: string,
  examId?: string
): Promise<FirestoreSubmissionDoc[]> {
  if (
    adminSubmissionsMemCache &&
    Date.now() - adminSubmissionsMemCache.ts < ADMIN_SUBMISSIONS_CACHE_TTL_MS
  ) {
    return applyRecoveredOverlay(adminSubmissionsMemCache.data).filter(
      (s) =>
        normalizeClassCode(s.className) === cleanClass &&
        (!examId || s.examId === examId)
    );
  }

  let firestoreList: FirestoreSubmissionDoc[] = [];
  let fsFailed = false;
  try {
    const constraints = [where('className', '==', cleanClass)];
    if (examId) constraints.push(where('examId', '==', examId));
    const snap = await getDocs(query(collection(db, 'submissions'), ...constraints, limit(250)));
    firestoreList = snap.docs.map((s) => s.data() as FirestoreSubmissionDoc);
  } catch {
    fsFailed = true;
    firestoreList = [];
  }

  if (!fsFailed) {
    return applyRecoveredOverlay(firestoreList)
      .filter(
        (s) =>
          normalizeClassCode(s.className) === cleanClass &&
          (!examId || s.examId === examId)
      )
      .sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''));
  }

  // Fallback only if Firestore read failed
  let driveList: Array<Record<string, unknown>> = [];
  try {
    const res = await listDriveSubmissionsFromServer({ cacheOnly: true });
    driveList = (res.submissions || []).filter((raw) => {
      const r = raw as { className?: string; examId?: string };
      return (
        normalizeClassCode(String(r.className || '')) === cleanClass &&
        (!examId || String(r.examId || '') === examId)
      );
    });
  } catch {
    driveList = [];
  }

  return mergeSubmissionListsPreferBetter(firestoreList, driveList);
}

export async function getClassExamGradebookFirestore(
  className: string,
  examId: string
): Promise<{ rows: GradebookRow[]; stats: ClassExamStats }> {
  const cleanClass = normalizeClassCode(className);
  const [{ students }, subsForClassExam] = await Promise.all([
    getPublicStudentsByClassFirestore(cleanClass),
    fetchSubmissionsForClassScope(cleanClass, examId),
  ]);

  // Pick confirmed first, then latest submission per student
  const latestByStudent = new Map<number, FirestoreSubmissionDoc>();
  for (const s of subsForClassExam) {
    const prev = latestByStudent.get(s.studentId);
    if (!prev) {
      latestByStudent.set(s.studentId, s);
      continue;
    }
    const sConfirmed = isSubmissionConfirmedStatus(s.status);
    const prevConfirmed = isSubmissionConfirmedStatus(prev.status);
    if (sConfirmed && !prevConfirmed) {
      latestByStudent.set(s.studentId, s);
    } else if (sConfirmed === prevConfirmed && (s.submittedAt || '') > (prev.submittedAt || '')) {
      latestByStudent.set(s.studentId, s);
    }
  }

  const rows: GradebookRow[] = students.map((stu, idx) => {
    const sub = latestByStudent.get(stu.id) || null;
    const officialScore = sub?.finalTotalScore ?? sub?.officialScores?.total ?? null;
    const aiScore = sub?.aiTotalScore ?? sub?.aiScores?.total ?? null;
    return {
      stt: stu.orderIndex || idx + 1,
      studentId: stu.id,
      fullName: stu.fullName,
      className: cleanClass,
      submissionId: sub?.id || null,
      submissionStatus: sub?.status || null,
      aiScore,
      officialScore,
      displayStatus: toDisplayStatus(sub?.status || null, officialScore),
      submittedAt: sub?.submittedAt || null,
      confirmedAt: sub?.teacherConfirmedAt ?? sub?.confirmedAt ?? null,
    };
  });

  const submittedRows = rows.filter((r) => r.submissionId !== null);
  const confirmedScores = rows
    .map((r) => r.officialScore)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  const stats: ClassExamStats = {
    totalStudents: rows.length,
    submittedCount: submittedRows.length,
    notSubmittedCount: rows.length - submittedRows.length,
    gradingCount: rows.filter((r) => r.displayStatus === 'Đang chấm').length,
    awaitingConfirmationCount: rows.filter(
      (r) => r.displayStatus === 'Chờ xác nhận' || r.displayStatus === 'Cần GV kiểm tra'
    ).length,
    confirmedCount: rows.filter((r) => r.displayStatus === 'Đã xác nhận').length,
    averageOfficialScore:
      confirmedScores.length > 0
        ? Math.round((confirmedScores.reduce((a, b) => a + b, 0) / confirmedScores.length) * 100) / 100
        : null,
    highestOfficialScore: confirmedScores.length > 0 ? Math.max(...confirmedScores) : null,
    lowestOfficialScore: confirmedScores.length > 0 ? Math.min(...confirmedScores) : null,
  };

  return { rows, stats };
}

export async function getClassSummaryGradebookFirestore(className: string): Promise<{
  exams: Array<{ id: string; examNumber: number; title: string }>;
  rows: SummaryGradebookRow[];
}> {
  const cleanClass = normalizeClassCode(className);
  const [classes, allExams, { students }, classSubs] = await Promise.all([
    fetchAllAdminClasses(),
    fetchAllAdminExams(),
    getPublicStudentsByClassFirestore(cleanClass),
    fetchSubmissionsForClassScope(cleanClass),
  ]);

  const cls = classes.find((c) => c.name === cleanClass);
  const gradeLevel = cls?.gradeLevel ?? inferGradeLevelFromClassName(cleanClass);
  const gradeExams = allExams
    .filter((e) => e.gradeLevel === gradeLevel)
    .sort((a, b) => a.examNumber - b.examNumber);

  const latestMap = new Map<string, FirestoreSubmissionDoc>();
  for (const s of classSubs) {
    const key = `${s.studentId}__${s.examId}`;
    const prev = latestMap.get(key);
    if (!prev) {
      latestMap.set(key, s);
      continue;
    }
    const sConfirmed = isSubmissionConfirmedStatus(s.status);
    const prevConfirmed = isSubmissionConfirmedStatus(prev.status);
    if (sConfirmed && !prevConfirmed) {
      latestMap.set(key, s);
    } else if (sConfirmed === prevConfirmed && (s.submittedAt || '') > (prev.submittedAt || '')) {
      latestMap.set(key, s);
    }
  }

  const rows: SummaryGradebookRow[] = students.map((stu, idx) => {
    const scoresByExam: Record<string, number | null> = {};
    for (const exam of gradeExams) {
      const sub = latestMap.get(`${stu.id}__${exam.id}`);
      scoresByExam[exam.id] = sub?.finalTotalScore ?? sub?.officialScores?.total ?? null;
    }
    return {
      stt: stu.orderIndex || idx + 1,
      studentId: stu.id,
      fullName: stu.fullName,
      className: cleanClass,
      scoresByExam,
    };
  });

  return {
    exams: gradeExams.map((e) => ({ id: e.id, examNumber: e.examNumber, title: e.title })),
    rows,
  };
}

export async function getTeacherAnalyticsFirestore(): Promise<{ analytics: AnalyticsSummary }> {
  const [classes, exams, submissions] = await Promise.all([
    fetchAllAdminClasses(),
    fetchAllAdminExams(),
    fetchAllAdminSubmissions(),
  ]);

  const avg = (nums: number[]): number | null =>
    nums.length > 0 ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100 : null;

  const byClass = classes.map((cls) => {
    const subs = submissions.filter((s) => s.className === cls.name);
    const confirmed = subs.filter(
      (s) =>
        isSubmissionConfirmedStatus(s.status) &&
        (s.finalTotalScore !== null || s.officialScores?.total !== null)
    );
    return {
      className: cls.name,
      gradeLevel: cls.gradeLevel,
      totalStudents: cls.studentCount,
      submittedCount: subs.length,
      confirmedCount: confirmed.length,
      averageOfficialScore: avg(
        confirmed.map((s) => Number(s.finalTotalScore ?? s.officialScores.total))
      ),
    };
  });

  const byExam = exams.map((exam) => {
    const subs = submissions.filter((s) => s.examId === exam.id);
    const confirmed = subs.filter(
      (s) =>
        isSubmissionConfirmedStatus(s.status) &&
        (s.finalTotalScore !== null || s.officialScores?.total !== null)
    );
    return {
      examId: exam.id,
      gradeLevel: exam.gradeLevel,
      examTitle: exam.title,
      submittedCount: subs.length,
      confirmedCount: confirmed.length,
      averageOfficialScore: avg(
        confirmed.map((s) => Number(s.finalTotalScore ?? s.officialScores.total))
      ),
    };
  });

  const confirmedSubs = submissions.filter((s) => isSubmissionConfirmedStatus(s.status));
  const scoreSource = confirmedSubs.length > 0 ? confirmedSubs : submissions;
  const readingScores = scoreSource
    .map((s) => s.officialScores?.reading ?? s.aiScores?.reading)
    .filter((v): v is number => typeof v === 'number');
  const paragraphScores = scoreSource
    .map((s) => s.officialScores?.paragraph ?? s.aiScores?.paragraph)
    .filter((v): v is number => typeof v === 'number');
  const essayScores = scoreSource
    .map((s) => s.officialScores?.essay ?? s.aiScores?.essay)
    .filter((v): v is number => typeof v === 'number');

  const commonWeakQuestions = QUESTION_DEFINITIONS.map((def) => {
    const scores: number[] = [];
    const maxScores: number[] = [];
    const issues: string[] = [];
    for (const sub of scoreSource) {
      const res = sub.teacherAdjustedResult || sub.aiResult;
      const q = res?.questions?.find((item) => item.questionId === def.id);
      if (q) {
        scores.push(Number(q.score) || 0);
        maxScores.push(Number(q.maxScore) || def.defaultMaxScore);
        if (q.improvements && issues.length < 3) {
          issues.push(q.improvements);
        }
      }
    }
    const avgScore = avg(scores) ?? 0;
    const avgMax = avg(maxScores) ?? def.defaultMaxScore;
    return {
      questionId: def.id,
      label: def.label,
      averageRatio: avgMax > 0 ? Math.round((avgScore / avgMax) * 100) / 100 : 0,
      averageScore: avgScore,
      maxScore: avgMax,
      sampleCount: scores.length,
      frequentIssues: issues,
    };
  }).sort((a, b) => a.averageRatio - b.averageRatio);

  return {
    analytics: {
      byClass,
      byExam,
      bySection: {
        readingAvg: avg(readingScores),
        paragraphAvg: avg(paragraphScores),
        essayAvg: avg(essayScores),
      },
      commonWeakQuestions,
    },
  };
}

export async function listAuditLogsFirestore(): Promise<{ logs: AuditLogEntry[] }> {
  try {
    const snap = await getDocs(query(collection(db, 'auditLogs'), limit(100)));
    const logs: AuditLogEntry[] = snap.docs
      .map((s) => {
        const d = s.data();
        return {
          id: Number(d.numericId) || 1,
          actorType: (d.actorType || 'teacher') as AuditLogEntry['actorType'],
          actorName: String(d.actorName || ''),
          action: String(d.action || ''),
          targetType: d.targetType ?? null,
          targetId: d.targetId ?? null,
          details: d.details ?? null,
          createdAt: timestampToIso(d.createdAt),
        };
      })
      .sort((a, b) => b.id - a.id);
    return { logs };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'auditLogs');
  }
}

export async function downloadGradebookExcelFirestore(
  url: string,
  fallbackFilename: string
): Promise<void> {
  const queryPart = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  const qs = new URLSearchParams(queryPart);
  const className = normalizeClassCode(qs.get('className') || '');
  const mode = qs.get('mode') === 'exam' ? 'exam' : 'summary';
  const examId = qs.get('examId') || '';

  let payload: Record<string, unknown>;
  if (mode === 'exam' && examId) {
    const [{ rows }, exams] = await Promise.all([
      getClassExamGradebookFirestore(className, examId),
      fetchAllAdminExams(),
    ]);
    const exam = exams.find((e) => e.id === examId);
    payload = {
      mode: 'exam',
      className,
      examTitle: exam?.title || examId,
      examNumber: exam?.examNumber || 1,
      rows,
    };
  } else {
    const { exams, rows } = await getClassSummaryGradebookFirestore(className);
    payload = {
      mode: 'summary',
      className,
      examIds: exams.map((e) => ({ id: e.id, examNumber: e.examNumber })),
      rows,
    };
  }

  const response = await fetch('/api/ai/export-excel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let msg = 'Không thể xuất tệp Excel.';
    try {
      const json = await response.json();
      if (json?.error) msg = json.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/i);
  const filename = match ? match[1] : fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export async function downloadBackupJsonFirestore(fallbackFilename: string): Promise<void> {
  const [settings, classes, exams, submissions] = await Promise.all([
    getSettingsDoc(),
    fetchAllAdminClasses(),
    fetchAllAdminExams(),
    fetchAllAdminSubmissions(),
  ]);

  const studentSnap = await getDocs(query(collection(db, 'students'), limit(500)));
  const students = studentSnap.docs.map((s) => s.data());

  const backup = {
    exportedAt: new Date().toISOString(),
    source: 'Firebase Firestore',
    school: settings.schoolName || SCHOOL_NAME,
    schoolYear: settings.schoolYear || SCHOOL_YEAR,
    classes,
    students,
    exams,
    submissions,
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], {
    type: 'application/json; charset=utf-8',
  });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fallbackFilename || `SaoLuu_LuyenThiToan_Firestore_${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

// ============================================================================
// 4. ONE-CLICK LOCAL SQLITE -> FIRESTORE MIGRATION HELPER
// ============================================================================

export interface LocalSeedCheckResult {
  available: boolean;
  classesCount: number;
  studentsCount: number;
  examsCount: number;
}

export async function checkLocalSeedAvailable(): Promise<LocalSeedCheckResult> {
  try {
    const res = await rawServerJson<{
      available: boolean;
      classes?: unknown[];
      students?: unknown[];
      exams?: unknown[];
    }>('/api/local-seed-export');
    return {
      available: Boolean(res.available),
      classesCount: res.classes?.length || 0,
      studentsCount: res.students?.length || 0,
      examsCount: res.exams?.length || 0,
    };
  } catch {
    return { available: false, classesCount: 0, studentsCount: 0, examsCount: 0 };
  }
}

export async function syncLocalSqliteSeedToFirestore(): Promise<{
  classesSynced: number;
  studentsSynced: number;
  examsSynced: number;
}> {
  const seed = await rawServerJson<{
    available: boolean;
    wordFilename?: string | null;
    declaredExamCountInTitle?: number | null;
    isActive?: boolean;
    classes: Array<{
      name: string;
      gradeLevel: number;
      sortOrder: number;
      sourceFilename: string | null;
    }>;
    students: Array<{
      id: number;
      className: string;
      orderIndex: number;
      fullName: string;
    }>;
    exams: Array<{
      id: string;
      gradeLevel: number;
      examNumber: number;
      title: string;
      fullText: string;
      readingPassage: string;
      questions: ExamQuestion[];
      isValid: boolean;
      hasRubric: boolean;
      rubricText: string;
      encryptedRubric: string;
      sourceFilename: string;
    }>;
  }>('/api/local-seed-export');

  if (!seed.available) {
    throw new Error('Không tìm thấy dữ liệu cục bộ để đồng bộ.');
  }

  // Count students per class
  const countByClass = new Map<string, number>();
  for (const s of seed.students) {
    const cls = normalizeClassCode(s.className);
    countByClass.set(cls, (countByClass.get(cls) || 0) + 1);
  }

  // Batch 1: Classes + Students (chunked <= 400 ops per batch)
  const ops: Array<() => Promise<void>> = [];

  try {
    const classBatch = writeBatch(db);
    for (const c of seed.classes) {
      const code = normalizeClassCode(c.name);
      const ref = doc(db, 'classes', code);
      const snap = await getDoc(ref);
      const stuCount = countByClass.get(code) || 0;
      if (snap.exists()) {
        classBatch.update(ref, {
          gradeLevel: normalizeGradeLevel(c.gradeLevel, inferGradeLevelFromClassName(code)),
          sortOrder: Number(c.sortOrder) || 1,
          sourceFilename: clampOptStr(c.sourceFilename, 255),
          studentCount: Math.min(200, stuCount),
          isPublic: true,
          updatedAt: serverTimestamp(),
        });
      } else {
        classBatch.set(ref, {
          name: code,
          gradeLevel: normalizeGradeLevel(c.gradeLevel, inferGradeLevelFromClassName(code)),
          sortOrder: Number(c.sortOrder) || 1,
          sourceFilename: clampOptStr(c.sourceFilename, 255),
          studentCount: Math.min(200, stuCount),
          isPublic: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await classBatch.commit();

    // Sync students in chunks of 300
    for (let i = 0; i < seed.students.length; i += 300) {
      const chunk = seed.students.slice(i, i + 300);
      const batch = writeBatch(db);
      for (const s of chunk) {
        const cls = normalizeClassCode(s.className);
        const stuDocId = `${cls}_${String(s.orderIndex).padStart(3, '0')}_${s.id}`;
        const ref = doc(db, 'students', stuDocId);
        const snap = await getDoc(ref);
        const gradeLevel = inferGradeLevelFromClassName(cls);
        if (snap.exists()) {
          batch.update(ref, {
            className: cls,
            gradeLevel,
            orderIndex: Math.max(1, Math.min(200, Number(s.orderIndex) || 1)),
            fullName: clampStr(s.fullName, 120),
            isPublic: true,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            numericId: Math.max(1, Number(s.id) || i + 1),
            className: cls,
            gradeLevel,
            orderIndex: Math.max(1, Math.min(200, Number(s.orderIndex) || 1)),
            fullName: clampStr(s.fullName, 120),
            isPublic: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    }

    // Sync exams + teacher-only rubrics
    const examBatch = writeBatch(db);
    for (const e of seed.exams) {
      const examRef = doc(db, 'exams', e.id);
      const rubricRef = doc(db, 'examRubrics', e.id);
      const [examSnap, rubricSnap] = await Promise.all([getDoc(examRef), getDoc(rubricRef)]);
      const gradeLevel = normalizeGradeLevel(e.gradeLevel, 7);
      const rubricText = clampStr(e.rubricText || '', 60000);

      const examFields = {
        gradeLevel,
        examNumber: Math.max(1, Math.min(50, Number(e.examNumber) || 1)),
        title: clampStr(e.title, 300),
        fullText: clampStr(e.fullText, 50000),
        readingPassage: clampStr(e.readingPassage, 35000),
        questions: sanitizeQuestions(e.questions),
        isValid: Boolean(e.isValid),
        hasRubric: rubricText.trim().length > 0,
        encryptedRubric: clampStr(e.encryptedRubric || '', 90000),
        sourceFilename: clampStr(e.sourceFilename || 'de-toan.docx', 255),
        isPublished: true,
        updatedAt: serverTimestamp(),
      };

      if (examSnap.exists()) {
        examBatch.update(examRef, examFields);
      } else {
        examBatch.set(examRef, {
          id: e.id,
          ...examFields,
          createdAt: serverTimestamp(),
        });
      }

      if (rubricSnap.exists()) {
        examBatch.update(rubricRef, {
          gradeLevel,
          examNumber: examFields.examNumber,
          rubricText,
          sourceFilename: examFields.sourceFilename,
          updatedAt: serverTimestamp(),
        });
      } else {
        examBatch.set(rubricRef, {
          examId: e.id,
          gradeLevel,
          examNumber: examFields.examNumber,
          rubricText,
          sourceFilename: examFields.sourceFilename,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await examBatch.commit();

    // Activate settings/public if we synced valid exams and students
    await upsertSettingsDoc({
      wordFilename: seed.wordFilename || null,
      declaredExamCountInTitle: seed.declaredExamCountInTitle ?? null,
      isActive: seed.exams.length > 0 && seed.students.length > 0,
      confirmedAt: new Date().toISOString(),
      confirmedBy: getCurrentTeacherLabel(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'local-seed-sync');
  }

  void ops;
  invalidatePublicStatusCache();
  void publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'local_seed_synced_to_firestore', 'system', 'seed', {
    classes: seed.classes.length,
    students: seed.students.length,
    exams: seed.exams.length,
  });

  return {
    classesSynced: seed.classes.length,
    studentsSynced: seed.students.length,
    examsSynced: seed.exams.length,
  };
}

// ============================================================================
// 5. DUAL-STORAGE 2-WAY SYNC & LEGACY BACKUP (.JSON) IMPORTER
// ============================================================================

function buildFirestoreSubmissionCreatePayload(
  raw: Record<string, unknown>,
  fallbackIso = new Date().toISOString()
): Record<string, unknown> {
  const toSafeInt = (v: unknown, minVal: number, maxVal: number, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(minVal, Math.min(maxVal, Math.round(n))) : fallback;
  };
  const rawIdCandidate = String(raw.id || raw.submissionId || '').trim();
  const id = (rawIdCandidate || `sub_${generateRandomHex(12)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  const safeId = id.length >= 20 ? id : `${id || 'sub'}_${generateRandomHex(10)}`.slice(0, 48);
  const normalizedClass = normalizeClassCode(String(raw.className || '7A5'));
  const cleanClass =
    normalizedClass.length >= 2 && /^[A-Z0-9_-]+$/.test(normalizedClass) ? normalizedClass : '7A5';
  const safeGrade = normalizeGradeLevel(raw.gradeLevel, inferGradeLevelFromClassName(cleanClass));
  const safeStudentId = toSafeInt(raw.studentId, 1, 999999999999, 1);
  const rawStudentDocId = String(raw.studentDocId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  const safeStudentDocId = rawStudentDocId || `${cleanClass}_${safeStudentId}`.slice(0, 64);
  const cleanExamId =
    String(raw.examId || 'de-01').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'de-01';
  const safeStudentName =
    clampStr(String(raw.studentName ?? '').trim() || `Học sinh ${safeStudentId}`, 170) ||
    `Học sinh ${safeStudentId}`;
  const safeExamTitle =
    clampStr(String(raw.examTitle ?? '').trim() || cleanExamId, 380) || cleanExamId;
  const safeSubmittedAt =
    clampStr(String(raw.submittedAt ?? '').trim() || fallbackIso, 64) || fallbackIso;
  const rawStatus = String(raw.status || 'submitted');
  const allowedStatuses = new Set<string>([
    'submitted',
    'pending_media_sync',
    'ai_graded_pending_review',
    'confirmed_published',
    'awaiting_confirmation',
    'needs_teacher_review',
    'confirmed',
    'error',
  ]);
  const safeStatus: SubmissionStatus = allowedStatuses.has(rawStatus)
    ? (rawStatus as SubmissionStatus)
    : 'submitted';

  const safeImages = Array.isArray(raw.images)
    ? (raw.images as SubmissionImageMeta[])
        .slice(0, 20)
        .filter((img) => img && typeof img === 'object')
        .map((img, i) => ({
          id: String(img?.id || `img_${i + 1}`).slice(0, 64),
          questionId: VALID_ATTACHMENT_SCOPES.has(img?.questionId)
            ? img.questionId
            : 'full_submission',
          pageOrder: toSafeInt(img?.pageOrder, 1, 30, i + 1),
          mimeType: String(img?.mimeType || 'image/jpeg').slice(0, 80),
          sizeBytes: toSafeInt(img?.sizeBytes, 0, 50_000_000, 0),
          originalName: clampStr(img?.originalName || `bai_lam_${i + 1}`, 255),
          url: clampStr(img?.url || '', 1200),
        }))
    : [];

  const toOptScore = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n * 100) / 100)) : null;
  };
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const allowedProviders = new Set(['gdrive', 'firestore', 'outbox', 'offline_zip']);
  const rawProvider = typeof raw.storageProvider === 'string' ? raw.storageProvider : '';

  return {
    id: safeId,
    ...(raw.clientSubmissionKey ? { clientSubmissionKey: clampStr(raw.clientSubmissionKey, 128) } : {}),
    studentDocId: safeStudentDocId,
    studentId: safeStudentId,
    ...(raw.orderIndex !== undefined && raw.orderIndex !== null
      ? { orderIndex: toSafeInt(raw.orderIndex, 0, 500, 0) }
      : {}),
    gradeLevel: safeGrade,
    className: cleanClass,
    studentName: safeStudentName,
    examId: cleanExamId,
    examTitle: safeExamTitle,
    status: safeStatus,
    progressStep: toSafeInt(raw.progressStep, 0, 5, 5),
    progressMessage: clampStr(raw.progressMessage || 'Đã lưu bài làm.', 450),
    submittedAt: safeSubmittedAt,
    durationUsedSec: toSafeInt(raw.durationUsedSec, 0, 86400, 0),
    typedAnswers: sanitizeTypedAnswers(raw.typedAnswers),
    ...(isPlainObject(raw.mcqAnswers) ? { mcqAnswers: raw.mcqAnswers } : {}),
    ...(raw.mcqScore !== undefined ? { mcqScore: toOptScore(raw.mcqScore) } : {}),
    ...(isPlainObject(raw.mcqDetail) ? { mcqDetail: raw.mcqDetail } : {}),
    ...(raw.aiEssayScore !== undefined ? { aiEssayScore: toOptScore(raw.aiEssayScore) } : {}),
    ...(raw.aiTotalScore !== undefined ? { aiTotalScore: toOptScore(raw.aiTotalScore) } : {}),
    ...(raw.finalEssayScore !== undefined ? { finalEssayScore: toOptScore(raw.finalEssayScore) } : {}),
    ...(raw.finalTotalScore !== undefined ? { finalTotalScore: toOptScore(raw.finalTotalScore) } : {}),
    ...(allowedProviders.has(rawProvider) ? { storageProvider: rawProvider } : {}),
    ...(raw.driveFolderId ? { driveFolderId: clampStr(raw.driveFolderId, 160) } : {}),
    ...(Array.isArray(raw.driveFiles) ? { driveFiles: raw.driveFiles.slice(0, 20) } : {}),
    images: safeImages,
    ocrResult: isPlainObject(raw.ocrResult) ? raw.ocrResult : null,
    aiResult: isPlainObject(raw.aiResult) ? raw.aiResult : null,
    ...(isPlainObject(raw.aiFeedback) ? { aiFeedback: raw.aiFeedback } : {}),
    teacherAdjustedResult: isPlainObject(raw.teacherAdjustedResult)
      ? raw.teacherAdjustedResult
      : null,
    aiScores: sanitizeScoreSummary(raw.aiScores),
    officialScores: sanitizeScoreSummary(raw.officialScores),
    confirmedBy: clampOptStr(raw.confirmedBy ?? null, 180),
    confirmedAt: clampOptStr(raw.confirmedAt ?? null, 64),
    teacherConfirmedBy: clampOptStr(raw.teacherConfirmedBy ?? raw.confirmedBy ?? null, 180),
    teacherConfirmedAt: clampOptStr(raw.teacherConfirmedAt ?? raw.confirmedAt ?? null, 64),
    needsTeacherReview: Boolean(raw.needsTeacherReview),
    reviewReason: clampOptStr(raw.reviewReason ?? null, 1500),
    adjustmentReason: clampOptStr(raw.adjustmentReason ?? null, 1500),
    errorMessage: clampOptStr(raw.errorMessage ?? null, 1500),
    aiRetryPending: Boolean(raw.aiRetryPending),
    aiRetryCount: toSafeInt(raw.aiRetryCount, 0, 5, 0),
    nextAiRetryAt: clampOptStr(raw.nextAiRetryAt ?? null, 64),
    lastAiRetryAt: clampOptStr(raw.lastAiRetryAt ?? null, 64),
    pendingImageCount: toSafeInt(raw.pendingImageCount, 0, 20, 0),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function diagnoseSubmissionCreatePayload(
  data: Record<string, unknown>,
  submissionId: string
): string[] {
  const issues: string[] = [];
  const required = [
    'id', 'studentDocId', 'studentId', 'gradeLevel', 'className', 'studentName',
    'examId', 'examTitle', 'status', 'progressStep', 'progressMessage',
    'submittedAt', 'durationUsedSec', 'typedAnswers', 'images',
    'aiScores', 'officialScores', 'createdAt', 'updatedAt',
  ];
  const allowed = new Set([
    ...required,
    'clientSubmissionKey', 'orderIndex', 'mcqAnswers', 'mcqScore', 'mcqDetail',
    'aiEssayScore', 'aiTotalScore', 'finalEssayScore', 'finalTotalScore',
    'storageProvider', 'driveFolderId', 'driveFiles',
    'ocrResult', 'aiResult', 'aiFeedback', 'teacherAdjustedResult',
    'confirmedBy', 'confirmedAt', 'teacherConfirmedBy', 'teacherConfirmedAt',
    'needsTeacherReview', 'reviewReason', 'adjustmentReason', 'errorMessage',
    'aiRetryPending', 'aiRetryCount', 'nextAiRetryAt', 'lastAiRetryAt', 'pendingImageCount',
    'packagedPdfUrl', 'pendingFirestoreSync',
  ]);
  for (const k of required) if (!(k in data)) issues.push(`missing:${k}`);
  for (const k of Object.keys(data)) if (!allowed.has(k)) issues.push(`extra:${k}`);
  const idRe = /^[a-zA-Z0-9_-]+$/;
  if (typeof data.id !== 'string' || data.id !== submissionId || data.id.length < 20 || data.id.length > 64 || !idRe.test(data.id)) {
    issues.push(`id:${String(data.id)}`);
  }
  if (typeof data.studentDocId !== 'string' || !data.studentDocId || data.studentDocId.length > 64 || !idRe.test(data.studentDocId)) {
    issues.push(`studentDocId:${String(data.studentDocId)}`);
  }
  if (!Number.isInteger(data.studentId) || (data.studentId as number) < 1 || (data.studentId as number) > 999999999999) {
    issues.push(`studentId:${String(data.studentId)}`);
  }
  if (!Number.isInteger(data.gradeLevel) || ![6, 7, 8, 9].includes(data.gradeLevel as number)) {
    issues.push(`gradeLevel:${String(data.gradeLevel)}`);
  }
  if (typeof data.className !== 'string' || data.className.length < 2 || data.className.length > 32 || !/^[A-Z0-9_-]+$/.test(data.className)) {
    issues.push(`className:${String(data.className)}`);
  }
  if (typeof data.examId !== 'string' || !data.examId || data.examId.length > 64 || !idRe.test(data.examId)) {
    issues.push(`examId:${String(data.examId)}`);
  }
  if (!Number.isInteger(data.progressStep) || (data.progressStep as number) < 0 || (data.progressStep as number) > 5) {
    issues.push(`progressStep:${String(data.progressStep)}`);
  }
  if (!Number.isInteger(data.durationUsedSec) || (data.durationUsedSec as number) < 0 || (data.durationUsedSec as number) > 86400) {
    issues.push(`durationUsedSec:${String(data.durationUsedSec)}`);
  }
  if (typeof data.studentName !== 'string' || data.studentName.length < 1 || data.studentName.length > 180) {
    issues.push('studentName');
  }
  if (typeof data.examTitle !== 'string' || data.examTitle.length < 1 || data.examTitle.length > 400) {
    issues.push('examTitle');
  }
  if (typeof data.submittedAt !== 'string' || data.submittedAt.length < 1 || data.submittedAt.length > 64) {
    issues.push('submittedAt');
  }
  if (!Array.isArray(data.images) || data.images.length > 20 || (data.images.length > 0 && (typeof data.images[0] !== 'object' || data.images[0] === null))) {
    issues.push('images');
  }
  const checkOptNum = (k: string) => {
    if (k in data && data[k] !== null && (typeof data[k] !== 'number' || !Number.isFinite(data[k] as number) || (data[k] as number) < 0 || (data[k] as number) > 10)) {
      issues.push(`${k}:${String(data[k])}`);
    }
  };
  ['mcqScore', 'aiEssayScore', 'aiTotalScore', 'finalEssayScore', 'finalTotalScore'].forEach(checkOptNum);
  const checkScoreSummary = (k: string) => {
    const s = data[k] as Record<string, unknown> | null;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      issues.push(`${k}:not_map`);
      return;
    }
    const sk = Object.keys(s);
    const need = ['reading', 'paragraph', 'essay', 'total'];
    if (sk.length !== 4 || !need.every((n) => sk.includes(n))) issues.push(`${k}:keys`);
    for (const n of need) {
      const v = s[n];
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10)) {
        issues.push(`${k}.${n}:${String(v)}`);
      }
    }
  };
  const checkOptStr = (k: string, maxLen: number) => {
    if (k in data && data[k] !== null && (typeof data[k] !== 'string' || (data[k] as string).length > maxLen)) {
      issues.push(`${k}:len=${typeof data[k] === 'string' ? (data[k] as string).length : typeof data[k]}`);
    }
  };
  checkOptStr('clientSubmissionKey', 128);
  checkOptStr('driveFolderId', 160);
  checkOptStr('confirmedBy', 180);
  checkOptStr('confirmedAt', 64);
  checkOptStr('teacherConfirmedBy', 180);
  checkOptStr('teacherConfirmedAt', 64);
  checkOptStr('reviewReason', 1500);
  checkOptStr('adjustmentReason', 1500);
  checkOptStr('errorMessage', 1500);
  checkOptStr('nextAiRetryAt', 64);
  checkOptStr('lastAiRetryAt', 64);
  checkOptStr('packagedPdfUrl', 500);
  if ('orderIndex' in data && (!Number.isInteger(data.orderIndex) || (data.orderIndex as number) < 0 || (data.orderIndex as number) > 500)) {
    issues.push(`orderIndex:${String(data.orderIndex)}`);
  }
  const okStatuses = new Set([
    'submitted', 'pending_media_sync', 'ai_graded_pending_review', 'confirmed_published',
    'pending_ocr', 'ocr_processing', 'reconstructing', 'grading', 'generating_feedback',
    'awaiting_confirmation', 'needs_teacher_review', 'confirmed', 'error',
  ]);
  if (typeof data.status !== 'string' || !okStatuses.has(data.status)) {
    issues.push(`status:${String(data.status)}`);
  }
  if (typeof data.progressMessage !== 'string' || data.progressMessage.length > 500) {
    issues.push('progressMessage');
  }
  const okTypedKeys = new Set(['reading_1', 'reading_2', 'reading_3', 'reading_4', 'writing_paragraph', 'writing_essay']);
  if (!data.typedAnswers || typeof data.typedAnswers !== 'object' || Array.isArray(data.typedAnswers)) {
    issues.push('typedAnswers:not_map');
  } else {
    const extraTyped = Object.keys(data.typedAnswers as Record<string, unknown>).filter((k) => !okTypedKeys.has(k));
    if (extraTyped.length > 0) issues.push(`typedAnswers:extra:${extraTyped.join('/')}`);
  }
  for (const mk of ['mcqAnswers', 'mcqDetail', 'ocrResult', 'aiResult', 'aiFeedback', 'teacherAdjustedResult']) {
    if (mk in data && data[mk] !== null && (typeof data[mk] !== 'object' || Array.isArray(data[mk]))) {
      issues.push(`${mk}:not_map`);
    }
  }
  const okProviders = new Set(['gdrive', 'firestore', 'outbox', 'offline_zip']);
  if ('storageProvider' in data && (typeof data.storageProvider !== 'string' || !okProviders.has(data.storageProvider))) {
    issues.push(`storageProvider:${String(data.storageProvider)}`);
  }
  if ('driveFiles' in data && (!Array.isArray(data.driveFiles) || data.driveFiles.length > 20)) {
    issues.push('driveFiles');
  }
  if ('needsTeacherReview' in data && typeof data.needsTeacherReview !== 'boolean') {
    issues.push('needsTeacherReview');
  }
  if ('aiRetryPending' in data && typeof data.aiRetryPending !== 'boolean') {
    issues.push('aiRetryPending');
  }
  if ('aiRetryCount' in data && (!Number.isInteger(data.aiRetryCount) || (data.aiRetryCount as number) < 0 || (data.aiRetryCount as number) > 5)) {
    issues.push(`aiRetryCount:${String(data.aiRetryCount)}`);
  }
  if ('pendingImageCount' in data && (!Number.isInteger(data.pendingImageCount) || (data.pendingImageCount as number) < 0 || (data.pendingImageCount as number) > 20)) {
    issues.push(`pendingImageCount:${String(data.pendingImageCount)}`);
  }
  if ('pendingFirestoreSync' in data && typeof data.pendingFirestoreSync !== 'boolean') {
    issues.push('pendingFirestoreSync');
  }
  checkScoreSummary('aiScores');
  checkScoreSummary('officialScores');
  return issues;
}

export async function flushOutboxUploadsClient(): Promise<{
  flushed: number;
  remaining: number;
}> {
  const items = await listOutboxUploads();
  if (items.length === 0) return { flushed: 0, remaining: 0 };

  const cfg = loadLocalDriveConfig();
  const webhookUrl = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
    ? cfg.webhookUrl
    : DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
  if (!cfg.enabled || !isValidGoogleDriveWebhookUrl(webhookUrl)) {
    return { flushed: 0, remaining: items.length };
  }

  let flushed = 0;
  for (const item of items) {
    try {
      const batchInputs: BatchUploadInputFile[] = [];
      for (const f of item.files) {
        const b64 = await blobToBase64Strict(f.blob);
        batchInputs.push({
          name: f.name,
          mimeType: f.mimeType,
          pageOrder: f.pageOrder,
          questionId: f.questionId,
          base64Data: b64,
        });
      }
      const uploaded = await uploadStudentBatchesDirect({
        className: item.className,
        examId: item.examId,
        orderIndex: item.orderIndex,
        studentName: item.studentName,
        submissionId: item.submissionId,
        files: batchInputs,
        webhookUrl,
        backupWebhookUrl: cfg.backupWebhookUrl,
      });

      const driveFiles: DriveFileMeta[] = uploaded.driveFiles.map((df) => ({
        fileId: df.fileId,
        name: df.name,
        mimeType: df.mimeType,
        pageOrder: df.pageOrder,
        questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
        url: df.url,
      }));
      const imagesMeta: SubmissionImageMeta[] = uploaded.driveFiles.map((df, i) => ({
        id: `img_${i + 1}`,
        questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
        pageOrder: df.pageOrder,
        mimeType: df.mimeType,
        sizeBytes: item.files[i]?.blob.size || 0,
        originalName: df.name,
        url: df.url,
      }));

      const existingDriveSub = await fetchDriveSubmissionById(item.submissionId).catch(() => null);
      const outboxMeta: Record<string, unknown> = {
        ...(existingDriveSub || {}),
        id: item.submissionId,
        submissionId: item.submissionId,
        clientSubmissionKey: item.clientSubmissionKey,
        className: item.className,
        orderIndex: item.orderIndex,
        studentId: item.studentId,
        studentName: item.studentName,
        examId: item.examId,
        examTitle: item.examTitle,
        submittedAt: item.submittedAt,
        status: 'submitted',
        storageProvider: 'gdrive',
        driveFolderId: uploaded.driveFolderId,
        driveFiles,
        images: imagesMeta,
        pendingImageCount: 0,
        progressStep: 5,
        progressMessage: 'Đã đồng bộ ảnh bài làm lên Google Drive.',
        updatedAt: new Date().toISOString(),
        pendingFirestoreSync: false,
      };

      await Promise.all([
        saveSubmissionMetaDirect(outboxMeta, webhookUrl, cfg.backupWebhookUrl),
        mirrorSubmissionToDriveServer(outboxMeta).catch(() => ({ ok: false })),
      ]);

      // Only update Firestore if this submission already exists in Firestore
      try {
        const fsRef = doc(db, 'submissions', item.submissionId);
        const fsSnap = await getDoc(fsRef);
        if (fsSnap.exists()) {
          await updateDoc(fsRef, {
            status: 'submitted',
            storageProvider: 'gdrive',
            driveFolderId: uploaded.driveFolderId,
            driveFiles,
            images: imagesMeta,
            pendingImageCount: 0,
            progressStep: 5,
            progressMessage: 'Đã đồng bộ ảnh bài làm lên Google Drive.',
            updatedAt: serverTimestamp(),
          });
        }
      } catch {
        // Non-fatal: Drive meta holds complete record
      }

      await deleteOutboxUpload(item.submissionId);
      flushed++;
    } catch (err) {
      await saveOutboxUpload({
        ...item,
        retryCount: item.retryCount + 1,
        lastError: err instanceof Error ? err.message : 'Lỗi đồng bộ hàng đợi',
      });
    }
  }

  return { flushed, remaining: Math.max(0, items.length - flushed) };
}

export async function buildOfflineEmergencyZipBlob(params: {
  className: string;
  studentId: number;
  orderIndex?: number;
  studentName: string;
  examId: string;
  examTitle: string;
  clientSubmissionKey: string;
  durationUsedSec: number;
  typedAnswers: Record<QuestionId, string>;
  files: Array<{
    blob: Blob;
    name: string;
    mimeType: string;
    questionId: SubmissionAttachmentScope;
    pageOrder: number;
  }>;
}): Promise<{ blob: Blob; fileName: string; checksum: string }> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const submittedAt = new Date().toISOString();
  const cleanKeyHex = params.clientSubmissionKey.replace(/[^a-zA-Z0-9]/g, '');
  const submissionId =
    cleanKeyHex.length >= 20 ? `sub_${cleanKeyHex.slice(0, 28)}` : `sub_${generateRandomHex(12)}`;

  const parsedMcq = parseMcqTypedAnswers(params.typedAnswers);
  const mcqAnswers: Record<string, 'A' | 'B' | 'C' | 'D'> = {};
  for (const [k, v] of Object.entries(parsedMcq.answersByNumber)) {
    mcqAnswers[String(k)] = v;
  }

  const filesMeta: Array<{
    zipPath: string;
    name: string;
    mimeType: string;
    questionId: SubmissionAttachmentScope;
    pageOrder: number;
    sizeBytes: number;
    sha256: string;
  }> = [];

  for (let i = 0; i < params.files.length; i += 1) {
    const f = params.files[i];
    const safeName = `${String(f.pageOrder).padStart(2, '0')}_${f.name.replace(/[^\w.\-]+/g, '_')}`;
    const zipPath = `photos/${safeName}`;
    const bytes = new Uint8Array(await f.blob.arrayBuffer());
    const sha256 = await computeSha256Hex(bytes);
    zip.file(zipPath, bytes);
    filesMeta.push({
      zipPath,
      name: safeName,
      mimeType: f.mimeType,
      questionId: f.questionId,
      pageOrder: f.pageOrder,
      sizeBytes: bytes.byteLength,
      sha256,
    });
  }

  const coreMeta = {
    format: 'luyen_thi_toan_offline_v1',
    submissionId,
    clientSubmissionKey: params.clientSubmissionKey,
    className: normalizeClassCode(params.className),
    studentId: params.studentId,
    orderIndex: params.orderIndex ?? 1,
    studentName: params.studentName,
    examId: params.examId,
    examTitle: params.examTitle,
    submittedAt,
    durationUsedSec: params.durationUsedSec,
    typedAnswers: sanitizeTypedAnswers(params.typedAnswers),
    mcqAnswers,
    files: filesMeta,
  };
  const checksum = await computeSha256Hex(JSON.stringify(coreMeta));
  zip.file('meta.json', JSON.stringify({ ...coreMeta, sha256Checksum: checksum }, null, 2));

  const outBlob = await zip.generateAsync({ type: 'blob' });
  const stuSlug = params.studentName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_');
  const fileName = `BaiNopKhanCap_${normalizeClassCode(params.className)}_${stuSlug}_${params.examId}.zip`;
  return { blob: outBlob, fileName, checksum };
}

export async function importOfflineEmergencyZipFirestore(zipFile: File): Promise<{
  submissionId: string;
  studentName: string;
  className: string;
  examTitle: string;
  uploadedFilesCount: number;
}> {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(zipFile);
  const metaEntry = zip.file('meta.json');
  if (!metaEntry) {
    throw new Error('Tệp .zip không hợp lệ (thiếu tệp meta.json).');
  }
  const parsedRaw = JSON.parse(await metaEntry.async('string')) as Record<string, unknown>;
  const { sha256Checksum, ...coreMeta } = parsedRaw;
  if (typeof sha256Checksum === 'string' && sha256Checksum) {
    const computed = await computeSha256Hex(JSON.stringify(coreMeta));
    if (computed !== sha256Checksum) {
      throw new Error('Mã kiểm tra toàn vẹn (SHA-256) của gói bài nộp không khớp.');
    }
  }

  const submissionId = String(coreMeta.submissionId || `sub_${generateRandomHex(12)}`);
  const className = normalizeClassCode(String(coreMeta.className || '7A5'));
  const studentId = Math.max(1, Math.round(Number(coreMeta.studentId) || 1));
  const orderIndex = Math.max(1, Math.round(Number(coreMeta.orderIndex) || 1));
  const studentName = String(coreMeta.studentName || `Học sinh ${studentId}`);
  const examId = String(coreMeta.examId || 'de-01');
  const examTitle = String(coreMeta.examTitle || examId);
  const submittedAt = String(coreMeta.submittedAt || new Date().toISOString());

  const filesList = Array.isArray(coreMeta.files)
    ? (coreMeta.files as Array<{
        zipPath: string;
        name: string;
        mimeType: string;
        questionId: SubmissionAttachmentScope;
        pageOrder: number;
        sizeBytes: number;
      }>)
    : [];

  const cfg = loadLocalDriveConfig();
  const webhookUrl = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
    ? cfg.webhookUrl
    : DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;

  const batchInputs: BatchUploadInputFile[] = [];
  for (const f of filesList) {
    const zf = zip.file(f.zipPath);
    if (!zf) continue;
    const u8 = await zf.async('uint8array');
    const blob = new Blob([u8 as unknown as BlobPart], { type: f.mimeType || 'image/jpeg' });
    const b64 = await blobToBase64Strict(blob);
    batchInputs.push({
      name: f.name,
      mimeType: f.mimeType || 'image/jpeg',
      pageOrder: f.pageOrder || 1,
      questionId: f.questionId || 'full_submission',
      base64Data: b64,
    });
  }

  let driveFolderId: string | null = null;
  let driveFiles: DriveFileMeta[] = [];
  let imagesMeta: SubmissionImageMeta[] = [];

  if (batchInputs.length > 0 && cfg.enabled && isValidGoogleDriveWebhookUrl(webhookUrl)) {
    const uploaded = await uploadStudentBatchesDirect({
      className,
      examId,
      orderIndex,
      studentName,
      submissionId,
      files: batchInputs,
      webhookUrl,
      backupWebhookUrl: cfg.backupWebhookUrl,
    });
    driveFolderId = uploaded.driveFolderId;
    driveFiles = uploaded.driveFiles.map((df) => ({
      fileId: df.fileId,
      name: df.name,
      mimeType: df.mimeType,
      pageOrder: df.pageOrder,
      questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
      url: df.url,
    }));
    imagesMeta = uploaded.driveFiles.map((df, i) => ({
      id: `img_${i + 1}`,
      questionId: (df.questionId as SubmissionAttachmentScope) || 'full_submission',
      pageOrder: df.pageOrder,
      mimeType: df.mimeType,
      sizeBytes: filesList[i]?.sizeBytes || 0,
      originalName: df.name,
      url: df.url,
    }));
  }

  const payload = buildFirestoreSubmissionCreatePayload(
    {
      ...coreMeta,
      id: submissionId,
      status: 'submitted',
      storageProvider: driveFiles.length > 0 ? 'gdrive' : 'offline_zip',
      driveFolderId,
      driveFiles,
      images: imagesMeta,
      progressStep: 5,
      progressMessage: 'Đã nhập từ gói bài nộp ngoại tuyến (.zip).',
    },
    submittedAt
  );

  const subRef = doc(db, 'submissions', submissionId);
  const existing = await getDoc(subRef).catch(() => null);
  const batch = writeBatch(db);
  if (existing?.exists()) {
    const upd = { ...payload };
    delete upd.id;
    delete upd.createdAt;
    batch.update(subRef, upd);
  } else {
    batch.set(subRef, payload);
  }
  const lookupId = buildSubmissionLookupId(className, studentId, examId);
  batch.set(doc(db, 'submissionLookup', lookupId), {
    id: lookupId,
    submissionId,
    className,
    studentId,
    examId,
    submittedAt,
    updatedAt: serverTimestamp(),
  });
  await batch.commit();

  await saveSubmissionMetaDirect(
    {
      ...coreMeta,
      submissionId,
      id: submissionId,
      status: 'submitted',
      storageProvider: driveFiles.length > 0 ? 'gdrive' : 'offline_zip',
      driveFolderId,
      driveFiles,
    },
    webhookUrl,
    cfg.backupWebhookUrl
  );

  invalidateAdminSubmissionsCache();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'offline_zip_imported', 'submission', submissionId, {
    studentName,
    className,
    uploadedFilesCount: batchInputs.length,
  });

  return {
    submissionId,
    studentName,
    className,
    examTitle,
    uploadedFilesCount: batchInputs.length,
  };
}

export interface DualStorageSyncStatus {
  driveSubmissionCount: number;
  pendingFirestoreCount: number;
  catalogCachedAvailable: boolean;
  catalogUpdatedAt: string | null;
  firestoreReachable: boolean;
  driveReachable: boolean;
  appsScriptVersion?: number;
}

export async function getDualStorageSyncStatusFirestore(): Promise<DualStorageSyncStatus> {
  const cfg = loadLocalDriveConfig();
  const [drivePending, driveRes, catalogRes, firestorePing, driveHealth] = await Promise.all([
    listPendingFirestoreSyncDirect(cfg.webhookUrl, cfg.backupWebhookUrl).catch(() => []),
    listDriveSubmissionsFromServer({ cacheOnly: true }).catch(() => ({ ok: false, submissions: [] })),
    fetchPublicCatalogSnapshotFromServer().catch(() => ({ available: false, catalog: null })),
    getDoc(doc(db, 'settings', 'public'))
      .then(() => true)
      .catch(() => false),
    checkAppsScriptHealth(cfg.webhookUrl, cfg.backupWebhookUrl).catch(() => ({ ok: false })),
  ]);

  const subs = driveRes.submissions || [];
  const legacyPendingCount = subs.filter((s) =>
    Boolean((s as { pendingFirestoreSync?: boolean }).pendingFirestoreSync)
  ).length;
  const catalogUpdatedAt =
    catalogRes.catalog && typeof catalogRes.catalog.updatedAt === 'string'
      ? catalogRes.catalog.updatedAt
      : null;

  return {
    driveSubmissionCount: subs.length,
    pendingFirestoreCount: Math.max(drivePending.length, legacyPendingCount),
    catalogCachedAvailable: Boolean(catalogRes.available || readLocalCatalogV1()),
    catalogUpdatedAt,
    firestoreReachable: firestorePing,
    driveReachable: Boolean(driveHealth.ok),
    appsScriptVersion: 'version' in driveHealth ? driveHealth.version : undefined,
  };
}

export async function syncDualStorageNowFirestore(): Promise<{
  catalogSyncedToDrive: boolean;
  pushedDriveToFirestore: number;
  mirroredFirestoreToDrive: number;
  errors: string[];
}> {
  const errors: string[] = [];
  let pushedDriveToFirestore = 0;
  let mirroredFirestoreToDrive = 0;
  const cfg = loadLocalDriveConfig();

  // 1. Publish fresh public catalog (classes, studentsByClass, publicCatalog/v1, settings/meta — NO rubrics)
  const catalogRes = await publishPublicCatalogSnapshotFirestore();

  // 2a. Pull v3 Drive pending_firestore_sync/{SubId}.json -> Firestore
  try {
    const v3Pending = await listPendingFirestoreSyncDirect(cfg.webhookUrl, cfg.backupWebhookUrl);
    for (const entry of v3Pending) {
      const item = entry.data;
      const subId = String(item.submissionId || item.id || '');
      if (!subId) continue;
      try {
        const subRef = doc(db, 'submissions', subId);
        const existingSnap = await getDoc(subRef);
        const nowIso = new Date().toISOString();
        const batch = writeBatch(db);
        if (existingSnap.exists()) {
          const clean = buildFirestoreSubmissionCreatePayload({ ...item, id: subId }, nowIso);
          delete clean.id;
          delete clean.createdAt;
          batch.update(subRef, clean);
        } else {
          batch.set(subRef, buildFirestoreSubmissionCreatePayload({ ...item, id: subId }, nowIso));
        }
        const lookupId = buildSubmissionLookupId(
          String(item.className || ''),
          Number(item.studentId) || 1,
          String(item.examId || '')
        );
        batch.set(doc(db, 'submissionLookup', lookupId), {
          id: lookupId,
          submissionId: subId,
          className: normalizeClassCode(String(item.className || '')),
          studentId: Math.max(1, Math.round(Number(item.studentId) || 1)),
          examId: String(item.examId || ''),
          submittedAt: String(item.submittedAt || nowIso),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        await markSyncedFirestoreDirect(subId, cfg.webhookUrl, cfg.backupWebhookUrl);
        pushedDriveToFirestore++;
      } catch (subErr) {
        errors.push(`Bài ${subId}: ${subErr instanceof Error ? subErr.message : String(subErr)}`);
      }
    }
  } catch (err) {
    errors.push(`Đọc hàng đợi Drive v3: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2b. Push Drive submissions with pendingFirestoreSync=true OR missing from Firestore -> Firestore
  try {
    const [driveRes, fsSnap] = await Promise.all([
      listDriveSubmissionsFromServer({ force: true }),
      getDocs(query(collection(db, 'submissions'), limit(500))),
    ]);
    const driveSubs = driveRes.submissions || [];
    const existingFsIds = new Set(fsSnap.docs.map((d) => d.id));
    for (const raw of driveSubs) {
      const item = raw as Record<string, unknown> & { pendingFirestoreSync?: boolean };
      const subId = String(item.id || '').trim();
      if (!subId) continue;
      const shouldPush = Boolean(item.pendingFirestoreSync) || !existingFsIds.has(subId);
      if (!shouldPush) continue;
      try {
        const subRef = doc(db, 'submissions', subId);
        const nowIso = new Date().toISOString();
        const batch = writeBatch(db);
        if (existingFsIds.has(subId)) {
          const clean = buildFirestoreSubmissionCreatePayload({ ...item, id: subId }, nowIso);
          delete clean.id;
          delete clean.createdAt;
          batch.update(subRef, clean);
        } else {
          batch.set(subRef, buildFirestoreSubmissionCreatePayload({ ...item, id: subId }, nowIso));
          existingFsIds.add(subId);
        }
        const lookupId = buildSubmissionLookupId(
          String(item.className || ''),
          Number(item.studentId) || 1,
          String(item.examId || '')
        );
        batch.set(doc(db, 'submissionLookup', lookupId), {
          id: lookupId,
          submissionId: subId,
          className: normalizeClassCode(String(item.className || '')),
          studentId: Math.max(1, Math.round(Number(item.studentId) || 1)),
          examId: String(item.examId || ''),
          submittedAt: String(item.submittedAt || nowIso),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        if (item.pendingFirestoreSync) {
          await mirrorSubmissionToDriveServer({ ...item, pendingFirestoreSync: false });
        }
        pushedDriveToFirestore++;
      } catch (subErr) {
        errors.push(`Bài ${subId}: ${subErr instanceof Error ? subErr.message : String(subErr)}`);
      }
    }

    // 3. Mirror recent Firestore submissions -> Drive Sheets & JSON backup if not yet mirrored
    const existingDriveIds = new Set(
      driveSubs.map((s) => String((s as { id?: string }).id || ''))
    );
    for (const fsDoc of fsSnap.docs) {
      const data = fsDoc.data() as FirestoreSubmissionDoc;
      if (existingDriveIds.has(data.id)) continue;
      const mirrorRes = await mirrorSubmissionToDriveServer({
        ...data,
        createdAt: timestampToIso(data.createdAt),
        updatedAt: timestampToIso(data.updatedAt),
        pendingFirestoreSync: false,
      });
      if (mirrorRes.ok) mirroredFirestoreToDrive++;
    }
  } catch (err) {
    errors.push(`Đồng bộ Drive ↔ Firestore: ${err instanceof Error ? err.message : String(err)}`);
  }

  invalidateAdminSubmissionsCache();
  invalidatePublicStatusCache();

  return {
    catalogSyncedToDrive: catalogRes.syncedToDrive,
    pushedDriveToFirestore,
    mirroredFirestoreToDrive,
    errors,
  };
}

export async function importBackupJsonDualStorageFirestore(rawBackup: unknown): Promise<{
  classesImported: number;
  studentsImported: number;
  examsImported: number;
  submissionsImported: number;
  submissionsMirroredToDrive: number;
  skippedLowerPriority: number;
}> {
  if (!rawBackup || typeof rawBackup !== 'object') {
    throw new Error('Tệp sao lưu .json không đúng định dạng.');
  }
  const data = rawBackup as {
    classes?: Array<{
      name?: string;
      gradeLevel?: number;
      sortOrder?: number;
      sourceFilename?: string | null;
      studentCount?: number;
    }>;
    students?: Array<{
      id?: number;
      numericId?: number;
      className?: string;
      gradeLevel?: number;
      orderIndex?: number;
      fullName?: string;
    }>;
    exams?: Array<TeacherExam & { encryptedRubric?: string }>;
    submissions?: Array<Record<string, unknown>>;
  };

  let classesImported = 0;
  let studentsImported = 0;
  let examsImported = 0;
  let submissionsImported = 0;
  let submissionsMirroredToDrive = 0;
  let skippedLowerPriority = 0;

  // 1. Classes
  if (Array.isArray(data.classes) && data.classes.length > 0) {
    const batch = writeBatch(db);
    for (const c of data.classes.slice(0, 100)) {
      const code = normalizeClassCode(String(c?.name || ''));
      if (code.length < 2) continue;
      const ref = doc(db, 'classes', code);
      const snap = await getDoc(ref);
      const fields = {
        gradeLevel: normalizeGradeLevel(c.gradeLevel, inferGradeLevelFromClassName(code)),
        sortOrder: Math.max(0, Math.min(999, Math.round(Number(c.sortOrder) || 1))),
        sourceFilename: clampOptStr(c.sourceFilename ?? null, 255),
        studentCount: Math.max(0, Math.min(200, Math.round(Number(c.studentCount) || 0))),
        isPublic: true,
        updatedAt: serverTimestamp(),
      };
      if (snap.exists()) {
        batch.update(ref, fields);
      } else {
        batch.set(ref, { name: code, ...fields, createdAt: serverTimestamp() });
      }
      classesImported++;
    }
    if (classesImported > 0) await batch.commit();
  }

  // 2. Students
  if (Array.isArray(data.students) && data.students.length > 0) {
    for (let i = 0; i < data.students.length; i += 250) {
      const slice = data.students.slice(i, i + 250);
      const batch = writeBatch(db);
      let ops = 0;
      for (let idx = 0; idx < slice.length; idx++) {
        const s = slice[idx];
        const cls = normalizeClassCode(String(s?.className || ''));
        if (cls.length < 2 || !s?.fullName) continue;
        const numId = Math.max(1, Math.min(999999999, Math.round(Number(s.numericId ?? s.id) || (Date.now() % 800000000) + i + idx + 1)));
        const orderIndex = Math.max(1, Math.min(200, Math.round(Number(s.orderIndex) || idx + 1)));
        const docId = `${cls}_${numId}`;
        const ref = doc(db, 'students', docId);
        const snap = await getDoc(ref);
        const gradeLevel = normalizeGradeLevel(s.gradeLevel, inferGradeLevelFromClassName(cls));
        if (snap.exists()) {
          batch.update(ref, {
            className: cls,
            gradeLevel,
            orderIndex,
            fullName: clampStr(s.fullName, 120),
            isPublic: true,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            numericId: numId,
            className: cls,
            gradeLevel,
            orderIndex,
            fullName: clampStr(s.fullName, 120),
            isPublic: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        ops++;
        studentsImported++;
      }
      if (ops > 0) await batch.commit();
    }
  }

  // 3. Exams + Rubrics
  if (Array.isArray(data.exams) && data.exams.length > 0) {
    for (let i = 0; i < data.exams.length; i += 100) {
      const slice = data.exams.slice(i, i + 100);
      const batch = writeBatch(db);
      let ops = 0;
      for (const e of slice) {
        const examId = String(e?.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        if (!examId) continue;
        const gradeLevel = normalizeGradeLevel(e.gradeLevel, 7);
        const examNumber = Math.max(1, Math.min(50, Math.round(Number(e.examNumber) || 1)));
        const rubricText = clampStr(e.rubricText || '', 60000);
        const examRef = doc(db, 'exams', examId);
        const rubricRef = doc(db, 'examRubrics', examId);
        const [examSnap, rubricSnap] = await Promise.all([getDoc(examRef), getDoc(rubricRef)]);

        const examFields = {
          gradeLevel,
          examNumber,
          title: clampStr(e.title || `Đề số ${examNumber}`, 300),
          fullText: clampStr(e.fullText || '', 50000),
          readingPassage: clampStr(e.readingPassage || '', 35000),
          questions: sanitizeQuestions(e.questions),
          isValid: Boolean(e.isValid ?? true),
          hasRubric: rubricText.trim().length > 0 || Boolean(e.hasRubric),
          encryptedRubric: clampStr(e.encryptedRubric || '', 90000),
          sourceFilename: clampStr(e.sourceFilename || 'nhap-tu-sao-luu.json', 255),
          isPublished: true,
          updatedAt: serverTimestamp(),
        };
        if (examSnap.exists()) {
          batch.update(examRef, examFields);
        } else {
          batch.set(examRef, { id: examId, ...examFields, createdAt: serverTimestamp() });
        }

        if (rubricSnap.exists()) {
          batch.update(rubricRef, {
            gradeLevel,
            examNumber,
            rubricText,
            sourceFilename: examFields.sourceFilename,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(rubricRef, {
            examId,
            gradeLevel,
            examNumber,
            rubricText,
            sourceFilename: examFields.sourceFilename,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        ops++;
        examsImported++;
      }
      if (ops > 0) await batch.commit();
    }
  }

  // 4. Submissions & Scores (Conflict resolution: prioritize confirmed official scores & newer submittedAt)
  if (Array.isArray(data.submissions) && data.submissions.length > 0) {
    const existingList = await fetchAllAdminSubmissions().catch(() => [] as FirestoreSubmissionDoc[]);
    const existingById = new Map(existingList.map((s) => [s.id, s]));

    for (let i = 0; i < data.submissions.length; i += 100) {
      const slice = data.submissions.slice(i, i + 100);
      const batch = writeBatch(db);
      let ops = 0;
      const toMirror: Array<Record<string, unknown>> = [];

      for (const raw of slice) {
        if (!raw || typeof raw !== 'object') continue;
        const clean = buildFirestoreSubmissionCreatePayload(raw);
        const subId = String(clean.id);
        const current = existingById.get(subId);
        if (current) {
          const curConfirmed = isSubmissionConfirmedStatus(current.status);
          const newConfirmed = isSubmissionConfirmedStatus(String(clean.status || ''));
          if (curConfirmed && !newConfirmed) {
            skippedLowerPriority++;
            continue;
          }
          if (
            curConfirmed === newConfirmed &&
            String(current.submittedAt || '') > String(clean.submittedAt || '')
          ) {
            skippedLowerPriority++;
            continue;
          }
        }

        const subRef = doc(db, 'submissions', subId);
        const fsExistingSnap = await getDoc(subRef).catch(() => null);
        if (fsExistingSnap?.exists()) {
          const updateFields = { ...clean };
          delete updateFields.id;
          delete updateFields.createdAt;
          batch.update(subRef, updateFields);
        } else {
          batch.set(subRef, clean);
        }

        const lookupId = buildSubmissionLookupId(
          String(clean.className),
          Number(clean.studentId),
          String(clean.examId)
        );
        batch.set(doc(db, 'submissionLookup', lookupId), {
          id: lookupId,
          submissionId: subId,
          className: String(clean.className),
          studentId: Number(clean.studentId),
          examId: String(clean.examId),
          submittedAt: String(clean.submittedAt),
          updatedAt: serverTimestamp(),
        });
        toMirror.push({ ...raw, id: subId, pendingFirestoreSync: false });
        ops++;
        submissionsImported++;
      }

      if (ops > 0) {
        try {
          await batch.commit();
        } catch (err) {
          if (!isQuotaOrNetworkFirestoreError(err)) throw err;
          // If Firestore hits quota mid-import, preserve all entries in Drive with pendingFirestoreSync=true
          for (const item of toMirror) {
            item.pendingFirestoreSync = true;
          }
        }
      }

      for (const item of toMirror) {
        const res = await mirrorSubmissionToDriveServer(item);
        if (res.ok) submissionsMirroredToDrive++;
      }
    }
  }

  invalidateAdminSubmissionsCache();
  invalidatePublicStatusCache();
  await publishPublicCatalogSnapshotFirestore();
  await writeAuditLog('teacher', getCurrentTeacherLabel(), 'backup_json_imported', 'system', 'backup', {
    classesImported,
    studentsImported,
    examsImported,
    submissionsImported,
    skippedLowerPriority,
  });

  return {
    classesImported,
    studentsImported,
    examsImported,
    submissionsImported,
    submissionsMirroredToDrive,
    skippedLowerPriority,
  };
}

