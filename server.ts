import crypto from 'crypto';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import type {
  ExamQuestion,
  GradingResult,
  IntegrityIssue,
  OcrResult,
  PublicExam,
  QuestionId,
  SubmissionAttachmentScope,
  SubmissionDetail,
  SubmissionImageMeta,
  SubmissionStatus,
  TeacherExam,
} from './src/types.js';
import { QUESTION_DEFINITIONS } from './src/types.js';
import {
  type AuthenticatedTeacherRequest,
  changeTeacherPassword,
  ensureTeacherBootstrap,
  extractBearerToken,
  generateSecureToken,
  getTeacherAuthState,
  hashToken,
  loginTeacher,
  logoutTeacher,
  requireTeacherAuth,
  setupInitialTeacherPassword,
  TEACHER_USERNAME,
  verifyTeacherToken,
} from './server/auth.js';
import {
  db,
  getConfig,
  inferGradeLevelFromClassName,
  logAudit,
  resolveSafeUploadPath,
  setConfig,
} from './server/db.js';
import {
  buildSingleExamGradebookExcel,
  buildSummaryGradebookExcel,
  parseStudentExcel,
} from './server/services/excelService.js';
import {
  gradeSubmissionStateless,
  processSubmissionPipeline,
} from './server/services/geminiGrading.js';
import {
  buildTeacherAnalytics,
  getClassExamGradebook,
  getClassSummaryGradebook,
} from './server/services/gradebookService.js';
import {
  buildIntegrityReport,
  listClassesWithCounts,
  setImportWarnings,
} from './server/services/integrityService.js';
import { decryptRubric, encryptRubric } from './server/services/rubricCrypto.js';
import {
  DocSplitterAiError,
  getDocSplitterAiCooldown,
  parseExamsFromDocument,
} from './server/services/wordParser.js';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const IS_VERCEL = Boolean(process.env.VERCEL);

ensureTeacherBootstrap();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));

// File upload handlers with strict size & MIME limits
const memoryDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max for Word/Excel source files
});

const ALLOWED_SUBMISSION_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
]);

const ALLOWED_SUBMISSION_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.heif',
  '.pdf',
  '.docx',
  '.doc',
]);

function inferSubmissionMime(file: Express.Multer.File): string {
  const rawMime = (file.mimetype || '').toLowerCase();
  if (ALLOWED_SUBMISSION_MIMES.has(rawMime)) return rawMime;
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.docx') {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (ext === '.doc') return 'application/msword';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.heic') return 'image/heic';
  if (ext === '.heif') return 'image/heif';
  return 'image/jpeg';
}

const submissionImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 36 }, // 15MB per file, max 36 files total
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_SUBMISSION_MIMES.has(mime) || ALLOWED_SUBMISSION_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Chỉ chấp nhận ảnh (JPG, PNG, WEBP, HEIC) hoặc tệp Word (.docx) và PDF (.pdf).'));
    }
  },
});

function mimeToExt(mime: string): string {
  switch (mime.toLowerCase()) {
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/heic':
      return '.heic';
    case 'image/heif':
      return '.heif';
    case 'application/pdf':
      return '.pdf';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return '.docx';
    case 'application/msword':
      return '.doc';
    default:
      return '.jpg';
  }
}

function parseGradeLevelInput(raw: unknown, fallback = 7): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 6 && n <= 9) return n;
  return fallback;
}

function mapExamRowToPublic(row: {
  id: string;
  grade_level?: number;
  exam_number: number;
  title: string;
  full_text: string;
  reading_passage: string;
  questions_json: string;
  is_valid: number;
  has_rubric: number;
}): PublicExam {
  let questions: ExamQuestion[] = [];
  try {
    questions = JSON.parse(row.questions_json) as ExamQuestion[];
  } catch {
    questions = QUESTION_DEFINITIONS.map((d) => ({
      id: d.id,
      section: d.section,
      label: d.label,
      promptText: '',
      maxScore: d.defaultMaxScore,
    }));
  }
  return {
    id: row.id,
    gradeLevel: row.grade_level ?? 7,
    examNumber: row.exam_number,
    title: row.title,
    fullText: row.full_text,
    readingPassage: row.reading_passage,
    questions,
    isValid: row.is_valid === 1,
    hasRubric: row.has_rubric === 1,
  };
}

function loadSubmissionDetail(
  submissionId: string,
  includeTeacherSecrets: boolean
): SubmissionDetail | null {
  const row = db
    .prepare('SELECT * FROM submissions WHERE id = ?')
    .get(submissionId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const imagesRows = db
    .prepare(
      `SELECT id, question_id, page_order, file_name, mime_type, size_bytes
       FROM submission_images
       WHERE submission_id = ?
       ORDER BY question_id ASC, page_order ASC`
    )
    .all(submissionId) as Array<{
    id: string;
    question_id: SubmissionAttachmentScope;
    page_order: number;
    file_name: string;
    mime_type: string;
    size_bytes: number;
  }>;

  const images: SubmissionImageMeta[] = imagesRows.map((img) => ({
    id: img.id,
    questionId: img.question_id,
    pageOrder: img.page_order,
    mimeType: img.mime_type,
    sizeBytes: img.size_bytes,
    originalName: img.file_name,
    url: `/api/images/${img.id}`,
  }));

  const typedAnswers = JSON.parse(String(row.typed_answers_json || '{}')) as Record<
    QuestionId,
    string
  >;
  const ocrResult = row.ocr_result_json
    ? (JSON.parse(String(row.ocr_result_json)) as OcrResult)
    : null;
  const aiResult = row.ai_result_json
    ? (JSON.parse(String(row.ai_result_json)) as GradingResult)
    : null;
  const teacherAdjustedResult = row.teacher_adjusted_json
    ? (JSON.parse(String(row.teacher_adjusted_json)) as GradingResult)
    : null;

  const detail: SubmissionDetail = {
    id: String(row.id),
    studentId: Number(row.student_id),
    className: String(row.class_name),
    studentName: String(row.student_name),
    examId: String(row.exam_id),
    examTitle: String(row.exam_title),
    status: String(row.status) as SubmissionStatus,
    progressStep: Number(row.progress_step || 1),
    progressMessage: String(row.progress_message || ''),
    submittedAt: String(row.submitted_at),
    durationUsedSec: Number(row.duration_used_sec || 0),
    typedAnswers,
    images,
    ocrResult,
    aiResult,
    teacherAdjustedResult,
    aiScores: {
      reading: row.ai_score_reading !== null ? Number(row.ai_score_reading) : null,
      paragraph: row.ai_score_paragraph !== null ? Number(row.ai_score_paragraph) : null,
      essay: row.ai_score_essay !== null ? Number(row.ai_score_essay) : null,
      total: row.ai_score_total !== null ? Number(row.ai_score_total) : null,
    },
    officialScores: {
      reading: row.official_score_reading !== null ? Number(row.official_score_reading) : null,
      paragraph:
        row.official_score_paragraph !== null ? Number(row.official_score_paragraph) : null,
      essay: row.official_score_essay !== null ? Number(row.official_score_essay) : null,
      total: row.official_score_total !== null ? Number(row.official_score_total) : null,
    },
    confirmedBy: row.confirmed_by ? String(row.confirmed_by) : null,
    confirmedAt: row.confirmed_at ? String(row.confirmed_at) : null,
    adjustmentReason: row.adjustment_reason ? String(row.adjustment_reason) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
  };

  if (includeTeacherSecrets) {
    detail.teacherPrivateNote = String(row.teacher_private_note || '');
    const rubric = db
      .prepare('SELECT full_rubric_text FROM exam_rubrics WHERE exam_id = ?')
      .get(detail.examId) as { full_rubric_text: string } | undefined;
    detail.rubricText = rubric?.full_rubric_text || '';
  }

  return detail;
}

function normalizeClassName(input: string): string {
  return input.normalize('NFC').trim().toUpperCase().replace(/\s+/g, '');
}

// ============================================================================
// 1. PUBLIC / STUDENT API (Strictly NO rubrics, NO gradebooks, NO teacher data)
// ============================================================================

app.get('/api/public/status', (_req, res) => {
  const report = buildIntegrityReport();
  const classes = report.classes;
  const validExamsRows = db
    .prepare(
      `SELECT id, grade_level, exam_number, title, full_text, reading_passage, questions_json, is_valid, has_rubric
       FROM exams
       WHERE is_valid = 1 AND has_rubric = 1
       ORDER BY grade_level ASC, exam_number ASC`
    )
    .all() as Array<{
    id: string;
    grade_level: number;
    exam_number: number;
    title: string;
    full_text: string;
    reading_passage: string;
    questions_json: string;
    is_valid: number;
    has_rubric: number;
  }>;

  res.json({
    schoolName: 'Trường THCS Nam Cửa Việt',
    schoolYear: '2026–2027',
    isActive: report.isConfirmedActive,
    classes: report.isConfirmedActive ? classes : [],
    exams: report.isConfirmedActive
      ? validExamsRows.map((r) => ({
          id: r.id,
          gradeLevel: r.grade_level ?? 7,
          examNumber: r.exam_number,
          title: r.title,
          isValid: true,
          hasRubric: true,
        }))
      : [],
  });
});

app.get('/api/public/classes/:className/students', (req, res) => {
  const report = buildIntegrityReport();
  if (!report.isConfirmedActive) {
    res.status(403).json({ error: 'Hệ thống chưa được giáo viên kích hoạt chính thức.' });
    return;
  }
  const className = normalizeClassName(req.params.className || '');
  const clsExists = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
  if (!clsExists) {
    res.status(404).json({ error: 'Không tìm thấy lớp học.' });
    return;
  }

  const students = db
    .prepare(
      'SELECT id, order_index, full_name FROM students WHERE class_name = ? ORDER BY order_index ASC'
    )
    .all(className) as Array<{ id: number; order_index: number; full_name: string }>;

  res.json({
    className,
    students: students.map((s) => ({
      id: s.id,
      className,
      orderIndex: s.order_index,
      fullName: s.full_name,
    })),
  });
});

app.get('/api/public/exams/:examId', (req, res) => {
  const report = buildIntegrityReport();
  if (!report.isConfirmedActive) {
    res.status(403).json({ error: 'Hệ thống chưa được giáo viên kích hoạt chính thức.' });
    return;
  }
  const examRow = db
    .prepare(
      `SELECT id, grade_level, exam_number, title, full_text, reading_passage, questions_json, is_valid, has_rubric
       FROM exams
       WHERE id = ? AND is_valid = 1 AND has_rubric = 1`
    )
    .get(req.params.examId) as
    | {
        id: string;
        grade_level: number;
        exam_number: number;
        title: string;
        full_text: string;
        reading_passage: string;
        questions_json: string;
        is_valid: number;
        has_rubric: number;
      }
    | undefined;

  if (!examRow) {
    res.status(404).json({ error: 'Đề ôn luyện không tồn tại hoặc chưa đủ điều kiện hợp lệ.' });
    return;
  }

  res.json({ exam: mapExamRowToPublic(examRow) });
});

app.post('/api/public/drafts/sync', (req, res) => {
  const { studentId, className, examId, typedAnswers, remainingSeconds, imageCount } = req.body || {};
  const sId = Number(studentId);
  if (!Number.isInteger(sId) || typeof className !== 'string' || typeof examId !== 'string') {
    res.status(400).json({ error: 'Dữ liệu lưu nháp không hợp lệ.' });
    return;
  }
  const student = db
    .prepare('SELECT id, class_name FROM students WHERE id = ? AND class_name = ?')
    .get(sId, normalizeClassName(className));
  const exam = db.prepare('SELECT id FROM exams WHERE id = ?').get(examId);
  if (!student || !exam) {
    res.status(404).json({ error: 'Không tìm thấy học sinh hoặc đề thi.' });
    return;
  }

  const draftKey = `${sId}::${examId}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO submission_drafts (draft_key, student_id, class_name, exam_id, typed_answers_json, remaining_seconds, image_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(draft_key) DO UPDATE SET
       typed_answers_json = excluded.typed_answers_json,
       remaining_seconds = excluded.remaining_seconds,
       image_count = excluded.image_count,
       updated_at = excluded.updated_at`
  ).run(
    draftKey,
    sId,
    normalizeClassName(className),
    examId,
    JSON.stringify(typedAnswers || {}),
    Math.max(0, Math.min(5400, Number(remainingSeconds) || 0)),
    Math.max(0, Number(imageCount) || 0),
    now
  );

  res.json({ ok: true, syncedAt: now });
});

