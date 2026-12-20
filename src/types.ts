export type ClassName = string;

export const GRADE_LEVELS = [6, 7, 8, 9] as const;
export type GradeLevel = number;

export interface ClassInfo {
  name: string;
  gradeLevel: GradeLevel;
  studentCount: number;
  sourceFilename: string | null;
  sortOrder: number;
}

export type QuestionId =
  | 'reading_1'
  | 'reading_2'
  | 'reading_3'
  | 'reading_4'
  | 'writing_paragraph'
  | 'writing_essay';

export interface QuestionMeta {
  id: QuestionId;
  section: 'reading' | 'writing';
  sectionLabel: string;
  label: string;
  shortLabel: string;
  defaultMaxScore: number;
}

export const QUESTION_DEFINITIONS: QuestionMeta[] = [
  {
    id: 'reading_1',
    section: 'reading',
    sectionLabel: 'PHẦN I. TRẮC NGHIỆM KHÁCH QUAN (4,0 điểm)',
    label: 'Câu 1–4 (Trắc nghiệm)',
    shortLabel: 'TN Câu 1–4',
    defaultMaxScore: 1.0,
  },
  {
    id: 'reading_2',
    section: 'reading',
    sectionLabel: 'PHẦN I. TRẮC NGHIỆM KHÁCH QUAN (4,0 điểm)',
    label: 'Câu 5–8 (Trắc nghiệm)',
    shortLabel: 'TN Câu 5–8',
    defaultMaxScore: 1.0,
  },
  {
    id: 'reading_3',
    section: 'reading',
    sectionLabel: 'PHẦN I. TRẮC NGHIỆM KHÁCH QUAN (4,0 điểm)',
    label: 'Câu 9–12 (Trắc nghiệm)',
    shortLabel: 'TN Câu 9–12',
    defaultMaxScore: 1.0,
  },
  {
    id: 'reading_4',
    section: 'reading',
    sectionLabel: 'PHẦN I. TRẮC NGHIỆM KHÁCH QUAN (4,0 điểm)',
    label: 'Câu 13–16 (Trắc nghiệm)',
    shortLabel: 'TN Câu 13–16',
    defaultMaxScore: 1.0,
  },
  {
    id: 'writing_paragraph',
    section: 'writing',
    sectionLabel: 'PHẦN II. TỰ LUẬN (6,0 điểm)',
    label: 'Phần II · Tự luận 1 (VD: Câu 17–18)',
    shortLabel: 'Tự luận 1',
    defaultMaxScore: 2.0,
  },
  {
    id: 'writing_essay',
    section: 'writing',
    sectionLabel: 'PHẦN II. TỰ LUẬN (6,0 điểm)',
    label: 'Phần II · Tự luận 2 (VD: Câu 19–21)',
    shortLabel: 'Tự luận 2',
    defaultMaxScore: 4.0,
  },
];

export const MATH_MCQ_QUESTION_NUMBERS = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
] as const;

export const MATH_ESSAY_DEFAULT_CODES = ['essay_17', 'essay_18', 'essay_19', 'essay_20', 'essay_21'] as const;

export interface ExamQuestion {
  id: QuestionId;
  section: 'reading' | 'writing';
  label: string;
  promptText: string;
  maxScore: number;
}

export interface PublicExam {
  id: string;
  gradeLevel: GradeLevel;
  examNumber: number;
  title: string;
  fullText: string;
  readingPassage: string;
  questions: ExamQuestion[];
  isValid: boolean;
  hasRubric: boolean;
  durationMinutes?: number;
  mcqCount?: number;
  essayCount?: number;
  updatedAt?: string;
}

export interface TeacherExam extends PublicExam {
  rubricText: string;
  skillPrompt?: string;
  sourceFilename: string;
  updatedAt: string;
  hasVisualPdf?: boolean;
  visualPdfPageCount?: number;
  visualPdfUrl?: string | null;
  visualPdfFileId?: string | null;
  extractionMode?: 'xml' | 'xml_plus_visual_pdf' | 'visual_pdf';
}

