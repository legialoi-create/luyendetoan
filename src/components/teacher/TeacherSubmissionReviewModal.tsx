import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  Download,
  ExternalLink,
  FileText,
  History,
  Loader2,
  Puzzle,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  GradeHistoryEntry,
  QuestionGrade,
  SubmissionDetail,
} from '../../types.ts';
import {
  isSubmissionConfirmedStatus,
  QUESTION_DEFINITIONS,
} from '../../types.ts';
import { apiJson, downloadProtectedFile } from '../../lib/api.ts';
import {
  deleteTempGradingPdf,
  formatVnDateTime,
  formatVnScore,
  getExamVisualPdf,
  getTempGradingPdf,
  saveTempGradingPdf,
} from '../../lib/draftDb.ts';
import { attachExamVisualPdfFirestore } from '../../lib/firestoreStore.ts';
import {
  blobToDataUrl,
  buildSubmissionPdfPackage,
  downloadBlobFile,
  downloadChromeExtensionZip,
  enforceHandwrittenEssayRule,
  extractIntegrityAlert,
  getSavedGeminiGemUrl,
  getSavedGeminiSkillCommand,
  isIntegrityWarningText,
  parseGeminiManualResultJson,
  probeGeminiExtensionInfo,
  REQUIRED_EXTENSION_VERSION,
  type StitchedPdfPackageResult,
} from '../../lib/geminiManualBridge.ts';
import { ProtectedImage } from '../common/ProtectedImage.tsx';
import { MathText } from '../common/MathText.tsx';
import { formatReadableExamTitle } from '../../lib/examFormatter.ts';
import {
  evaluateMcqSubmission,
  formatPostSubmissionQuestionLabel,
} from '../../lib/mcqSubmissionParser.ts';

interface TeacherSubmissionReviewModalProps {
  submissionId: string;
  token: string;
  onClose: () => void;
  onUpdated: () => void;
}