app.post(
  '/api/public/submissions',
  (req, res, next) => {
    submissionImageUpload.array('images', 36)(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Lỗi tải ảnh bài làm.' });
        return;
      }
      next();
    });
  },
  async (req, res) => {
    const report = buildIntegrityReport();
    if (!report.isConfirmedActive) {
      res.status(403).json({ error: 'Hệ thống chưa được kích hoạt chính thức.' });
      return;
    }

    const studentId = Number(req.body.studentId);
    const className = normalizeClassName(String(req.body.className || ''));
    const examId = String(req.body.examId || '').trim();
    const durationUsedSec = Math.max(0, Math.min(5400, Number(req.body.durationUsedSec) || 0));
    const clientSubmissionKey = String(req.body.clientSubmissionKey || '').trim() || crypto.randomUUID();

    if (!Number.isInteger(studentId) || !className || !examId) {
      res.status(400).json({ error: 'Thiếu thông tin học sinh hoặc đề thi.' });
      return;
    }

    // Verify student strictly belongs to selected class (no names outside roster)
    const student = db
      .prepare(
        `SELECT s.id, s.class_name, s.full_name, c.grade_level AS class_grade
         FROM students s
         JOIN classes c ON c.name = s.class_name
         WHERE s.id = ? AND s.class_name = ?`
      )
      .get(studentId, className) as
      | { id: number; class_name: string; full_name: string; class_grade: number }
      | undefined;
    if (!student) {
      res.status(400).json({ error: 'Học sinh không có trong danh sách lớp đã chọn.' });
      return;
    }

    const exam = db
      .prepare('SELECT id, title, grade_level FROM exams WHERE id = ? AND is_valid = 1 AND has_rubric = 1')
      .get(examId) as { id: string; title: string; grade_level: number } | undefined;
    if (!exam) {
      res.status(400).json({ error: 'Đề thi không hợp lệ hoặc chưa có hướng dẫn chấm.' });
      return;
    }

    if (student.class_grade !== exam.grade_level) {
      res.status(400).json({
        error: `Đề thi này dành cho Khối ${exam.grade_level}, không khớp với lớp ${className} (Khối ${student.class_grade}).`,
      });
      return;
    }

    // Prevent duplicate submissions for same student + exam
    const existingSub = db
      .prepare('SELECT id, status FROM submissions WHERE student_id = ? AND exam_id = ?')
      .get(studentId, examId) as { id: string; status: string } | undefined;

    if (existingSub) {
      res.status(409).json({
        error: `Em ${student.full_name} đã nộp bài cho ${exam.title} rồi. Hệ thống đã khóa để tránh tạo bài nộp trùng.`,
        existingSubmissionId: existingSub.id,
      });
      return;
    }

    let typedAnswers: Partial<Record<QuestionId, string>> = {};
    let imageManifest: Array<{ questionId: SubmissionAttachmentScope; pageOrder: number }> = [];
    try {
      typedAnswers = JSON.parse(String(req.body.typedAnswers || '{}'));
      imageManifest = JSON.parse(String(req.body.imageManifest || '[]'));
    } catch {
      res.status(400).json({ error: 'Dữ liệu bài làm gửi lên không đúng định dạng.' });
      return;
    }

    const files = (req.files as Express.Multer.File[]) || [];
    const hasAnyTyped = Object.values(typedAnswers).some(
      (v) => typeof v === 'string' && v.trim().length > 0
    );
    if (files.length === 0 && !hasAnyTyped) {
      res.status(400).json({
        error: 'Em chưa chụp ảnh bài làm, đính kèm tệp Word/PDF hoặc nhập nội dung câu trả lời nào.',
      });
      return;
    }

    const validScopes = new Set<string>([
      ...QUESTION_DEFINITIONS.map((d) => d.id),
      'full_submission',
    ]);
    const submissionId = crypto.randomUUID();
    const { raw: accessToken, hash: accessTokenHash } = generateSecureToken();
    const now = new Date().toISOString();

    const savedFiles: Array<{
      id: string;
      questionId: SubmissionAttachmentScope;
      pageOrder: number;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
    }> = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const meta = imageManifest[i];
        const qId: SubmissionAttachmentScope =
          meta && validScopes.has(meta.questionId) ? meta.questionId : 'full_submission';
        const pageOrder = meta && Number.isFinite(meta.pageOrder) ? Number(meta.pageOrder) : i + 1;
        const imgId = crypto.randomUUID();
        const inferredMime = inferSubmissionMime(f);
        const fileName = `${imgId}${mimeToExt(inferredMime)}`;
        const destPath = resolveSafeUploadPath(fileName);
        fs.writeFileSync(destPath, f.buffer);
        savedFiles.push({
          id: imgId,
          questionId: qId,
          pageOrder,
          fileName,
          mimeType: inferredMime,
          sizeBytes: f.size,
        });
      }

      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO submissions (
            id, client_submission_key, access_token_hash, student_id, class_name, student_name,
            exam_id, exam_title, status, progress_step, progress_message,
            submitted_at, duration_used_sec, typed_answers_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_ocr', 1, 'BƯỚC 1: Đang đọc chữ viết tay.', ?, ?, ?)`
        ).run(
          submissionId,
          clientSubmissionKey,
          accessTokenHash,
          student.id,
          student.class_name,
          student.full_name,
          exam.id,
          exam.title,
          now,
          durationUsedSec,
          JSON.stringify(typedAnswers)
        );

        const insertImg = db.prepare(
          `INSERT INTO submission_images (id, submission_id, question_id, page_order, file_name, mime_type, size_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const sf of savedFiles) {
          insertImg.run(
            sf.id,
            submissionId,
            sf.questionId,
            sf.pageOrder,
            sf.fileName,
            sf.mimeType,
            sf.sizeBytes,
            now
          );
        }

        // Remove temporary server draft after successful submission
        db.prepare('DELETE FROM submission_drafts WHERE draft_key = ?').run(
          `${student.id}::${exam.id}`
        );
      });

      tx();

      logAudit('student', `${student.full_name} (${student.class_name})`, 'submission_created', 'submission', submissionId, {
        examId: exam.id,
        imageCount: savedFiles.length,
      });

      // Kick off real Gemini Vision OCR & Grading pipeline
      if (IS_VERCEL) {
        // Vercel freezes serverless functions right after res.json(), so await grading before returning
        await processSubmissionPipeline(submissionId).catch(() => {});
      } else {
        void processSubmissionPipeline(submissionId);
      }

      res.status(201).json({
        submissionId,
        accessToken,
        status: IS_VERCEL ? 'grading' : 'pending_ocr',
        progressStep: 1,
        progressMessage: 'BƯỚC 1: Đang đọc chữ viết tay.',
      });
    } catch (err) {
      // Cleanup orphaned files on DB failure
      for (const sf of savedFiles) {
        try {
          fs.unlinkSync(resolveSafeUploadPath(sf.fileName));
        } catch {
          // ignore cleanup failure
        }
      }
      const message = err instanceof Error ? err.message : 'Lỗi lưu bài làm.';
      res.status(500).json({ error: message });
    }
  }
);

// Student can ONLY access their OWN submission using the Bearer accessToken returned on submit
app.get('/api/public/submissions/:id', (req, res) => {
  const rawToken = extractBearerToken(req);
  if (!rawToken) {
    res.status(401).json({ error: 'Không có quyền xem bài làm này.' });
    return;
  }

  const tokenHash = hashToken(rawToken);
  const subRow = db
    .prepare('SELECT id, access_token_hash FROM submissions WHERE id = ?')
    .get(req.params.id) as { id: string; access_token_hash: string } | undefined;

  if (!subRow) {
    res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
    return;
  }

  const expectedBuf = Buffer.from(subRow.access_token_hash, 'hex');
  const actualBuf = Buffer.from(tokenHash, 'hex');
  if (
    expectedBuf.length !== actualBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, actualBuf)
  ) {
    res.status(403).json({ error: 'Bạn chỉ được phép xem kết quả bài làm của chính mình.' });
    return;
  }

  const detail = loadSubmissionDetail(subRow.id, false);
  res.json({ submission: detail });
});

// Protected image endpoint: ONLY authenticated teacher OR owning student with valid Bearer token
app.get('/api/images/:imageId', (req, res) => {
  const rawToken = extractBearerToken(req);
  if (!rawToken) {
    res.status(401).json({ error: 'Yêu cầu xác thực để xem ảnh bài làm.' });
    return;
  }

  const imgRow = db
    .prepare(
      `SELECT i.id, i.submission_id, i.file_name, i.mime_type, s.access_token_hash
       FROM submission_images i
       JOIN submissions s ON s.id = i.submission_id
       WHERE i.id = ?`
    )
    .get(req.params.imageId) as
    | {
        id: string;
        submission_id: string;
        file_name: string;
        mime_type: string;
        access_token_hash: string;
      }
    | undefined;

  if (!imgRow) {
    res.status(404).json({ error: 'Không tìm thấy ảnh.' });
    return;
  }

  const teacherSession = verifyTeacherToken(rawToken);
  let authorized = Boolean(teacherSession && !teacherSession.mustChangePassword);

  if (!authorized) {
    const tokenHash = hashToken(rawToken);
    const expectedBuf = Buffer.from(imgRow.access_token_hash, 'hex');
    const actualBuf = Buffer.from(tokenHash, 'hex');
    if (
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      authorized = true;
    }
  }

  if (!authorized) {
    res.status(403).json({ error: 'Không có quyền truy cập ảnh bài làm này.' });
    return;
  }

  try {
    const absPath = resolveSafeUploadPath(imgRow.file_name);
    if (!fs.existsSync(absPath)) {
      res.status(404).json({ error: 'Tệp ảnh không còn tồn tại trên máy chủ.' });
      return;
    }
    res.setHeader('Content-Type', imgRow.mime_type || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (!imgRow.mime_type.startsWith('image/')) {
      res.setHeader('Content-Disposition', `attachment; filename="${imgRow.file_name}"`);
    }
    res.sendFile(absPath);
  } catch {
    res.status(400).json({ error: 'Đường dẫn ảnh không hợp lệ.' });
  }
});

// ============================================================================
// 2. TEACHER AUTHENTICATION API (Account: thuyloi1970)
// ============================================================================

app.get('/api/teacher/auth/state', (_req, res) => {
  res.json(getTeacherAuthState());
});

app.post('/api/teacher/auth/setup-initial', (req, res) => {
  const { username, newPassword } = req.body || {};
  if (String(username || '').trim() !== TEACHER_USERNAME) {
    res.status(400).json({ error: `Chỉ hỗ trợ tài khoản quản trị ${TEACHER_USERNAME}.` });
    return;
  }
  const result = setupInitialTeacherPassword(String(newPassword || ''));
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  // Automatically log in teacher after initial setup
  const loginRes = loginTeacher(TEACHER_USERNAME, String(newPassword || ''));
  res.json({
    ok: true,
    token: loginRes.token,
    username: TEACHER_USERNAME,
    mustChangePassword: false,
  });
});

app.post('/api/teacher/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const result = loginTeacher(String(username || ''), String(password || ''));
  if (!result.ok) {
    res.status(result.statusCode).json({
      error: result.error,
      remainingAttempts: result.remainingAttempts,
      lockedMinutes: result.lockedMinutes,
    });
    return;
  }
  res.json({
    ok: true,
    token: result.token,
    username: TEACHER_USERNAME,
    mustChangePassword: result.mustChangePassword,
  });
});

app.get('/api/teacher/auth/me', requireTeacherAuth(true), (req: AuthenticatedTeacherRequest, res) => {
  res.json({
    username: req.teacher!.username,
    mustChangePassword: req.teacher!.mustChangePassword,
  });
});

app.post(
  '/api/teacher/auth/change-password',
  requireTeacherAuth(true),
  (req: AuthenticatedTeacherRequest, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const result = changeTeacherPassword(
      String(currentPassword || ''),
      String(newPassword || '')
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, message: 'Đổi mật khẩu thành công.' });
  }
);

app.post(
  '/api/teacher/auth/logout',
  requireTeacherAuth(true),
  (req: AuthenticatedTeacherRequest, res) => {
    logoutTeacher(req.teacher!.tokenHash);
    res.json({ ok: true });
  }
);

// ============================================================================
// 3. TEACHER MANAGEMENT API (Strictly protected by requireTeacherAuth())
// ============================================================================

app.get('/api/teacher/dashboard', requireTeacherAuth(), (_req, res) => {
  const integrity = buildIntegrityReport();
  const counts = db
    .prepare(
      `SELECT
         COUNT(*) as total_submissions,
         SUM(CASE WHEN status IN ('pending_ocr', 'ocr_processing', 'reconstructing', 'grading', 'generating_feedback') THEN 1 ELSE 0 END) as grading_count,
         SUM(CASE WHEN status IN ('awaiting_confirmation', 'needs_teacher_review', 'confirmed') THEN 1 ELSE 0 END) as ai_graded_count,
         SUM(CASE WHEN status IN ('awaiting_confirmation', 'needs_teacher_review') THEN 1 ELSE 0 END) as awaiting_confirm_count,
         SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) as confirmed_count
       FROM submissions`
    )
    .get() as {
    total_submissions: number;
    grading_count: number | null;
    ai_graded_count: number | null;
    awaiting_confirm_count: number | null;
    confirmed_count: number | null;
  };

  const recentSubmissions = db
    .prepare(
      `SELECT id, student_name, class_name, exam_id, exam_title, status,
              ai_score_total, official_score_total, submitted_at, confirmed_at
       FROM submissions
       ORDER BY submitted_at DESC
       LIMIT 10`
    )
    .all();

  res.json({
    integrity,
    kpis: {
      students7A5: integrity.students7A5,
      students7A6: integrity.students7A6,
      totalStudents: integrity.classes.reduce((acc, c) => acc + c.studentCount, 0),
      totalSubmissions: counts.total_submissions || 0,
      gradingCount: counts.grading_count || 0,
      aiGradedCount: counts.ai_graded_count || 0,
      awaitingConfirmationCount: counts.awaiting_confirm_count || 0,
      confirmedCount: counts.confirmed_count || 0,
    },
    recentSubmissions,
  });
});

app.get('/api/teacher/integrity', requireTeacherAuth(), (_req, res) => {
  res.json({ report: buildIntegrityReport() });
});

app.post('/api/teacher/integrity/confirm', requireTeacherAuth(), (req: AuthenticatedTeacherRequest, res) => {
  const { active } = req.body || {};
  const report = buildIntegrityReport();
  const shouldActivate = active !== false;

  if (shouldActivate && !report.isReadyForActivation) {
    res.status(400).json({
      error: 'Cần có ít nhất 1 đề hợp lệ kèm Hướng dẫn chấm và danh sách học sinh trước khi kích hoạt vận hành chính thức.',
    });
    return;
  }

  const now = new Date().toISOString();
  setConfig('source_data_confirmed', shouldActivate ? 'true' : 'false');
  if (shouldActivate) {
    setConfig('source_data_confirmed_at', now);
    setConfig('source_data_confirmed_by', req.teacher!.username);
  }
  logAudit('teacher', req.teacher!.username, shouldActivate ? 'system_activated' : 'system_paused');
  res.json({ report: buildIntegrityReport() });
});

// ---- Classes & Rosters Management (supports 7A5, 7A6 + adding new classes!) ----

app.get('/api/teacher/classes', requireTeacherAuth(), (_req, res) => {
  res.json({ classes: listClassesWithCounts() });
});

app.post('/api/teacher/classes', requireTeacherAuth(), (req: AuthenticatedTeacherRequest, res) => {
  const rawName = String(req.body?.name || '')
    .normalize('NFC')
    .trim()
    .replace(/^l[ớo]p\s+/i, '');
  if (rawName.includes('/')) {
    res.status(400).json({
      error: 'Tên lớp không dùng dấu "/", vui lòng viết dạng 7A7, 7.1 hoặc 7-1.',
    });
    return;
  }
  const className = normalizeClassName(rawName);
  if (
    !className ||
    className.length < 2 ||
    className.length > 20 ||
    !/^[\p{L}\p{N}._-]+$/u.test(className)
  ) {
    res.status(400).json({
      error: 'Tên lớp không hợp lệ (ví dụ: 7A1, 7A2, 7A7, 7.1, 7B1).',
    });
    return;
  }

  const exists = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
  if (exists) {
    res.status(409).json({ error: `Lớp ${className} đã tồn tại.` });
    return;
  }

  const inferredGrade = inferGradeLevelFromClassName(className, 7);
  const gradeLevel =
    req.body?.gradeLevel !== undefined && req.body?.gradeLevel !== ''
      ? parseGradeLevelInput(req.body.gradeLevel, inferredGrade)
      : inferredGrade;

  const maxOrderRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM classes').get() as {
    m: number;
  };
  db.prepare(
    'INSERT INTO classes (name, grade_level, sort_order, source_filename, created_at) VALUES (?, ?, ?, NULL, ?)'
  ).run(className, gradeLevel, maxOrderRow.m + 1, new Date().toISOString());

  logAudit('teacher', req.teacher!.username, 'class_added', 'class', className, { gradeLevel });
  res.status(201).json({ classes: listClassesWithCounts(), report: buildIntegrityReport() });
});

app.delete(
  '/api/teacher/classes/:className',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const className = normalizeClassName(req.params.className || '');
    const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
    if (!cls) {
      res.status(404).json({ error: 'Không tìm thấy lớp học.' });
      return;
    }

    // Delete any submission image files belonging to this class
    const imgs = db
      .prepare(
        `SELECT i.file_name FROM submission_images i
         JOIN submissions s ON s.id = i.submission_id
         WHERE s.class_name = ?`
      )
      .all(className) as Array<{ file_name: string }>;

    db.prepare('DELETE FROM classes WHERE name = ?').run(className);
    for (const img of imgs) {
      try {
        fs.unlinkSync(resolveSafeUploadPath(img.file_name));
      } catch {
        // ignore missing file
      }
    }

    logAudit('teacher', req.teacher!.username, 'class_deleted', 'class', className);
    res.json({ classes: listClassesWithCounts(), report: buildIntegrityReport() });
  }
);

app.get('/api/teacher/classes/:className/students', requireTeacherAuth(), (req, res) => {
  const className = normalizeClassName(req.params.className || '');
  const students = db
    .prepare(
      'SELECT id, class_name, order_index, full_name FROM students WHERE class_name = ? ORDER BY order_index ASC'
    )
    .all(className) as Array<{
    id: number;
    class_name: string;
    order_index: number;
    full_name: string;
  }>;

  res.json({
    className,
    students: students.map((s) => ({
      id: s.id,
      className: s.class_name,
      orderIndex: s.order_index,
      fullName: s.full_name,
    })),
  });
});

app.post(
  '/api/teacher/classes/:className/import-excel',
  requireTeacherAuth(),
  memoryDocUpload.single('file'),
  (req: AuthenticatedTeacherRequest, res) => {
    const className = normalizeClassName(req.params.className || '');
    const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
    if (!cls) {
      res.status(404).json({ error: `Lớp ${className} chưa được tạo.` });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'Vui lòng chọn tệp Excel (.xls hoặc .xlsx).' });
      return;
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (ext !== '.xls' && ext !== '.xlsx') {
      res.status(400).json({ error: 'Chỉ chấp nhận tệp Excel định dạng .xls hoặc .xlsx.' });
      return;
    }

    try {
      const parsed = parseStudentExcel(req.file.buffer, className);
      if (parsed.students.length === 0) {
        res.status(400).json({
          error:
            parsed.warnings[0] ||
            `Không đọc được danh sách học sinh từ tệp Excel cho lớp ${className}.`,
          warnings: parsed.warnings,
        });
        return;
      }

      const now = new Date().toISOString();

      // Smart sync: preserve existing student IDs (and their submissions!) if fullName matches,
      // while strictly applying exact Excel row order!
      const tx = db.transaction(() => {
        const existingRows = db
          .prepare('SELECT id, full_name FROM students WHERE class_name = ? ORDER BY order_index ASC')
          .all(className) as Array<{ id: number; full_name: string }>;

        // Temporarily shift order_index to avoid UNIQUE collisions while reordering
        db.prepare('UPDATE students SET order_index = order_index + 100000 WHERE class_name = ?').run(
          className
        );

        const existingByName = new Map<string, number[]>();
        for (const r of existingRows) {
          const key = r.full_name.normalize('NFC').trim().toLowerCase();
          const list = existingByName.get(key) || [];
          list.push(r.id);
          existingByName.set(key, list);
        }

        const keptIds = new Set<number>();
        const updateExisting = db.prepare(
          'UPDATE students SET order_index = ?, full_name = ?, source_row = ? WHERE id = ?'
        );
        const insertNew = db.prepare(
          `INSERT INTO students (class_name, order_index, full_name, source_row, created_at)
           VALUES (?, ?, ?, ?, ?)`
        );

        for (const st of parsed.students) {
          const key = st.fullName.normalize('NFC').trim().toLowerCase();
          const matchedQueue = existingByName.get(key);
          const reuseId = matchedQueue && matchedQueue.length > 0 ? matchedQueue.shift() : undefined;
          if (reuseId !== undefined) {
            keptIds.add(reuseId);
            updateExisting.run(st.orderIndex, st.fullName, st.sourceRow, reuseId);
          } else {
            insertNew.run(className, st.orderIndex, st.fullName, st.sourceRow, now);
          }
        }

        // Remove students no longer in the uploaded Excel (only those without submissions, or delete cleanly)
        for (const oldRow of existingRows) {
          if (!keptIds.has(oldRow.id)) {
            const subCnt = (
              db
                .prepare('SELECT COUNT(*) as cnt FROM submissions WHERE student_id = ?')
                .get(oldRow.id) as { cnt: number }
            ).cnt;
            if (subCnt === 0) {
              db.prepare('DELETE FROM students WHERE id = ?').run(oldRow.id);
            } else {
              // Keep historical student at end so past grades are never lost
              const maxOrd = (
                db
                  .prepare('SELECT COALESCE(MAX(order_index), 0) as m FROM students WHERE class_name = ? AND order_index < 100000')
                  .get(className) as { m: number }
              ).m;
              db.prepare('UPDATE students SET order_index = ? WHERE id = ?').run(
                maxOrd + 1,
                oldRow.id
              );
            }
          }
        }

        db.prepare('UPDATE classes SET source_filename = ? WHERE name = ?').run(
          req.file!.originalname,
          className
        );
        if (className === '7A5') setConfig('excel_7a5_filename', req.file!.originalname);
        if (className === '7A6') setConfig('excel_7a6_filename', req.file!.originalname);
      });

      tx();

      logAudit('teacher', req.teacher!.username, 'excel_roster_imported', 'class', className, {
        filename: req.file.originalname,
        sheetName: parsed.sheetName,
        studentCount: parsed.students.length,
      });

      res.json({
        ok: true,
        className,
        sheetName: parsed.sheetName,
        importedCount: parsed.students.length,
        warnings: parsed.warnings,
        report: buildIntegrityReport(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Lỗi đọc tệp Excel danh sách học sinh.',
      });
    }
  }
);

app.post(
  '/api/teacher/classes/:className/students',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const className = normalizeClassName(req.params.className || '');
    const fullName = String(req.body?.fullName || '')
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim();
    if (!fullName || fullName.length < 2) {
      res.status(400).json({ error: 'Vui lòng nhập họ và tên học sinh hợp lệ.' });
      return;
    }
    const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
    if (!cls) {
      res.status(404).json({ error: 'Không tìm thấy lớp học.' });
      return;
    }

    const maxOrd = (
      db
        .prepare('SELECT COALESCE(MAX(order_index), 0) as m FROM students WHERE class_name = ?')
        .get(className) as { m: number }
    ).m;
    const info = db
      .prepare(
        'INSERT INTO students (class_name, order_index, full_name, source_row, created_at) VALUES (?, ?, ?, 0, ?)'
      )
      .run(className, maxOrd + 1, fullName, new Date().toISOString());

    logAudit('teacher', req.teacher!.username, 'student_added', 'student', String(info.lastInsertRowid), {
      className,
      fullName,
    });
    res.status(201).json({
      student: { id: Number(info.lastInsertRowid), className, orderIndex: maxOrd + 1, fullName },
      report: buildIntegrityReport(),
    });
  }
);

app.patch(
  '/api/teacher/students/:studentId',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const studentId = Number(req.params.studentId);
    const fullName = String(req.body?.fullName || '')
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim();
    if (!Number.isInteger(studentId) || !fullName || fullName.length < 2) {
      res.status(400).json({ error: 'Họ và tên học sinh không hợp lệ.' });
      return;
    }
    const existing = db.prepare('SELECT id, class_name FROM students WHERE id = ?').get(studentId);
    if (!existing) {
      res.status(404).json({ error: 'Không tìm thấy học sinh.' });
      return;
    }
    db.prepare('UPDATE students SET full_name = ? WHERE id = ?').run(fullName, studentId);
    db.prepare('UPDATE submissions SET student_name = ? WHERE student_id = ?').run(
      fullName,
      studentId
    );
    logAudit('teacher', req.teacher!.username, 'student_updated', 'student', String(studentId), {
      fullName,
    });
    res.json({ ok: true, report: buildIntegrityReport() });
  }
);

app.delete(
  '/api/teacher/students/:studentId',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const studentId = Number(req.params.studentId);
    const existing = db
      .prepare('SELECT id, class_name, full_name FROM students WHERE id = ?')
      .get(studentId) as { id: number; class_name: string; full_name: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Không tìm thấy học sinh.' });
      return;
    }
    db.prepare('DELETE FROM students WHERE id = ?').run(studentId);
    logAudit('teacher', req.teacher!.username, 'student_deleted', 'student', String(studentId), {
      className: existing.class_name,
      fullName: existing.full_name,
    });
    res.json({ ok: true, report: buildIntegrityReport() });
  }
);

// ---- Exams & Secret Rubrics Management (Word .docx upload + individual add/edit/delete) ----

app.get('/api/teacher/exams', requireTeacherAuth(), (_req, res) => {
  const rows = db
    .prepare(
      `SELECT e.id, e.grade_level, e.exam_number, e.title, e.full_text, e.reading_passage,
              e.questions_json, e.is_valid, e.has_rubric, e.source_filename, e.updated_at,
              COALESCE(r.full_rubric_text, '') AS rubric_text
       FROM exams e
       LEFT JOIN exam_rubrics r ON r.exam_id = e.id
       ORDER BY e.grade_level ASC, e.exam_number ASC`
    )
    .all() as Array<{
    id: string;
    grade_level: number;
    exam_number: number;
    title: string;
    full_text: string;
    reading_passage: string;
    questions_json: string;
    is_valid: number;
    has_rubric: number;
    source_filename: string;
    updated_at: string;
    rubric_text: string;
  }>;

  const exams: TeacherExam[] = rows.map((r) => ({
    ...mapExamRowToPublic(r),
    rubricText: r.rubric_text,
    sourceFilename: r.source_filename,
    updatedAt: r.updated_at,
  }));

  res.json({ exams });
});

app.post(
  '/api/teacher/exams/import-docx',
  requireTeacherAuth(),
  memoryDocUpload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'visualPdf', maxCount: 1 },
  ]),
  async (req: AuthenticatedTeacherRequest, res) => {
    const fileMap = req.files as Record<string, Express.Multer.File[]> | undefined;
    const mainFile = fileMap?.file?.[0];
    const visualPdfFile = fileMap?.visualPdf?.[0];
    if (!mainFile) {
      res.status(400).json({ error: 'Vui lòng chọn tệp Word (.docx) hoặc PDF (.pdf).' });
      return;
    }
    const ext = path.extname(mainFile.originalname || '').toLowerCase();
    if (ext !== '.docx' && ext !== '.pdf') {
      res.status(400).json({ error: 'Chỉ hỗ trợ tệp Word (.docx) hoặc tệp PDF (.pdf).' });
      return;
    }

    const gradeLevel = parseGradeLevelInput(req.body?.gradeLevel, 7);
    const needsDeepPdfRead = String(req.body?.needsDeepPdfRead || '').toLowerCase() === 'true';

    try {
      const parsed = await parseExamsFromDocument(
        mainFile.buffer,
        mainFile.originalname || '',
        {
          visualPdfBuffer: visualPdfFile?.buffer,
          needsDeepPdfRead,
        }
      );
      if (parsed.exams.length === 0) {
        res.status(400).json({
          error: parsed.warnings[0] || 'Không trích xuất được đề nào từ tệp đã tải lên.',
          warnings: parsed.warnings,
        });
        return;
      }

      const now = new Date().toISOString();
      const issues: IntegrityIssue[] = [];

      for (const w of parsed.warnings) {
        issues.push({ severity: 'warning', code: 'DOCX_WARNING', message: w });
      }
      for (const ex of parsed.exams) {
        for (const ew of ex.warnings) {
          issues.push({
            severity: ex.hasRubric ? 'warning' : 'error',
            code: `EXAM_K${gradeLevel}_${ex.examNumber}_WARNING`,
            message: `[Khối ${gradeLevel}] ${ew}`,
          });
        }
      }

      const tx = db.transaction(() => {
        const findExisting = db.prepare(
          'SELECT id FROM exams WHERE grade_level = ? AND exam_number = ?'
        );
        const upsertExam = db.prepare(
          `INSERT INTO exams (
             id, grade_level, exam_number, title, full_text, reading_passage, questions_json,
             is_valid, has_rubric, source_filename, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             grade_level = excluded.grade_level,
             exam_number = excluded.exam_number,
             title = excluded.title,
             full_text = excluded.full_text,
             reading_passage = excluded.reading_passage,
             questions_json = excluded.questions_json,
             is_valid = excluded.is_valid,
             has_rubric = excluded.has_rubric,
             source_filename = excluded.source_filename,
             updated_at = excluded.updated_at`
        );

        const upsertRubric = db.prepare(
          `INSERT INTO exam_rubrics (exam_id, full_rubric_text, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(exam_id) DO UPDATE SET
             full_rubric_text = excluded.full_rubric_text,
             updated_at = excluded.updated_at`
        );

        for (const ex of parsed.exams) {
          const existingRow = findExisting.get(gradeLevel, ex.examNumber) as
            | { id: string }
            | undefined;
          const targetId =
            existingRow?.id ||
            (gradeLevel === 7
              ? `de-${String(ex.examNumber).padStart(2, '0')}`
              : `k${gradeLevel}-de-${String(ex.examNumber).padStart(2, '0')}`);

          upsertExam.run(
            targetId,
            gradeLevel,
            ex.examNumber,
            ex.title,
            ex.fullText,
            ex.readingPassage,
            JSON.stringify(ex.questions),
            ex.isValid ? 1 : 0,
            ex.hasRubric ? 1 : 0,
            mainFile.originalname,
            now,
            now
          );
          if (ex.hasRubric) {
            upsertRubric.run(targetId, ex.rubricText, now);
          } else {
            db.prepare('DELETE FROM exam_rubrics WHERE exam_id = ?').run(targetId);
          }
        }

        setConfig('word_source_filename', mainFile.originalname);
        setConfig(`word_source_filename_k${gradeLevel}`, mainFile.originalname);
        db.prepare("DELETE FROM system_config WHERE key = 'declared_exam_count'").run();
        setImportWarnings(issues);
      });

      tx();

      logAudit('teacher', req.teacher!.username, 'docx_exams_imported', 'exams', mainFile.originalname, {
        gradeLevel,
        extractedCount: parsed.exams.length,
        rubricsCount: parsed.exams.filter((e) => e.hasRubric).length,
        analysisMode: parsed.analysisMode,
        extractionMode: parsed.extractionMode || 'xml',
        declaredExamCountInTitle: parsed.declaredExamCountInTitle,
      });

      res.json({
        ok: true,
        gradeLevel,
        extractedCount: parsed.exams.length,
        rubricsCount: parsed.exams.filter((e) => e.hasRubric).length,
        analysisMode: parsed.analysisMode,
        extractionMode: parsed.extractionMode || 'xml',
        aiSummary: parsed.aiSummary,
        declaredExamCountInTitle: parsed.declaredExamCountInTitle,
        warnings: parsed.warnings,
        report: buildIntegrityReport(),
      });
    } catch (err) {
      if (err instanceof DocSplitterAiError) {
        res.status(err.cooldown.httpStatus).json({
          error: err.cooldown.reason,
          aiStatus: err.cooldown,
        });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Lỗi đọc tệp Word (.docx).',
      });
    }
  }
);

// Create or update an individual exam + rubric directly from teacher portal
app.post('/api/teacher/exams', requireTeacherAuth(), (req: AuthenticatedTeacherRequest, res) => {
  const { examId, gradeLevel: rawGrade, examNumber, title, fullText, readingPassage, questions, rubricText } =
    req.body || {};
  const gradeLevel = parseGradeLevelInput(rawGrade, 7);
  const num = Number(examNumber);
  const cleanTitle = String(title || '').trim();
  const cleanFullText = String(fullText || '').trim();
  const cleanRubric = String(rubricText || '').trim();

  if (!Number.isInteger(num) || num < 1 || num > 30) {
    res.status(400).json({ error: 'Số thứ tự đề phải là số nguyên từ 1 đến 30.' });
    return;
  }
  if (!cleanTitle || cleanFullText.length < 30) {
    res.status(400).json({ error: 'Vui lòng nhập đầy đủ tiêu đề và nguyên văn đề thi.' });
    return;
  }

  const existingBySlot = db
    .prepare('SELECT id FROM exams WHERE grade_level = ? AND exam_number = ?')
    .get(gradeLevel, num) as { id: string } | undefined;

  let id: string;
  if (typeof examId === 'string' && examId.trim()) {
    // Editing an existing exam; prevent colliding with another exam's (grade_level, exam_number)
    if (existingBySlot && existingBySlot.id !== examId.trim()) {
      res.status(409).json({
        error: `Khối ${gradeLevel} đã có Đề ${String(num).padStart(2, '0')}. Hãy chọn số đề khác.`,
      });
      return;
    }
    id = examId.trim();
  } else {
    id =
      existingBySlot?.id ||
      (gradeLevel === 7
        ? `de-${String(num).padStart(2, '0')}`
        : `k${gradeLevel}-de-${String(num).padStart(2, '0')}`);
  }

  const normalizedQuestions: ExamQuestion[] = QUESTION_DEFINITIONS.map((def) => {
    const incoming = Array.isArray(questions)
      ? (questions as ExamQuestion[]).find((q) => q.id === def.id)
      : undefined;
    return {
      id: def.id,
      section: def.section,
      label: def.label,
      promptText: incoming ? String(incoming.promptText || '') : '',
      maxScore:
        def.id === 'writing_paragraph'
          ? 2.0
          : def.id === 'writing_essay'
            ? 4.0
            : incoming && Number.isFinite(Number(incoming.maxScore)) && Number(incoming.maxScore) > 0
              ? Number(incoming.maxScore)
              : def.defaultMaxScore,
    };
  });

  const hasRubric = cleanRubric.length >= 20;
  const isValid = cleanFullText.length >= 30 && hasRubric;
  const now = new Date().toISOString();

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO exams (
         id, grade_level, exam_number, title, full_text, reading_passage, questions_json,
         is_valid, has_rubric, source_filename, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Cập nhật thủ công bởi GV', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         grade_level = excluded.grade_level,
         exam_number = excluded.exam_number,
         title = excluded.title,
         full_text = excluded.full_text,
         reading_passage = excluded.reading_passage,
         questions_json = excluded.questions_json,
         is_valid = excluded.is_valid,
         has_rubric = excluded.has_rubric,
         updated_at = excluded.updated_at`
    ).run(
      id,
      gradeLevel,
      num,
      cleanTitle,
      cleanFullText,
      String(readingPassage || '').trim(),
      JSON.stringify(normalizedQuestions),
      isValid ? 1 : 0,
      hasRubric ? 1 : 0,
      now,
      now
    );

    if (hasRubric) {
      db.prepare(
        `INSERT INTO exam_rubrics (exam_id, full_rubric_text, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(exam_id) DO UPDATE SET full_rubric_text = excluded.full_rubric_text, updated_at = excluded.updated_at`
      ).run(id, cleanRubric, now);
    } else {
      db.prepare('DELETE FROM exam_rubrics WHERE exam_id = ?').run(id);
    }
  });

  tx();
  logAudit('teacher', req.teacher!.username, 'exam_upserted', 'exam', id, {
    gradeLevel,
    title: cleanTitle,
  });
  res.json({ ok: true, id, gradeLevel, report: buildIntegrityReport() });
});

