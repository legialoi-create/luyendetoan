import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FileText,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import type { SubmissionDetail } from '../../types.ts';
import { QUESTION_DEFINITIONS } from '../../types.ts';
import { apiJson, downloadProtectedFile } from '../../lib/api.ts';
import { formatVnDateTime, formatVnScore, type StudentReceiptRecord } from '../../lib/draftDb.ts';
import { extractIntegrityAlert, isIntegrityWarningText } from '../../lib/geminiManualBridge.ts';
import { ProtectedImage } from '../common/ProtectedImage.tsx';
import { MathText } from '../common/MathText.tsx';
import { formatReadableExamTitle } from '../../lib/examFormatter.ts';
import {
  evaluateMcqSubmission,
  formatPostSubmissionQuestionLabel,
} from '../../lib/mcqSubmissionParser.ts';

interface StudentResultViewProps {
  receipt: StudentReceiptRecord;
  onDoAnotherExam: () => void;
}

const PROGRESS_STEPS = [
  { step: 1, label: 'BƯỚC 1: Đang đọc chữ viết tay.' },
  { step: 2, label: 'BƯỚC 2: Đang tái tạo nội dung bài làm.' },
  { step: 3, label: 'BƯỚC 3: AI đang chấm bài.' },
  { step: 4, label: 'BƯỚC 4: Đang tạo nhận xét.' },
  { step: 5, label: 'BƯỚC 5: Hoàn thành.' },
];