export function TeacherSubmissionReviewModal({
  submissionId,
  token,
  onClose,
  onUpdated,
}: TeacherSubmissionReviewModalProps) {
  const [detail, setDetail] = useState<SubmissionDetail | null>(null);
  const [history, setHistory] = useState<GradeHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [leftTab, setLeftTab] = useState<'images' | 'ocr' | 'rubric'>('images');
  const [editableQuestions, setEditableQuestions] = useState<QuestionGrade[]>([]);
  const [summaryStrengths, setSummaryStrengths] = useState('');
  const [summaryMistakes, setSummaryMistakes] = useState('');
  const [summarySuggestions, setSummarySuggestions] = useState('');
  const [summaryEncouragement, setSummaryEncouragement] = useState('');
  const [privateNote, setPrivateNote] = useState('');
  const [adjustmentReason, setAdjustmentReason] = useState('');

  const [saving, setSaving] = useState(false);
  const [savingPendingAi, setSavingPendingAi] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [needsTeacherReview, setNeedsTeacherReview] = useState(false);
  const [reviewReason, setReviewReason] = useState<string | null>(null);

  // Method 2: Google Gemini Skill + 1-click Chrome Extension bridge state
  const [gemUrl] = useState(() => getSavedGeminiGemUrl());
  const [skillCommand] = useState(() => getSavedGeminiSkillCommand());
  const [extensionReady, setExtensionReady] = useState(false);
  const [extensionVersion, setExtensionVersion] = useState<string | null>(null);
  const [skillAutoPending, setSkillAutoPending] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const jobStartTimeoutRef = useRef<number | null>(null);
  const [downloadingExt, setDownloadingExt] = useState(false);
  const [packagingPdf, setPackagingPdf] = useState(false);
  const [packagedPdf, setPackagedPdf] = useState<StitchedPdfPackageResult | null>(null);
  const [localExamVisual, setLocalExamVisual] = useState<{
    pageCount: number;
    fileName: string;
  } | null>(null);
  const [attachingExamPdf, setAttachingExamPdf] = useState(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;
  const handledResultJobsRef = useRef<Set<string>>(new Set());
  const [bridgeFeedback, setBridgeFeedback] = useState<{
    tone: 'success' | 'warning' | 'danger' | 'info';
    text: string;
    needsExtensionHelp?: boolean;
  } | null>(null);
  const [geminiOcrWarnings, setGeminiOcrWarnings] = useState<string[]>([]);
  const [showGeminiImportBox, setShowGeminiImportBox] = useState(false);
  const [geminiPasteText, setGeminiPasteText] = useState('');
  const [geminiParseError, setGeminiParseError] = useState<string | null>(null);

  const loadDetail = async () => {
    setLoading(true);
    setError(null);
    setPackagedPdf(null);
    setBridgeFeedback(null);
    try {
      const res = await apiJson<{ submission: SubmissionDetail; history: GradeHistoryEntry[] }>(
        `/api/teacher/submissions/${encodeURIComponent(submissionId)}`,
        {},
        token
      );
      setDetail(res.submission);
      setHistory(res.history);
      setPrivateNote(res.submission.teacherPrivateNote || '');
      setAdjustmentReason(res.submission.adjustmentReason || '');
      setNeedsTeacherReview(Boolean(res.submission.needsTeacherReview));
      setReviewReason(res.submission.reviewReason || null);
      if (res.submission.examId) {
        void getExamVisualPdf(res.submission.examId)
          .then((rec) =>
            setLocalExamVisual(
              rec ? { pageCount: rec.pageCount, fileName: rec.fileName } : null
            )
          )
          .catch(() => setLocalExamVisual(null));
      } else {
        setLocalExamVisual(null);
      }

      const sourceGrading = res.submission.teacherAdjustedResult || res.submission.aiResult;
      const initialWarnings =
        sourceGrading?.ocr?.warnings?.length
          ? sourceGrading.ocr.warnings
          : res.submission.ocrResult?.warnings || [];
      setGeminiOcrWarnings(initialWarnings);
      if (sourceGrading) {
        setEditableQuestions(sourceGrading.questions);
        setSummaryStrengths(sourceGrading.summary.strengths || '');
        setSummaryMistakes(sourceGrading.summary.mistakes || '');
        setSummarySuggestions(sourceGrading.summary.studySuggestions || '');
        setSummaryEncouragement(sourceGrading.summary.encouragement || '');
        setShowGeminiImportBox(false);
      } else {
        setEditableQuestions(
          QUESTION_DEFINITIONS.map((def) => ({
            questionId: def.id,
            label: def.label,
            maxScore: def.defaultMaxScore,
            score: 0,
            criteria: [],
            strengths: '',
            improvements: '',
            suggestion: '',
          }))
        );
        setShowGeminiImportBox(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể tải chi tiết bài nộp.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDetail();
  }, [submissionId, token]);

  useEffect(() => {
    let mounted = true;
    void probeGeminiExtensionInfo(800).then((info) => {
      if (mounted) {
        setExtensionReady(info.ready);
        if (info.version) setExtensionVersion(info.version);
      }
    });

    const onExtMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const d = event.data;
      if (!d || typeof d !== 'object' || d.source !== 'TOAN_THCS_EXT') {
        return;
      }

      if (d.type === 'EXTENSION_READY') {
        setExtensionReady(true);
        if (typeof d.version === 'string' && d.version.trim()) {
          setExtensionVersion(d.version.trim());
        }
        return;
      }

      if (d.type === 'EXTENSION_STALE') {
        setExtensionReady(false);
        setExtensionVersion(null);
        return;
      }

      if (d.type === 'JOB_STARTED') {
        if (jobStartTimeoutRef.current !== null) {
          window.clearTimeout(jobStartTimeoutRef.current);
          jobStartTimeoutRef.current = null;
        }
        return;
      }

      if (d.type === 'JOB_START_FAILED') {
        if (jobStartTimeoutRef.current !== null) {
          window.clearTimeout(jobStartTimeoutRef.current);
          jobStartTimeoutRef.current = null;
        }
        if (!activeJobId || d.jobId === activeJobId) {
          setSkillAutoPending(false);
          setBridgeFeedback({
            tone: 'warning',
            text: d.error || 'Không khởi động được tiện ích Chrome.',
          });
        }
        return;
      }

      if (d.type === 'MATH_GRADING_PROGRESS') {
        if (d.submissionId === submissionId || (activeJobId && d.jobId === activeJobId)) {
          if (typeof d.message === 'string' && d.message.trim()) {
            setBridgeFeedback({
              tone: 'info',
              text: d.message.trim(),
            });
          }
        }
        return;
      }

      if (d.type === 'MATH_GRADING_ERROR') {
        if (d.submissionId === submissionId || (activeJobId && d.jobId === activeJobId)) {
          setSkillAutoPending(false);
          setBridgeFeedback({
            tone: 'warning',
            text: d.error || 'Tác vụ tự động trên Gemini đã dừng.',
          });
        }
        return;
      }

      if (d.type === 'MATH_GRADING_RESULT') {
        if (d.submissionId !== submissionId && (!activeJobId || d.jobId !== activeJobId)) {
          return;
        }
        const resultKey = String(d.jobId || submissionId);
        if (handledResultJobsRef.current.has(resultKey)) {
          return;
        }
        handledResultJobsRef.current.add(resultKey);
        setSkillAutoPending(false);
        const raw = String(d.rawText || '');
        setGeminiPasteText(raw);
        setGeminiParseError(null);
        try {
          const parsed = enforceHandwrittenEssayRule(
            parseGeminiManualResultJson(raw),
            detailRef.current
          );
          const warningsText = parsed.ocrWarnings.length > 0 ? parsed.ocrWarnings.join(' | ') : '';
          const alertCheck = extractIntegrityAlert({
            ocrWarnings: parsed.ocrWarnings,
            mistakes: parsed.summary.mistakes,
            questionImprovements: parsed.questions.map((q) => q.improvements),
          });
          const resolvedMistakes =
            parsed.summary.mistakes ||
            (warningsText ? `Cảnh báo kiểm tra ảnh: ${warningsText}` : '');
          const resolvedNeedsReview = parsed.needsTeacherReview || alertCheck.hasAlert;
          const resolvedReviewReason =
            parsed.reviewReason || (alertCheck.hasAlert ? alertCheck.reasons.join(' | ') : null);

          setGeminiOcrWarnings(parsed.ocrWarnings);
          setNeedsTeacherReview(resolvedNeedsReview);
          setReviewReason(resolvedReviewReason);
          setEditableQuestions(parsed.questions);
          setSummaryStrengths(parsed.summary.strengths);
          setSummaryMistakes(resolvedMistakes);
          setSummarySuggestions(parsed.summary.studySuggestions);
          setSummaryEncouragement(parsed.summary.encouragement);
          setAdjustmentReason((prev) =>
            prev.trim() ? prev : `Chấm tự động bằng Skill ${skillCommand} trên Google Gemini`
          );
          setShowGeminiImportBox(false);

          // Automatically save Gemini's returned result into "Chờ giáo viên xác nhận" (ai_graded_pending_review)
          setSavingPendingAi(true);
          setBridgeFeedback({
            tone: 'info',
            text: `Đã nhận kết quả từ Gemini (${formatVnScore(parsed.scores.total)}/${formatVnScore(parsed.maxScores.total)}) — đang tự động lưu về trạng thái "Chờ giáo viên xác nhận"...`,
          });

          void apiJson(
            `/api/teacher/submissions/${encodeURIComponent(submissionId)}/ai-grade`,
            {
              method: 'POST',
              body: JSON.stringify({
                questions: parsed.questions,
                summary: {
                  strengths: parsed.summary.strengths,
                  mistakes: resolvedMistakes,
                  studySuggestions: parsed.summary.studySuggestions,
                  encouragement: parsed.summary.encouragement,
                },
                ocrWarnings: parsed.ocrWarnings,
                needsTeacherReview: resolvedNeedsReview,
                reviewReason: resolvedReviewReason,
                confidence:
                  alertCheck.hasAlert || resolvedNeedsReview || parsed.ocrWarnings.length > 0
                    ? 'low'
                    : 'high',
              }),
            },
            tokenRef.current
          )
            .then(() => {
              setDetail((prev) =>
                prev
                  ? {
                      ...prev,
                      status: 'ai_graded_pending_review',
                      aiScores: {
                        reading: parsed.scores.reading,
                        paragraph: parsed.scores.paragraph,
                        essay: parsed.scores.essay,
                        total: parsed.scores.total,
                      },
                      needsTeacherReview: resolvedNeedsReview,
                      reviewReason: resolvedReviewReason,
                    }
                  : prev
              );
              setSaveMessage(
                `Đã tự động lấy kết quả từ Gemini (${formatVnScore(parsed.scores.total)}/${formatVnScore(parsed.maxScores.total)}) và chuyển về "Chờ giáo viên xác nhận".${warningsText ? ` Cảnh báo: ${warningsText}` : ''} Cô/thầy rà soát lại rồi bấm "XÁC NHẬN & CÔNG BỐ ĐIỂM".`
              );
              setBridgeFeedback({
                tone: alertCheck.hasAlert
                  ? 'danger'
                  : resolvedNeedsReview || warningsText
                    ? 'warning'
                    : 'success',
                text: alertCheck.hasAlert
                  ? `${alertCheck.title}: ${alertCheck.reasons.join(' | ')}`
                  : resolvedReviewReason
                    ? `Đã tự động lưu về "Chờ giáo viên xác nhận" (${formatVnScore(parsed.scores.total)}/${formatVnScore(parsed.maxScores.total)}) — Cần GV kiểm tra: ${resolvedReviewReason}`
                    : `Đã tự động lấy điểm từ Gemini (${formatVnScore(parsed.scores.total)}/${formatVnScore(parsed.maxScores.total)}) và lưu về trạng thái "Chờ giáo viên xác nhận".`,
              });
              onUpdatedRef.current();
            })
            .catch((saveErr) => {
              setError(
                saveErr instanceof Error
                  ? `Đã lấy kết quả từ Gemini nhưng chưa tự lưu được: ${saveErr.message}`
                  : 'Đã lấy kết quả từ Gemini nhưng chưa tự lưu được. Cô/thầy bấm "Lưu điểm AI (Chờ xác nhận)".'
              );
            })
            .finally(() => {
              setSavingPendingAi(false);
            });
        } catch (err) {
          setShowGeminiImportBox(true);
          setGeminiParseError(
            err instanceof Error
              ? err.message
              : 'Đã nhận phản hồi từ Gemini nhưng chưa trích được JSON điểm.'
          );
        }
      }
    };

    window.addEventListener('message', onExtMessage);
    return () => {
      mounted = false;
      if (jobStartTimeoutRef.current !== null) {
        window.clearTimeout(jobStartTimeoutRef.current);
        jobStartTimeoutRef.current = null;
      }
      window.removeEventListener('message', onExtMessage);
    };
  }, [submissionId, activeJobId, skillCommand]);

  const imageAttachmentCount = useMemo(
    () => (detail?.images || []).filter((i) => i.mimeType.startsWith('image/') && Boolean(i.url)).length,
    [detail]
  );

  const pdfAttachmentCount = useMemo(
    () => (detail?.images || []).filter((i) => i.mimeType === 'application/pdf' && Boolean(i.url)).length,
    [detail]
  );

  const readingBucketMaxScores = useMemo(() => {
    const map: Partial<Record<'reading_1' | 'reading_2' | 'reading_3' | 'reading_4', number>> = {};
    for (const q of editableQuestions) {
      if (
        q.questionId === 'reading_1' ||
        q.questionId === 'reading_2' ||
        q.questionId === 'reading_3' ||
        q.questionId === 'reading_4'
      ) {
        map[q.questionId] = Number(q.maxScore) || 1.0;
      }
    }
    return map;
  }, [editableQuestions]);

  const mcqSummary = useMemo(
    () =>
      detail
        ? evaluateMcqSubmission({
            typedAnswers: detail.typedAnswers,
            mcqAnswers: detail.mcqAnswers,
            examFullText: detail.examFullText,
            rubricText: detail.rubricText,
            readingBucketMaxScores,
          })
        : null,
    [detail, readingBucketMaxScores]
  );

  // Live auto-recalculated section & total scores using each exam's dynamic maxScore
  const calculatedScores = useMemo(() => {
    const readingQuestions = editableQuestions.filter((q) => q.questionId.startsWith('reading_'));
    const paragraphQuestion = editableQuestions.find((q) => q.questionId === 'writing_paragraph');
    const essayQuestion = editableQuestions.find((q) => q.questionId === 'writing_essay');

    const maxReading =
      Math.round(readingQuestions.reduce((acc, q) => acc + (Number(q.maxScore) || 0), 0) * 100) /
      100;
    const maxParagraph = paragraphQuestion
      ? Math.round((Number(paragraphQuestion.maxScore) || 0) * 100) / 100
      : 2.0;
    const maxEssay = essayQuestion
      ? Math.round((Number(essayQuestion.maxScore) || 0) * 100) / 100
      : 4.0;
    const maxTotal =
      Math.round((maxReading + maxParagraph + maxEssay) * 100) / 100 || 10.0;

    const rawReading =
      Math.round(readingQuestions.reduce((acc, q) => acc + (Number(q.score) || 0), 0) * 100) /
      100;
    const reading = maxReading > 0 ? Math.min(maxReading, rawReading) : rawReading;

    const rawParagraph = Number(paragraphQuestion?.score) || 0;
    const paragraph = maxParagraph > 0 ? Math.min(maxParagraph, rawParagraph) : rawParagraph;

    const rawEssay = Number(essayQuestion?.score) || 0;
    const essay = maxEssay > 0 ? Math.min(maxEssay, rawEssay) : rawEssay;

    const rawTotal = Math.round((reading + paragraph + essay) * 100) / 100;
    const total = Math.min(maxTotal, Math.round(rawTotal * 4) / 4);
    return {
      reading,
      paragraph,
      essay,
      rawTotal,
      total,
      maxReading: maxReading || 4.0,
      maxParagraph,
      maxEssay: maxEssay || 4.0,
      maxTotal,
    };
  }, [editableQuestions]);

  function updateQuestionField(
    qId: string,
    field: keyof QuestionGrade,
    value: string | number
  ) {
    setEditableQuestions((prev) =>
      prev.map((q) => (q.questionId === qId ? { ...q, [field]: value } : q))
    );
  }

  function handleApplyMcqKeyScores() {
    if (!mcqSummary || !mcqSummary.isMcqSubmission || !mcqSummary.hasAnswerKey) return;
    const bucketMap = new Map(mcqSummary.buckets.map((b) => [b.questionId, b]));
    setEditableQuestions((prev) =>
      prev.map((q) => {
        const b = bucketMap.get(q.questionId as 'reading_1' | 'reading_2' | 'reading_3' | 'reading_4');
        if (!b || b.questionNumbers.length === 0) return q;
        const bucketSet = new Set(b.questionNumbers);
        const bucketItems = mcqSummary.items.filter((it) => bucketSet.has(it.number));
        const rightList = bucketItems.filter((it) => it.isCorrect === true).map((it) => `Câu ${it.number}`);
        const wrongList = bucketItems
          .filter((it) => it.isCorrect === false)
          .map((it) => `Câu ${it.number} (HS: ${it.chosen || 'trống'} · ĐA: ${it.correct})`);
        return {
          ...q,
          label: `Phần I · Trắc nghiệm (${b.rangeLabel})`,
          score: b.suggestedScore ?? q.score,
          strengths:
            rightList.length > 0
              ? `Làm đúng ${rightList.length}/${b.questionNumbers.length} câu (${rightList.join(', ')}).`
              : q.strengths,
          improvements:
            wrongList.length > 0 ? `Cần xem lại: ${wrongList.join('; ')}.` : q.improvements,
        };
      })
    );
    setSaveMessage(
      mcqSummary.totalSuggestedScore !== null
        ? `Đã điền điểm Phần I theo đáp án chuẩn (${mcqSummary.correctCount}/${mcqSummary.totalQuestions} câu đúng = ${formatVnScore(mcqSummary.totalSuggestedScore)}/${formatVnScore(mcqSummary.totalMaxScore)} điểm).`
        : `Đã cập nhật nhận xét đối chiếu đáp án Phần I (${mcqSummary.correctCount}/${mcqSummary.totalQuestions} câu đúng).`
    );
  }

  async function handleSaveAiPendingReview() {
    setSavingPendingAi(true);
    setError(null);
    setSaveMessage(null);
    try {
      const saveRes = await apiJson<{
        ok?: boolean;
        firestoreSaved?: boolean;
        driveBackupSaved?: boolean;
        pendingFirestoreSync?: boolean;
      }>(
        `/api/teacher/submissions/${encodeURIComponent(submissionId)}/ai-grade`,
        {
          method: 'POST',
          body: JSON.stringify({
            questions: editableQuestions,
            summary: {
              strengths: summaryStrengths,
              mistakes: summaryMistakes,
              studySuggestions: summarySuggestions,
              encouragement: summaryEncouragement,
            },
            ocrWarnings: geminiOcrWarnings,
            needsTeacherReview,
            reviewReason,
          }),
        },
        token
      );
      setSaveMessage(
        saveRes.pendingFirestoreSync
          ? 'Đã lưu tạm điểm AI lên Google Drive (đang chờ đồng bộ Firestore).'
          : saveRes.driveBackupSaved
            ? 'Đã lưu điểm AI (Chờ xác nhận) vào Firestore và 1 bản dự phòng trên Google Drive.'
            : 'Đã lưu điểm AI (Chờ xác nhận) vào Firestore (bản dự phòng Google Drive tạm chưa kết nối được).'
      );
      await loadDetail();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lỗi lưu điểm AI chờ xác nhận.');
    } finally {
      setSavingPendingAi(false);
    }
  }

  async function handleConfirmGrades() {
    setSaving(true);
    setError(null);
    setSaveMessage(null);
    try {
      const confirmRes = await apiJson<{
        ok?: boolean;
        firestoreSaved?: boolean;
        driveBackupSaved?: boolean;
        pendingFirestoreSync?: boolean;
      }>(
        `/api/teacher/submissions/${encodeURIComponent(submissionId)}/confirm`,
        {
          method: 'PUT',
          body: JSON.stringify({
            questions: editableQuestions,
            summary: {
              strengths: summaryStrengths,
              mistakes: summaryMistakes,
              studySuggestions: summarySuggestions,
              encouragement: summaryEncouragement,
            },
            teacherPrivateNote: privateNote,
            adjustmentReason,
            ocrWarnings: geminiOcrWarnings,
          }),
        },
        token
      );
      // Immediately free the temporary grading PDF from IndexedDB once confirmed
      await deleteTempGradingPdf(submissionId).catch(() => undefined);
      setPackagedPdf(null);
      setSaveMessage(
        confirmRes.pendingFirestoreSync
          ? 'Đã xác nhận và lưu tạm trên Google Drive (đang chờ đồng bộ Firestore).'
          : confirmRes.driveBackupSaved
            ? 'Đã lưu điểm chính thức vào Firestore và 1 bản dự phòng trên Google Drive.'
            : 'Đã lưu điểm chính thức vào Firestore (bản dự phòng Google Drive tạm chưa kết nối được).'
      );
      await loadDetail();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lỗi xác nhận điểm.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteSubmission() {
    setDeleting(true);
    setError(null);
    try {
      await apiJson(
        `/api/teacher/submissions/${encodeURIComponent(submissionId)}`,
        { method: 'DELETE' },
        token
      );
      onUpdated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xóa bài nộp.');
      setDeleting(false);
    }
  }

  const PDF_PACKAGE_VERSION = 5;

  async function handleAttachExamPdf(file: File) {
    if (!detail) return;
    setAttachingExamPdf(true);
    setBridgeFeedback(null);
    setError(null);
    try {
      const gradeMatch = String(detail.className || '').match(/^([6-9])/);
      const inferredGrade = gradeMatch ? Number(gradeMatch[1]) : 7;
      const attached = await attachExamVisualPdfFirestore({
        examId: detail.examId,
        gradeLevel: inferredGrade,
        file,
      });
      setLocalExamVisual({ pageCount: attached.pageCount, fileName: attached.fileName });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              examVisualPdfUrl: attached.pdfUrl || prev.examVisualPdfUrl,
              examVisualPdfPageCount: attached.pageCount,
            }
          : prev
      );
      setPackagedPdf(null);
      await deleteTempGradingPdf(detail.id).catch(() => undefined);
      const labelPrefix = attached.convertedFromWord
        ? `Đã chuyển Word sang PDF "${attached.fileName}"`
        : `Đã gắn PDF gốc đề & ĐA "${attached.fileName}"`;
      setBridgeFeedback({
        tone: attached.warning ? 'warning' : 'success',
        text: attached.warning
          ? `${labelPrefix} (${attached.pageCount} trang). ${attached.warning}`
          : `${labelPrefix} (${attached.pageCount} trang). Bấm "Chấm bằng AI" để gộp chung cùng bài làm gửi sang Gemini.`,
      });
    } catch (err) {
      setBridgeFeedback({
        tone: 'warning',
        text: err instanceof Error ? err.message : 'Không thể gắn tệp PDF gốc của đề & đáp án.',
      });
    } finally {
      setAttachingExamPdf(false);
    }
  }

  async function getOrBuildCachedPackagedPdf(
    currentDetail: SubmissionDetail
  ): Promise<{ pkg: StitchedPdfPackageResult; fromIdbCache: boolean }> {
    if (packagedPdf) {
      return { pkg: packagedPdf, fromIdbCache: true };
    }

    // 1. Check temporary IndexedDB grading PDF LRU cache (zero Drive PDF storage)
    try {
      const cachedIdb = await getTempGradingPdf(currentDetail.id);
      if (cachedIdb && cachedIdb.blob.size > 1000 && cachedIdb.packageVersion === PDF_PACKAGE_VERSION) {
        const cachedPkg: StitchedPdfPackageResult = {
          blob: cachedIdb.blob,
          dataUrl: await blobToDataUrl(cachedIdb.blob),
          fileName: cachedIdb.fileName,
          pageCount: cachedIdb.pageCount,
          photoCount: cachedIdb.photoCount,
          rotatedCount: cachedIdb.rotatedCount,
          mergedPdfCount: cachedIdb.mergedPdfCount,
        };
        setPackagedPdf(cachedPkg);
        return { pkg: cachedPkg, fromIdbCache: true };
      }
    } catch {
      // Fallback to building fresh PDF below
    }

    // 2. Build fresh PDF package locally in RAM and store briefly in IndexedDB temp LRU (max 5)
    const built = await buildSubmissionPdfPackage(currentDetail, token);
    setPackagedPdf(built);
    await saveTempGradingPdf({
      submissionId: currentDetail.id,
      blob: built.blob,
      fileName: built.fileName,
      pageCount: built.pageCount,
      photoCount: built.photoCount,
      rotatedCount: built.rotatedCount,
      mergedPdfCount: built.mergedPdfCount,
      packageVersion: PDF_PACKAGE_VERSION,
    }).catch(() => undefined);

    return { pkg: built, fromIdbCache: false };
  }

  async function handleOneClickAutoGradeViaExtension() {
    if (!detail) return;
    setPackagingPdf(true);
    setBridgeFeedback(null);
    setSaveMessage(null);
    setError(null);
    try {
      let isExtReady = extensionReady;
      let extVer = extensionVersion;
      if (!isExtReady || !extVer) {
        const info = await probeGeminiExtensionInfo(500);
        isExtReady = info.ready;
        extVer = info.version;
        setExtensionReady(info.ready);
        if (info.version) setExtensionVersion(info.version);
      }

      const { pkg: pdfPkg } = await getOrBuildCachedPackagedPdf(detail);

      // Only fall back to manual download if NO Chrome extension is detected on this browser at all
      if (!isExtReady) {
        downloadBlobFile(pdfPkg.blob, pdfPkg.fileName);
        setBridgeFeedback({
          tone: 'warning',
          needsExtensionHelp: true,
          text: `Đã gom Đề + Đáp án + Trắc nghiệm + Ảnh viết tay thành 1 tệp PDF (${pdfPkg.pageCount} trang) lưu tạm và tải sẵn xuống máy. Hãy cài Tiện ích Chrome v${REQUIRED_EXTENSION_VERSION} để hệ thống tự gửi Skill & PDF sang Gemini rồi kéo điểm về.`,
        });
        return;
      }

      const jobId = `job_${submissionId}_${Date.now()}`;
      setActiveJobId(jobId);
      setSkillAutoPending(true);

      if (jobStartTimeoutRef.current !== null) {
        window.clearTimeout(jobStartTimeoutRef.current);
      }
      jobStartTimeoutRef.current = window.setTimeout(() => {
        jobStartTimeoutRef.current = null;
        setSkillAutoPending(false);
        setBridgeFeedback({
          tone: 'warning',
          needsExtensionHelp: true,
          text: 'Tiện ích chưa phản hồi để mở tab Gemini (thường do vừa cập nhật/tải lại tiện ích). Cô/thầy bấm F5 tải lại trang web này rồi bấm lại "Chấm bằng AI" nhé!',
        });
      }, 5000);

      window.postMessage(
        {
          source: 'TOAN_THCS_APP',
          type: 'START_MATH_GRADING',
          jobId,
          submissionId,
          studentName: detail.studentName,
          examId: detail.examId,
          examTitle: detail.examTitle,
          mcqScore: mcqSummary?.totalSuggestedScore ?? null,
          mcqSummary: mcqSummary?.isMcqSubmission
            ? `${mcqSummary.correctCount}/${mcqSummary.totalQuestions} câu`
            : null,
          geminiUrl: gemUrl,
          skillCommand,
          attachmentDataUrl: pdfPkg.dataUrl,
          attachmentFileName: pdfPkg.fileName,
          attachmentMimeType: 'application/pdf',
        },
        '*'
      );

      const isOlderExt = Boolean(extVer && extVer !== REQUIRED_EXTENSION_VERSION);
      const visualSuffix =
        pdfPkg.examVisualPageCount && pdfPkg.examVisualPageCount > 0
          ? `, kèm ${pdfPkg.examVisualPageCount} trang PDF gốc đề/ĐA`
          : '';
      const warningSuffix = pdfPkg.examVisualWarning
        ? ` (Lưu ý: ${pdfPkg.examVisualWarning})`
        : '';
      setBridgeFeedback({
        tone: pdfPkg.examVisualWarning ? 'warning' : 'info',
        needsExtensionHelp: isOlderExt,
        text: `Đã tạo PDF trọn bộ (${pdfPkg.pageCount} trang${visualSuffix}${pdfPkg.rotatedCount > 0 ? `, tự xoay thẳng ${pdfPkg.rotatedCount} ảnh` : ''}${pdfPkg.mergedPdfCount > 0 ? `, gộp ${pdfPkg.mergedPdfCount} PDF HS` : ''}) lưu vào bộ nhớ tạm và đang gửi sang Gemini gọi ${skillCommand}${extVer ? ` qua Tiện ích v${extVer}` : ''}...${warningSuffix} Kết quả chấm xong sẽ tự động lưu về trạng thái "Chờ giáo viên xác nhận".`,
      });
    } catch (err) {
      if (jobStartTimeoutRef.current !== null) {
        window.clearTimeout(jobStartTimeoutRef.current);
        jobStartTimeoutRef.current = null;
      }
      setSkillAutoPending(false);
      setBridgeFeedback({
        tone: 'warning',
        text: err instanceof Error ? err.message : 'Không thể đóng gói PDF gửi sang Google Gemini.',
      });
    } finally {
      setPackagingPdf(false);
    }
  }

  async function handleDownloadExtensionFromModal() {
    setDownloadingExt(true);
    setBridgeFeedback(null);
    try {
      await downloadChromeExtensionZip();
      setBridgeFeedback({
        tone: 'info',
        text: `Đã tải toan_gemini_skill_extension.zip (bản ${REQUIRED_EXTENSION_VERSION}). Vào chrome://extensions xóa bản cũ (nếu có) -> giải nén vào thư mục cố định (VD: D:\\toan_gemini_skill_extension) -> bật Developer mode -> Load unpacked -> F5 lại trang này.`,
      });
    } catch (err) {
      setBridgeFeedback({
        tone: 'warning',
        text: err instanceof Error ? err.message : 'Không thể tải gói tiện ích Chrome.',
      });
    } finally {
      setDownloadingExt(false);
    }
  }

  function handleApplyGeminiJson() {
    setGeminiParseError(null);
    setSaveMessage(null);
    try {
      const parsed = enforceHandwrittenEssayRule(
        parseGeminiManualResultJson(geminiPasteText),
        detail
      );
      const warningsText = parsed.ocrWarnings.length > 0 ? parsed.ocrWarnings.join(' | ') : '';
      const alertCheck = extractIntegrityAlert({
        ocrWarnings: parsed.ocrWarnings,
        mistakes: parsed.summary.mistakes,
        questionImprovements: parsed.questions.map((q) => q.improvements),
      });
      setGeminiOcrWarnings(parsed.ocrWarnings);
      setNeedsTeacherReview(parsed.needsTeacherReview || alertCheck.hasAlert);
      setReviewReason(
        parsed.reviewReason ||
          (alertCheck.hasAlert ? alertCheck.reasons.join(' | ') : null)
      );
      setEditableQuestions(parsed.questions);
      setSummaryStrengths(parsed.summary.strengths);
      setSummaryMistakes(
        parsed.summary.mistakes ||
          (warningsText ? `Cảnh báo kiểm tra ảnh: ${warningsText}` : '')
      );
      setSummarySuggestions(parsed.summary.studySuggestions);
      setSummaryEncouragement(parsed.summary.encouragement);
      if (!adjustmentReason.trim()) {
        setAdjustmentReason('Chấm qua Google Gemini (Phương án 2)');
      }
      setSaveMessage(
        `Đã tự động điền điểm từ Google Gemini (Tổng sau làm tròn 0,25: ${formatVnScore(parsed.scores.total)}/${formatVnScore(parsed.maxScores.total)}).${warningsText ? ` Cảnh báo: ${warningsText}` : ''} Cô/thầy có thể chỉnh sửa lại từng câu rồi bấm "Lưu điểm AI (Chờ xác nhận)" hoặc "XÁC NHẬN & CÔNG BỐ ĐIỂM".`
      );
      if (alertCheck.hasAlert || parsed.needsTeacherReview || warningsText) {
        setBridgeFeedback({
          tone: alertCheck.hasAlert ? 'danger' : 'warning',
          text: alertCheck.hasAlert
            ? `${alertCheck.title}: ${alertCheck.reasons.join(' | ')}`
            : `Cần GV kiểm tra: ${parsed.reviewReason || warningsText || parsed.summary.mistakes}`,
        });
      }
      setShowGeminiImportBox(false);
    } catch (err) {
      setGeminiParseError(
        err instanceof Error ? err.message : 'Không đọc được kết quả JSON từ Google Gemini.'
      );
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white rounded-2xl w-full max-w-7xl h-[92vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200">
        {/* Top Modal Bar */}
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              {detail
                ? `${detail.studentName} · Lớp ${detail.className} · ${formatReadableExamTitle(detail.examTitle)}`
                : 'Kiểm tra và xác nhận bài làm'}
            </h2>
            {detail && (
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Nộp lúc {formatVnDateTime(detail.submittedAt)} · Điểm AI ban đầu:{' '}
                <strong>
                  {detail.aiScores.total !== null ? formatVnScore(detail.aiScores.total) : 'Chưa có'}
                </strong>{' '}
                · Điểm chính thức:{' '}
                <strong className="text-blue-800">
                  {detail.officialScores.total !== null
                    ? formatVnScore(detail.officialScores.total)
                    : 'Chưa xác nhận'}
                </strong>
                {detail.status === 'ai_graded_pending_review' && (
                  <span className="text-amber-700 font-semibold"> · Chờ giáo viên xác nhận</span>
                )}
                {packagedPdf && (
                  <span className="text-emerald-700 font-semibold"> · Đã lưu PDF tạm (IndexedDB)</span>
                )}
                {needsTeacherReview && (
                  <span className="text-amber-700 font-semibold">
                    {' '}
                    · Cần GV kiểm tra{reviewReason ? `: ${reviewReason}` : ''}
                  </span>
                )}
                {detail.pendingFirestoreSync && (
                  <span className="text-amber-700 font-semibold"> · Đang lưu tạm trên Drive (chờ đồng bộ Firestore)</span>
                )}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleDeleteSubmission()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 text-xs font-semibold text-red-700 hover:bg-red-100 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xóa bài nộp
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-slate-200 text-slate-600 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="w-5 h-5 animate-spin text-blue-700" />
            Đang tải chi tiết bài làm...
          </div>
        ) : !detail ? (
          <div className="p-6 text-sm text-red-700">{error || 'Không tìm thấy bài nộp.'}</div>
        ) : (
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
            {/* LEFT PANEL: Original Photos, OCR Text, Secret Rubric */}
            <div className="lg:col-span-6 border-r border-slate-200 flex flex-col overflow-hidden bg-slate-50/50">
              <div className="px-4 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['images', `Bài làm gốc (${detail.images.length})`],
                      ['ocr', 'Văn bản OCR'],
                      ['rubric', 'Hướng dẫn chấm (Mật)'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setLeftTab(key)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer whitespace-nowrap ${
                        leftTab === key
                          ? 'bg-blue-700 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Single-Button AI Grading Bar */}
              <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <Sparkles className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                    <span>Chấm tự động bằng Google Gemini ({skillCommand})</span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    {(() => {
                      const examPdfPages =
                        localExamVisual?.pageCount || detail.examVisualPdfPageCount || 0;
                      const examPdfLabel =
                        examPdfPages > 0
                          ? `PDF gốc đề & ĐA (${examPdfPages} trang)`
                          : detail.examVisualPdfUrl
                            ? 'PDF gốc đề & ĐA'
                            : 'Đề + Đáp án (LaTeX)';
                      if (imageAttachmentCount > 0 || pdfAttachmentCount > 0) {
                        return `${examPdfLabel}${imageAttachmentCount > 0 ? ` + ${imageAttachmentCount} ảnh bài làm` : ''}${pdfAttachmentCount > 0 ? ` + ${pdfAttachmentCount} PDF HS` : ''}`;
                      }
                      if (isSubmissionConfirmedStatus(detail.status)) {
                        return 'Bài đã chốt (ảnh đã dọn sau kỳ thi)';
                      }
                      return `${examPdfLabel} + Trắc nghiệm / Bài gõ`;
                    })()}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={packagingPdf || skillAutoPending || savingPendingAi}
                    onClick={() => void handleOneClickAutoGradeViaExtension()}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold whitespace-nowrap disabled:opacity-60 cursor-pointer shadow-xs"
                  >
                    {packagingPdf || skillAutoPending || savingPendingAi ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Sparkles className="w-4 h-4" />
                    )}
                    <span>
                      {packagingPdf
                        ? 'Đang gộp PDF đề & bài làm...'
                        : skillAutoPending
                          ? 'Đang gửi Gemini chấm & lấy điểm...'
                          : savingPendingAi
                            ? 'Đang lưu kết quả về Chờ xác nhận...'
                            : 'Chấm bằng AI'}
                    </span>
                  </button>
                  <label
                    className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold whitespace-nowrap ${
                      attachingExamPdf ? 'opacity-60 pointer-events-none' : 'cursor-pointer'
                    }`}
                  >
                    {attachingExamPdf ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {localExamVisual || detail.examVisualPdfUrl
                        ? 'Đổi PDF / Word gốc'
                        : 'Gắn PDF / Word gốc'}
                    </span>
                    <input
                      type="file"
                      accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                      disabled={attachingExamPdf}
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleAttachExamPdf(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>

                {bridgeFeedback && (
                  <div
                    className={`text-xs leading-relaxed px-2.5 py-2 rounded-lg border space-y-2 ${
                      bridgeFeedback.tone === 'success'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : bridgeFeedback.tone === 'danger'
                          ? 'bg-red-50 border-2 border-red-400 text-red-900 font-semibold'
                          : bridgeFeedback.tone === 'info'
                            ? 'bg-blue-50 border-blue-200 text-blue-950'
                            : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    <p>{bridgeFeedback.text}</p>
                    {bridgeFeedback.needsExtensionHelp && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={downloadingExt}
                          onClick={() => void handleDownloadExtensionFromModal()}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-amber-300 hover:bg-amber-100 text-amber-950 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                        >
                          {downloadingExt ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Puzzle className="w-3 h-3" />
                          )}
                          <span>Tải Tiện ích Chrome v{REQUIRED_EXTENSION_VERSION}</span>
                        </button>
                        <a
                          href={gemUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-700 hover:bg-blue-800 text-white text-[11px] font-bold"
                        >
                          <span>Mở Google Gemini</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {(() => {
                  const leftAlert = extractIntegrityAlert({
                    ocrWarnings: [
                      ...(detail.ocrResult?.warnings || []),
                      ...geminiOcrWarnings,
                    ],
                    mistakes: summaryMistakes,
                    questionImprovements: editableQuestions.map((q) => q.improvements),
                  });
                  if (leftAlert.hasAlert) {
                    return (
                      <div className="p-3.5 rounded-xl bg-red-50 border-2 border-red-400 text-xs text-red-950 flex items-start gap-2.5">
                        <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                        <div className="space-y-1">
                          <p className="font-bold text-red-800">{leftAlert.title}</p>
                          {leftAlert.reasons.map((w, idx) => (
                            <p key={idx} className="font-medium text-red-900 whitespace-pre-wrap">
                              • {w}
                            </p>
                          ))}
                        </div>
                      </div>
                    );
                  }
                  if (detail.ocrResult?.needsTeacherImageCheck) {
                    return (
                      <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-bold">Cảnh báo OCR – Cần giáo viên đối chiếu ảnh gốc</p>
                          {detail.ocrResult.warnings.map((w, idx) => (
                            <p key={idx} className="mt-0.5">
                              • {w}
                            </p>
                          ))}
                        </div>
                      </div>
                    );
                  }
                  return null;
                })()}

                {leftTab === 'images' && (() => {
                  const fullFiles = detail.images.filter((i) => i.questionId === 'full_submission');
                  const renderAttachmentItem = (
                    item: SubmissionDetail['images'][number],
                    labelPrefix: string
                  ) => {
                    const isImg = item.mimeType.startsWith('image/');
                    if (isImg) {
                      return (
                        <div key={item.id} className="space-y-1">
                          <p className="text-xs font-medium text-slate-500">
                            {labelPrefix} · Trang {item.pageOrder}
                          </p>
                          <ProtectedImage
                            src={item.url}
                            token={token}
                            alt={`${labelPrefix} – Trang ${item.pageOrder}`}
                            className="w-full rounded-lg border border-slate-200 object-contain bg-slate-100 max-h-[520px]"
                          />
                        </div>
                      );
                    }
                    const isPdf = item.mimeType === 'application/pdf';
                    const fallbackName =
                      item.originalName ||
                      `${detail.studentName}_${detail.examTitle}.${isPdf ? 'pdf' : 'docx'}`;
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <FileText className="w-5 h-5 text-blue-700 shrink-0" />
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-900 truncate">
                              {isPdf ? 'Tệp PDF bài làm' : 'Tệp Word bài làm'} (
                              {Math.max(1, Math.round(item.sizeBytes / 1024))} KB)
                            </p>
                            <p className="text-xs text-slate-500 truncate">{fallbackName}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void downloadProtectedFile(item.url, token, fallbackName).catch((err) =>
                              setError(
                                err instanceof Error ? err.message : 'Không thể tải tệp bài làm.'
                              )
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Tải tệp
                        </button>
                      </div>
                    );
                  };

                  return (
                    <>
                      {fullFiles.length > 0 && (
                        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                          <h4 className="text-sm font-bold text-blue-900">
                            Bài nộp trọn đề ({fullFiles.length} tệp / ảnh)
                          </h4>
                          {fullFiles.map((item) => renderAttachmentItem(item, 'Trọn bài'))}
                        </div>
                      )}

                      {mcqSummary?.isMcqSubmission && (
                        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                            <div>
                              <h4 className="text-sm font-bold text-blue-950">
                                Phần I · Trắc nghiệm ({mcqSummary.answeredCount}/{mcqSummary.totalQuestions} câu đã chọn)
                              </h4>
                              {mcqSummary.hasAnswerKey ? (
                                <p className="text-xs text-slate-600 tabular-nums mt-0.5">
                                  Đối chiếu đáp án chuẩn: Đúng{' '}
                                  <strong className="text-emerald-700">
                                    {mcqSummary.correctCount}/{mcqSummary.totalQuestions}
                                  </strong>{' '}
                                  câu
                                  {mcqSummary.totalSuggestedScore !== null && (
                                    <>
                                      {' '}
                                      · Điểm gợi ý:{' '}
                                      <strong className="text-blue-800">
                                        {formatVnScore(mcqSummary.totalSuggestedScore)}/
                                        {formatVnScore(mcqSummary.totalMaxScore)}
                                      </strong>
                                    </>
                                  )}
                                </p>
                              ) : (
                                <p className="text-xs text-slate-500 mt-0.5">
                                  Chưa tách được bảng đáp án từ hướng dẫn chấm.
                                </p>
                              )}
                            </div>

                            {mcqSummary.hasAnswerKey && (
                              <button
                                type="button"
                                onClick={handleApplyMcqKeyScores}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>Điền nhanh điểm Phần I</span>
                              </button>
                            )}
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            {mcqSummary.items.map((item) => {
                              const statusClass =
                                item.isCorrect === true
                                  ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                                  : item.isCorrect === false
                                    ? 'bg-red-50 border-red-200 text-red-950'
                                    : item.chosen
                                      ? 'bg-blue-50/70 border-blue-200 text-slate-900'
                                      : 'bg-slate-50 border-slate-200 text-slate-500';
                              return (
                                <div
                                  key={`mcq-ans-${item.number}`}
                                  className={`px-2.5 py-2 rounded-lg border text-xs tabular-nums ${statusClass}`}
                                >
                                  <div className="flex items-center justify-between gap-1 font-bold">
                                    <span>Câu {item.number}</span>
                                    <span>
                                      {item.chosen ? item.chosen : '—'}
                                      {item.isCorrect === true
                                        ? ' ✓'
                                        : item.isCorrect === false
                                          ? ' ✗'
                                          : ''}
                                    </span>
                                  </div>
                                  {item.correct && (
                                    <p className="text-[11px] opacity-80 mt-0.5">
                                      Đáp án: <strong>{item.correct}</strong>
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {QUESTION_DEFINITIONS.map((def) => {
                        const qImgs = detail.images.filter((i) => i.questionId === def.id);
                        const qTyped = detail.typedAnswers[def.id] || '';
                        const isMcqOnlySlot = Boolean(mcqSummary?.mcqOnlySlotIds.has(def.id));
                        if (isMcqOnlySlot && qImgs.length === 0) {
                          return null;
                        }
                        if (fullFiles.length > 0 && qImgs.length === 0 && !qTyped.trim()) {
                          return null;
                        }
                        const displayDefLabel = formatPostSubmissionQuestionLabel(
                          def.id,
                          def.label,
                          mcqSummary
                        );
                        return (
                          <div
                            key={def.id}
                            className="bg-white border border-slate-200 rounded-xl p-4 space-y-3"
                          >
                            <h4 className="text-sm font-bold text-slate-900">{displayDefLabel}</h4>
                            {qImgs.length === 0 && !qTyped.trim() ? (
                              <p className="text-xs text-slate-400">Học sinh bỏ trống câu này.</p>
                            ) : (
                              <>
                                {qImgs.map((img) => renderAttachmentItem(img, displayDefLabel))}
                                {!isMcqOnlySlot && qTyped.trim() && (
                                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-800">
                                    <p className="font-semibold text-slate-500 mb-1">
                                      Nội dung học sinh nhập trực tiếp:
                                    </p>
                                    <MathText text={qTyped} />
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </>
                  );
                })()}

                {leftTab === 'ocr' &&
                  QUESTION_DEFINITIONS.map((def) => {
                    const qOcr = detail.ocrResult?.byQuestion?.[def.id];
                    const displayDefLabel = formatPostSubmissionQuestionLabel(
                      def.id,
                      def.label,
                      mcqSummary
                    );
                    return (
                      <div
                        key={def.id}
                        className="bg-white border border-slate-200 rounded-xl p-4 space-y-2"
                      >
                        <div className="flex items-center justify-between">
                          <h4 className="text-sm font-bold text-slate-900">{displayDefLabel}</h4>
                          <span className="text-xs text-slate-500">{qOcr?.status || 'trống'}</span>
                        </div>
                        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-800 leading-relaxed">
                          <MathText text={qOcr?.combinedAnswer?.trim() || '(Trống)'} />
                        </div>
                      </div>
                    );
                  })}

                {leftTab === 'rubric' && (
                  <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
                    <p className="text-xs font-bold text-blue-800">
                      HƯỚNG DẪN CHẤM CHÍNH THỨC (CHỈ HIỂN THỊ CHO GIÁO VIÊN)
                    </p>
                    <div className="text-sm text-slate-800 leading-relaxed">
                      <MathText text={detail.rubricText || 'Chưa có hướng dẫn chấm cho đề này.'} />
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT PANEL: Editable Scores, Comments, Confirm & Grade History */}
            <div className="lg:col-span-6 flex flex-col overflow-hidden bg-white">
              {/* Live Score Summary Bar */}
              <div className="px-5 py-3 border-b border-slate-200 bg-blue-50/70 grid grid-cols-4 gap-2 text-center">
                <div>
                  <p className="text-xs text-slate-600">Phần I</p>
                  <p className="text-base font-bold font-mono tabular-nums text-slate-900">
                    {formatVnScore(calculatedScores.reading)}/{formatVnScore(calculatedScores.maxReading)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-600">Tự luận 1</p>
                  <p className="text-base font-bold font-mono tabular-nums text-slate-900">
                    {formatVnScore(calculatedScores.paragraph)}/{formatVnScore(calculatedScores.maxParagraph)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-600">Tự luận 2</p>
                  <p className="text-base font-bold font-mono tabular-nums text-slate-900">
                    {formatVnScore(calculatedScores.essay)}/{formatVnScore(calculatedScores.maxEssay)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-blue-800 font-semibold">Tổng (0,25)</p>
                  <p className="text-lg font-bold font-mono tabular-nums text-blue-900">
                    {formatVnScore(calculatedScores.total)}/{formatVnScore(calculatedScores.maxTotal)}
                  </p>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                {error && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                    {error}
                  </div>
                )}
                {saveMessage && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-800">
                    {saveMessage}
                  </div>
                )}
                {(() => {
                  const rightAlert = extractIntegrityAlert({
                    ocrWarnings: [
                      ...(detail.ocrResult?.warnings || []),
                      ...geminiOcrWarnings,
                    ],
                    mistakes: summaryMistakes,
                    questionImprovements: editableQuestions.map((q) => q.improvements),
                  });
                  if (!rightAlert.hasAlert) return null;
                  return (
                    <div className="p-3.5 rounded-xl bg-red-50 border-2 border-red-400 text-xs sm:text-sm text-red-950 flex items-start gap-2.5">
                      <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <p className="font-bold text-red-800">{rightAlert.title}</p>
                        {rightAlert.reasons.map((r, idx) => (
                          <p key={idx} className="text-xs font-medium text-red-900 whitespace-pre-wrap">
                            • {r}
                          </p>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* Method 2: Paste Google Gemini Result & Auto-Fill Scores */}
                <div className="border border-slate-200 rounded-xl overflow-hidden bg-slate-50/70">
                  <button
                    type="button"
                    onClick={() => setShowGeminiImportBox((prev) => !prev)}
                    className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left bg-white hover:bg-slate-50 cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-blue-900">
                      <ClipboardPaste className="w-4 h-4 text-blue-700 shrink-0" />
                      <span>Nhận kết quả từ Google Gemini (tự điền điểm & nhận xét)</span>
                    </span>
                    <span className="text-xs font-semibold text-blue-700 shrink-0">
                      {showGeminiImportBox ? 'Thu gọn' : 'Mở ô dán'}
                    </span>
                  </button>

                  {showGeminiImportBox && (
                    <div className="p-4 border-t border-slate-200 space-y-3">
                      <p className="text-xs text-slate-600 leading-relaxed">
                        Dán câu trả lời từ Google Gemini (có chứa thẻ <code className="px-1 py-0.5 bg-slate-200/70 rounded text-[11px]">&lt;GRADING_JSON&gt;...&lt;/GRADING_JSON&gt;</code> hoặc khối <code className="px-1 py-0.5 bg-slate-200/70 rounded text-[11px]">```json ... ```</code>) vào đây rồi bấm áp dụng. Sau khi điền, cô/thầy vẫn chỉnh sửa lại từng câu bình thường.
                      </p>
                      <textarea
                        rows={5}
                        value={geminiPasteText}
                        onChange={(e) => {
                          setGeminiPasteText(e.target.value);
                          if (geminiParseError) setGeminiParseError(null);
                        }}
                        placeholder={'Dán toàn bộ kết quả chấm từ Google Gemini vào đây...'}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                      {geminiParseError && (
                        <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                          {geminiParseError}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setGeminiPasteText('');
                            setGeminiParseError(null);
                          }}
                          className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700 cursor-pointer"
                        >
                          Xóa trắng
                        </button>
                        <button
                          type="button"
                          onClick={handleApplyGeminiJson}
                          className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Áp dụng điểm & nhận xét</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {editableQuestions.map((q) => {
                  const qHasAlert = isIntegrityWarningText(q.improvements);
                  const displayQuestionLabel = formatPostSubmissionQuestionLabel(
                    q.questionId,
                    q.label,
                    mcqSummary
                  );
                  return (
                  <div
                    key={q.questionId}
                    className={`rounded-xl p-4 space-y-3 border ${
                      qHasAlert
                        ? 'border-2 border-red-300 bg-red-50/30'
                        : 'border-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <h4 className="text-sm font-bold text-slate-900">{displayQuestionLabel}</h4>
                      <div className="flex items-center gap-2">
                        <label className="text-xs text-slate-600">Điểm:</label>
                        <input
                          type="number"
                          step="0.25"
                          min={0}
                          max={q.maxScore}
                          value={q.score}
                          onChange={(e) =>
                            updateQuestionField(
                              q.questionId,
                              'score',
                              Math.min(q.maxScore, Math.max(0, Number(e.target.value) || 0))
                            )
                          }
                          className="w-20 px-2.5 py-1 rounded-lg border border-slate-300 font-mono tabular-nums text-sm font-bold text-right focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                        <span className="text-xs font-mono text-slate-500">
                          / {formatVnScore(q.maxScore)}
                        </span>
                      </div>
                    </div>

                    {q.criteria.length > 0 && (
                      <div className="bg-slate-50 rounded-lg p-2.5 space-y-1.5 text-xs">
                        {q.criteria.map((c, idx) => (
                          <div key={idx} className="flex items-start justify-between gap-2">
                            <div>
                              <span className="font-semibold text-slate-800">
                                <MathText text={c.name} />:{' '}
                              </span>
                              <span className="text-slate-600">
                                <MathText text={c.comment || c.evidence} />
                              </span>
                            </div>
                            <span className="font-mono tabular-nums text-slate-700 shrink-0">
                              {formatVnScore(c.score)}/{formatVnScore(c.maxScore)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-2 text-xs">
                      <textarea
                        rows={2}
                        value={q.strengths}
                        onChange={(e) =>
                          updateQuestionField(q.questionId, 'strengths', e.target.value)
                        }
                        placeholder="Phần làm tốt..."
                        className="w-full px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-600"
                      />
                      <textarea
                        rows={2}
                        value={q.improvements}
                        onChange={(e) =>
                          updateQuestionField(q.questionId, 'improvements', e.target.value)
                        }
                        placeholder="Phần cần cải thiện..."
                        className={`w-full px-3 py-2 rounded-lg border focus:outline-none focus:ring-1 ${
                          qHasAlert
                            ? 'border-red-300 bg-red-50 text-red-950 font-medium focus:ring-red-600'
                            : 'border-slate-200 focus:ring-blue-600'
                        }`}
                      />
                      <textarea
                        rows={2}
                        value={q.suggestion}
                        onChange={(e) =>
                          updateQuestionField(q.questionId, 'suggestion', e.target.value)
                        }
                        placeholder="Gợi ý sửa cụ thể..."
                        className="w-full px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-600"
                      />
                    </div>
                  </div>
                  );
                })}

                {/* Overall Summary Feedback Sent to Student */}
                <div className="border border-slate-200 rounded-xl p-4 space-y-2.5 bg-white">
                  <h4 className="text-sm font-bold text-slate-900">
                    Nhận xét chung gửi học sinh
                  </h4>
                  <div className="grid grid-cols-1 gap-2 text-xs">
                    <textarea
                      rows={2}
                      value={summaryStrengths}
                      onChange={(e) => setSummaryStrengths(e.target.value)}
                      placeholder="Ưu điểm nổi bật của bài làm..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                    <textarea
                      rows={2}
                      value={summaryMistakes}
                      onChange={(e) => setSummaryMistakes(e.target.value)}
                      placeholder="Lỗi cần khắc phục..."
                      className={`w-full px-3 py-2 rounded-lg border focus:outline-none focus:ring-1 ${
                        isIntegrityWarningText(summaryMistakes)
                          ? 'border-red-300 bg-red-50 text-red-950 font-medium focus:ring-red-600'
                          : 'border-slate-200 focus:ring-blue-600'
                      }`}
                    />
                    <textarea
                      rows={2}
                      value={summarySuggestions}
                      onChange={(e) => setSummarySuggestions(e.target.value)}
                      placeholder="Định hướng ôn tập tiếp theo..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                    <textarea
                      rows={2}
                      value={summaryEncouragement}
                      onChange={(e) => setSummaryEncouragement(e.target.value)}
                      placeholder="Lời động viên học sinh..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </div>
                </div>

                {/* Teacher Private Note & Adjustment Reason */}
                <div className="border border-slate-200 rounded-xl p-4 space-y-3 bg-slate-50/70">
                  <h4 className="text-sm font-bold text-slate-900">
                    Xác nhận & Ghi chú riêng của giáo viên
                  </h4>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      Lý do điều chỉnh điểm (nếu khác điểm AI ban đầu)
                    </label>
                    <input
                      type="text"
                      value={adjustmentReason}
                      onChange={(e) => setAdjustmentReason(e.target.value)}
                      placeholder="Ví dụ: Đọc ảnh gốc bài giải câu 3 rõ bước biến đổi hơn bản OCR..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      Ghi chú riêng của giáo viên (học sinh không nhìn thấy)
                    </label>
                    <textarea
                      rows={2}
                      value={privateNote}
                      onChange={(e) => setPrivateNote(e.target.value)}
                      placeholder="Ghi chú theo dõi học sinh..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
                    />
                  </div>
                </div>

                {/* Grade History */}
                {history.length > 0 && (
                  <div className="border border-slate-200 rounded-xl p-4 space-y-2">
                    <h4 className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                      <History className="w-4 h-4 text-slate-500" />
                      Lịch sử chấm và điều chỉnh điểm
                    </h4>
                    <div className="divide-y divide-slate-100 text-xs">
                      {history.map((h) => (
                        <div key={h.id} className="py-2 flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold text-slate-800">
                              {h.actor} · {h.action}
                            </p>
                            {h.reason && <p className="text-slate-600 mt-0.5">{h.reason}</p>}
                          </div>
                          <div className="text-right font-mono tabular-nums shrink-0 text-slate-600">
                            <p>
                              {h.newOfficialTotal !== null
                                ? `Chính thức: ${formatVnScore(h.newOfficialTotal)}`
                                : h.aiTotal !== null
                                  ? `AI: ${formatVnScore(h.aiTotal)}`
                                  : ''}
                            </p>
                            <p className="text-[11px] text-slate-400">
                              {formatVnDateTime(h.createdAt)}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Sticky Bottom Confirm Bar */}
              <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2.5">
                <p className="text-xs text-slate-500">
                  Học sinh chỉ xem được điểm sau khi cô/thầy bấm Xác nhận &amp; Công bố.
                </p>
                <div className="flex flex-wrap items-center gap-2 ml-auto">
                  <button
                    type="button"
                    disabled={saving || savingPendingAi}
                    onClick={() => void handleSaveAiPendingReview()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-950 text-xs sm:text-sm font-bold disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {savingPendingAi ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Sparkles className="w-4 h-4 text-amber-700" />
                    )}
                    <span>Lưu điểm AI (Chờ xác nhận)</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving || savingPendingAi}
                    onClick={() => void handleConfirmGrades()}
                    className="inline-flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {saving ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>XÁC NHẬN &amp; CÔNG BỐ ĐIỂM</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