app.delete(
  '/api/teacher/exams/:examId',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const examId = req.params.examId;
    const exists = db.prepare('SELECT id, title FROM exams WHERE id = ?').get(examId) as
      | { id: string; title: string }
      | undefined;
    if (!exists) {
      res.status(404).json({ error: 'Không tìm thấy đề thi.' });
      return;
    }

    const imgs = db
      .prepare(
        `SELECT i.file_name FROM submission_images i
         JOIN submissions s ON s.id = i.submission_id
         WHERE s.exam_id = ?`
      )
      .all(examId) as Array<{ file_name: string }>;

    db.prepare('DELETE FROM exams WHERE id = ?').run(examId);
    for (const img of imgs) {
      try {
        fs.unlinkSync(resolveSafeUploadPath(img.file_name));
      } catch {
        // ignore missing
      }
    }

    logAudit('teacher', req.teacher!.username, 'exam_deleted', 'exam', examId, {
      title: exists.title,
    });
    res.json({ ok: true, report: buildIntegrityReport() });
  }
);

// ---- Submissions Review, Grade Adjustments & Confirmation (Sections L2, L3) ----

app.get('/api/teacher/submissions', requireTeacherAuth(), (req, res) => {
  const className = req.query.className ? normalizeClassName(String(req.query.className)) : '';
  const examId = req.query.examId ? String(req.query.examId).trim() : '';
  const status = req.query.status ? String(req.query.status).trim() : '';
  const search = req.query.search ? String(req.query.search).trim() : '';
  const date = req.query.date ? String(req.query.date).trim() : '';

  const clauses: string[] = [];
  const params: unknown[] = [];

  if (className) {
    clauses.push('class_name = ?');
    params.push(className);
  }
  if (examId) {
    clauses.push('exam_id = ?');
    params.push(examId);
  }
  if (status) {
    if (status === 'grading') {
      clauses.push(
        "status IN ('pending_ocr', 'ocr_processing', 'reconstructing', 'grading', 'generating_feedback')"
      );
    } else if (status === 'awaiting') {
      clauses.push("status IN ('awaiting_confirmation', 'needs_teacher_review')");
    } else {
      clauses.push('status = ?');
      params.push(status);
    }
  }
  if (search) {
    clauses.push('LOWER(student_name) LIKE ?');
    params.push(`%${search.toLowerCase()}%`);
  }
  if (date) {
    clauses.push('submitted_at LIKE ?');
    params.push(`${date}%`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, student_id, student_name, class_name, exam_id, exam_title, status,
              ai_score_reading, ai_score_paragraph, ai_score_essay, ai_score_total,
              official_score_reading, official_score_paragraph, official_score_essay, official_score_total,
              submitted_at, confirmed_at, confirmed_by, error_message
       FROM submissions
       ${whereSql}
       ORDER BY submitted_at DESC`
    )
    .all(...params);

  res.json({ submissions: rows });
});

app.get('/api/teacher/submissions/:id', requireTeacherAuth(), (req, res) => {
  const detail = loadSubmissionDetail(req.params.id, true);
  if (!detail) {
    res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
    return;
  }

  const history = db
    .prepare(
      `SELECT id, submission_id, action, ai_total, previous_official_total,
              new_official_total, actor, reason, created_at
       FROM grade_history
       WHERE submission_id = ?
       ORDER BY id DESC`
    )
    .all(detail.id) as Array<{
    id: number;
    submission_id: string;
    action: string;
    ai_total: number | null;
    previous_official_total: number | null;
    new_official_total: number | null;
    actor: string;
    reason: string | null;
    created_at: string;
  }>;

  res.json({
    submission: detail,
    history: history.map((h) => ({
      id: h.id,
      submissionId: h.submission_id,
      action: h.action,
      aiTotal: h.ai_total,
      previousOfficialTotal: h.previous_official_total,
      newOfficialTotal: h.new_official_total,
      actor: h.actor,
      reason: h.reason,
      createdAt: h.created_at,
    })),
  });
});

app.post(
  '/api/teacher/submissions/:id/regrade',
  requireTeacherAuth(),
  async (req: AuthenticatedTeacherRequest, res) => {
    const sub = db
      .prepare('SELECT id FROM submissions WHERE id = ?')
      .get(req.params.id) as { id: string } | undefined;
    if (!sub) {
      res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
      return;
    }

    db.prepare(
      `UPDATE submissions
       SET status = 'pending_ocr', progress_step = 1,
           progress_message = 'BƯỚC 1: Đang đọc chữ viết tay.', error_message = NULL
       WHERE id = ?`
    ).run(sub.id);

    logAudit('teacher', req.teacher!.username, 'submission_regrade_triggered', 'submission', sub.id);
    if (IS_VERCEL) {
      await processSubmissionPipeline(sub.id).catch(() => {});
    } else {
      void processSubmissionPipeline(sub.id);
    }
    res.json({ ok: true });
  }
);

app.put(
  '/api/teacher/submissions/:id/confirm',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const sub = db
      .prepare(
        `SELECT id, class_name, student_name, exam_id, exam_title, ai_score_total,
                official_score_total, ai_result_json, teacher_adjusted_json
         FROM submissions WHERE id = ?`
      )
      .get(req.params.id) as
      | {
          id: string;
          class_name: string;
          student_name: string;
          exam_id: string;
          exam_title: string;
          ai_score_total: number | null;
          official_score_total: number | null;
          ai_result_json: string | null;
          teacher_adjusted_json: string | null;
        }
      | undefined;

    if (!sub) {
      res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
      return;
    }

    const { questions, summary, teacherPrivateNote, adjustmentReason } = req.body || {};
    if (!Array.isArray(questions) || questions.length !== 6) {
      res.status(400).json({ error: 'Cần cung cấp đầy đủ điểm của cả 6 câu hỏi.' });
      return;
    }

    // Programmatically verify & recalculate scores on server
    const clampVal = (v: number, max: number) =>
      Math.round(Math.min(max, Math.max(0, Number.isFinite(v) ? v : 0)) * 100) / 100;

    const normalizedQuestions = QUESTION_DEFINITIONS.map((def) => {
      const incoming = questions.find((q: { questionId: string }) => q.questionId === def.id);
      const maxScore =
        def.id === 'writing_paragraph'
          ? 2.0
          : def.id === 'writing_essay'
            ? 4.0
            : Number(incoming?.maxScore) || def.defaultMaxScore;
      const score = clampVal(Number(incoming?.score ?? 0), maxScore);
      return {
        questionId: def.id,
        label: def.label,
        maxScore,
        score,
        criteria: Array.isArray(incoming?.criteria) ? incoming.criteria : [],
        strengths: String(incoming?.strengths || '').trim(),
        improvements: String(incoming?.improvements || '').trim(),
        suggestion: String(incoming?.suggestion || '').trim(),
      };
    });

    const reading = clampVal(
      normalizedQuestions
        .filter((q) => q.questionId.startsWith('reading_'))
        .reduce((acc, q) => acc + q.score, 0),
      4.0
    );
    const paragraph = clampVal(
      normalizedQuestions.find((q) => q.questionId === 'writing_paragraph')!.score,
      2.0
    );
    const essay = clampVal(
      normalizedQuestions.find((q) => q.questionId === 'writing_essay')!.score,
      4.0
    );
    const rawTotal = Math.round((reading + paragraph + essay) * 100) / 100;
    const total = Math.min(10, Math.round(rawTotal * 4) / 4);

    const baseAi = sub.ai_result_json ? (JSON.parse(sub.ai_result_json) as GradingResult) : null;
    const adjustedResult: GradingResult = {
      student: { class: sub.class_name, fullName: sub.student_name },
      exam: { examId: sub.exam_id, examTitle: sub.exam_title },
      ocr: baseAi?.ocr || {
        status: 'Giáo viên đã kiểm tra trực tiếp',
        warnings: [],
        needsTeacherImageCheck: false,
      },
      scores: { reading, paragraph, essay, rawTotal, total },
      questions: normalizedQuestions,
      summary: {
        strengths: String(summary?.strengths ?? baseAi?.summary.strengths ?? '').trim(),
        mistakes: String(summary?.mistakes ?? baseAi?.summary.mistakes ?? '').trim(),
        studySuggestions: String(
          summary?.studySuggestions ?? baseAi?.summary.studySuggestions ?? ''
        ).trim(),
        encouragement: String(
          summary?.encouragement ?? baseAi?.summary.encouragement ?? ''
        ).trim(),
      },
      reviewStatus: 'Giáo viên đã xác nhận',
    };

    const now = new Date().toISOString();
    const cleanReason = String(adjustmentReason || '').trim();
    const cleanPrivateNote = String(teacherPrivateNote || '').trim();

    db.transaction(() => {
      db.prepare(
        `UPDATE submissions
         SET status = 'confirmed',
             teacher_adjusted_json = ?,
             official_score_reading = ?,
             official_score_paragraph = ?,
             official_score_essay = ?,
             official_score_total = ?,
             teacher_private_note = ?,
             confirmed_by = ?,
             confirmed_at = ?,
             adjustment_reason = ?
         WHERE id = ?`
      ).run(
        JSON.stringify(adjustedResult),
        reading,
        paragraph,
        essay,
        total,
        cleanPrivateNote,
        req.teacher!.username,
        now,
        cleanReason || null,
        sub.id
      );

      db.prepare(
        `INSERT INTO grade_history (
           submission_id, action, ai_total, previous_official_total, new_official_total,
           actor, reason, snapshot_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        sub.id,
        sub.official_score_total === null ? 'teacher_confirmed' : 'teacher_adjusted',
        sub.ai_score_total,
        sub.official_score_total,
        total,
        req.teacher!.username,
        cleanReason ||
          (sub.ai_score_total !== null && sub.ai_score_total !== total
            ? `Điều chỉnh từ ${sub.ai_score_total} sang ${total}`
            : 'Xác nhận điểm chính thức'),
        JSON.stringify(adjustedResult.scores),
        now
      );
    })();

    logAudit('teacher', req.teacher!.username, 'submission_confirmed', 'submission', sub.id, {
      aiTotal: sub.ai_score_total,
      officialTotal: total,
      reason: cleanReason || undefined,
    });

    res.json({ ok: true, submission: loadSubmissionDetail(sub.id, true) });
  }
);