export interface StudentRecord {
  id: number;
  className: ClassName;
  orderIndex: number;
  fullName: string;
}

export interface SettingsMetaDoc {
  catalogVersion: number;
  isActive: boolean;
  activeExamIds: string[];
  updatedAt: string;
}

export interface PublicCatalogExamSummary {
  id: string;
  gradeLevel: GradeLevel;
  examNumber: number;
  title: string;
  durationMinutes: number;
  isActive: boolean;
  isValid: boolean;
  hasRubric: boolean;
  mcqCount: number;
  essayCount: number;
  updatedAt: string;
}

export interface PublicCatalogV1 {
  catalogVersion: number;
  schoolName: string;
  schoolYear: string;
  isActive: boolean;
  classes: ClassInfo[];
  exams: PublicCatalogExamSummary[];
  updatedAt: string;
}

export interface StudentsByClassDoc {
  className: ClassName;
  gradeLevel: GradeLevel;
  catalogVersion: number;
  students: Array<{
    id: number;
    orderIndex: number;
    fullName: string;
  }>;
  updatedAt: string;
}

export interface IntegrityIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface IntegrityReport {
  examsExtracted: number;
  validExamsCount: number;
  rubricsExtracted: number;
  declaredExamCountInTitle: number | null;
  students7A5: number;
  students7A6: number;
  classes: ClassInfo[];
  wordFilename: string | null;
  excel7A5Filename: string | null;
  excel7A6Filename: string | null;
  isReadyForActivation: boolean;
  isConfirmedActive: boolean;
  confirmedAt: string | null;
  confirmedBy: string | null;
  issues: IntegrityIssue[];
}

export type SubmissionAttachmentScope = QuestionId | 'full_submission';

export interface SubmissionImageMeta {
  id: string;
  questionId: SubmissionAttachmentScope;
  pageOrder: number;
  mimeType: string;
  sizeBytes: number;
  originalName?: string;
  url: string;
}

export interface DriveFileMeta {
  fileId: string;
  name: string;
  mimeType: string;
  pageOrder: number;
  questionId?: SubmissionAttachmentScope;
  url?: string;
}

export interface SubmissionMcqDetail {
  correct: number;
  total: number;
  answered?: number;
}

export interface AiFeedbackEssayItem {
  question: string;
  maxScore: number;
  score: number;
  comment: string;
  evidence?: string;
}

export interface AiFeedbackPayload {
  essayItems: AiFeedbackEssayItem[];
  overallComment: string;
  confidence: 'high' | 'medium' | 'low';
  needsTeacherReview: boolean;
  reviewReason: string;
}

export interface OcrQuestionResult {
  questionId: QuestionId;
  status: 'empty' | 'ok' | 'partial_unclear' | 'failed';
  typedText: string;
  ocrText: string;
  combinedAnswer: string;
  perPageTexts: string[];
  uncertainSegments: string[];
  needsTeacherImageCheck: boolean;
}

export interface OcrResult {
  status: 'ok' | 'warning' | 'failed';
  warnings: string[];
  needsTeacherImageCheck: boolean;
  byQuestion: Record<QuestionId, OcrQuestionResult>;
}

export interface CriterionGrade {
  name: string;
  maxScore: number;
  score: number;
  evidence: string;
  comment: string;
}

export interface QuestionGrade {
  questionId: QuestionId;
  label: string;
  maxScore: number;
  score: number;
  criteria: CriterionGrade[];
  strengths: string;
  improvements: string;
  suggestion: string;
}

export interface GradingResult {
  student: {
    class: ClassName;
    fullName: string;
  };
  exam: {
    examId: string;
    examTitle: string;
  };
  ocr: {
    status: string;
    warnings: string[];
    needsTeacherImageCheck: boolean;
  };
  scores: {
    reading: number;
    paragraph: number;
    essay: number;
    rawTotal: number;
    total: number;
  };
  questions: QuestionGrade[];
  summary: {
    strengths: string;
    mistakes: string;
    studySuggestions: string;
    encouragement: string;
  };
  reviewStatus: string;
}

