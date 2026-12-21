import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  Clock,
  FileCheck2,
  Loader2,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ClassInfo, PublicExam, StudentRecord, SubmissionStatus } from '../../types.ts';
import { isSubmissionConfirmedStatus } from '../../types.ts';
import { apiJson } from '../../lib/api.ts';
import {
  clearStudentDraft,
  formatVnDateTime,
  formatVnScore,
  listOutboxUploads,
  saveSubmissionReceipt,
  type StudentDraft,
  type StudentReceiptRecord,
} from '../../lib/draftDb.ts';
import {
  flushOutboxUploadsClient,
  type PublicSubmissionLookupResult,
} from '../../lib/firestoreStore.ts';
import mathStudyBanner from '../../assets/images/math_geometry_notebook_study_1797510599233.jpg';

interface PublicStatusResponse {
  schoolName: string;
  schoolYear: string;
  isActive: boolean;
  classes: ClassInfo[];
  exams: Array<{
    id: string;
    gradeLevel: number;
    examNumber: number;
    title: string;
    isValid: boolean;
    hasRubric: boolean;
  }>;
}

interface StudentHomeProps {
  existingDraft: StudentDraft | null;
  receipts: StudentReceiptRecord[];
  onStartExam: (params: {
    className: string;
    student: StudentRecord;
    exam: PublicExam;
  }) => void;
  onResumeDraft: (draft: StudentDraft, exam: PublicExam) => void;
  onDraftCleared: () => void;
  onOpenReceipt: (receipt: StudentReceiptRecord) => void;
  onGoToTeacher: () => void;
}

const BANNER_SRC = mathStudyBanner;