app.delete(
  '/api/teacher/submissions/:id',
  requireTeacherAuth(),
  (req: AuthenticatedTeacherRequest, res) => {
    const sub = db
      .prepare('SELECT id, student_name, class_name, exam_id FROM submissions WHERE id = ?')
      .get(req.params.id) as
      | { id: string; student_name: string; class_name: string; exam_id: string }
      | undefined;
    if (!sub) {
      res.status(404).json({ error: 'Không tìm thấy bài nộp.' });
      return;
    }

    const imgs = db
      .prepare('SELECT file_name FROM submission_images WHERE submission_id = ?')
      .all(sub.id) as Array<{ file_name: string }>;

    db.prepare('DELETE FROM submissions WHERE id = ?').run(sub.id);
    for (const img of imgs) {
      try {
        fs.unlinkSync(resolveSafeUploadPath(img.file_name));
      } catch {
        // ignore missing file
      }
    }

    logAudit('teacher', req.teacher!.username, 'submission_deleted', 'submission', sub.id, {
      studentName: sub.student_name,
      className: sub.class_name,
      examId: sub.exam_id,
    });
    res.json({ ok: true });
  }
);

// ---- Official Gradebooks & Excel Export (Sections P2–P7) ----

app.get('/api/teacher/gradebook/:className/exam/:examId', requireTeacherAuth(), (req, res) => {
  const className = normalizeClassName(req.params.className || '');
  const examId = String(req.params.examId || '');
  const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
  if (!cls) {
    res.status(404).json({ error: 'Không tìm thấy lớp học.' });
    return;
  }
  const data = getClassExamGradebook(className, examId);
  res.json(data);
});