export function StudentResultView({ receipt, onDoAnotherExam }: StudentResultViewProps) {
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'feedback' | 'submission' | 'ocr'>('feedback');
  const [zoomImgUrl, setZoomImgUrl] = useState<{ src: string; alt: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    let timerId: number | null = null;

    async function poll() {
      try {
        const res = await apiJson<{ submission: SubmissionDetail }>(
          `/api/public/submissions/${encodeURIComponent(receipt.submissionId)}`,
          {},
          receipt.accessToken
        );
        if (!active) return;
        setSubmission(res.submission);
        if (!res.submission.teacherAdjustedResult && !res.submission.aiResult) {
          setActiveTab('submission');
        } else {
          setActiveTab((prev) => (prev === 'submission' ? 'feedback' : prev));
        }
        setLoading(false);

        const inProgress =
          res.submission.status === 'pending_ocr' ||
          res.submission.status === 'ocr_processing' ||
          res.submission.status === 'reconstructing' ||
          res.submission.status === 'grading' ||
          res.submission.status === 'generating_feedback';

        if (inProgress) {
          timerId = window.setTimeout(poll, 2200);
        }
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Không thể tải kết quả bài làm.');
        setLoading(false);
      }
    }

    void poll();
    return () => {
      active = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [receipt.submissionId, receipt.accessToken, refreshTick]);

  const mcqSummary = useMemo(() => {
    if (!submission) return null;
    const gradingQs = (submission.teacherAdjustedResult || submission.aiResult)?.questions;
    const readingBucketMaxScores: Partial<
      Record<'reading_1' | 'reading_2' | 'reading_3' | 'reading_4', number>
    > = {};
    for (const q of gradingQs || []) {
      if (
        q.questionId === 'reading_1' ||
        q.questionId === 'reading_2' ||
        q.questionId === 'reading_3' ||
        q.questionId === 'reading_4'
      ) {
        readingBucketMaxScores[q.questionId] = Number(q.maxScore) || 1.0;
      }
    }
    return evaluateMcqSubmission({
      typedAnswers: submission.typedAnswers,
      examFullText: submission.examFullText,
      readingBucketMaxScores,
    });
  }, [submission]);

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-16 text-center space-y-3">
        <Loader2 className="w-8 h-8 animate-spin text-blue-700 mx-auto" />
        <p className="text-sm text-slate-600">Đang tải thông tin bài làm của em...</p>
      </div>
    );
  }

  if (error || !submission) {
    return (
      <div className="max-w-xl mx-auto px-4 py-12 space-y-4">
        <div className="p-5 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm">
          {error || 'Không tìm thấy bài nộp.'}
        </div>
        <button
          type="button"
          onClick={onDoAnotherExam}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 text-white text-sm font-semibold cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Quay về trang chủ
        </button>
      </div>
    );
  }

  const isProcessing =
    submission.status === 'pending_ocr' ||
    submission.status === 'ocr_processing' ||
    submission.status === 'reconstructing' ||
    submission.status === 'grading' ||
    submission.status === 'generating_feedback';

  if (isProcessing) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-12">
        <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-6">
          <div className="space-y-1">
            <p className="text-xs font-semibold text-blue-700">Trường THCS Nam Cửa Việt</p>
            <h2 className="text-xl font-bold text-slate-900">
              Hệ thống đang đọc chữ viết và chấm bài của em
            </h2>
            <p className="text-sm text-slate-500">
              {submission.studentName} · Lớp {submission.className} · {formatReadableExamTitle(submission.examTitle)}
            </p>
          </div>

          <div className="space-y-3">
            {PROGRESS_STEPS.map((st) => {
              const done = submission.progressStep > st.step;
              const current = submission.progressStep === st.step;
              return (
                <div
                  key={st.step}
                  className={`flex items-center gap-3 p-3.5 rounded-xl border ${
                    current
                      ? 'bg-blue-50 border-blue-200 text-blue-900 font-semibold'
                      : done
                        ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                        : 'bg-slate-50 border-slate-100 text-slate-400'
                  }`}
                >
                  {done ? (
                    <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                  ) : current ? (
                    <Loader2 className="w-5 h-5 text-blue-700 animate-spin shrink-0" />
                  ) : (
                    <span className="w-5 h-5 rounded-full border border-slate-300 shrink-0" />
                  )}
                  <span className="text-sm">{st.label}</span>
                </div>
              );
            })}
          </div>

          <p className="text-xs text-slate-500">
            Bài nộp của em đã được lưu an toàn trên máy chủ và khóa chỉnh sửa. Quá trình nhận diện
            chữ viết tay và chấm chi tiết từng câu thường mất khoảng 20–45 giây.
          </p>
        </div>
      </div>
    );
  }

  const activeGrading = submission.teacherAdjustedResult || submission.aiResult;
  const isConfirmed = submission.status === 'confirmed';

  const integrityAlert = extractIntegrityAlert({
    ocrWarnings: [
      ...(submission.ocrResult?.warnings || []),
      ...(activeGrading?.ocr?.warnings || []),
    ],
    mistakes: activeGrading?.summary?.mistakes,
    questionImprovements: activeGrading?.questions?.map((q) => q.improvements),
  });

  const dynamicMaxScores = (() => {
    const qs = activeGrading?.questions || [];
    if (qs.length === 0) {
      return { reading: 4.0, paragraph: 2.0, essay: 4.0, total: 10.0 };
    }
    const maxReading =
      Math.round(
        qs
          .filter((q) => q.questionId.startsWith('reading_'))
          .reduce((sum, q) => sum + (Number(q.maxScore) || 0), 0) * 100
      ) / 100;
    const maxParagraph =
      Math.round(
        (qs.find((q) => q.questionId === 'writing_paragraph')?.maxScore ?? 0) * 100
      ) / 100;
    const maxEssay =
      Math.round((qs.find((q) => q.questionId === 'writing_essay')?.maxScore ?? 0) * 100) / 100;
    const maxTotal =
      Math.round((maxReading + maxParagraph + maxEssay) * 100) / 100 || 10.0;
    return { reading: maxReading, paragraph: maxParagraph, essay: maxEssay, total: maxTotal };
  })();

  return (
    <div className="max-w-5xl mx-auto px-3.5 sm:px-6 py-5 sm:py-8 space-y-5 sm:space-y-6">
      {/* Official Result Sheet Header (Section K) */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-8 space-y-5 sm:space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-slate-100 pb-5">
          <div>
            <p className="text-xs font-semibold text-blue-700 tracking-wide">
              TRƯỜNG THCS NAM CỬA VIỆT
            </p>
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 mt-1">
              PHIẾU KẾT QUẢ LUYỆN THI TOÁN
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
              <span>
                Họ và tên: <strong className="text-slate-900">{submission.studentName}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Lớp: <strong className="text-slate-900">{submission.className}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Đề: <strong className="text-slate-900">{formatReadableExamTitle(submission.examTitle)}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                Nộp lúc: {formatVnDateTime(submission.submittedAt)}
              </span>
            </div>
          </div>

          {activeGrading && (
            <div
              className={`rounded-2xl px-5 py-3 text-center shrink-0 border ${
                integrityAlert.hasAlert
                  ? 'bg-red-50 border-red-300'
                  : 'bg-blue-50 border-blue-200'
              }`}
            >
              <p
                className={`text-xs font-medium ${
                  integrityAlert.hasAlert ? 'text-red-800' : 'text-blue-800'
                }`}
              >
                {isConfirmed ? 'Điểm chính thức' : 'Điểm AI tạm tính'}
              </p>
              <p
                className={`text-3xl font-bold font-mono tabular-nums mt-0.5 ${
                  integrityAlert.hasAlert ? 'text-red-700' : 'text-blue-900'
                }`}
              >
                {formatVnScore(activeGrading.scores.total)}
                <span
                  className={`text-base font-normal ${
                    integrityAlert.hasAlert ? 'text-red-600' : 'text-blue-700'
                  }`}
                >
                  {' '}
                  / {formatVnScore(dynamicMaxScores.total)}
                </span>
              </p>
            </div>
          )}
        </div>

        {/* Status notice */}
        {!isConfirmed && !activeGrading ? (
          <div className="p-4 sm:p-5 rounded-xl bg-blue-50 border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-sm text-blue-950">
            <div className="flex items-start gap-3">
              <Clock className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold">
                  Bài làm đã nộp thành công – Đang chờ giáo viên chấm điểm!
                </p>
                <p className="text-xs sm:text-sm text-blue-900 leading-relaxed">
                  Bài làm của em đã được lưu an toàn trên hệ thống và khóa chỉnh sửa. Em{' '}
                  <strong>không cần nộp lại</strong> và có thể mở lại mục{' '}
                  <em>Bài đã nộp trên máy này</em> sau khi giáo viên chấm và xác nhận điểm chính thức.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRefreshTick((t) => t + 1)}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-white border border-blue-300 text-blue-800 text-xs font-bold hover:bg-blue-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Kiểm tra kết quả
            </button>
          </div>
        ) : !isConfirmed ? (
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-3 text-sm text-amber-950">
            <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold">
                Bài đang chờ giáo viên kiểm tra và xác nhận điểm chính thức.
              </p>
              {submission.errorMessage && (
                <p className="text-xs text-amber-900">{submission.errorMessage}</p>
              )}
              {activeGrading?.ocr.needsTeacherImageCheck && (
                <p className="text-xs text-amber-900">
                  Lưu ý: Có một vài chỗ chữ viết trong ảnh chưa thật rõ, giáo viên sẽ xem trực tiếp
                  ảnh gốc trước khi chốt điểm chính thức.
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center gap-3 text-sm text-emerald-950">
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
            <span>
              <strong>Giáo viên đã xác nhận điểm chính thức</strong> lúc{' '}
              {formatVnDateTime(submission.confirmedAt)}.
            </span>
          </div>
        )}

        {/* Prominent RED AI / Integrity Warning Banner for Student */}
        {integrityAlert.hasAlert && (
          <div className="p-4 sm:p-5 rounded-xl bg-red-50 border-2 border-red-400 flex items-start gap-3 text-sm text-red-950 shadow-sm">
            <AlertTriangle className="w-6 h-6 text-red-600 shrink-0 mt-0.5" />
            <div className="space-y-1.5">
              <p className="font-bold text-red-800 tracking-wide">
                {integrityAlert.title}
              </p>
              <div className="space-y-1 text-xs sm:text-sm text-red-900 leading-relaxed">
                {integrityAlert.reasons.map((reason, idx) => (
                  <p key={idx} className="whitespace-pre-wrap font-medium">
                    • {reason}
                  </p>
                ))}
              </div>
              <p className="text-xs text-red-800 pt-0.5">
                Em cần tự làm bài trung thực bằng chính năng lực của mình (không dùng công cụ AI, không chép bài giải sẵn trên mạng và tự viết tay lời giải Phần Tự luận theo đúng yêu cầu).
              </p>
            </div>
          </div>
        )}

        {/* Section K Score Table */}
        {activeGrading && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-slate-50 border-y border-slate-200 text-slate-600">
                  <th className="text-left py-3 px-4 font-semibold">Nội dung</th>
                  <th className="text-right py-3 px-4 font-semibold">Điểm đạt</th>
                  <th className="text-right py-3 px-4 font-semibold">Điểm tối đa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                <tr>
                  <td className="py-3 px-4 font-medium text-slate-800">Phần I (Trắc nghiệm / Cơ bản)</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                    {formatVnScore(activeGrading.scores.reading)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                    {formatVnScore(dynamicMaxScores.reading)}
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 font-medium text-slate-800">Phần II – Tự luận 1</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                    {formatVnScore(activeGrading.scores.paragraph)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                    {formatVnScore(dynamicMaxScores.paragraph)}
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 font-medium text-slate-800">Phần II – Tự luận 2</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                    {formatVnScore(activeGrading.scores.essay)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-500">
                    {formatVnScore(dynamicMaxScores.essay)}
                  </td>
                </tr>
                <tr className="bg-blue-50/60 font-bold">
                  <td className="py-3.5 px-4 text-blue-950">Tổng điểm (làm tròn 0,25)</td>
                  <td className="py-3.5 px-4 text-right font-mono tabular-nums text-blue-900 text-base">
                    {formatVnScore(activeGrading.scores.total)}
                  </td>
                  <td className="py-3.5 px-4 text-right font-mono tabular-nums text-blue-800">
                    {formatVnScore(dynamicMaxScores.total)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}

        {/* Section K Action Buttons */}
        <div className="flex flex-wrap items-center gap-2.5 pt-2">
          {activeGrading && (
            <button
              type="button"
              onClick={() => setActiveTab('feedback')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'feedback'
                  ? 'bg-blue-700 text-white'
                  : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
              }`}
            >
              <MessageSquareText className="w-4 h-4" />
              XEM NHẬN XÉT
            </button>
          )}
          <button
            type="button"
            onClick={() => setActiveTab('submission')}
            className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'submission'
                ? 'bg-blue-700 text-white'
                : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
            }`}
          >
            <Eye className="w-4 h-4" />
            XEM LẠI BÀI LÀM
          </button>
          {submission.ocrResult && (
            <button
              type="button"
              onClick={() => setActiveTab('ocr')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'ocr'
                  ? 'bg-blue-700 text-white'
                  : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
              }`}
            >
              <FileText className="w-4 h-4" />
              XEM VĂN BẢN NHẬN DIỆN
            </button>
          )}
          <button
            type="button"
            onClick={onDoAnotherExam}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ml-auto"
          >
            LÀM ĐỀ KHÁC
          </button>
        </div>
      </section>

      {/* TAB 1: Detailed Feedback */}
      {activeTab === 'feedback' && activeGrading && (
        <div className="space-y-5">
          {/* Summary Encouragement Box */}
          <section className="bg-white border border-slate-200 rounded-2xl p-6 grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-1.5">
              <h3 className="text-sm font-bold text-emerald-800">Điểm làm tốt</h3>
              <p className="text-sm text-slate-700 leading-relaxed">
                <MathText
                  text={activeGrading.summary.strengths || 'Em đã hoàn thành bài luyện tập nghiêm túc.'}
                />
              </p>
            </div>
            <div
              className={`space-y-1.5 ${
                isIntegrityWarningText(activeGrading.summary.mistakes)
                  ? 'bg-red-50 border border-red-300 rounded-xl p-4'
                  : ''
              }`}
            >
              <h3
                className={`text-sm font-bold ${
                  isIntegrityWarningText(activeGrading.summary.mistakes)
                    ? 'text-red-800'
                    : 'text-amber-800'
                }`}
              >
                {isIntegrityWarningText(activeGrading.summary.mistakes)
                  ? 'Cảnh báo vi phạm / Lỗi cần sửa'
                  : 'Lỗi cần sửa'}
              </h3>
              <p
                className={`text-sm leading-relaxed ${
                  isIntegrityWarningText(activeGrading.summary.mistakes)
                    ? 'text-red-950 font-medium'
                    : 'text-slate-700'
                }`}
              >
                <MathText
                  text={activeGrading.summary.mistakes || 'Chưa ghi nhận lỗi nghiêm trọng.'}
                />
              </p>
            </div>
            <div className="space-y-1.5">
              <h3 className="text-sm font-bold text-blue-800">Gợi ý học tập</h3>
              <p className="text-sm text-slate-700 leading-relaxed">
                <MathText text={activeGrading.summary.studySuggestions} />
              </p>
            </div>
            <div className="space-y-1.5 bg-amber-50/70 border border-amber-200/70 rounded-xl p-4">
              <h3 className="text-sm font-bold text-amber-950 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-amber-600" />
                Lời động viên
              </h3>
              <p className="text-sm text-amber-950 leading-relaxed">
                <MathText text={activeGrading.summary.encouragement} />
              </p>
            </div>
          </section>

          {/* Per-Question Detailed Feedback */}
          <div className="space-y-4">
            {activeGrading.questions.map((q) => (
              <article
                key={q.questionId}
                className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 space-y-4"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
                  <h3 className="text-base font-bold text-slate-900">
                    {formatPostSubmissionQuestionLabel(q.questionId, q.label, mcqSummary)}
                  </h3>
                  <span className="font-mono tabular-nums text-sm font-bold text-blue-800">
                    Điểm đạt: {formatVnScore(q.score)} / {formatVnScore(q.maxScore)} điểm
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
                  <div className="bg-emerald-50/60 border border-emerald-100 rounded-xl p-3.5 space-y-1">
                    <p className="font-semibold text-emerald-900">Phần làm tốt</p>
                    <p className="text-slate-700 leading-relaxed">
                      <MathText text={q.strengths} />
                    </p>
                  </div>
                  <div
                    className={`rounded-xl p-3.5 space-y-1 border ${
                      isIntegrityWarningText(q.improvements)
                        ? 'bg-red-50 border-red-300'
                        : 'bg-amber-50/60 border-amber-100'
                    }`}
                  >
                    <p
                      className={`font-semibold ${
                        isIntegrityWarningText(q.improvements) ? 'text-red-800' : 'text-amber-900'
                      }`}
                    >
                      {isIntegrityWarningText(q.improvements)
                        ? 'Cảnh báo / Phần cần cải thiện'
                        : 'Phần cần cải thiện'}
                    </p>
                    <p
                      className={`leading-relaxed ${
                        isIntegrityWarningText(q.improvements)
                          ? 'text-red-950 font-medium'
                          : 'text-slate-700'
                      }`}
                    >
                      <MathText text={q.improvements} />
                    </p>
                  </div>
                  <div className="bg-blue-50/60 border border-blue-100 rounded-xl p-3.5 space-y-1">
                    <p className="font-semibold text-blue-900">Gợi ý sửa</p>
                    <p className="text-slate-700 leading-relaxed">
                      <MathText text={q.suggestion} />
                    </p>
                  </div>
                </div>

                {q.criteria && q.criteria.length > 0 && (
                  <div className="pt-2">
                    <p className="text-xs font-semibold text-slate-500 mb-2">
                      Chi tiết từng tiêu chí chấm
                    </p>
                    <div className="divide-y divide-slate-100 border border-slate-100 rounded-xl overflow-hidden text-xs">
                      {q.criteria.map((c, idx) => (
                        <div
                          key={idx}
                          className="p-3 bg-slate-50/50 flex flex-col sm:flex-row sm:items-start justify-between gap-2"
                        >
                          <div className="space-y-0.5">
                            <p className="font-semibold text-slate-800">
                              <MathText text={c.name} />
                            </p>
                            {c.evidence && (
                              <p className="text-slate-600">
                                Minh chứng: <MathText text={c.evidence} />
                              </p>
                            )}
                            {c.comment && (
                              <p className="text-slate-500">
                                <MathText text={c.comment} />
                              </p>
                            )}
                          </div>
                          <span className="font-mono tabular-nums font-semibold text-slate-800 shrink-0">
                            {formatVnScore(c.score)} / {formatVnScore(c.maxScore)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>
      )}

      {/* TAB 2: Submitted Images & Typed Answers */}
      {activeTab === 'submission' && (
        <section className="space-y-4">
          {(() => {
            const fullFiles = submission.images.filter((i) => i.questionId === 'full_submission');
            if (fullFiles.length === 0) return null;
            return (
              <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
                <h3 className="text-base font-bold text-blue-950">
                  Bài làm đính kèm trọn đề ({fullFiles.length} ảnh/tệp)
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                  {fullFiles.map((img) => {
                    const isImg = (img.mimeType || 'image/jpeg').startsWith('image/');
                    if (!isImg) {
                      const isPdf = img.mimeType === 'application/pdf';
                      const fallbackName =
                        img.originalName ||
                        `${submission.studentName}_${submission.examTitle}_trang_${img.pageOrder}.${isPdf ? 'pdf' : 'docx'}`;
                      return (
                        <div
                          key={img.id}
                          className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <FileText className="w-5 h-5 text-blue-700 shrink-0" />
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-slate-900 truncate">
                                {isPdf ? 'Tệp PDF bài làm' : 'Tệp đính kèm'} (
                                {Math.max(1, Math.round((img.sizeBytes || 1024) / 1024))} KB)
                              </p>
                              <p className="text-xs text-slate-500 truncate">{fallbackName}</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              void downloadProtectedFile(img.url, receipt.accessToken, fallbackName).catch((err) =>
                                setError(err instanceof Error ? err.message : 'Không thể tải tệp.')
                              )
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            Tải tệp
                          </button>
                        </div>
                      );
                    }
                    return (
                      <div key={img.id} className="space-y-1">
                        <p className="text-xs font-medium text-slate-500">Trang {img.pageOrder}</p>
                        <ProtectedImage
                          src={img.url}
                          token={receipt.accessToken}
                          alt={`Trọn bài – Trang ${img.pageOrder}`}
                          onClick={() =>
                            setZoomImgUrl({
                              src: img.url,
                              alt: `Trọn bài – Trang ${img.pageOrder}`,
                            })
                          }
                          className="w-full h-56 object-cover rounded-xl border border-slate-200 cursor-pointer hover:opacity-95"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {mcqSummary?.isMcqSubmission && (
            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2 pb-2 border-b border-slate-100">
                <h3 className="text-base font-bold text-blue-950">
                  Phần I · Bài làm Trắc nghiệm
                </h3>
                <span className="text-xs sm:text-sm font-semibold text-slate-600 tabular-nums">
                  Đã chọn {mcqSummary.answeredCount}/{mcqSummary.totalQuestions} câu
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {mcqSummary.items.map((item) => (
                  <div
                    key={`stu-mcq-${item.number}`}
                    className={`px-3 py-2.5 rounded-xl border text-xs sm:text-sm tabular-nums flex items-center justify-between ${
                      item.chosen
                        ? 'bg-blue-50/70 border-blue-200 text-slate-900 font-semibold'
                        : 'bg-slate-50 border-slate-200 text-slate-400'
                    }`}
                  >
                    <span>Câu {item.number}</span>
                    <span className={item.chosen ? 'font-bold text-blue-800' : ''}>
                      {item.chosen || '—'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {QUESTION_DEFINITIONS.map((def) => {
            const qImgs = submission.images.filter((i) => i.questionId === def.id);
            const qTyped = submission.typedAnswers[def.id] || '';
            const isMcqOnlySlot = Boolean(mcqSummary?.mcqOnlySlotIds.has(def.id));
            if (isMcqOnlySlot && qImgs.length === 0) {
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
                className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3"
              >
                <h3 className="text-base font-bold text-slate-900">{displayDefLabel}</h3>
                {qImgs.length === 0 && !qTyped.trim() ? (
                  <p className="text-sm text-slate-500">Học sinh không nộp nội dung cho câu này.</p>
                ) : (
                  <>
                    {qImgs.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                        {qImgs.map((img) => {
                          const isImg = (img.mimeType || 'image/jpeg').startsWith('image/');
                          if (!isImg) {
                            const isPdf = img.mimeType === 'application/pdf';
                            const fallbackName =
                              img.originalName ||
                              `${submission.studentName}_${displayDefLabel}.${isPdf ? 'pdf' : 'docx'}`;
                            return (
                              <div
                                key={img.id}
                                className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200"
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <FileText className="w-5 h-5 text-blue-700 shrink-0" />
                                  <div className="min-w-0">
                                    <p className="text-xs font-bold text-slate-900 truncate">
                                      {isPdf ? 'Tệp PDF bài làm' : 'Tệp đính kèm'} (
                                      {Math.max(1, Math.round((img.sizeBytes || 1024) / 1024))} KB)
                                    </p>
                                    <p className="text-xs text-slate-500 truncate">{fallbackName}</p>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void downloadProtectedFile(img.url, receipt.accessToken, fallbackName).catch((err) =>
                                      setError(err instanceof Error ? err.message : 'Không thể tải tệp.')
                                    )
                                  }
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                  Tải tệp
                                </button>
                              </div>
                            );
                          }
                          return (
                            <div key={img.id} className="space-y-1">
                              <p className="text-xs font-medium text-slate-500">
                                Trang {img.pageOrder}
                              </p>
                              <ProtectedImage
                                src={img.url}
                                token={receipt.accessToken}
                                alt={`${displayDefLabel} – Trang ${img.pageOrder}`}
                                onClick={() =>
                                  setZoomImgUrl({
                                    src: img.url,
                                    alt: `${displayDefLabel} – Trang ${img.pageOrder}`,
                                  })
                                }
                                className="w-full h-56 object-cover rounded-xl border border-slate-200 cursor-pointer hover:opacity-95"
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {!isMcqOnlySlot && qTyped.trim() && (
                      <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800">
                        <MathText text={qTyped} />
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* TAB 3: AI OCR Transcription */}
      {activeTab === 'ocr' && (
        <section className="space-y-4">
          {submission.ocrResult?.warnings && submission.ocrResult.warnings.length > 0 && (() => {
            const hasRedOcrAlert = submission.ocrResult.warnings.some((w) => isIntegrityWarningText(w));
            return (
              <div
                className={`p-4 rounded-xl text-sm space-y-1 border ${
                  hasRedOcrAlert
                    ? 'bg-red-50 border-red-300 text-red-950'
                    : 'bg-amber-50 border-amber-200 text-amber-950'
                }`}
              >
                <p className={`font-semibold ${hasRedOcrAlert ? 'text-red-800' : ''}`}>
                  {hasRedOcrAlert
                    ? 'Cảnh báo kiểm tra bài làm / sử dụng AI:'
                    : 'Lưu ý từ bước nhận diện chữ viết tay (OCR):'}
                </p>
                {submission.ocrResult.warnings.map((w, i) => (
                  <p key={i} className={`text-xs ${hasRedOcrAlert ? 'font-medium text-red-900' : ''}`}>
                    - {w}
                  </p>
                ))}
              </div>
            );
          })()}

          {QUESTION_DEFINITIONS.map((def) => {
            const qOcr = submission.ocrResult?.byQuestion?.[def.id];
            const displayDefLabel = formatPostSubmissionQuestionLabel(
              def.id,
              def.label,
              mcqSummary
            );
            return (
              <div
                key={def.id}
                className="bg-white border border-slate-200 rounded-2xl p-5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-bold text-slate-900">{displayDefLabel}</h3>
                  <span className="text-xs text-slate-500">
                    {qOcr?.status === 'empty'
                      ? 'Trống'
                      : qOcr?.status === 'partial_unclear'
                        ? 'Có đoạn mờ – chờ GV xem ảnh gốc'
                        : 'Đã nhận diện'}
                  </span>
                </div>
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 leading-relaxed font-sans">
                  <MathText text={qOcr?.combinedAnswer?.trim() || '(Chưa có nội dung)'} />
                </div>
              </div>
            );
          })}
        </section>
      )}

      {zoomImgUrl && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4"
          onClick={() => setZoomImgUrl(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900">{zoomImgUrl.alt}</span>
              <button
                type="button"
                onClick={() => setZoomImgUrl(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 overflow-auto flex-1 bg-slate-100 flex items-center justify-center">
              <ProtectedImage
                src={zoomImgUrl.src}
                token={receipt.accessToken}
                alt={zoomImgUrl.alt}
                className="max-w-full max-h-[75vh] object-contain rounded-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