function normalizeVietnamese(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

export function StudentHome({
  existingDraft,
  receipts,
  onStartExam,
  onResumeDraft,
  onDraftCleared,
  onOpenReceipt,
  onGoToTeacher,
}: StudentHomeProps) {
  const [status, setStatus] = useState<PublicStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [selectedGrade, setSelectedGrade] = useState<number>(7);
  const [selectedClass, setSelectedClass] = useState('');
  const [students, setStudents] = useState<StudentRecord[]>([]);
  const [loadingStudents, setLoadingStudents] = useState(false);

  const [selectedStudent, setSelectedStudent] = useState<StudentRecord | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [studentQuery, setStudentQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedExamId, setSelectedExamId] = useState('');
  const [starting, setStarting] = useState(false);
  const [openingSubmission, setOpeningSubmission] = useState(false);
  const [checkingSubmission, setCheckingSubmission] = useState(false);
  const [matchedSubmission, setMatchedSubmission] = useState<{
    submissionId: string;
    status?: SubmissionStatus;
    submittedAt?: string;
    officialTotal?: number | null;
  } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notSubmittedNotice, setNotSubmittedNotice] = useState<{
    studentName: string;
    className: string;
    examLabel: string;
  } | null>(null);
  const [bannerFailed, setBannerFailed] = useState(false);
  const [outboxPendingCount, setOutboxPendingCount] = useState(0);
  const [outboxSyncing, setOutboxSyncing] = useState(false);
  const [outboxNote, setOutboxNote] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function checkAndFlushOutbox() {
      try {
        const list = await listOutboxUploads();
        if (!active) return;
        setOutboxPendingCount(list.length);
        if (list.length > 0 && navigator.onLine) {
          setOutboxSyncing(true);
          const res = await flushOutboxUploadsClient();
          if (!active) return;
          setOutboxPendingCount(res.remaining);
          if (res.flushed > 0) {
            setOutboxNote(`Đã tự động đồng bộ xong ${res.flushed} bộ ảnh bài làm lên Google Drive.`);
          }
        }
      } catch {
        // Ignore outbox read errors
      } finally {
        if (active) setOutboxSyncing(false);
      }
    }
    void checkAndFlushOutbox();
    const onOnline = () => {
      void checkAndFlushOutbox();
    };
    window.addEventListener('online', onOnline);
    return () => {
      active = false;
      window.removeEventListener('online', onOnline);
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoadingStatus(true);
    apiJson<PublicStatusResponse>('/api/public/status')
      .then((res) => {
        if (!active) return;
        setStatus(res);
        if (res.classes.some((c) => c.studentCount > 0)) {
          const firstWithStudents = res.classes.find((c) => c.studentCount > 0)!;
          const initGrade = firstWithStudents.gradeLevel ?? 7;
          setSelectedGrade(initGrade);
          setSelectedClass(firstWithStudents.name);
          const gradeExams = res.exams.filter((e) => (e.gradeLevel ?? 7) === initGrade);
          setSelectedExamId(gradeExams[0]?.id || '');
        } else if (res.exams.length > 0) {
          const initGrade = res.exams[0].gradeLevel ?? 7;
          setSelectedGrade(initGrade);
          const gradeClass = res.classes.find((c) => (c.gradeLevel ?? 7) === initGrade);
          setSelectedClass(gradeClass?.name || '');
          setSelectedExamId(res.exams[0].id);
        } else if (res.classes.length > 0) {
          const initGrade = res.classes[0].gradeLevel ?? 7;
          setSelectedGrade(initGrade);
          setSelectedClass(res.classes[0].name);
        }
      })
      .catch((err) => {
        if (!active) return;
        setStatusError(err instanceof Error ? err.message : 'Không thể kết nối máy chủ.');
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const availableGrades = useMemo(() => {
    if (!status) return [];
    const set = new Set<number>();
    for (const c of status.classes) {
      set.add(c.gradeLevel ?? 7);
    }
    for (const ex of status.exams) {
      set.add(ex.gradeLevel ?? 7);
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [status]);

  const classesInGrade = useMemo(
    () => (status?.classes || []).filter((c) => (c.gradeLevel ?? 7) === selectedGrade),
    [status?.classes, selectedGrade]
  );

  const examsInGrade = useMemo(
    () => (status?.exams || []).filter((e) => (e.gradeLevel ?? 7) === selectedGrade),
    [status?.exams, selectedGrade]
  );

  // Keep selectedClass strictly within selectedGrade
  useEffect(() => {
    if (classesInGrade.length === 0) {
      if (selectedClass !== '') setSelectedClass('');
      return;
    }
    if (!classesInGrade.some((c) => c.name === selectedClass)) {
      const firstWithStudents = classesInGrade.find((c) => c.studentCount > 0) || classesInGrade[0];
      setSelectedClass(firstWithStudents.name);
    }
  }, [classesInGrade, selectedClass]);

  // Keep selectedExamId strictly within selectedGrade
  useEffect(() => {
    if (examsInGrade.length === 0) {
      if (selectedExamId !== '') setSelectedExamId('');
      return;
    }
    if (!examsInGrade.some((e) => e.id === selectedExamId)) {
      setSelectedExamId(examsInGrade[0].id);
    }
  }, [examsInGrade, selectedExamId]);

  useEffect(() => {
    if (!selectedClass || !status?.isActive) {
      setStudents([]);
      setSelectedStudent(null);
      setStudentQuery('');
      return;
    }
    let active = true;
    setLoadingStudents(true);
    setSelectedStudent(null);
    setStudentQuery('');
    setFormError(null);
    apiJson<{ className: string; students: StudentRecord[] }>(
      `/api/public/classes/${encodeURIComponent(selectedClass)}/students`
    )
      .then((res) => {
        if (!active) return;
        setStudents(res.students);
      })
      .catch(() => {
        if (active) setStudents([]);
      })
      .finally(() => {
        if (active) setLoadingStudents(false);
      });
    return () => {
      active = false;
    };
  }, [selectedClass, status?.isActive]);

  // Auto-focus search field when opening student picker & lock body scroll on mobile
  useEffect(() => {
    if (!pickerOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 80);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.clearTimeout(timer);
    };
  }, [pickerOpen]);

  const filteredStudents = useMemo(() => {
    const rawQ = studentQuery.trim().toLowerCase();
    if (!rawQ) return students;
    const normQ = normalizeVietnamese(rawQ);
    return students.filter((s) => {
      const lowerName = s.fullName.toLowerCase();
      const normName = normalizeVietnamese(s.fullName);
      const sttMatch = String(s.orderIndex) === rawQ;
      return lowerName.includes(rawQ) || normName.includes(normQ) || sttMatch;
    });
  }, [students, studentQuery]);

  const selectedExamMeta = useMemo(
    () => examsInGrade.find((e) => e.id === selectedExamId) || null,
    [examsInGrade, selectedExamId]
  );

  // Look up whether the selected student already submitted the selected exam (Firestore cross-device + local IndexedDB fallback)
  useEffect(() => {
    if (!selectedClass || !selectedStudent || !selectedExamId || !status?.isActive) {
      setMatchedSubmission(null);
      setCheckingSubmission(false);
      return;
    }

    let active = true;
    const normStudent = normalizeVietnamese(selectedStudent.fullName);
    const localMatch =
      receipts.find(
        (r) =>
          r.examId === selectedExamId &&
          r.className.toUpperCase() === selectedClass.toUpperCase() &&
          normalizeVietnamese(r.studentName) === normStudent
      ) || null;

    if (localMatch) {
      setMatchedSubmission({
        submissionId: localMatch.submissionId,
        submittedAt: localMatch.submittedAt,
      });
    } else {
      setMatchedSubmission(null);
    }

    setCheckingSubmission(true);
    const qs = new URLSearchParams({
      className: selectedClass,
      studentId: String(selectedStudent.id),
      examId: selectedExamId,
    });
    apiJson<PublicSubmissionLookupResult>(`/api/public/submission-lookup?${qs.toString()}`)
      .then((res) => {
        if (!active) return;
        if (res.found && res.submissionId) {
          setMatchedSubmission({
            submissionId: res.submissionId,
            status: res.status,
            submittedAt: res.submittedAt,
            officialTotal: res.officialTotal ?? null,
          });
        } else if (localMatch) {
          apiJson<{
            submission: {
              id: string;
              status: SubmissionStatus;
              submittedAt: string;
              officialScores: { total: number | null };
            };
          }>(`/api/public/submissions/${encodeURIComponent(localMatch.submissionId)}`)
            .then((subRes) => {
              if (!active) return;
              setMatchedSubmission({
                submissionId: subRes.submission.id,
                status: subRes.submission.status,
                submittedAt: subRes.submission.submittedAt,
                officialTotal: subRes.submission.officialScores?.total ?? null,
              });
            })
            .catch((err: unknown) => {
              if (!active) return;
              const msg = err instanceof Error ? err.message.toLowerCase() : '';
              if (msg.includes('404') || msg.includes('không tìm thấy')) {
                setMatchedSubmission(null);
              }
            });
        }
      })
      .catch(() => {
        // Keep local match if any
      })
      .finally(() => {
        if (active) setCheckingSubmission(false);
      });

    return () => {
      active = false;
    };
  }, [selectedClass, selectedStudent, selectedExamId, status?.isActive, receipts]);

  const isGuestPracticeMode = !loadingStudents && students.length === 0 && examsInGrade.length > 0;
  const canStart = Boolean(
    selectedExamId && !starting && ((selectedClass && selectedStudent) || isGuestPracticeMode)
  );

  async function triggerStartExam() {
    setFormError(null);
    if (!selectedExamId) {
      setFormError(`Hiện chưa có đề ôn luyện nào cho Khối ${selectedGrade}.`);
      return;
    }

    const effectiveClass = selectedClass || `Khối ${selectedGrade}`;
    const effectiveStudent: StudentRecord | null =
      selectedStudent ||
      (isGuestPracticeMode
        ? {
            id: 0,
            className: effectiveClass,
            orderIndex: 0,
            fullName: 'Học sinh làm thử',
          }
        : null);

    if (!effectiveStudent) {
      if (!selectedClass) {
        setFormError('Em hãy chọn khối và lớp ở Bước 1 & Bước 2.');
        return;
      }
      setFormError('Em hãy chọn đúng họ và tên trong danh sách lớp ở Bước 3.');
      setPickerOpen(true);
      return;
    }

    setStarting(true);
    try {
      const { exam } = await apiJson<{ exam: PublicExam }>(
        `/api/public/exams/${encodeURIComponent(selectedExamId)}`
      );
      onStartExam({ className: effectiveClass, student: effectiveStudent, exam });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Không thể tải đề ôn luyện.');
    } finally {
      setStarting(false);
    }
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    void triggerStartExam();
  }

  async function handleViewSubmittedExam() {
    setFormError(null);
    if (!selectedClass) {
      setFormError('Em hãy chọn khối và lớp ở Bước 1 & Bước 2 để xem bài đã làm.');
      return;
    }
    if (!selectedStudent) {
      setFormError('Em hãy chọn đúng họ và tên trong danh sách lớp để xem bài đã làm.');
      setPickerOpen(true);
      return;
    }
    if (!selectedExamId) {
      setFormError('Em hãy chọn đề thi cần xem kết quả ở Bước 4.');
      return;
    }

    setNotSubmittedNotice(null);
    setOpeningSubmission(true);
    try {
      let targetSubmissionId = matchedSubmission?.submissionId || '';
      let targetSubmittedAt = matchedSubmission?.submittedAt || new Date().toISOString();

      if (!targetSubmissionId) {
        const qs = new URLSearchParams({
          className: selectedClass,
          studentId: String(selectedStudent.id),
          examId: selectedExamId,
        });
        const lookup = await apiJson<PublicSubmissionLookupResult>(
          `/api/public/submission-lookup?${qs.toString()}`
        );
        if (lookup.found && lookup.submissionId) {
          targetSubmissionId = lookup.submissionId;
          targetSubmittedAt = lookup.submittedAt || targetSubmittedAt;
        }
      }

      if (!targetSubmissionId) {
        const normStudent = normalizeVietnamese(selectedStudent.fullName);
        const localMatch = receipts.find(
          (r) =>
            r.examId === selectedExamId &&
            r.className.toUpperCase() === selectedClass.toUpperCase() &&
            normalizeVietnamese(r.studentName) === normStudent
        );
        if (localMatch) {
          try {
            await apiJson<{ submission: { id: string } }>(
              `/api/public/submissions/${encodeURIComponent(localMatch.submissionId)}`
            );
            onOpenReceipt(localMatch);
            return;
          } catch (err) {
            const msg = err instanceof Error ? err.message.toLowerCase() : '';
            if (!msg.includes('404') && !msg.includes('không tìm thấy')) {
              onOpenReceipt(localMatch);
              return;
            }
          }
        }
        const examLabel = selectedExamMeta
          ? `Đề ${String(selectedExamMeta.examNumber).padStart(2, '0')} – ${selectedExamMeta.title}`
          : 'đề này';
        setMatchedSubmission(null);
        setFormError(
          `Bạn chưa làm bài này (${selectedStudent.fullName} · ${examLabel}). Hãy bấm "Vào làm bài" để bắt đầu nhé.`
        );
        setNotSubmittedNotice({
          studentName: selectedStudent.fullName,
          className: selectedClass,
          examLabel,
        });
        return;
      }

      const receiptRecord: StudentReceiptRecord = {
        submissionId: targetSubmissionId,
        accessToken: targetSubmissionId,
        className: selectedClass,
        studentName: selectedStudent.fullName,
        examId: selectedExamId,
        examTitle:
          selectedExamMeta?.title ||
          `Đề ${String(selectedExamMeta?.examNumber || 1).padStart(2, '0')}`,
        submittedAt: targetSubmittedAt,
      };
      try {
        await saveSubmissionReceipt(receiptRecord);
      } catch {
        // Non-fatal if IndexedDB is unavailable
      }
      onOpenReceipt(receiptRecord);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Không thể mở bài đã làm lúc này.'
      );
    } finally {
      setOpeningSubmission(false);
    }
  }

  async function handleResume() {
    if (!existingDraft) return;
    setStarting(true);
    setFormError(null);
    try {
      const { exam } = await apiJson<{ exam: PublicExam }>(
        `/api/public/exams/${encodeURIComponent(existingDraft.examId)}`
      );
      onResumeDraft(existingDraft, exam);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Không thể khôi phục đề thi của bản nháp.'
      );
    } finally {
      setStarting(false);
    }
  }

  async function handleDiscardDraft() {
    await clearStudentDraft();
    onDraftCleared();
  }

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-5 pb-28 lg:py-8 space-y-6">
      {/* Compact Welcome Header — immediately frames school identity without pushing form below mobile fold */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm sm:text-[15px] font-bold text-blue-800">
          <span>Trường THCS Nam Cửa Việt</span>
          <span aria-hidden="true">·</span>
          <span>Năm học 2026–2027</span>
        </div>
        <h1 className="text-2xl sm:text-4xl font-bold text-slate-950 leading-tight">
          Luyện thi Toán {selectedGrade} – AI Chấm bài
        </h1>
        <p className="text-base sm:text-[17px] text-slate-700 leading-relaxed max-w-2xl">
          Chào mừng em đến với hệ thống luyện thi giữa kỳ, cuối kỳ Toán THCS. Hãy chọn đúng khối,
          lớp, họ tên và đề thi để làm bài và nộp cho giáo viên chấm nhé!
        </p>
      </section>

      {/* Tier-3 IndexedDB Media Outbox Banner */}
      {(outboxPendingCount > 0 || outboxNote) && (
        <section
          className={`rounded-2xl p-4 border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            outboxPendingCount > 0
              ? 'bg-blue-50 border-blue-200 text-blue-950'
              : 'bg-emerald-50 border-emerald-200 text-emerald-950'
          }`}
        >
          <div className="space-y-0.5 text-xs sm:text-sm">
            {outboxPendingCount > 0 ? (
              <>
                <p className="font-bold">
                  Đang có {outboxPendingCount} bộ ảnh bài làm chờ đồng bộ tự động lên Google Drive
                </p>
                <p className="text-blue-900">
                  {outboxSyncing
                    ? 'Đang tự động tải ảnh lên khi có kết nối...'
                    : 'Phiếu nộp bài đã được ghi nhận; ảnh sẽ tự động gửi khi thiết bị có mạng ổn định.'}
                </p>
              </>
            ) : (
              <p className="font-semibold">{outboxNote}</p>
            )}
          </div>
          {outboxPendingCount > 0 && (
            <button
              type="button"
              disabled={outboxSyncing}
              onClick={() => {
                setOutboxSyncing(true);
                void flushOutboxUploadsClient()
                  .then((r) => {
                    setOutboxPendingCount(r.remaining);
                    if (r.flushed > 0) {
                      setOutboxNote(`Đã đồng bộ xong ${r.flushed} bộ ảnh bài làm lên Google Drive.`);
                    }
                  })
                  .finally(() => setOutboxSyncing(false));
              }}
              className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 py-1.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer disabled:opacity-50"
            >
              {outboxSyncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
              <span>Đồng bộ ảnh ngay</span>
            </button>
          )}
        </section>
      )}

      {/* Existing Offline Draft Banner */}
      {existingDraft && status?.isActive && (
        <section className="bg-amber-50 border border-amber-200 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
          <div className="space-y-0.5">
            <p className="text-sm font-semibold text-amber-950">
              Đang có bài làm lưu tạm trên thiết bị này
            </p>
            <p className="text-xs sm:text-sm text-amber-900 leading-relaxed">
              <strong>{existingDraft.studentName}</strong> ({existingDraft.className}) ·{' '}
              {existingDraft.examTitle} · Còn{' '}
              <span className="font-mono tabular-nums font-semibold">
                {Math.floor(existingDraft.remainingSeconds / 60)} phút
              </span>
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleResume()}
              disabled={starting}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-blue-700 text-white text-sm font-semibold hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              Tiếp tục làm
            </button>
            <button
              type="button"
              onClick={() => void handleDiscardDraft()}
              className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-xl bg-white border border-amber-300 text-amber-900 text-sm font-medium hover:bg-amber-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
              Xóa
            </button>
          </div>
        </section>
      )}

      {/* Main Split: 3-Step Student Selection (Primary Focus) + Side Context */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
        {/* LEFT / PRIMARY: Compact Mobile-Friendly Entry Table with Dropdown Menus */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl overflow-hidden max-w-xl w-full lg:max-w-none">
          <div className="px-4 sm:px-5 py-3 border-b border-slate-200 bg-slate-50/80 flex items-center justify-between gap-2">
            <h2 className="text-base sm:text-lg font-bold text-blue-950">
              Chọn thông tin vào làm bài
            </h2>
            {status?.isActive && (
              <span className="text-xs sm:text-sm italic text-slate-500 tabular-nums">
                Khối {selectedGrade} · {classesInGrade.length} lớp · {examsInGrade.length} đề
              </span>
            )}
          </div>

          <div className="p-4 sm:p-5">
            {loadingStatus ? (
              <div className="py-8 flex flex-col items-center justify-center gap-2 text-sm text-slate-500">
                <Loader2 className="w-5 h-5 animate-spin text-blue-800" />
                <span>Đang tải danh sách lớp và bộ đề...</span>
              </div>
            ) : statusError ? (
              <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                {statusError}
              </div>
            ) : !status?.isActive ? (
              <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 space-y-2.5">
                <p className="font-bold text-amber-950">
                  Hệ thống đang chờ giáo viên cập nhật bộ đề và danh sách lớp
                </p>
                <p className="text-sm text-amber-900 leading-relaxed">
                  Học sinh sẽ chọn được khối, lớp, họ tên và đề ôn luyện ngay sau khi giáo viên tải
                  tệp đề Word/PDF (.docx, .pdf) và danh sách học sinh (.xls/.xlsx).
                </p>
                <button
                  type="button"
                  onClick={onGoToTeacher}
                  className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-blue-800 text-white text-sm font-bold hover:bg-blue-900 transition-colors cursor-pointer"
                >
                  Vào khu vực giáo viên
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <form onSubmit={handleFormSubmit} className="space-y-3.5">
                {/* Compact 4-Row Dropdown Table (Grade -> Class -> Student -> Grade-Filtered Exam) */}
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-200 overflow-hidden">
                  {/* Row 1: Grade Level Dropdown */}
                  <div className="p-3 sm:px-4 sm:py-3 grid grid-cols-1 sm:grid-cols-12 sm:items-center gap-1.5 sm:gap-3 bg-white">
                    <label
                      htmlFor="compact-grade-select"
                      className="sm:col-span-4 text-sm sm:text-[15px] font-bold text-slate-800"
                    >
                      1. Chọn khối
                    </label>
                    <div className="sm:col-span-8 relative">
                      <select
                        id="compact-grade-select"
                        value={selectedGrade}
                        onChange={(e) => {
                          setSelectedGrade(Number(e.target.value));
                          setFormError(null);
                        }}
                        className="w-full min-h-[46px] appearance-none pl-3.5 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-300 text-base font-bold text-slate-900 focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-700 focus:border-blue-700 cursor-pointer"
                      >
                        {availableGrades.map((g) => {
                          const clsCnt = status.classes.filter((c) => (c.gradeLevel ?? 7) === g).length;
                          const exCnt = status.exams.filter((ex) => (ex.gradeLevel ?? 7) === g).length;
                          return (
                            <option key={g} value={g}>
                              Khối {g} ({clsCnt} lớp · {exCnt} đề)
                            </option>
                          );
                        })}
                      </select>
                      <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
                    </div>
                  </div>

                  {/* Row 2: Class Dropdown (Strictly Within Selected Grade) */}
                  <div className="p-3 sm:px-4 sm:py-3 grid grid-cols-1 sm:grid-cols-12 sm:items-center gap-1.5 sm:gap-3 bg-white">
                    <label
                      htmlFor="compact-class-select"
                      className="sm:col-span-4 text-sm sm:text-[15px] font-bold text-slate-800"
                    >
                      2. Chọn lớp
                    </label>
                    <div className="sm:col-span-8 relative">
                      <select
                        id="compact-class-select"
                        disabled={classesInGrade.length === 0}
                        value={selectedClass}
                        onChange={(e) => setSelectedClass(e.target.value)}
                        className="w-full min-h-[46px] appearance-none pl-3.5 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-300 text-base font-bold text-slate-900 focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-700 focus:border-blue-700 disabled:opacity-60 cursor-pointer"
                      >
                        {classesInGrade.length === 0 ? (
                          <option value="">Khối {selectedGrade} chưa có lớp</option>
                        ) : (
                          classesInGrade.map((cls) => (
                            <option key={cls.name} value={cls.name}>
                              Lớp {cls.name} ({cls.studentCount} học sinh)
                            </option>
                          ))
                        )}
                      </select>
                      <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
                    </div>
                  </div>

                  {/* Row 3: Student Name Dropdown (Teacher Roster) */}
                  <div className="p-3 sm:px-4 sm:py-3 grid grid-cols-1 sm:grid-cols-12 sm:items-center gap-1.5 sm:gap-3 bg-white">
                    <div className="sm:col-span-4 flex items-center justify-between sm:block">
                      <label
                        htmlFor="compact-student-select"
                        className="text-sm sm:text-[15px] font-bold text-slate-800"
                      >
                        3. Họ và tên
                      </label>
                      {students.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setStudentQuery('');
                            setPickerOpen(true);
                          }}
                          className="sm:hidden inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1 rounded-lg bg-blue-50 text-xs font-bold text-blue-800 cursor-pointer"
                        >
                          <Search className="w-3.5 h-3.5" />
                          Tìm nhanh
                        </button>
                      )}
                    </div>
                    <div className="sm:col-span-8 flex items-center gap-2">
                      <div className="relative flex-1 min-w-0">
                        <select
                          id="compact-student-select"
                          disabled={loadingStudents || students.length === 0}
                          value={selectedStudent ? String(selectedStudent.id) : ''}
                          onChange={(e) => {
                            const idNum = Number(e.target.value);
                            const found = students.find((s) => s.id === idNum) || null;
                            setSelectedStudent(found);
                            setFormError(null);
                          }}
                          className="w-full min-h-[46px] appearance-none pl-3.5 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-300 text-base font-bold text-slate-900 focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-700 focus:border-blue-700 disabled:opacity-60 cursor-pointer truncate"
                        >
                          <option value="">
                            {loadingStudents
                              ? `Đang tải danh sách lớp ${selectedClass}...`
                              : students.length === 0
                                ? `Lớp ${selectedClass} chưa có học sinh`
                                : `-- Chọn tên học sinh lớp ${selectedClass} --`}
                          </option>
                          {students.map((st) => (
                            <option key={st.id} value={String(st.id)}>
                              {String(st.orderIndex).padStart(2, '0')}. {st.fullName}
                            </option>
                          ))}
                        </select>
                        <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
                      </div>
                      {students.length > 0 && (
                        <button
                          type="button"
                          title="Tìm nhanh học sinh"
                          aria-label="Tìm nhanh học sinh"
                          onClick={() => {
                            setStudentQuery('');
                            setPickerOpen(true);
                          }}
                          className="hidden sm:inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 hover:text-blue-800 shrink-0 cursor-pointer"
                        >
                          <Search className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Row 4: Exam Dropdown (Strictly Filtered to Selected Grade!) */}
                  <div className="p-3 sm:px-4 sm:py-3 grid grid-cols-1 sm:grid-cols-12 sm:items-center gap-1.5 sm:gap-3 bg-white">
                    <label
                      htmlFor="compact-exam-select"
                      className="sm:col-span-4 text-sm sm:text-[15px] font-bold text-slate-800"
                    >
                      4. Chọn đề (Khối {selectedGrade})
                    </label>
                    <div className="sm:col-span-8 relative">
                      <select
                        id="compact-exam-select"
                        disabled={examsInGrade.length === 0}
                        value={selectedExamId}
                        onChange={(e) => {
                          setSelectedExamId(e.target.value);
                          setFormError(null);
                          setNotSubmittedNotice(null);
                        }}
                        className="w-full min-h-[46px] appearance-none pl-3.5 pr-9 py-2 rounded-xl bg-slate-50 border border-slate-300 text-base font-bold text-slate-900 focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-700 focus:border-blue-700 disabled:opacity-60 cursor-pointer truncate"
                      >
                        {examsInGrade.length === 0 ? (
                          <option value="">
                            Chưa có đề ôn luyện nào cho Khối {selectedGrade}
                          </option>
                        ) : (
                          examsInGrade.map((ex) => (
                            <option key={ex.id} value={ex.id}>
                              Đề {String(ex.examNumber).padStart(2, '0')} – {ex.title}
                            </option>
                          ))
                        )}
                      </select>
                      <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
                    </div>
                  </div>
                </div>

                {formError && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                    {formError}
                  </div>
                )}

                {/* Enter Exam & View Graded Submission Action Row (Focus Mode Target) */}
                <div className="pt-1 flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm italic text-slate-600 truncate min-w-0">
                      {selectedStudent && selectedExamMeta
                        ? `${selectedStudent.fullName} · Lớp ${selectedClass} · Đề ${String(
                            selectedExamMeta.examNumber
                          ).padStart(2, '0')}`
                        : isGuestPracticeMode && selectedExamMeta
                          ? `Chế độ xem & làm thử Đề ${String(
                              selectedExamMeta.examNumber
                            ).padStart(2, '0')} (chưa có DS lớp)`
                          : 'Chọn đủ lớp, tên và đề rồi bấm Vào làm bài hoặc Xem bài đã làm.'}
                    </p>
                    {selectedStudent && selectedExamId && (
                      <span className="text-xs font-semibold shrink-0">
                        {checkingSubmission ? (
                          <span className="text-slate-500">Đang kiểm tra bài đã nộp...</span>
                        ) : isSubmissionConfirmedStatus(matchedSubmission?.status) ? (
                          <span className="text-emerald-700">
                            {matchedSubmission?.officialTotal != null
                              ? `Đã công bố điểm: ${formatVnScore(matchedSubmission.officialTotal)} điểm`
                              : 'Giáo viên đã chấm xong'}
                          </span>
                        ) : matchedSubmission ? (
                          <span className="text-blue-700">
                            {matchedSubmission.status === 'pending_media_sync'
                              ? 'Đã nộp · Đang chờ đồng bộ ảnh'
                              : 'Đã nộp · Giáo viên đang kiểm duyệt điểm'}
                          </span>
                        ) : null}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center justify-end gap-2.5">
                    <button
                      type="button"
                      onClick={() => void handleViewSubmittedExam()}
                      disabled={openingSubmission}
                      className={`w-full sm:w-auto min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl border-2 text-[15px] font-bold transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                        matchedSubmission
                          ? 'border-emerald-600 bg-emerald-50 hover:bg-emerald-100 text-emerald-950 shadow-xs'
                          : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      {openingSubmission ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin text-emerald-700" />
                          <span>Đang mở bài...</span>
                        </>
                      ) : (
                        <>
                          <FileCheck2
                            className={`w-4 h-4 ${
                              matchedSubmission ? 'text-emerald-700' : 'text-slate-600'
                            }`}
                          />
                          <span>
                            {isSubmissionConfirmedStatus(matchedSubmission?.status) &&
                            matchedSubmission?.officialTotal != null
                              ? `Xem bài đã làm (${formatVnScore(matchedSubmission.officialTotal)} đ)`
                              : 'Xem bài đã làm'}
                          </span>
                        </>
                      )}
                    </button>

                    <button
                      type="submit"
                      disabled={!canStart}
                      className="w-full sm:w-auto min-h-[48px] inline-flex items-center justify-center gap-2 px-7 py-2.5 rounded-xl bg-blue-800 hover:bg-blue-900 active:scale-[0.99] text-white text-base font-bold disabled:opacity-45 disabled:cursor-not-allowed transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer shadow-xs"
                    >
                      {starting ? (
                        <>
                          <Loader2 className="w-5 h-5 animate-spin" />
                          <span>Đang mở đề...</span>
                        </>
                      ) : (
                        <>
                          <span>Vào làm bài</span>
                          <ArrowRight className="w-5 h-5" />
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>

        {/* RIGHT / SECONDARY: Visual Context, Quick Guide & Own Device Receipts */}
        <aside className="lg:col-span-5 space-y-5">
          {/* Study Banner */}
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="aspect-[16/9] bg-blue-50 overflow-hidden">
              {!bannerFailed ? (
                <img
                  src={BANNER_SRC}
                  alt="Vở ô li giải phương trình, đồ thị parabol và dựng hình học tam giác với compa và ê ke trên bàn học"
                  referrerPolicy="no-referrer"
                  onError={() => setBannerFailed(true)}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-gradient-to-br from-blue-50 via-white to-amber-50">
                  <BookOpen className="w-9 h-9 text-blue-600 mb-2" />
                  <p className="font-semibold text-sm text-slate-800">
                    Toán THCS – THCS Nam Cửa Việt
                  </p>
                </div>
              )}
            </div>
            <div className="p-4 sm:p-5 space-y-2.5 text-sm">
              <p className="font-bold text-slate-900">Cách nộp bài trên điện thoại & máy tính</p>
              <ol className="space-y-1.5 text-xs sm:text-sm text-slate-600 leading-relaxed">
                <li>1. Đọc nguyên văn đề bài và viết bài làm vào vở hoặc tệp Word/PDF.</li>
                <li>2. Bấm nút Nộp bài ngay dưới đề để chụp ảnh từng trang hoặc đính kèm tệp.</li>
                <li>3. Bài làm được lưu an toàn và chuyển đến giáo viên chấm điểm, nhận xét.</li>
              </ol>
            </div>
          </div>

          {/* Own Submitted Results on This Device */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">Bài đã nộp trên máy này</h3>
              <Clock className="w-4 h-4 text-slate-400" />
            </div>

            {receipts.length === 0 ? (
              <p className="py-5 text-center rounded-xl bg-slate-50 border border-slate-100 text-xs sm:text-sm text-slate-500">
                Chưa có bài nộp nào trên thiết bị này.
              </p>
            ) : (
              <div className="divide-y divide-slate-100">
                {receipts.map((rec) => (
                  <button
                    key={rec.submissionId}
                    type="button"
                    onClick={() => onOpenReceipt(rec)}
                    className="w-full min-h-[52px] text-left py-2.5 first:pt-1 last:pb-0 hover:bg-slate-50 rounded-lg px-2 -mx-2 transition-colors flex items-start justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">
                        {rec.examTitle}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {rec.studentName} · Lớp {rec.className}
                      </p>
                      <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
                        Nộp lúc {formatVnDateTime(rec.submittedAt)}
                      </p>
                    </div>
                    <FileCheck2 className="w-4 h-4 text-blue-600 shrink-0 mt-1" />
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>
      </section>

      {/* Mobile Sticky Bottom CTA Bar (< lg, 64px height = ~8% of phone screen; hidden while picker open) */}
      {status?.isActive && !pickerOpen && (
        <div className="lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-slate-200 px-3.5 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-bold text-slate-900 truncate">
                {selectedStudent
                  ? `${selectedStudent.fullName} · ${selectedClass}`
                  : `Lớp ${selectedClass || '—'} · Chưa chọn tên`}
              </p>
              <p className="text-xs text-slate-500 truncate">
                {isSubmissionConfirmedStatus(matchedSubmission?.status) &&
                matchedSubmission?.officialTotal != null
                  ? `Đã chấm: ${formatVnScore(matchedSubmission.officialTotal)} đ`
                  : selectedExamMeta
                    ? `Đề ${String(selectedExamMeta.examNumber).padStart(2, '0')}`
                    : 'Chưa chọn đề'}
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleViewSubmittedExam()}
                disabled={openingSubmission}
                className={`min-h-[46px] inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl border text-xs font-bold whitespace-nowrap shrink-0 cursor-pointer ${
                  matchedSubmission
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-950'
                    : 'border-slate-300 bg-white text-slate-800'
                }`}
              >
                {openingSubmission ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <>
                    <FileCheck2 className="w-4 h-4 text-emerald-700" />
                    <span>Xem bài</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void triggerStartExam()}
                disabled={starting}
                className="min-h-[46px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-blue-800 hover:bg-blue-900 active:scale-[0.99] text-white text-sm font-bold disabled:opacity-50 transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer shadow-xs"
              >
                {starting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <>
                    <span>Làm bài</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Responsive Student Roster Picker (Bottom Sheet on Phone, Modal on Desktop) */}
      {pickerOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => setPickerOpen(false)}
        >
          <div
            className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl max-h-[85vh] sm:max-h-[80vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200 pb-[env(safe-area-inset-bottom)]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Mobile drag handle */}
            <div className="sm:hidden pt-2.5 pb-1 flex justify-center">
              <div className="w-10 h-1.5 rounded-full bg-slate-300" />
            </div>

            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Chọn họ và tên – Lớp {selectedClass}
                </h3>
                <p className="text-xs text-slate-500 tabular-nums">
                  Danh sách chính thức ({students.length} học sinh)
                </p>
              </div>
              <button
                type="button"
                aria-label="Đóng danh sách"
                onClick={() => setPickerOpen(false)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Search bar inside sheet */}
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/70">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  type="search"
                  autoComplete="off"
                  value={studentQuery}
                  onChange={(e) => setStudentQuery(e.target.value)}
                  placeholder="Gõ tên hoặc số thứ tự (có dấu hoặc không dấu)..."
                  className="w-full min-h-[44px] pl-10 pr-9 py-2.5 rounded-xl bg-white border border-slate-300 text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
                {studentQuery && (
                  <button
                    type="button"
                    aria-label="Xóa từ khóa tìm kiếm"
                    onClick={() => {
                      setStudentQuery('');
                      searchInputRef.current?.focus();
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {/* Scrollable student rows (min-h-[52px] touch hitbox) */}
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 px-2 py-1">
              {filteredStudents.length === 0 ? (
                <div className="py-12 px-4 text-center text-sm text-slate-500">
                  Không tìm thấy học sinh phù hợp trong danh sách lớp {selectedClass}.
                </div>
              ) : (
                filteredStudents.map((st) => {
                  const isSelected = selectedStudent?.id === st.id;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => {
                        setSelectedStudent(st);
                        setPickerOpen(false);
                        setFormError(null);
                      }}
                      className={`w-full min-h-[52px] px-3.5 py-3 rounded-xl text-left transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                        isSelected
                          ? 'bg-blue-50 text-blue-900 font-semibold'
                          : 'text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="w-7 text-xs font-mono tabular-nums text-slate-400 shrink-0">
                          {String(st.orderIndex).padStart(2, '0')}
                        </span>
                        <span className="text-sm sm:text-base truncate">{st.fullName}</span>
                      </div>
                      {isSelected && <Check className="w-4 h-4 text-blue-700 shrink-0" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* In-app Notice Modal: Student has not done the selected exam yet */}
      {notSubmittedNotice && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="not-submitted-title"
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setNotSubmittedNotice(null)}
        >
          <div
            className="bg-white w-full max-w-sm rounded-2xl border border-slate-200 shadow-2xl p-6 space-y-4 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-2">
              <h3 id="not-submitted-title" className="text-lg font-bold text-slate-900">
                Bạn chưa làm bài này
              </h3>
              <p className="text-sm text-slate-600 leading-relaxed">
                {notSubmittedNotice.studentName} · Lớp {notSubmittedNotice.className} chưa có bài nộp cho{' '}
                <span className="font-semibold text-slate-800">{notSubmittedNotice.examLabel}</span>.
                Hãy bấm &ldquo;Vào làm bài&rdquo; để bắt đầu làm đề này nhé.
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setNotSubmittedNotice(null)}
                className="flex-1 min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-sm font-semibold text-slate-700 cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={() => {
                  setNotSubmittedNotice(null);
                  void triggerStartExam();
                }}
                className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-blue-800 hover:bg-blue-900 text-sm font-bold text-white cursor-pointer"
              >
                <span>Vào làm bài</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