app.get('/api/teacher/gradebook/:className/summary', requireTeacherAuth(), (req, res) => {
  const className = normalizeClassName(req.params.className || '');
  const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
  if (!cls) {
    res.status(404).json({ error: 'Không tìm thấy lớp học.' });
    return;
  }
  const data = getClassSummaryGradebook(className);
  res.json(data);
});

app.get('/api/teacher/export/excel', requireTeacherAuth(), (req: AuthenticatedTeacherRequest, res) => {
  const mode = String(req.query.mode || 'summary');
  const className = normalizeClassName(String(req.query.className || ''));
  const examId = String(req.query.examId || '');

  const cls = db.prepare('SELECT name FROM classes WHERE name = ?').get(className);
  if (!cls) {
    res.status(404).json({ error: 'Không tìm thấy lớp học.' });
    return;
  }

  let buffer: Buffer;
  let downloadName: string;

  if (mode === 'exam' && examId) {
    const exam = db
      .prepare('SELECT id, exam_number, title FROM exams WHERE id = ?')
      .get(examId) as { id: string; exam_number: number; title: string } | undefined;
    if (!exam) {
      res.status(404).json({ error: 'Không tìm thấy đề thi để xuất Excel.' });
      return;
    }
    const { rows } = getClassExamGradebook(className, examId);
    buffer = buildSingleExamGradebookExcel({
      className,
      examTitle: exam.title,
      examNumber: exam.exam_number,
      rows,
    });
    downloadName = `SoDiem_${className}_De${String(exam.exam_number).padStart(2, '0')}.xlsx`;
  } else {
    const { exams, rows } = getClassSummaryGradebook(className);
    if (exams.length === 0) {
      res.status(400).json({ error: 'Chưa có đề ôn luyện nào để xuất bảng tổng hợp.' });
      return;
    }
    buffer = buildSummaryGradebookExcel({
      className,
      examIds: exams.map((e) => ({ id: e.id, examNumber: e.examNumber })),
      rows,
    });
    downloadName = `BangTongHop_${exams.length}De_${className}.xlsx`;
  }

  logAudit('teacher', req.teacher!.username, 'excel_gradebook_exported', 'class', className, {
    mode,
    examId: examId || undefined,
  });

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
  res.send(buffer);
});

// ---- Analytics, Audit Logs & Full JSON Backup (Sections L4, M.10–M.12) ----

app.get('/api/teacher/analytics', requireTeacherAuth(), (_req, res) => {
  res.json({ analytics: buildTeacherAnalytics() });
});

app.get('/api/teacher/audit-logs', requireTeacherAuth(), (_req, res) => {
  const rows = db
    .prepare(
      `SELECT id, actor_type, actor_name, action, target_type, target_id, details_json, created_at
       FROM audit_logs
       ORDER BY id DESC
       LIMIT 100`
    )
    .all() as Array<{
    id: number;
    actor_type: 'teacher' | 'student' | 'system';
    actor_name: string;
    action: string;
    target_type: string | null;
    target_id: string | null;
    details_json: string | null;
    created_at: string;
  }>;

  res.json({
    logs: rows.map((r) => ({
      id: r.id,
      actorType: r.actor_type,
      actorName: r.actor_name,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details_json,
      createdAt: r.created_at,
    })),
  });
});

