import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  Loader2,
  Play,
  RotateCcw,
  SkipForward,
  Sparkles,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import type { SubmissionDetail } from '../../types.ts';
import { apiJson } from '../../lib/api.ts';
import {
  formatVnScore,
  getTempGradingPdf,
  saveTempGradingPdf,
} from '../../lib/draftDb.ts';
import {
  blobToDataUrl,
  buildSubmissionPdfPackage,
  enforceHandwrittenEssayRule,
  extractIntegrityAlert,
  getSavedGeminiGemUrl,
  getSavedGeminiSkillCommand,
  parseGeminiManualResultJson,
  probeGeminiExtensionInfo,
  REQUIRED_EXTENSION_VERSION,
  type StitchedPdfPackageResult,
} from '../../lib/geminiManualBridge.ts';
import { evaluateMcqSubmission } from '../../lib/mcqSubmissionParser.ts';

const PDF_PACKAGE_VERSION = 5;
const START_ACK_TIMEOUT_MS = 25_000;
const ITEM_GRADING_TIMEOUT_MS = 240_000;
const INTER_ITEM_DELAY_MS = 2_500;

export interface BatchAiCandidate {
  id: string;
  student_name: string;
  class_name: string;
  exam_id: string;
  exam_title: string;
}

type QueueItemStatus =
  | 'pending'
  | 'packaging'
  | 'grading'
  | 'saving'
  | 'done'
  | 'error'
  | 'skipped';

interface QueueItemState {
  candidate: BatchAiCandidate;
  status: QueueItemStatus;
  message: string;
  scoreTotal?: number;
  maxScoreTotal?: number;
  needsTeacherReview?: boolean;
  hasAlert?: boolean;
  alertText?: string | null;
  reviewReason?: string | null;
  error?: string;
}

interface BatchAiGradingPanelProps {
  token: string;
  candidates: BatchAiCandidate[];
  runKey: number;
  isReviewModalOpen: boolean;
  onSubmissionGraded: () => void;
  onOpenSubmission: (submissionId: string) => void;
  onViewPendingReview: () => void;
  onRunningChange?: (running: boolean) => void;
  onClose: () => void;
}