export type SubmissionStatus =
  | 'submitted'
  | 'pending_media_sync'
  | 'ai_graded_pending_review'
  | 'confirmed_published'
  | 'pending_ocr'
  | 'ocr_processing'
  | 'reconstructing'
  | 'grading'
  | 'generating_feedback'
  | 'awaiting_confirmation'
  | 'needs_teacher_review'
  | 'confirmed'
  | 'error';

export function isSubmissionConfirmedStatus(status?: string | null): boolean {
  return status === 'confirmed_published' || status === 'confirmed';
}

export function isSubmissionPendingReviewStatus(status?: string | null): boolean {
  return (
    status === 'ai_graded_pending_review' ||
    status === 'awaiting_confirmation' ||
    status === 'needs_teacher_review'
  );
}

export interface SubmissionDetail {
  id: string;
  clientSubmissionKey?: string;
  studentId: number;
  orderIndex?: number;
  className: ClassName;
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
  ocrResult: OcrResult | null;
  aiResult: GradingResult | null;
  aiFeedback?: AiFeedbackPayload | null;
  teacherAdjustedResult: GradingResult | null;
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
  teacherPrivateNote?: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
  teacherConfirmedBy?: string | null;
  teacherConfirmedAt?: string | null;
  needsTeacherReview?: boolean;
  reviewReason?: string | null;
  adjustmentReason: string | null;
  errorMessage: string | null;
  aiRetryPending?: boolean;
  aiRetryCount?: number;
  nextAiRetryAt?: string | null;
  lastAiRetryAt?: string | null;
  pendingImageCount?: number;
  packagedPdfUrl?: string | null;
  pendingFirestoreSync?: boolean;
  rubricText?: string;
  examFullText?: string;
  examVisualPdfUrl?: string | null;
  examVisualPdfPageCount?: number | null;
}

export interface GradebookRow {
  stt: number;
  studentId: number;
  fullName: string;
  className: ClassName;
  submissionId: string | null;
  submissionStatus: SubmissionStatus | null;
  aiScore: number | null;
  officialScore: number | null;
  displayStatus: 'Chưa thi' | 'Đang chấm' | 'Chờ xác nhận' | 'Đã xác nhận' | 'Cần GV kiểm tra';
  submittedAt: string | null;
  confirmedAt: string | null;
}

export interface SummaryGradebookRow {
  stt: number;
  studentId: number;
  fullName: string;
  className: ClassName;
  scoresByExam: Record<string, number | null>;
}

export interface ClassExamStats {
  totalStudents: number;
  submittedCount: number;
  notSubmittedCount: number;
  gradingCount: number;
  awaitingConfirmationCount: number;
  confirmedCount: number;
  averageOfficialScore: number | null;
  highestOfficialScore: number | null;
  lowestOfficialScore: number | null;
}

export interface GradeHistoryEntry {
  id: number;
  submissionId: string;
  action: string;
  aiTotal: number | null;
  previousOfficialTotal: number | null;
  newOfficialTotal: number | null;
  actor: string;
  reason: string | null;
  createdAt: string;
}

export interface AuditLogEntry {
  id: number;
  actorType: 'teacher' | 'student' | 'system';
  actorName: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: string | null;
  createdAt: string;
}

export interface AnalyticsSummary {
  byClass: Array<{
    className: ClassName;
    gradeLevel: GradeLevel;
    totalStudents: number;
    submittedCount: number;
    confirmedCount: number;
    averageOfficialScore: number | null;
  }>;
  byExam: Array<{
    examId: string;
    gradeLevel: GradeLevel;
    examTitle: string;
    submittedCount: number;
    confirmedCount: number;
    averageOfficialScore: number | null;
  }>;
  bySection: {
    readingAvg: number | null;
    paragraphAvg: number | null;
    essayAvg: number | null;
  };
  commonWeakQuestions: Array<{
    questionId: QuestionId;
    label: string;
    averageRatio: number;
    averageScore: number;
    maxScore: number;
    sampleCount: number;
    frequentIssues: string[];
  }>;
}