app.get('/api/teacher/backup', requireTeacherAuth(), (req: AuthenticatedTeacherRequest, res) => {
  const backup = {
    exportedAt: new Date().toISOString(),
    school: 'Trường THCS Nam Cửa Việt',
    schoolYear: '2026–2027',
    classes: db.prepare('SELECT * FROM classes ORDER BY sort_order ASC').all(),
    students: db.prepare('SELECT * FROM students ORDER BY class_name ASC, order_index ASC').all(),
    exams: db.prepare('SELECT * FROM exams ORDER BY exam_number ASC').all(),
    examRubrics: db.prepare('SELECT * FROM exam_rubrics').all(),
    submissions: db
      .prepare(
        `SELECT id, student_id, class_name, student_name, exam_id, exam_title, status,
                submitted_at, duration_used_sec, typed_answers_json, ocr_result_json,
                ai_result_json, teacher_adjusted_json, ai_score_reading, ai_score_paragraph,
                ai_score_essay, ai_score_total, official_score_reading, official_score_paragraph,
                official_score_essay, official_score_total, teacher_private_note,
                confirmed_by, confirmed_at, adjustment_reason
         FROM submissions ORDER BY submitted_at DESC`
      )
      .all(),
    gradeHistory: db.prepare('SELECT * FROM grade_history ORDER BY id DESC').all(),
  };

  logAudit('teacher', req.teacher!.username, 'system_backup_downloaded');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="SaoLuu_LuyenThiToan_${new Date().toISOString().slice(0, 10)}.json"`
  );
  res.send(JSON.stringify(backup, null, 2));
});

// ============================================================================
// 3B. STATELESS AI & DOCUMENT PROCESSING ENDPOINTS (For Firebase Firestore + Vercel)
// ============================================================================

const statelessSubmissionUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024,
    files: 20,
  },
});

app.get('/api/ai/parse-exams/status', (_req, res) => {
  res.json({ cooldown: getDocSplitterAiCooldown() });
});

app.post(
  '/api/ai/parse-exams',
  memoryDocUpload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'visualPdf', maxCount: 1 },
  ]),
  async (req, res) => {
    const fileMap = req.files as Record<string, Express.Multer.File[]> | undefined;
    const mainFile = fileMap?.file?.[0];
    const visualPdfFile = fileMap?.visualPdf?.[0];
    if (!mainFile) {
      res.status(400).json({ error: 'Vui lòng chọn tệp Word (.docx) hoặc PDF (.pdf).' });
      return;
    }
    const ext = path.extname(mainFile.originalname || '').toLowerCase();
    if (ext !== '.docx' && ext !== '.pdf') {
      res.status(400).json({ error: 'Chỉ hỗ trợ tệp Word (.docx) hoặc tệp PDF (.pdf).' });
      return;
    }
    const rawGrade = Number(req.body?.gradeLevel);
    const gradeLevel = [6, 7, 8, 9].includes(rawGrade) ? rawGrade : 7;
    const needsDeepPdfRead = String(req.body?.needsDeepPdfRead || '').toLowerCase() === 'true';

    try {
      const parsed = await parseExamsFromDocument(mainFile.buffer, mainFile.originalname || '', {
        visualPdfBuffer: visualPdfFile?.buffer,
        needsDeepPdfRead,
      });
      if (parsed.exams.length === 0) {
        res.status(400).json({
          error: parsed.warnings[0] || 'Không trích xuất được đề nào từ tệp đã tải lên.',
          warnings: parsed.warnings,
        });
        return;
      }

      const sourceFilename = mainFile.originalname || `de-toan${ext}`;
      const exams = parsed.exams.map((entry) => {
        const numStr = String(entry.examNumber).padStart(2, '0');
        const examId = gradeLevel === 7 ? `de-${numStr}` : `k${gradeLevel}-de-${numStr}`;
        const rubricText = (entry.rubricText || '').trim();
        return {
          id: examId,
          gradeLevel,
          examNumber: entry.examNumber,
          title: entry.title,
          fullText: entry.fullText,
          readingPassage: entry.readingPassage,
          questions: entry.questions,
          isValid: entry.isValid,
          hasRubric: rubricText.length > 0,
          rubricText,
          encryptedRubric: encryptRubric(rubricText),
          sourceFilename,
        };
      });

      res.json({
        exams,
        declaredExamCountInTitle: parsed.declaredExamCountInTitle,
        warnings: parsed.warnings,
        wordFilename: sourceFilename,
        analysisMode: parsed.analysisMode,
        extractionMode: parsed.extractionMode || (ext === '.pdf' ? 'visual_pdf' : 'xml'),
        aiSummary: parsed.aiSummary,
      });
    } catch (err) {
      if (err instanceof DocSplitterAiError) {
        res.status(err.cooldown.httpStatus).json({
          error: err.cooldown.reason,
          aiStatus: err.cooldown,
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Lỗi đọc tệp Word.';
      res.status(500).json({ error: msg });
    }
  }
);

app.post('/api/ai/encrypt-rubric', (req, res) => {
  const rubricText = typeof req.body?.rubricText === 'string' ? req.body.rubricText : '';
  res.json({ encryptedRubric: encryptRubric(rubricText) });
});

app.post('/api/ai/parse-students', memoryDocUpload.single('file'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'Vui lòng chọn tệp Excel (.xls hoặc .xlsx).' });
    return;
  }
  const ext = path.extname(req.file.originalname || '').toLowerCase();
  if (ext !== '.xls' && ext !== '.xlsx') {
    res.status(400).json({ error: 'Chỉ chấp nhận tệp Excel định dạng .xls hoặc .xlsx.' });
    return;
  }
  const className = String(req.body?.className || '7A5').trim().toUpperCase();
  try {
    const parsed = parseStudentExcel(req.file.buffer, className);
    if (parsed.students.length === 0) {
      res.status(400).json({
        error: parsed.warnings[0] || `Không đọc được danh sách học sinh từ tệp Excel cho lớp ${className}.`,
        warnings: parsed.warnings,
      });
      return;
    }
    res.json({
      students: parsed.students.map((s) => ({
        orderIndex: s.orderIndex,
        fullName: s.fullName,
      })),
      warnings: parsed.warnings,
      sourceFilename: req.file.originalname || `${className}.xlsx`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Không thể đọc tệp Excel.';
    res.status(500).json({ error: msg });
  }
});

app.post(
  '/api/ai/grade-submission',
  statelessSubmissionUpload.array('images', 20),
  async (req, res) => {
    try {
      const payloadRaw = typeof req.body?.payload === 'string' ? req.body.payload : '';
      if (!payloadRaw) {
        res.status(400).json({ error: 'Thiếu dữ liệu đề thi và bài làm.' });
        return;
      }
      const payload = JSON.parse(payloadRaw) as {
        className: string;
        studentName: string;
        exam: {
          id: string;
          title: string;
          fullText: string;
          questions: ExamQuestion[];
        };
        encryptedRubric?: string;
        typedAnswers: Partial<Record<QuestionId, string>>;
        manifest: Array<{ questionId: SubmissionAttachmentScope; pageOrder: number }>;
      };

      const files = (req.files as Express.Multer.File[]) || [];
      const manifest = Array.isArray(payload.manifest) ? payload.manifest : [];
      const attachments = files.map((file, idx) => {
        const meta = manifest[idx] || { questionId: 'full_submission' as SubmissionAttachmentScope, pageOrder: idx + 1 };
        return {
          id: `att_${crypto.randomBytes(6).toString('hex')}`,
          questionId: meta.questionId,
          originalName: file.originalname || `trang_${idx + 1}.jpg`,
          mimeType: file.mimetype || 'image/jpeg',
          pageOrder: Number(meta.pageOrder) || idx + 1,
          buffer: file.buffer,
        };
      });

      const rubricText = decryptRubric(payload.encryptedRubric || '');
      const result = await gradeSubmissionStateless({
        className: payload.className,
        studentName: payload.studentName,
        examId: payload.exam.id,
        examTitle: payload.exam.title,
        examFullText: payload.exam.fullText,
        examQuestions: payload.exam.questions,
        rubricText,
        typedAnswers: payload.typedAnswers || {},
        attachments,
      });

      const imagesMeta: SubmissionImageMeta[] = attachments.map((a) => ({
        id: a.id,
        questionId: a.questionId,
        pageOrder: a.pageOrder,
        mimeType: a.mimeType,
        sizeBytes: a.buffer.length,
        originalName: a.originalName,
        url: '',
      }));

      res.json({
        ...result,
        images: imagesMeta,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi trong quá trình AI chấm bài.';
      res.status(500).json({ error: msg });
    }
  }
);

app.post('/api/ai/regrade-submission', async (req, res) => {
  try {
    const body = req.body as {
      className: string;
      studentName: string;
      exam: {
        id: string;
        title: string;
        fullText: string;
        questions: ExamQuestion[];
      };
      rubricText?: string;
      encryptedRubric?: string;
      typedAnswers: Partial<Record<QuestionId, string>>;
      ocrResult?: OcrResult | null;
      pendingImages?: Array<{
        id: string;
        questionId: SubmissionAttachmentScope;
        pageOrder: number;
        mimeType: string;
        originalName: string;
        base64Data: string;
      }>;
    };

    const pendingAttachments = Array.isArray(body.pendingImages)
      ? body.pendingImages
          .filter((img) => img && typeof img.base64Data === 'string' && img.base64Data.length > 0)
          .slice(0, 20)
          .map((img, idx) => ({
            id: img.id || `pending_${idx + 1}`,
            questionId: img.questionId || ('full_submission' as SubmissionAttachmentScope),
            originalName: img.originalName || `trang_${idx + 1}.jpg`,
            mimeType: img.mimeType || 'image/jpeg',
            pageOrder: Number(img.pageOrder) || idx + 1,
            buffer: Buffer.from(img.base64Data, 'base64'),
          }))
      : [];

    const rubricText = (body.rubricText || '').trim() || decryptRubric(body.encryptedRubric || '');
    const result = await gradeSubmissionStateless({
      className: body.className,
      studentName: body.studentName,
      examId: body.exam.id,
      examTitle: body.exam.title,
      examFullText: body.exam.fullText,
      examQuestions: body.exam.questions,
      rubricText,
      typedAnswers: body.typedAnswers || {},
      attachments: pendingAttachments,
      existingOcrResult: pendingAttachments.length > 0 ? null : body.ocrResult || null,
    });

    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Lỗi chấm lại bài làm.';
    res.status(500).json({ error: msg });
  }
});

app.post('/api/ai/export-excel', (req, res) => {
  try {
    const body = req.body as {
      mode: 'exam' | 'summary';
      className: string;
      examTitle?: string;
      examNumber?: number;
      rows: unknown[];
      examIds?: Array<{ id: string; examNumber: number }>;
    };

    let buffer: Buffer;
    let downloadName: string;

    if (body.mode === 'exam') {
      const examNum = Number(body.examNumber) || 1;
      buffer = buildSingleExamGradebookExcel({
        className: body.className,
        examTitle: body.examTitle || `Đề ${examNum}`,
        examNumber: examNum,
        rows: body.rows as Parameters<typeof buildSingleExamGradebookExcel>[0]['rows'],
      });
      downloadName = `SoDiem_${body.className}_De${String(examNum).padStart(2, '0')}.xlsx`;
    } else {
      const examIds = body.examIds || [];
      if (examIds.length === 0) {
        res.status(400).json({ error: 'Chưa có đề ôn luyện nào để xuất bảng tổng hợp.' });
        return;
      }
      buffer = buildSummaryGradebookExcel({
        className: body.className,
        examIds,
        rows: body.rows as Parameters<typeof buildSummaryGradebookExcel>[0]['rows'],
      });
      downloadName = `BangTongHop_${examIds.length}De_${body.className}.xlsx`;
    }

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.send(buffer);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Không thể tạo tệp Excel.';
    res.status(500).json({ error: msg });
  }
});

// One-click local SQLite -> Firestore migration helper (only exposes data when local DB has imported exams/students)
app.get('/api/local-seed-export', (_req, res) => {
  try {
    const classes = db
      .prepare('SELECT name, grade_level, sort_order, source_filename FROM classes ORDER BY grade_level ASC, sort_order ASC')
      .all() as Array<{ name: string; grade_level: number; sort_order: number; source_filename: string | null }>;
    const students = db
      .prepare('SELECT id, class_name, order_index, full_name FROM students ORDER BY class_name ASC, order_index ASC')
      .all() as Array<{ id: number; class_name: string; order_index: number; full_name: string }>;
    const exams = db
      .prepare(
        `SELECT e.id, e.grade_level, e.exam_number, e.title, e.full_text, e.reading_passage,
                e.questions_json, e.is_valid, e.source_filename, r.full_rubric_text
         FROM exams e
         LEFT JOIN exam_rubrics r ON r.exam_id = e.id
         ORDER BY e.grade_level ASC, e.exam_number ASC`
      )
      .all() as Array<{
      id: string;
      grade_level: number;
      exam_number: number;
      title: string;
      full_text: string;
      reading_passage: string;
      questions_json: string;
      is_valid: number;
      source_filename: string;
      full_rubric_text: string | null;
    }>;

    if (exams.length === 0 && students.length === 0) {
      res.json({ available: false });
      return;
    }

    res.json({
      available: true,
      wordFilename: getConfig('word_filename'),
      declaredExamCountInTitle: getConfig('declared_exam_count')
        ? Number(getConfig('declared_exam_count'))
        : null,
      isActive: getConfig('is_confirmed_active') === '1',
      classes: classes.map((c) => ({
        name: c.name,
        gradeLevel: Number(c.grade_level) || inferGradeLevelFromClassName(c.name),
        sortOrder: Number(c.sort_order) || 1,
        sourceFilename: c.source_filename || null,
      })),
      students: students.map((s) => ({
        id: s.id,
        className: s.class_name,
        orderIndex: s.order_index,
        fullName: s.full_name,
      })),
      exams: exams.map((e) => {
        const rubricText = (e.full_rubric_text || '').trim();
        let questions: ExamQuestion[] = [];
        try {
          questions = JSON.parse(e.questions_json) as ExamQuestion[];
        } catch {
          questions = [];
        }
        return {
          id: e.id,
          gradeLevel: Number(e.grade_level) || 7,
          examNumber: Number(e.exam_number) || 1,
          title: e.title,
          fullText: e.full_text,
          readingPassage: e.reading_passage,
          questions,
          isValid: e.is_valid === 1,
          hasRubric: rubricText.length > 0,
          rubricText,
          encryptedRubric: encryptRubric(rubricText),
          sourceFilename: e.source_filename || 'de-ngu-van.docx',
        };
      }),
    });
  } catch {
    res.json({ available: false });
  }
});

// ============================================================================
// 3b. GOOGLE DRIVE APPS SCRIPT STORAGE PROXY (AI Studio + Vercel)
// ============================================================================

const GDRIVE_WEBHOOK_RE = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{10,200}\/exec$/;
const GDRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{10,120}$/;
const DEFAULT_GDRIVE_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycbx1WqwU6yAR75qS0Eiu1I8vpFjLz92pTFBcabzpBwnr3YxvyTqckDEVTVoVofBdh6_i/exec';
const LEGACY_GDRIVE_WEBHOOK_URLS = new Set([
  'https://script.google.com/macros/s/AKfycbzci82ozrdh2YOL1xFzwQVo-RD6kPWXDcS0oGDbyUNwMr6TWqF0_4_XVJqP9z75q0mxjw/exec',
  'https://script.google.com/macros/s/AKfycbzonVbzrFztpMYPwsRGA8WGFHdEGi1zyUfoDb_l4fua4-obu1emQEObg7xcyTO5CqOa/exec',
]);

function parseValidDriveWebhook(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || LEGACY_GDRIVE_WEBHOOK_URLS.has(s)) return DEFAULT_GDRIVE_WEBHOOK_URL;
  return GDRIVE_WEBHOOK_RE.test(s) ? s : null;
}

function parseValidDriveFileId(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return GDRIVE_FILE_ID_RE.test(s) ? s : null;
}

app.post('/api/storage/gdrive-ping', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  if (!webhookUrl) {
    res.status(400).json({ ok: false, error: 'Đường dẫn Apps Script không hợp lệ.' });
    return;
  }
  try {
    const resp = await fetch(`${webhookUrl}?action=ping`, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    const text = await resp.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      res.status(502).json({
        ok: false,
        error: 'Apps Script chưa bật quyền "Ai có quyền truy cập: Bất kỳ ai" hoặc chưa triển khai Web App.',
      });
      return;
    }
    if (!resp.ok || !data.ok) {
      res.status(502).json({
        ok: false,
        error: String(data.error || 'Apps Script trả về lỗi khi kiểm tra thư mục Drive.'),
      });
      return;
    }
    res.json({
      ok: true,
      version: typeof data.version === 'number' ? data.version : 1,
      folderName: String(data.folderName || 'LuyenThiToan_BaiLam'),
      folderId: data.folderId ? String(data.folderId) : undefined,
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Không thể kết nối tới Google Apps Script.',
    });
  }
});

app.post('/api/storage/gdrive-upload', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const base64Data = typeof req.body?.base64Data === 'string' ? req.body.base64Data.trim() : '';
  const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'image/jpeg';
  const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : 'bai_lam.jpg';
  const className = typeof req.body?.className === 'string' ? req.body.className.trim() : '';
  const folder = typeof req.body?.folder === 'string' ? req.body.folder.trim() : '';

  if (!webhookUrl) {
    res.status(400).json({ ok: false, error: 'Đường dẫn Google Drive Apps Script không hợp lệ.' });
    return;
  }
  if (!base64Data || base64Data.length > 3_500_000) {
    res.status(400).json({ ok: false, error: 'Dữ liệu tệp tải lên không hợp lệ hoặc quá lớn.' });
    return;
  }

  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        base64Data,
        mimeType,
        fileName: fileName.slice(0, 120),
        className: className.slice(0, 40),
        ...(folder ? { folder: folder.slice(0, 60) } : {}),
      }),
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
    const text = await resp.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      res.status(502).json({
        ok: false,
        error: 'Apps Script không trả về JSON hợp lệ. Hãy kiểm tra lại quyền truy cập Web App ("Bất kỳ ai").',
      });
      return;
    }
    if (!resp.ok || !data.ok || !data.fileId) {
      res.status(502).json({
        ok: false,
        error: String(data.error || 'Google Drive từ chối lưu tệp.'),
      });
      return;
    }
    const fileId = String(data.fileId);
    const isPdf = mimeType.toLowerCase() === 'application/pdf';
    res.json({
      ok: true,
      fileId,
      url: String(
        data.url ||
          (isPdf
            ? `https://drive.google.com/uc?export=download&id=${fileId}`
            : `https://lh3.googleusercontent.com/d/${fileId}`)
      ),
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Lỗi kết nối khi gửi tệp sang Google Drive.',
    });
  }
});