function buildInitialItems(candidates: BatchAiCandidate[]): QueueItemState[] {
  return candidates.map((candidate) => ({
    candidate,
    status: 'pending',
    message: 'Đang chờ đến lượt',
  }));
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}p${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function BatchAiGradingPanel({
  token,
  candidates,
  runKey,
  isReviewModalOpen,
  onSubmissionGraded,
  onOpenSubmission,
  onViewPendingReview,
  onRunningChange,
  onClose,
}: BatchAiGradingPanelProps) {
  const [items, setItems] = useState<QueueItemState[]>(() => buildInitialItems(candidates));
  const [running, setRunning] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [bannerNote, setBannerNote] = useState<{
    tone: 'info' | 'success' | 'warning' | 'danger';
    text: string;
  } | null>(null);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onSubmissionGradedRef = useRef(onSubmissionGraded);
  onSubmissionGradedRef.current = onSubmissionGraded;
  const onRunningChangeRef = useRef(onRunningChange);
  onRunningChangeRef.current = onRunningChange;

  const isRunningRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const activeJobIdRef = useRef<string | null>(null);
  const activeCancelResolverRef = useRef<((mode: 'skip' | 'stop') => void) | null>(null);
  const handledRunKeyRef = useRef<number>(-1);
  const itemsRef = useRef<QueueItemState[]>(items);
  itemsRef.current = items;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRequestedRef.current = true;
      if (activeJobIdRef.current) {
        window.postMessage(
          {
            source: 'TOAN_THCS_APP',
            type: 'CANCEL_MATH_GRADING',
            jobId: activeJobIdRef.current,
            error: 'Đã đóng hàng đợi chấm AI.',
          },
          '*'
        );
      }
      if (activeCancelResolverRef.current) {
        activeCancelResolverRef.current('stop');
        activeCancelResolverRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!running || activeIndex === null) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [running, activeIndex]);

  const updateItem = useCallback((index: number, patch: Partial<QueueItemState>) => {
    setItems((prev) => {
      if (index < 0 || index >= prev.length) return prev;
      const next = [...prev];
      next[index] = { ...next[index], ...patch };
      itemsRef.current = next;
      return next;
    });
  }, []);

  const getOrBuildPdf = useCallback(async (detail: SubmissionDetail): Promise<StitchedPdfPackageResult> => {
    try {
      const cached = await getTempGradingPdf(detail.id);
      if (cached && cached.blob.size > 1000 && cached.packageVersion === PDF_PACKAGE_VERSION) {
        return {
          blob: cached.blob,
          dataUrl: await blobToDataUrl(cached.blob),
          fileName: cached.fileName,
          pageCount: cached.pageCount,
          photoCount: cached.photoCount,
          rotatedCount: cached.rotatedCount,
          mergedPdfCount: cached.mergedPdfCount,
        };
      }
    } catch {
      // Fallback to building fresh PDF package
    }

    const built = await buildSubmissionPdfPackage(detail, tokenRef.current);
    await saveTempGradingPdf({
      submissionId: detail.id,
      blob: built.blob,
      fileName: built.fileName,
      pageCount: built.pageCount,
      photoCount: built.photoCount,
      rotatedCount: built.rotatedCount,
      mergedPdfCount: built.mergedPdfCount,
      packageVersion: PDF_PACKAGE_VERSION,
    }).catch(() => undefined);
    return built;
  }, []);

  const runSingleViaExtension = useCallback(
    (params: {
      index: number;
      jobId: string;
      detail: SubmissionDetail;
      pdfPkg: StitchedPdfPackageResult;
      gemUrl: string;
      skillCommand: string;
    }): Promise<{ kind: 'result'; rawText: string } | { kind: 'cancelled'; mode: 'skip' | 'stop' }> => {
      const { index, jobId, detail, pdfPkg, gemUrl, skillCommand } = params;
      const mcqSummary = evaluateMcqSubmission({
        typedAnswers: detail.typedAnswers,
        mcqAnswers: detail.mcqAnswers,
        examFullText: detail.examFullText,
        rubricText: detail.rubricText,
      });

      return new Promise((resolve, reject) => {
        let settled = false;
        let startTimer: number | null = null;
        let overallTimer: number | null = null;

        const cleanup = () => {
          if (startTimer !== null) {
            window.clearTimeout(startTimer);
            startTimer = null;
          }
          if (overallTimer !== null) {
            window.clearTimeout(overallTimer);
            overallTimer = null;
          }
          window.removeEventListener('message', onMsg);
          if (activeJobIdRef.current === jobId) {
            activeJobIdRef.current = null;
          }
          if (activeCancelResolverRef.current === cancelCurrent) {
            activeCancelResolverRef.current = null;
          }
        };

        const cancelCurrent = (mode: 'skip' | 'stop') => {
          if (settled) return;
          settled = true;
          window.postMessage(
            {
              source: 'TOAN_THCS_APP',
              type: 'CANCEL_MATH_GRADING',
              jobId,
              error: mode === 'skip' ? 'Giáo viên bỏ qua bài này trong hàng đợi.' : 'Giáo viên đã dừng hàng đợi.',
            },
            '*'
          );
          cleanup();
          resolve({ kind: 'cancelled', mode });
        };

        const onMsg = (event: MessageEvent) => {
          if (settled || event.source !== window) return;
          const d = event.data;
          if (!d || typeof d !== 'object' || d.source !== 'TOAN_THCS_EXT') return;
          if (d.jobId !== jobId) return;

          if (d.type === 'JOB_STARTED') {
            if (startTimer !== null) {
              window.clearTimeout(startTimer);
              startTimer = null;
            }
            if (d.queued) {
              updateItem(index, {
                status: 'grading',
                message: `Đang chờ slot tiện ích (#${d.queuePosition || 1})...`,
              });
            }
            return;
          }

          if (d.type === 'JOB_START_FAILED') {
            settled = true;
            cleanup();
            reject(new Error(String(d.error || 'Không khởi động được tiện ích Chrome.')));
            return;
          }

          if (d.type === 'MATH_GRADING_PROGRESS') {
            if (typeof d.message === 'string' && d.message.trim()) {
              updateItem(index, { status: 'grading', message: d.message.trim() });
            }
            return;
          }

          if (d.type === 'MATH_GRADING_ERROR') {
            settled = true;
            cleanup();
            reject(new Error(String(d.error || 'Tác vụ chấm tự động trên Gemini bị lỗi.')));
            return;
          }

          if (d.type === 'MATH_GRADING_RESULT') {
            settled = true;
            cleanup();
            resolve({ kind: 'result', rawText: String(d.rawText || '') });
          }
        };

        activeJobIdRef.current = jobId;
        activeCancelResolverRef.current = cancelCurrent;
        window.addEventListener('message', onMsg);

        startTimer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new Error(
              'Tiện ích chưa phản hồi để mở tab Gemini (hãy bấm F5 tải lại trang hoặc kiểm tra tiện ích Chrome).'
            )
          );
        }, START_ACK_TIMEOUT_MS);

        overallTimer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          window.postMessage(
            {
              source: 'TOAN_THCS_APP',
              type: 'CANCEL_MATH_GRADING',
              jobId,
              error: 'Quá thời gian chờ Gemini trả kết quả (4 phút).',
            },
            '*'
          );
          cleanup();
          reject(new Error('Quá thời gian chờ Gemini phản hồi (4 phút) — đã tự chuyển sang bài tiếp theo.'));
        }, ITEM_GRADING_TIMEOUT_MS);

        window.postMessage(
          {
            source: 'TOAN_THCS_APP',
            type: 'START_MATH_GRADING',
            jobId,
            submissionId: detail.id,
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
      });
    },
    [updateItem]
  );

  const startQueue = useCallback(
    async (targetIndices?: number[]) => {
      if (isRunningRef.current) return;
      const snapshot = itemsRef.current;
      const indicesToRun =
        targetIndices ??
        snapshot
          .map((item, idx) => (item.status === 'pending' ? idx : -1))
          .filter((idx) => idx >= 0);

      if (indicesToRun.length === 0) {
        setBannerNote({
          tone: 'info',
          text: 'Không còn bài nào cần chấm trong hàng đợi.',
        });
        return;
      }

      isRunningRef.current = true;
      stopRequestedRef.current = false;
      setRunning(true);
      onRunningChangeRef.current?.(true);
      setBannerNote({
        tone: 'info',
        text: 'Đang kiểm tra kết nối tiện ích Chrome Toán THCS...',
      });

      const extInfo = await probeGeminiExtensionInfo(1500);
      if (!mountedRef.current || stopRequestedRef.current) {
        isRunningRef.current = false;
        setRunning(false);
        setActiveIndex(null);
        onRunningChangeRef.current?.(false);
        return;
      }

      if (!extInfo.ready) {
        isRunningRef.current = false;
        setRunning(false);
        setActiveIndex(null);
        onRunningChangeRef.current?.(false);
        setBannerNote({
          tone: 'warning',
          text: `Chưa phát hiện tiện ích Chrome Toán THCS (v${REQUIRED_EXTENSION_VERSION}) trên trình duyệt này. Vui lòng bật/cài tiện ích rồi bấm "Chạy tiếp".`,
        });
        return;
      }

      const gemUrl = getSavedGeminiGemUrl();
      const skillCommand = getSavedGeminiSkillCommand();
      let doneCount = 0;
      let errorCount = 0;
      let skippedCount = 0;
      let stoppedEarly = false;

      setBannerNote({
        tone: 'info',
        text: `Đang chạy hàng đợi ${indicesToRun.length} bài qua Gemini (${skillCommand}${extInfo.version ? ` · Tiện ích v${extInfo.version}` : ''}). Điểm chấm xong sẽ tự lưu về "Chờ giáo viên xác nhận".`,
      });

      for (let pos = 0; pos < indicesToRun.length; pos += 1) {
        const idx = indicesToRun[pos];
        const candidate = itemsRef.current[idx]?.candidate;
        if (!candidate) continue;

        if (stopRequestedRef.current || !mountedRef.current) {
          stoppedEarly = true;
          break;
        }

        setActiveIndex(idx);
        updateItem(idx, {
          status: 'packaging',
          error: undefined,
          message: 'Đang tải bài làm & đóng gói PDF trọn bộ...',
        });

        try {
          const detailRes = await apiJson<{ submission: SubmissionDetail }>(
            `/api/teacher/submissions/${encodeURIComponent(candidate.id)}`,
            {},
            tokenRef.current
          );
          if (stopRequestedRef.current || !mountedRef.current) {
            updateItem(idx, { status: 'pending', message: 'Đã tạm dừng' });
            stoppedEarly = true;
            break;
          }

          const pdfPkg = await getOrBuildPdf(detailRes.submission);
          if (stopRequestedRef.current || !mountedRef.current) {
            updateItem(idx, { status: 'pending', message: 'Đã tạm dừng' });
            stoppedEarly = true;
            break;
          }

          updateItem(idx, {
            status: 'grading',
            message: `Đã gửi PDF (${pdfPkg.pageCount} trang) sang Gemini — đang chờ AI chấm...`,
          });

          const jobId = `batch_${candidate.id}_${Date.now()}_${idx}`;
          const outcome = await runSingleViaExtension({
            index: idx,
            jobId,
            detail: detailRes.submission,
            pdfPkg,
            gemUrl,
            skillCommand,
          });

          if (outcome.kind === 'cancelled') {
            if (outcome.mode === 'stop' || stopRequestedRef.current) {
              updateItem(idx, { status: 'pending', message: 'Đã tạm dừng' });
              stoppedEarly = true;
              break;
            }
            skippedCount += 1;
            updateItem(idx, {
              status: 'skipped',
              message: 'Đã bỏ qua bài này',
            });
            continue;
          }

          updateItem(idx, {
            status: 'saving',
            message: 'Đã nhận điểm từ Gemini — đang tự lưu về "Chờ xác nhận"...',
          });

          const parsed = enforceHandwrittenEssayRule(
            parseGeminiManualResultJson(outcome.rawText),
            detailRes.submission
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

          await apiJson(
            `/api/teacher/submissions/${encodeURIComponent(candidate.id)}/ai-grade`,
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
          );

          doneCount += 1;
          updateItem(idx, {
            status: 'done',
            scoreTotal: parsed.scores.total,
            maxScoreTotal: parsed.maxScores.total,
            needsTeacherReview: resolvedNeedsReview,
            hasAlert: alertCheck.hasAlert,
            alertText: alertCheck.hasAlert ? alertCheck.title : null,
            reviewReason: resolvedReviewReason,
            message: resolvedReviewReason
              ? `Đã lưu Chờ xác nhận · Lưu ý: ${resolvedReviewReason}`
              : 'Đã lưu về "Chờ giáo viên xác nhận"',
          });
          onSubmissionGradedRef.current();
        } catch (err) {
          errorCount += 1;
          const errMsg =
            err instanceof Error ? err.message : 'Lỗi không xác định khi chấm bài này.';
          updateItem(idx, {
            status: 'error',
            error: errMsg,
            message: errMsg,
          });
        }

        if (pos < indicesToRun.length - 1 && !stopRequestedRef.current && mountedRef.current) {
          await new Promise<void>((resolve) => {
            const t = window.setTimeout(resolve, INTER_ITEM_DELAY_MS);
            if (stopRequestedRef.current) {
              window.clearTimeout(t);
              resolve();
            }
          });
        }
      }

      if (!mountedRef.current) return;
      isRunningRef.current = false;
      setRunning(false);
      setActiveIndex(null);
      onRunningChangeRef.current?.(false);

      if (stoppedEarly) {
        setBannerNote({
          tone: 'warning',
          text: `Đã dừng hàng đợi: xong ${doneCount} bài${skippedCount > 0 ? `, bỏ qua ${skippedCount}` : ''}${errorCount > 0 ? `, lỗi ${errorCount}` : ''}. Các bài đã chấm xong đã được lưu an toàn về "Chờ giáo viên xác nhận".`,
        });
      } else if (errorCount > 0) {
        setBannerNote({
          tone: 'warning',
          text: `Hoàn tất hàng đợi: đã tự lưu ${doneCount}/${indicesToRun.length} bài về "Chờ xác nhận"${skippedCount > 0 ? `, bỏ qua ${skippedCount}` : ''}, có ${errorCount} bài lỗi (bấm "Chạy lại bài lỗi" hoặc mở từng bài để kiểm tra).`,
        });
      } else {
        setBannerNote({
          tone: 'success',
          text: `Hoàn tất! Đã chấm xong ${doneCount} bài${skippedCount > 0 ? ` (bỏ qua ${skippedCount})` : ''} và tự động lưu về "Chờ giáo viên xác nhận". Cô/thầy vào duyệt & bấm xác nhận công bố điểm.`,
        });
      }
    },
    [getOrBuildPdf, runSingleViaExtension, updateItem]
  );

  // Reset & auto-start whenever teacher clicks "AI chấm tất cả" (new runKey)
  useEffect(() => {
    if (handledRunKeyRef.current === runKey) return;
    handledRunKeyRef.current = runKey;
    const fresh = buildInitialItems(candidates);
    itemsRef.current = fresh;
    setItems(fresh);
    setActiveIndex(null);
    setBannerNote(null);
    if (candidates.length > 0) {
      void startQueue(fresh.map((_, i) => i));
    }
  }, [runKey, candidates, startQueue]);

  const handleStop = () => {
    stopRequestedRef.current = true;
    if (activeCancelResolverRef.current) {
      activeCancelResolverRef.current('stop');
      activeCancelResolverRef.current = null;
    }
  };

  const handleSkipCurrent = () => {
    if (activeCancelResolverRef.current) {
      activeCancelResolverRef.current('skip');
      activeCancelResolverRef.current = null;
    }
  };

  const handleRetryFailed = () => {
    const failedIndices = itemsRef.current
      .map((it, idx) => (it.status === 'error' || it.status === 'skipped' ? idx : -1))
      .filter((idx) => idx >= 0);
    if (failedIndices.length === 0) return;
    for (const idx of failedIndices) {
      updateItem(idx, { status: 'pending', error: undefined, message: 'Đang chờ chạy lại' });
    }
    void startQueue(failedIndices);
  };

  const handleResumePending = () => {
    const pendingIndices = itemsRef.current
      .map((it, idx) => (it.status === 'pending' ? idx : -1))
      .filter((idx) => idx >= 0);
    if (pendingIndices.length === 0) return;
    void startQueue(pendingIndices);
  };

  const stats = useMemo(() => {
    let done = 0;
    let error = 0;
    let skipped = 0;
    let pending = 0;
    let attention = 0;
    for (const it of items) {
      if (it.status === 'done') {
        done += 1;
        if (it.hasAlert || it.needsTeacherReview) attention += 1;
      } else if (it.status === 'error') {
        error += 1;
      } else if (it.status === 'skipped') {
        skipped += 1;
      } else if (it.status === 'pending') {
        pending += 1;
      }
    }
    const processed = done + error + skipped;
    const total = items.length;
    const percent = total > 0 ? Math.round((processed / total) * 100) : 0;
    return { done, error, skipped, pending, attention, processed, total, percent };
  }, [items]);

  const activeItem = activeIndex !== null ? items[activeIndex] ?? null : null;

  return (
    <div className="bg-white border-2 border-blue-200 rounded-2xl overflow-hidden shadow-sm">
      <div className="px-4 py-3.5 bg-blue-50 border-b border-blue-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <Loader2 className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
            ) : (
              <Sparkles className="w-4 h-4 text-blue-700 shrink-0" />
            )}
            <h3 className="text-sm font-bold text-blue-950">
              Hàng đợi AI chấm tự động ({stats.processed}/{stats.total})
            </h3>
            <span className="text-xs font-semibold text-emerald-800 tabular-nums">
              Đã lưu: {stats.done}
            </span>
            {stats.attention > 0 && (
              <span className="text-xs font-semibold text-amber-800 tabular-nums">
                Cần lưu ý: {stats.attention}
              </span>
            )}
            {stats.error > 0 && (
              <span className="text-xs font-semibold text-red-700 tabular-nums">
                Lỗi: {stats.error}
              </span>
            )}
            {stats.pending > 0 && (
              <span className="text-xs text-slate-600 tabular-nums">
                Còn chờ: {stats.pending}
              </span>
            )}
          </div>
          <p className="text-xs text-blue-900/80 mt-0.5">
            AI tự chấm lần lượt từng bài qua Gemini và đưa điểm về trạng thái &ldquo;Chờ giáo viên xác nhận&rdquo;. Giữ mở tab này khi hàng đợi đang chạy.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {running ? (
            <>
              <button
                type="button"
                onClick={handleSkipCurrent}
                disabled={activeIndex === null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <SkipForward className="w-3.5 h-3.5" />
                <span>Bỏ qua bài này</span>
              </button>
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Dừng hàng đợi</span>
              </button>
            </>
          ) : (
            <>
              {stats.pending > 0 && (
                <button
                  type="button"
                  onClick={handleResumePending}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Chạy tiếp ({stats.pending})</span>
                </button>
              )}
              {(stats.error > 0 || stats.skipped > 0) && (
                <button
                  type="button"
                  onClick={handleRetryFailed}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Chạy lại lỗi/bỏ qua ({stats.error + stats.skipped})</span>
                </button>
              )}
              {stats.done > 0 && (
                <button
                  type="button"
                  onClick={onViewPendingReview}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Xem bài chờ xác nhận</span>
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 text-xs font-semibold cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>Đóng</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Progress Bar */}
      <div className="h-1.5 bg-blue-100 w-full">
        <div
          className="h-full bg-blue-600 transition-all duration-300"
          style={{ width: `${stats.percent}%` }}
        />
      </div>

      <div className="p-4 space-y-3">
        {isReviewModalOpen && running && (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span>
              Bạn đang mở cửa sổ xem một bài trong khi hàng đợi AI đang chạy. Có thể tiếp tục duyệt &amp; xác nhận bình thường, chỉ tránh bấm nút &ldquo;Chấm bằng AI&rdquo; riêng trong cửa sổ đó để khỏi trùng tab Gemini.
            </span>
          </div>
        )}

        {bannerNote && (
          <div
            className={`px-3 py-2 rounded-xl border text-xs font-medium flex items-start gap-2 ${
              bannerNote.tone === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : bannerNote.tone === 'warning'
                  ? 'bg-amber-50 border-amber-300 text-amber-950'
                  : bannerNote.tone === 'danger'
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : 'bg-slate-50 border-slate-200 text-slate-800'
            }`}
          >
            {bannerNote.tone === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            ) : bannerNote.tone === 'warning' || bannerNote.tone === 'danger' ? (
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            ) : (
              <Sparkles className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
            )}
            <span>{bannerNote.text}</span>
          </div>
        )}

        {running && activeItem && (
          <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold text-blue-950">
                Đang chấm bài {(activeIndex ?? 0) + 1}/{stats.total}:{' '}
                {activeItem.candidate.student_name} ({activeItem.candidate.class_name}) ·{' '}
                {activeItem.candidate.exam_title}
              </p>
              <p className="text-xs text-blue-900 mt-0.5 break-words">{activeItem.message}</p>
            </div>
            <span className="inline-flex items-center gap-1 text-xs font-mono font-semibold text-blue-800 tabular-nums shrink-0">
              <Clock className="w-3.5 h-3.5" />
              {formatElapsed(elapsedSec)}
            </span>
          </div>
        )}

        <div className="max-h-72 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
          {items.map((item, idx) => {
            const isCurrent = activeIndex === idx && running;
            return (
              <div
                key={item.candidate.id}
                className={`px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
                  isCurrent
                    ? 'bg-blue-50/80'
                    : item.status === 'error'
                      ? 'bg-red-50/50'
                      : item.status === 'done'
                        ? item.hasAlert
                          ? 'bg-red-50/35'
                          : item.needsTeacherReview
                            ? 'bg-amber-50/45'
                            : 'bg-emerald-50/25'
                        : 'bg-white'
                }`}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <span className="w-5 text-center font-mono text-slate-400 tabular-nums shrink-0 pt-0.5">
                    {idx + 1}
                  </span>
                  <div className="shrink-0 pt-0.5">
                    {item.status === 'done' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    ) : item.status === 'error' ? (
                      <XCircle className="w-4 h-4 text-red-600" />
                    ) : item.status === 'skipped' ? (
                      <SkipForward className="w-4 h-4 text-slate-500" />
                    ) : item.status === 'packaging' ||
                      item.status === 'grading' ||
                      item.status === 'saving' ? (
                      <Loader2 className="w-4 h-4 text-blue-600 animate-spin" />
                    ) : (
                      <Clock className="w-4 h-4 text-slate-300" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900 truncate">
                      {item.candidate.student_name}{' '}
                      <span className="font-normal text-slate-500">
                        ({item.candidate.class_name}) · {item.candidate.exam_title}
                      </span>
                    </p>
                    <p
                      className={`mt-0.5 break-words ${
                        item.status === 'error'
                          ? 'text-red-700'
                          : item.status === 'done'
                            ? item.hasAlert
                              ? 'text-red-700 font-medium'
                              : item.needsTeacherReview
                                ? 'text-amber-800'
                                : 'text-emerald-700'
                            : 'text-slate-600'
                      }`}
                    >
                      {item.status === 'done' && item.scoreTotal !== undefined ? (
                        <>
                          <strong className="tabular-nums">
                            {formatVnScore(item.scoreTotal)}/
                            {formatVnScore(item.maxScoreTotal ?? 10)}đ
                          </strong>{' '}
                          — {item.alertText ? `${item.alertText} · ` : ''}
                          {item.message}
                        </>
                      ) : (
                        item.message
                      )}
                    </p>
                  </div>
                </div>

                {(item.status === 'done' || item.status === 'error' || item.status === 'skipped') && (
                  <button
                    type="button"
                    onClick={() => onOpenSubmission(item.candidate.id)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer self-end sm:self-center ${
                      item.status === 'done'
                        ? 'bg-amber-600 hover:bg-amber-700 text-white'
                        : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                    }`}
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>{item.status === 'done' ? 'Xem & xác nhận' : 'Mở bài'}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