app.post('/api/storage/gdrive-delete', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const rawIds: unknown[] = Array.isArray(req.body?.fileIds) ? req.body.fileIds : [];
  const fileIds = rawIds
    .map((id) => parseValidDriveFileId(id))
    .filter((id): id is string => Boolean(id))
    .slice(0, 100);

  if (!webhookUrl || fileIds.length === 0) {
    res.json({ ok: true, deleted: 0 });
    return;
  }

  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'delete', fileIds }),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const data = (await resp.json().catch(() => ({}))) as { deleted?: number };
    res.json({ ok: true, deleted: Number(data.deleted) || 0 });
  } catch {
    res.json({ ok: false, deleted: 0 });
  }
});

app.get('/api/storage/gdrive-image', async (req, res) => {
  const fileId = parseValidDriveFileId(req.query.fileId);
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (!fileId) {
    res.status(400).json({ error: 'Mã tệp Google Drive không hợp lệ.' });
    return;
  }

  // 1. Try direct Google CDN first (fast, supports high-res full image without Apps Script execution limits)
  const candidateUrls = [
    `https://lh3.googleusercontent.com/d/${fileId}=w3000`,
    `https://drive.google.com/uc?export=download&id=${fileId}`,
  ];
  for (const targetUrl of candidateUrls) {
    try {
      const imgResp = await fetch(targetUrl, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
      });
      const ct = (imgResp.headers.get('content-type') || '').toLowerCase();
      if (imgResp.ok && ct.startsWith('image/')) {
        const buf = Buffer.from(await imgResp.arrayBuffer());
        if (buf.length > 0) {
          res.setHeader('Content-Type', ct);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.send(buf);
          return;
        }
      }
    } catch {
      // try next source
    }
  }

  // 2. Fallback to Apps Script doGet?action=get&id=... if webhook provided
  if (webhookUrl) {
    try {
      const scriptResp = await fetch(
        `${webhookUrl}?action=get&id=${encodeURIComponent(fileId)}`,
        {
          redirect: 'follow',
          signal: AbortSignal.timeout(20000),
        }
      );
      const data = (await scriptResp.json().catch(() => null)) as {
        ok?: boolean;
        mimeType?: string;
        base64Data?: string;
      } | null;
      if (data?.ok && data.base64Data) {
        const ct =
          typeof data.mimeType === 'string' && data.mimeType.startsWith('image/')
            ? data.mimeType
            : 'image/jpeg';
        const buf = Buffer.from(data.base64Data, 'base64');
        res.setHeader('Content-Type', ct);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      }
    } catch {
      // fall through to 404
    }
  }

  res.status(404).json({ error: 'Không thể tải ảnh từ Google Drive.' });
});

app.get('/api/storage/gdrive-file', async (req, res) => {
  const fileId = parseValidDriveFileId(req.query.fileId);
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (!fileId) {
    res.status(400).json({ error: 'Mã tệp Google Drive không hợp lệ.' });
    return;
  }

  try {
    const directResp = await fetch(`https://drive.google.com/uc?export=download&id=${fileId}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const ct = (directResp.headers.get('content-type') || '').toLowerCase();
    if (
      directResp.ok &&
      (ct.includes('application/pdf') || ct.startsWith('image/') || ct.includes('octet-stream'))
    ) {
      const buf = Buffer.from(await directResp.arrayBuffer());
      if (buf.length > 0) {
        res.setHeader('Content-Type', ct.includes('octet-stream') ? 'application/pdf' : ct);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      }
    }
  } catch {
    // fallback to Apps Script
  }

  if (webhookUrl) {
    try {
      const scriptResp = await fetch(
        `${webhookUrl}?action=get&id=${encodeURIComponent(fileId)}`,
        {
          redirect: 'follow',
          signal: AbortSignal.timeout(25000),
        }
      );
      const data = (await scriptResp.json().catch(() => null)) as {
        ok?: boolean;
        name?: string;
        mimeType?: string;
        base64Data?: string;
      } | null;
      if (data?.ok && data.base64Data) {
        const rawCt = typeof data.mimeType === 'string' ? data.mimeType.toLowerCase() : '';
        const ct =
          rawCt.includes('application/pdf') || rawCt.startsWith('image/')
            ? rawCt
            : 'application/pdf';
        const buf = Buffer.from(data.base64Data, 'base64');
        res.setHeader('Content-Type', ct);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      }
    } catch {
      // fall through
    }
  }

  res.status(404).json({ error: 'Không thể tải tệp từ Google Drive.' });
});

// ============================================================================
// 3c. DUAL-STORAGE FAST CACHE & GOOGLE DRIVE JSON SNAPSHOT BRIDGE
// ============================================================================

interface CachedPublicCatalogEntry {
  updatedMs: number;
  catalog: Record<string, unknown>;
}

const PUBLIC_CATALOG_TTL_MS = 60_000;
let memPublicCatalog: CachedPublicCatalogEntry | null = null;
let memTeacherMirror: { updatedMs: number; mirror: Record<string, unknown> } | null = null;
const memDriveSubmissions = new Map<string, { updatedMs: number; data: Record<string, unknown> }>();
const DRIVE_LIST_CACHE_TTL_MS = 120_000;
let lastDriveListFetchMs = 0;
let lastDriveListCount = 0;
let driveListInFlight: Promise<{
  ok: boolean;
  driveCount: number;
  timedOutOrFailed: boolean;
}> | null = null;

function getServerSubmissionRank(status: unknown): number {
  const s = String(status || '');
  if (s === 'confirmed_published' || s === 'confirmed') return 3;
  if (s === 'ai_graded_pending_review' || s === 'awaiting_confirmation' || s === 'needs_teacher_review') return 2;
  return 1;
}

function pickBetterSubmissionRecord(
  existing: Record<string, unknown> | undefined,
  candidate: Record<string, unknown>
): Record<string, unknown> {
  if (!existing) return candidate;
  const existingRank = getServerSubmissionRank(existing.status);
  const candRank = getServerSubmissionRank(candidate.status);
  if (candRank > existingRank) return candidate;
  if (candRank < existingRank) return existing;
  const existingTs = String(existing.updatedAt || existing.confirmedAt || existing.submittedAt || '');
  const candTs = String(candidate.updatedAt || candidate.confirmedAt || candidate.submittedAt || '');
  if (Boolean(candidate.pendingFirestoreSync) && !Boolean(existing.pendingFirestoreSync)) {
    return candidate;
  }
  return candTs >= existingTs ? candidate : existing;
}

const BOOTSTRAPPED_ADMIN_EMAILS = new Set(['legialoi@gmail.com', 'thuyloi1979@gmail.com']);
const verifiedFirebaseTokenCache = new Map<string, { expMs: number; email: string; uid: string }>();

let cachedFirebaseClientCfg: {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
} | null = null;

function getFirebaseClientCfg() {
  if (cachedFirebaseClientCfg) return cachedFirebaseClientCfg;
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      projectId?: string;
      apiKey?: string;
      firestoreDatabaseId?: string;
    };
    cachedFirebaseClientCfg = {
      projectId: String(parsed.projectId || ''),
      apiKey: String(parsed.apiKey || ''),
      firestoreDatabaseId: String(parsed.firestoreDatabaseId || '(default)'),
    };
  } catch {
    cachedFirebaseClientCfg = { projectId: '', apiKey: '', firestoreDatabaseId: '(default)' };
  }
  return cachedFirebaseClientCfg;
}

async function verifyFirebaseTeacherRequest(req: express.Request): Promise<{ uid: string; email: string } | null> {
  const token = extractBearerToken(req);
  if (!token) return null;

  const now = Date.now();
  const cached = verifiedFirebaseTokenCache.get(token);
  if (cached && cached.expMs > now) {
    return { uid: cached.uid, email: cached.email };
  }

  const fbCfg = getFirebaseClientCfg();
  if (!fbCfg.apiKey) return null;

  try {
    const lookupResp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbCfg.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!lookupResp.ok) return null;
    const lookupData = (await lookupResp.json().catch(() => null)) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    } | null;
    const user = lookupData?.users?.[0];
    const uid = String(user?.localId || '');
    const email = String(user?.email || '').toLowerCase();
    if (!uid || !email || !user?.emailVerified) return null;

    let isAdmin = BOOTSTRAPPED_ADMIN_EMAILS.has(email);
    if (!isAdmin && fbCfg.projectId) {
      const adminDocResp = await fetch(
        `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fbCfg.projectId)}/databases/${encodeURIComponent(fbCfg.firestoreDatabaseId)}/documents/admins/${encodeURIComponent(uid)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        }
      );
      isAdmin = adminDocResp.ok;
    }

    if (!isAdmin) return null;
    verifiedFirebaseTokenCache.set(token, { expMs: now + 60_000, uid, email });
    return { uid, email };
  } catch {
    return null;
  }
}

function sanitizePublicCatalogPayload(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawExams = Array.isArray(obj.exams) ? obj.exams : [];
  const cleanExams = rawExams.map((item) => {
    const e = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    return {
      id: String(e.id || ''),
      gradeLevel: Number(e.gradeLevel) || 7,
      examNumber: Number(e.examNumber) || 1,
      title: String(e.title || ''),
      fullText: String(e.fullText || ''),
      readingPassage: String(e.readingPassage || ''),
      questions: Array.isArray(e.questions) ? e.questions : [],
      isValid: Boolean(e.isValid),
      hasRubric: Boolean(e.hasRubric),
    };
  });
  return {
    version: Number(obj.version) || 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    schoolName: typeof obj.schoolName === 'string' ? obj.schoolName : 'Trường THCS Nam Cửa Việt',
    schoolYear: typeof obj.schoolYear === 'string' ? obj.schoolYear : '2026–2027',
    isActive: Boolean(obj.isActive),
    classes: Array.isArray(obj.classes) ? obj.classes : [],
    studentsByClass:
      obj.studentsByClass && typeof obj.studentsByClass === 'object' ? obj.studentsByClass : {},
    exams: cleanExams,
  };
}

async function drivePutJsonSafe(
  webhookUrl: string,
  folder: string,
  fileName: string,
  payload: unknown
): Promise<{ syncedToDrive: boolean; fileId?: string }> {
  const jsonStr = JSON.stringify(payload);
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'putJson',
        folder,
        fileName,
        jsonData: jsonStr,
      }),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      fileId?: string;
      error?: string;
    } | null;
    if (data?.ok) {
      return { syncedToDrive: true, fileId: data.fileId };
    }
    // Legacy Apps Script fallback (stores JSON via base64Data binary upload if size allows)
    if (data?.error && /Missing base64Data/i.test(data.error) && jsonStr.length < 2_200_000) {
      const legacyResp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          base64Data: Buffer.from(jsonStr, 'utf8').toString('base64'),
          mimeType: 'application/json',
          fileName,
          className: folder,
        }),
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });
      const legacyData = (await legacyResp.json().catch(() => null)) as {
        ok?: boolean;
        fileId?: string;
      } | null;
      return { syncedToDrive: Boolean(legacyData?.ok), fileId: legacyData?.fileId };
    }
    return { syncedToDrive: false };
  } catch {
    return { syncedToDrive: false };
  }
}

async function driveGetJsonSafe(
  webhookUrl: string,
  folder: string,
  fileName: string
): Promise<Record<string, unknown> | null> {
  try {
    const qs = new URLSearchParams({ action: 'getJson', folder, fileName });
    const resp = await fetch(`${webhookUrl}?${qs.toString()}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      data?: Record<string, unknown>;
    } | null;
    if (data?.ok && data.data && typeof data.data === 'object') {
      return data.data;
    }
    return null;
  } catch {
    return null;
  }
}

async function driveListJsonSafe(
  webhookUrl: string,
  folder: string,
  maxItems = 500
): Promise<{ ok: boolean; items: Array<Record<string, unknown>> }> {
  try {
    const qs = new URLSearchParams({
      action: 'listJson',
      folder,
      limit: String(maxItems),
    });
    const resp = await fetch(`${webhookUrl}?${qs.toString()}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(55000),
    });
    if (!resp.ok) return { ok: false, items: [] };
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      items?: Array<{ data?: Record<string, unknown> }>;
    } | null;
    if (data?.ok && Array.isArray(data.items)) {
      const items = data.items
        .map((it) => it.data)
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'));
      return { ok: true, items };
    }
    return { ok: false, items: [] };
  } catch {
    return { ok: false, items: [] };
  }
}

async function driveDeleteJsonSafe(
  webhookUrl: string,
  folder: string,
  fileName: string
): Promise<boolean> {
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'deleteJson', folder, fileName }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    const data = (await resp.json().catch(() => null)) as { ok?: boolean } | null;
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

app.get('/api/storage/public-catalog', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  const now = Date.now();
  if (memPublicCatalog) {
    res.json({
      available: true,
      stale: now - memPublicCatalog.updatedMs > PUBLIC_CATALOG_TTL_MS,
      source: 'memory',
      catalog: memPublicCatalog.catalog,
    });
    return;
  }

  if (webhookUrl) {
    const driveData = await driveGetJsonSafe(webhookUrl, '_system', 'catalog_public.json');
    const clean = sanitizePublicCatalogPayload(driveData);
    if (clean) {
      memPublicCatalog = { updatedMs: now, catalog: clean };
      res.json({
        available: true,
        stale: false,
        source: 'drive',
        catalog: clean,
      });
      return;
    }
  }

  res.json({ available: false });
});

app.post('/api/storage/public-catalog', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const clean = sanitizePublicCatalogPayload(req.body?.catalog);
  if (!clean) {
    res.status(400).json({ ok: false, error: 'Dữ liệu danh mục công khai không hợp lệ.' });
    return;
  }

  memPublicCatalog = { updatedMs: Date.now(), catalog: clean };
  let syncedToDrive = false;
  if (webhookUrl) {
    const syncRes = await drivePutJsonSafe(webhookUrl, '_system', 'catalog_public.json', clean);
    syncedToDrive = syncRes.syncedToDrive;
  }

  res.json({ ok: true, syncedToDrive });
});

app.post('/api/storage/drive-submission', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const skipDrivePut = Boolean(req.body?.skipDrivePut);
  const sub = req.body?.submission;
  if (!sub || typeof sub !== 'object' || typeof (sub as { id?: unknown }).id !== 'string') {
    res.status(400).json({ ok: false, error: 'Thiếu dữ liệu bài nộp hợp lệ.' });
    return;
  }
  const subObj = sub as Record<string, unknown>;
  const subId = String(subObj.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!subId) {
    res.status(400).json({ ok: false, error: 'Mã bài nộp không hợp lệ.' });
    return;
  }

  const prev = memDriveSubmissions.get(subId)?.data || {};
  const merged = { ...prev, ...subObj, id: subId };
  memDriveSubmissions.set(subId, { updatedMs: Date.now(), data: merged });

  let syncedToDrive = skipDrivePut;
  if (webhookUrl && !skipDrivePut) {
    const syncRes = await drivePutJsonSafe(webhookUrl, '_submissions', `${subId}.json`, merged);
    syncedToDrive = syncRes.syncedToDrive;
  }

  res.json({ ok: true, syncedToDrive });
});

app.get('/api/storage/drive-submission', async (req, res) => {
  const subId = String(req.query.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (!subId) {
    res.status(400).json({ available: false, error: 'Thiếu mã bài nộp.' });
    return;
  }

  const cached = memDriveSubmissions.get(subId);
  if (cached) {
    res.json({ available: true, source: 'memory', submission: cached.data });
    return;
  }

  if (webhookUrl) {
    const driveSub = await driveGetJsonSafe(webhookUrl, '_submissions', `${subId}.json`);
    if (driveSub) {
      memDriveSubmissions.set(subId, { updatedMs: Date.now(), data: driveSub });
      res.json({ available: true, source: 'drive', submission: driveSub });
      return;
    }
  }

  res.json({ available: false });
});

app.get('/api/storage/drive-submissions', async (req, res) => {
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  const force = req.query.force === '1' || req.query.force === 'true';
  const cacheOnly = req.query.cacheOnly === '1' || req.query.cacheOnly === 'true';
  const now = Date.now();

  let driveCount = lastDriveListCount;
  let driveOk = true;
  let timedOutOrFailed = false;

  const isCacheExpired = !lastDriveListFetchMs || now - lastDriveListFetchMs > DRIVE_LIST_CACHE_TTL_MS;
  const hasWarmCache = memDriveSubmissions.size > 0 && lastDriveListFetchMs > 0;

  if (!cacheOnly && webhookUrl && (force || isCacheExpired)) {
    if (!driveListInFlight) {
      driveListInFlight = (async () => {
        const result = await driveListJsonSafe(webhookUrl, '_submissions', 500);
        if (result.ok) {
          const ts = Date.now();
          for (const item of result.items) {
            const id = typeof item.id === 'string'
              ? item.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
              : '';
            if (!id) continue;
            const prev = memDriveSubmissions.get(id)?.data;
            const best = pickBetterSubmissionRecord(prev, { ...item, id });
            memDriveSubmissions.set(id, { updatedMs: ts, data: best });
          }
          lastDriveListFetchMs = ts;
          lastDriveListCount = result.items.length;
          return { ok: true, driveCount: result.items.length, timedOutOrFailed: false };
        }
        return { ok: false, driveCount: lastDriveListCount, timedOutOrFailed: true };
      })().finally(() => {
        driveListInFlight = null;
      });
    }
    if (force || !hasWarmCache) {
      const syncRes = await driveListInFlight;
      driveCount = syncRes.driveCount;
      driveOk = syncRes.ok;
      timedOutOrFailed = syncRes.timedOutOrFailed;
    } else {
      // Warm cache available: return immediately while background refresh runs
      void driveListInFlight;
    }
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const [id, entry] of memDriveSubmissions.entries()) {
    const prev = byId.get(id);
    byId.set(id, pickBetterSubmissionRecord(prev, entry.data));
  }

  const list = Array.from(byId.values()).sort((a, b) =>
    String(b.submittedAt || '').localeCompare(String(a.submittedAt || ''))
  );
  res.json({ ok: driveOk, submissions: list, driveCount, timedOutOrFailed });
});

app.delete('/api/storage/drive-submission/:id', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ ok: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const subId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (!subId) {
    res.status(400).json({ ok: false, error: 'Mã bài nộp không hợp lệ.' });
    return;
  }
  memDriveSubmissions.delete(subId);
  let deletedOnDrive = false;
  if (webhookUrl) {
    deletedOnDrive = await driveDeleteJsonSafe(webhookUrl, '_submissions', `${subId}.json`);
  }
  res.json({ ok: true, deletedOnDrive });
});

app.get('/api/storage/teacher-mirror', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ available: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (memTeacherMirror) {
    res.json({ available: true, source: 'memory', mirror: memTeacherMirror.mirror });
    return;
  }
  if (webhookUrl) {
    const driveData = await driveGetJsonSafe(webhookUrl, '_system', 'teacher_mirror.json');
    if (driveData) {
      memTeacherMirror = { updatedMs: Date.now(), mirror: driveData };
      res.json({ available: true, source: 'drive', mirror: driveData });
      return;
    }
  }
  res.json({ available: false });
});

app.post('/api/storage/teacher-mirror', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ ok: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const mirror = req.body?.mirror;
  if (!mirror || typeof mirror !== 'object') {
    res.status(400).json({ ok: false, error: 'Dữ liệu đồng bộ kho giáo viên không hợp lệ.' });
    return;
  }
  const mirrorObj = mirror as Record<string, unknown>;
  memTeacherMirror = { updatedMs: Date.now(), mirror: mirrorObj };
  let syncedToDrive = false;
  if (webhookUrl) {
    const syncRes = await drivePutJsonSafe(webhookUrl, '_system', 'teacher_mirror.json', mirrorObj);
    syncedToDrive = syncRes.syncedToDrive;
  }
  res.json({ ok: true, syncedToDrive });
});

const EXAM_VISUAL_DRIVE_FOLDER = '04_DeThi_AnhPDF';
const EXAM_VISUAL_LIST_CACHE_TTL_MS = 300_000;
const memExamVisuals = new Map<string, { updatedMs: number; data: Record<string, unknown> }>();
let lastExamVisualListFetchMs = 0;
let examVisualListInFlight: Promise<void> | null = null;

function sanitizeExamVisualId(raw: unknown): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

app.get('/api/storage/exam-visual', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ available: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);

  if (String(req.query.list || '') === '1') {
    const force = req.query.force === '1' || req.query.force === 'true';
    const isExpired = !lastExamVisualListFetchMs || Date.now() - lastExamVisualListFetchMs > EXAM_VISUAL_LIST_CACHE_TTL_MS;
    const hasWarm = lastExamVisualListFetchMs > 0;
    if (webhookUrl && (force || isExpired)) {
      if (!examVisualListInFlight) {
        examVisualListInFlight = (async () => {
          const { ok, items } = await driveListJsonSafe(webhookUrl, EXAM_VISUAL_DRIVE_FOLDER, 200);
          if (ok) {
            const ts = Date.now();
            for (const item of items) {
              const id = sanitizeExamVisualId(item.examId);
              if (id) {
                memExamVisuals.set(id, { updatedMs: ts, data: item });
              }
            }
            lastExamVisualListFetchMs = ts;
          }
        })().finally(() => {
          examVisualListInFlight = null;
        });
      }
      if (force || !hasWarm) {
        await examVisualListInFlight;
      } else {
        void examVisualListInFlight;
      }
    }
    const items = Array.from(memExamVisuals.values()).map((entry) => entry.data);
    res.json({ items });
    return;
  }

  const examId = sanitizeExamVisualId(req.query.examId);
  if (!examId) {
    res.status(400).json({ available: false, error: 'Thiếu mã đề thi.' });
    return;
  }

  const cached = memExamVisuals.get(examId);
  if (cached) {
    res.json({ available: true, source: 'memory', meta: cached.data });
    return;
  }

  if (webhookUrl) {
    const driveMeta = await driveGetJsonSafe(webhookUrl, EXAM_VISUAL_DRIVE_FOLDER, `${examId}.json`);
    if (driveMeta) {
      memExamVisuals.set(examId, { updatedMs: Date.now(), data: driveMeta });
      res.json({ available: true, source: 'drive', meta: driveMeta });
      return;
    }
  }

  res.json({ available: false });
});

app.post('/api/storage/exam-visual', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ ok: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const webhookUrl = parseValidDriveWebhook(req.body?.webhookUrl);
  const rawMeta = req.body?.meta && typeof req.body.meta === 'object' ? req.body.meta : req.body;
  const examId = sanitizeExamVisualId(rawMeta?.examId);
  if (!examId) {
    res.status(400).json({ ok: false, error: 'Mã đề thi không hợp lệ.' });
    return;
  }

  const pdfFileId = parseValidDriveFileId(rawMeta?.pdfFileId) || '';
  const meta: Record<string, unknown> = {
    examId,
    gradeLevel: Number(rawMeta?.gradeLevel) || 7,
    pdfFileId,
    pdfUrl: String(
      rawMeta?.pdfUrl ||
        (pdfFileId ? `https://drive.google.com/uc?export=download&id=${pdfFileId}` : '')
    ).slice(0, 500),
    pageCount: Math.max(0, Math.min(200, Number(rawMeta?.pageCount) || 0)),
    sourceFilename: String(rawMeta?.sourceFilename || '').slice(0, 200),
    hasLaTeX: rawMeta?.hasLaTeX !== false,
    extractionMode: String(rawMeta?.extractionMode || 'visual_pdf').slice(0, 40),
    updatedAt: new Date().toISOString(),
  };

  memExamVisuals.set(examId, { updatedMs: Date.now(), data: meta });
  let syncedToDrive = false;
  if (webhookUrl) {
    const syncRes = await drivePutJsonSafe(webhookUrl, EXAM_VISUAL_DRIVE_FOLDER, `${examId}.json`, meta);
    syncedToDrive = syncRes.syncedToDrive;
  }
  res.json({ ok: true, syncedToDrive, meta });
});

app.delete('/api/storage/exam-visual/:examId', async (req, res) => {
  const teacher = await verifyFirebaseTeacherRequest(req);
  if (!teacher) {
    res.status(401).json({ ok: false, error: 'Yêu cầu tài khoản giáo viên hợp lệ.' });
    return;
  }
  const examId = sanitizeExamVisualId(req.params.examId);
  const webhookUrl = parseValidDriveWebhook(req.query.webhook);
  if (!examId) {
    res.status(400).json({ ok: false, error: 'Mã đề thi không hợp lệ.' });
    return;
  }
  memExamVisuals.delete(examId);
  let deletedOnDrive = false;
  if (webhookUrl) {
    deletedOnDrive = await driveDeleteJsonSafe(webhookUrl, EXAM_VISUAL_DRIVE_FOLDER, `${examId}.json`);
  }
  res.json({ ok: true, deletedOnDrive });
});

// ============================================================================
// 4. FRONTEND SERVING (Vite dev middleware in dev, dist/ in production)
// ============================================================================

async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Luyen Thi Toan THCS AI Grading server listening on http://0.0.0.0:${PORT}`);
  });
}

if (!IS_VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

export default app;
