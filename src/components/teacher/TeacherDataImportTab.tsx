import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  FileSpreadsheet,
  FileText,
  Loader2,
  Plus,
  Power,
  Save,
  Sparkles,
  Trash2,
  Upload,
  UserPlus,
} from 'lucide-react';
import type {
  AuditLogEntry,
  ClassInfo,
  IntegrityReport,
  StudentRecord,
  TeacherExam,
} from '../../types.ts';
import { GRADE_LEVELS } from '../../types.ts';
import { apiJson, downloadProtectedFile } from '../../lib/api.ts';
import {
  attachExamVisualPdfFirestore,
  getDocSplitterAiStatusFirestore,
  ServerJsonError,
  type DocSplitterAiStatus,
} from '../../lib/firestoreStore.ts';
import { formatVnDateTime, getExamVisualPdf } from '../../lib/draftDb.ts';
import { buildToan9SampleExamPayload } from '../../lib/sampleMathExams.ts';
import { getNextSelectedClassAfterChange, normalizeClassCode } from '../../lib/classUtils.ts';
import { MathText } from '../common/MathText.tsx';

const AI_DOC_COOLDOWN_STORAGE_KEY = 'nguvan_ai_doc_split_cooldown_v1';

function loadStoredAiDocCooldown(): DocSplitterAiStatus | null {
  try {
    const raw = localStorage.getItem(AI_DOC_COOLDOWN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DocSplitterAiStatus;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveStoredAiDocCooldown(val: DocSplitterAiStatus | null): void {
  try {
    if (!val) {
      localStorage.removeItem(AI_DOC_COOLDOWN_STORAGE_KEY);
    } else {
      localStorage.setItem(AI_DOC_COOLDOWN_STORAGE_KEY, JSON.stringify(val));
    }
  } catch {
    // ignore storage errors
  }
}

function formatCountdownVi(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours} giờ ${String(mins).padStart(2, '0')} phút ${String(secs).padStart(2, '0')} giây`;
  }
  if (mins > 0) {
    return `${mins} phút ${String(secs).padStart(2, '0')} giây`;
  }
  return `${secs} giây`;
}

interface TeacherDataImportTabProps {
  token: string;
  report: IntegrityReport | null;
  exams: TeacherExam[];
  onRefreshAll: () => Promise<void>;
  onRequestDeleteClass?: (cls: ClassInfo) => void;
}

export function TeacherDataImportTab({
  token,
  report,
  exams,
  onRefreshAll,
  onRequestDeleteClass,
}: TeacherDataImportTabProps) {
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [uploadingDocx, setUploadingDocx] = useState(false);
  const [loadingSampleToan9, setLoadingSampleToan9] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [docxFeedback, setDocxFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [aiDocCooldown, setAiDocCooldown] = useState<DocSplitterAiStatus | null>(() =>
    loadStoredAiDocCooldown()
  );
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Grade level selection & append/overwrite mode for Word/PDF upload
  const [uploadGradeLevel, setUploadGradeLevel] = useState<number>(7);
  const [uploadImportMode, setUploadImportMode] = useState<'append' | 'overwrite'>('append');
  const [examGradeFilter, setExamGradeFilter] = useState<'all' | number>('all');

  // Add new class
  const [newClassGrade, setNewClassGrade] = useState<number>(7);
  const [newClassName, setNewClassName] = useState('');
  const [addingClass, setAddingClass] = useState(false);
  const [addClassFeedback, setAddClassFeedback] = useState<{
    type: 'error' | 'success';
    text: string;
  } | null>(null);
  const newClassInputRef = useRef<HTMLInputElement | null>(null);

  // Selected class for viewing/editing roster
  const [selectedRosterClass, setSelectedRosterClass] = useState<string>(
    report?.classes[0]?.name || ''
  );
  const [rosterStudents, setRosterStudents] = useState<StudentRecord[]>([]);
  const [newStudentName, setNewStudentName] = useState('');
  const [editingStudentId, setEditingStudentId] = useState<number | null>(null);
  const [editingStudentName, setEditingStudentName] = useState('');

  // Manual Exam create/edit form
  const [showExamEditor, setShowExamEditor] = useState(false);
  const [editExamId, setEditExamId] = useState<string | null>(null);
  const [editExamGradeLevel, setEditExamGradeLevel] = useState<number>(7);
  const [editExamNumber, setEditExamNumber] = useState<number>(1);
  const [editExamTitle, setEditExamTitle] = useState('');
  const [editExamFullText, setEditExamFullText] = useState('');
  const [editExamRubricText, setEditExamRubricText] = useState('');
  const [showMathPreview, setShowMathPreview] = useState(true);

  // Audit logs
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  const classes: ClassInfo[] = useMemo(() => report?.classes ?? [], [report?.classes]);

  useEffect(() => {
    const next = getNextSelectedClassAfterChange(classes, selectedRosterClass);
    if (next !== selectedRosterClass) {
      setSelectedRosterClass(next);
    }
  }, [classes, selectedRosterClass]);

  const loadRoster = async (clsName: string) => {
    if (!clsName) return;
    try {
      const res = await apiJson<{ students: StudentRecord[] }>(
        `/api/teacher/classes/${encodeURIComponent(clsName)}/students`,
        {},
        token
      );
      setRosterStudents(res.students);
    } catch {
      setRosterStudents([]);
    }
  };

  const loadAuditLogs = async () => {
    try {
      const res = await apiJson<{ logs: AuditLogEntry[] }>('/api/teacher/audit-logs', {}, token);
      setAuditLogs(res.logs);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadRoster(selectedRosterClass);
  }, [selectedRosterClass, token, report]);

  useEffect(() => {
    void loadAuditLogs();
    void getDocSplitterAiStatusFirestore().then((serverCooldown) => {
      if (serverCooldown && serverCooldown.quotaExhausted) {
        setAiDocCooldown(serverCooldown);
        saveStoredAiDocCooldown(serverCooldown);
      }
    });
  }, [token]);

  useEffect(() => {
    if (!aiDocCooldown?.retryAtIso) return;
    setCooldownNowMs(Date.now());
    const id = window.setInterval(() => {
      setCooldownNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [aiDocCooldown?.retryAtIso]);

  const [attachingPdfExamId, setAttachingPdfExamId] = useState<string | null>(null);
  const [exportingOmmlExamId, setExportingOmmlExamId] = useState<string | null>(null);

  async function handleAttachExamVisualPdf(ex: TeacherExam, file: File) {
    setAttachingPdfExamId(ex.id);
    setError(null);
    setNotice(null);
    try {
      const attached = await attachExamVisualPdfFirestore({
        examId: ex.id,
        gradeLevel: ex.gradeLevel ?? 7,
        file,
      });
      const prefix = attached.convertedFromWord
        ? `Đã chuyển tệp Word sang PDF cấu trúc "${attached.fileName}"`
        : `Đã gắn PDF gốc đề & ĐA "${attached.fileName}"`;
      const msg = attached.warning
        ? `${prefix} (${attached.pageCount} trang) cho "${ex.title}". ${attached.warning}`
        : `${prefix} (${attached.pageCount} trang) cho "${ex.title}" — khi bấm "Chấm bằng AI" hệ thống sẽ tự gộp chung cùng bài làm học sinh.`;
      setNotice(msg);
      await onRefreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không gắn được tệp PDF gốc đề & đáp án.');
    } finally {
      setAttachingPdfExamId(null);
    }
  }

  async function handleDownloadExamVisualPdf(ex: TeacherExam) {
    setError(null);
    try {
      const localRec = await getExamVisualPdf(ex.id).catch(() => null);
      if (localRec?.blob && localRec.blob.size > 0) {
        const objUrl = URL.createObjectURL(localRec.blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = localRec.fileName || `de_${ex.gradeLevel ?? 7}_${ex.examNumber}_anh.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
        return;
      }
      if (ex.visualPdfUrl) {
        await downloadProtectedFile(
          ex.visualPdfUrl,
          token,
          `de_${ex.gradeLevel ?? 7}_${ex.examNumber}_anh.pdf`
        );
        return;
      }
      setError('Chưa tìm thấy tệp ảnh PDF đề & đáp án trên máy hoặc Google Drive.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được tệp ảnh PDF đề & đáp án.');
    }
  }

  async function handleExportExamOmmlDocx(ex: TeacherExam) {
    setError(null);
    setExportingOmmlExamId(ex.id);
    try {
      let visualPdfBlob: Blob | null = null;
      const localRec = await getExamVisualPdf(ex.id).catch(() => null);
      if (localRec?.blob && localRec.blob.size > 0) {
        visualPdfBlob = localRec.blob;
      } else if (ex.visualPdfUrl) {
        try {
          const resp = await fetch(ex.visualPdfUrl, {
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          });
          if (resp.ok) {
            const fetched = await resp.blob();
            if (fetched.size > 0) visualPdfBlob = fetched;
          }
        } catch {
          // Non-fatal: still export Word OMML with text & inline images
        }
      }

      const { downloadExamAsOmmlDocx } = await import('../../lib/aiWordExporter.ts');
      const res = await downloadExamAsOmmlDocx(ex, { visualPdfBlob });
      const parts: string[] = [];
      if (res.inlineImageCount > 0) parts.push(`${res.inlineImageCount} hình minh hoạ`);
      if (res.appendixPageCount > 0) parts.push(`${res.appendixPageCount} trang phụ lục hình gốc`);
      const mediaNote = parts.length > 0 ? ` (đã nhúng kèm ${parts.join(' và ')})` : '';
      setNotice(`Đã xuất bản Word chuẩn Equation (OMML): "${res.fileName}"${mediaNote}.`);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Không xuất được tệp Word chuẩn OMML. Vui lòng thử lại.'
      );
    } finally {
      setExportingOmmlExamId(null);
    }
  }

  async function handleUploadDocx(file: File) {
    setUploadingDocx(true);
    setDocxFeedback(null);
    setBusyMessage(
      `Đang đọc tệp "${file.name}" cho Khối ${uploadGradeLevel} — tự động tạo bản ảnh PDF (nếu thiếu chi tiết sẽ đọc KIE bằng Gemini) để xuất 1 bản LaTeX + 1 bản ảnh PDF đề & đáp án...`
    );
    setNotice(null);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('gradeLevel', String(uploadGradeLevel));
      formData.append('importMode', uploadImportMode);
      const res = await apiJson<{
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
      }>(
        '/api/teacher/exams/import-docx',
        { method: 'POST', body: formData },
        token
      );
      if (res.analysisMode === 'ai') {
        setAiDocCooldown(null);
        saveStoredAiDocCooldown(null);
      }
      const modeLabel =
        res.extractionMode === 'visual_pdf' || res.extractionMode === 'xml_plus_visual_pdf'
          ? 'AI đã đọc KIE qua bản ảnh PDF và xuất song song'
          : res.analysisMode === 'ai'
            ? 'AI đã tự động phân tích và tách'
            : 'Hệ thống đã trích xuất theo cấu trúc tiêu đề';
      const dualNote = res.visualPdfPageCount
        ? ` Đã lưu song song 1 bản LaTeX + 1 bản ảnh PDF đề & đáp án (${res.visualPdfPageCount} trang) để đưa vào chấm AI.`
        : '';
      const appendNote =
        (res.importMode ?? uploadImportMode) === 'append'
          ? res.remappedCount && res.remappedCount > 0
            ? ` (Chèn thêm, giữ nguyên đề cũ — đã tự đánh số nối tiếp ${res.remappedCount} đề mới.)`
            : ' (Chèn thêm, giữ nguyên toàn bộ đề cũ.)'
          : ' (Chế độ ghi đè nếu trùng số đề.)';
      const summaryMsg = `[Khối ${res.gradeLevel ?? uploadGradeLevel}] ${modeLabel} được ${res.extractedCount} đề thi và ${res.rubricsCount} đáp án / hướng dẫn chấm từ tệp "${file.name}".${appendNote}${dualNote} ${res.aiSummary || ''}`.trim();
      setNotice(summaryMsg);
      setDocxFeedback({ type: 'success', text: summaryMsg });
      setExamGradeFilter(uploadGradeLevel);
      await onRefreshAll();
      await loadAuditLogs();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Lỗi đọc tệp Word.';
      if (err instanceof ServerJsonError && err.aiStatus) {
        setAiDocCooldown(err.aiStatus);
        saveStoredAiDocCooldown(err.aiStatus);
      }
      setError(errMsg);
      setDocxFeedback({ type: 'error', text: errMsg });
    } finally {
      setUploadingDocx(false);
      setBusyMessage(null);
    }
  }

  async function handleUploadExcel(className: string, file: File) {
    setBusyMessage(`Đang đọc danh sách lớp ${className} từ tệp Excel...`);
    setNotice(null);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await apiJson<{ importedCount: number; warnings: string[] }>(
        `/api/teacher/classes/${encodeURIComponent(className)}/import-excel`,
        { method: 'POST', body: formData },
        token
      );
      const warnSuffix = res.warnings.length > 0 ? ` Lưu ý: ${res.warnings.join(' ')}` : '';
      setNotice(
        `Đã nhập ${res.importedCount} học sinh lớp ${className} đúng thứ tự Excel gốc.${warnSuffix}`
      );
      await onRefreshAll();
      await loadRoster(className);
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lỗi đọc tệp Excel.');
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleAddClass(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setAddClassFeedback(null);

    const trimmed = newClassName.trim();
    if (!trimmed) {
      setAddClassFeedback({
        type: 'error',
        text: 'Vui lòng nhập tên lớp vào ô bên cạnh (ví dụ: 6A1, 7A7, 8A1, 9A1) rồi bấm Thêm lớp.',
      });
      newClassInputRef.current?.focus();
      return;
    }

    setAddingClass(true);
    try {
      const res = await apiJson<{ classes: ClassInfo[] }>(
        '/api/teacher/classes',
        { method: 'POST', body: JSON.stringify({ name: trimmed, gradeLevel: newClassGrade }) },
        token
      );
      const normalizedGuess = normalizeClassCode(trimmed);
      const added =
        res.classes.find((c) => c.name.toUpperCase() === normalizedGuess)?.name || normalizedGuess;
      setNewClassName('');
      const msg = `Đã thêm lớp ${added} (Khối ${newClassGrade}). Cô/thầy có thể nhập tệp Excel danh sách lớp ${added} ngay bên dưới.`;
      setNotice(msg);
      setAddClassFeedback({ type: 'success', text: msg });
      await onRefreshAll();
      setSelectedRosterClass(added);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Không thể thêm lớp mới.';
      setError(errMsg);
      setAddClassFeedback({ type: 'error', text: errMsg });
      newClassInputRef.current?.focus();
    } finally {
      setAddingClass(false);
    }
  }

  async function handleDeleteClass(className: string) {
    setError(null);
    setNotice(null);
    try {
      await apiJson(`/api/teacher/classes/${encodeURIComponent(className)}`, { method: 'DELETE' }, token);
      setNotice(`Đã xóa lớp ${className}.`);
      await onRefreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xóa lớp.');
    }
  }

  async function handleAddStudent(e: React.FormEvent) {
    e.preventDefault();
    if (!newStudentName.trim() || !selectedRosterClass) return;
    setError(null);
    try {
      await apiJson(
        `/api/teacher/classes/${encodeURIComponent(selectedRosterClass)}/students`,
        { method: 'POST', body: JSON.stringify({ fullName: newStudentName.trim() }) },
        token
      );
      setNewStudentName('');
      await onRefreshAll();
      await loadRoster(selectedRosterClass);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể thêm học sinh.');
    }
  }

  async function handleSaveStudentEdit(studentId: number) {
    if (!editingStudentName.trim()) return;
    setError(null);
    try {
      await apiJson(
        `/api/teacher/students/${studentId}`,
        { method: 'PATCH', body: JSON.stringify({ fullName: editingStudentName.trim() }) },
        token
      );
      setEditingStudentId(null);
      setEditingStudentName('');
      await loadRoster(selectedRosterClass);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể cập nhật tên học sinh.');
    }
  }

  async function handleDeleteStudent(studentId: number) {
    setError(null);
    try {
      await apiJson(`/api/teacher/students/${studentId}`, { method: 'DELETE' }, token);
      await onRefreshAll();
      await loadRoster(selectedRosterClass);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xóa học sinh.');
    }
  }

  function openExamForEdit(ex?: TeacherExam) {
    if (ex) {
      setEditExamId(ex.id);
      setEditExamGradeLevel(ex.gradeLevel ?? 7);
      setEditExamNumber(ex.examNumber);
      setEditExamTitle(ex.title);
      setEditExamFullText(ex.fullText);
      setEditExamRubricText(ex.rubricText);
    } else {
      const targetGrade = examGradeFilter === 'all' ? uploadGradeLevel : examGradeFilter;
      const gradeExams = exams.filter((x) => (x.gradeLevel ?? 7) === targetGrade);
      const nextNum =
        gradeExams.length > 0 ? Math.max(...gradeExams.map((x) => x.examNumber)) + 1 : 1;
      setEditExamId(null);
      setEditExamGradeLevel(targetGrade);
      setEditExamNumber(nextNum);
      setEditExamTitle(`Đề luyện thi số ${String(nextNum).padStart(2, '0')} – Toán ${targetGrade}`);
      setEditExamFullText('');
      setEditExamRubricText('');
    }
    setShowExamEditor(true);
  }

  async function handleSaveExam(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await apiJson(
        '/api/teacher/exams',
        {
          method: 'POST',
          body: JSON.stringify({
            examId: editExamId,
            gradeLevel: editExamGradeLevel,
            examNumber: editExamNumber,
            title: editExamTitle,
            fullText: editExamFullText,
            rubricText: editExamRubricText,
          }),
        },
        token
      );
      setShowExamEditor(false);
      setNotice(
        `Đã lưu Khối ${editExamGradeLevel} – Đề ${String(editExamNumber).padStart(2, '0')} và Hướng dẫn chấm.`
      );
      await onRefreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể lưu đề ôn luyện.');
    }
  }

  async function handleLoadSampleToan9() {
    setLoadingSampleToan9(true);
    setError(null);
    setNotice(null);
    try {
      const payload = buildToan9SampleExamPayload();
      await apiJson(
        '/api/teacher/exams',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        token
      );
      setExamGradeFilter(9);
      setNotice(
        `Đã nạp "${payload.title}" (16 câu Trắc nghiệm + 5 câu Tự luận và Hướng dẫn chấm chi tiết) vào Khối 9.`
      );
      await onRefreshAll();
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể nạp đề mẫu Toán 9.');
    } finally {
      setLoadingSampleToan9(false);
    }
  }

  async function handleDeleteExam(examId: string) {
    setError(null);
    try {
      await apiJson(`/api/teacher/exams/${encodeURIComponent(examId)}`, { method: 'DELETE' }, token);
      setNotice('Đã xóa đề ôn luyện.');
      await onRefreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xóa đề.');
    }
  }

  async function handleToggleActive(nextActive: boolean) {
    setError(null);
    setNotice(null);
    setTogglingActive(true);
    try {
      await apiJson(
        '/api/teacher/integrity/confirm',
        { method: 'POST', body: JSON.stringify({ active: nextActive }) },
        token
      );
      setNotice(
        nextActive
          ? 'Đã xác nhận dữ liệu hợp lệ và KÍCH HOẠT hệ thống cho học sinh làm bài!'
          : 'Đã tạm dừng vận hành chính thức để giáo viên chỉnh sửa dữ liệu.'
      );
      await onRefreshAll();
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể thay đổi trạng thái hệ thống.');
    } finally {
      setTogglingActive(false);
    }
  }

  return (
    <div className="space-y-6">
      {busyMessage && (
        <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 text-sm font-medium text-blue-900">
          {busyMessage}
        </div>
      )}
      {notice && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900">
          {notice}
        </div>
      )}
      {error && (
        <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* SECTION A2: Integrity Verification Report */}
      {report && (
        <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                Báo cáo kiểm tra tính toàn vẹn dữ liệu nguồn
              </h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Hệ thống chỉ cho phép học sinh làm bài sau khi giáo viên kiểm tra và xác nhận dữ
                liệu hợp lệ.
              </p>
            </div>
            <div className="flex items-center gap-2.5">
              {report.isConfirmedActive ? (
                <button
                  type="button"
                  disabled={togglingActive}
                  onClick={() => void handleToggleActive(false)}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 text-sm font-bold disabled:opacity-60 cursor-pointer"
                >
                  {togglingActive ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Power className="w-4 h-4" />
                  )}
                  Đang vận hành chính thức (Tạm dừng)
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    togglingActive ||
                    (exams.length === 0 && report.examsExtracted === 0 && !report.isReadyForActivation)
                  }
                  onClick={() => void handleToggleActive(true)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold disabled:opacity-50 cursor-pointer"
                >
                  {togglingActive ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}
                  Xác nhận dữ liệu hợp lệ & Kích hoạt
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Số đề đã trích xuất</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {report.examsExtracted}
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                Hợp lệ: {report.validExamsCount} đề
              </p>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Hướng dẫn chấm</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {report.rubricsExtracted}
              </p>
              <p className="text-xs text-slate-500 mt-0.5">Lưu mật tại máy chủ</p>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Số lớp đang quản lý</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {report.classes.length}
              </p>
              <p className="text-xs text-slate-500 mt-0.5 truncate">
                {report.classes.map((c) => `${c.name} (${c.studentCount})`).join(', ')}
              </p>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Tình trạng vận hành</p>
              <p
                className={`text-base font-bold mt-1.5 ${
                  report.isConfirmedActive ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                {report.isConfirmedActive ? 'Đã kích hoạt' : 'Chờ xác nhận'}
              </p>
              {report.confirmedAt && (
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Lúc {formatVnDateTime(report.confirmedAt)}
                </p>
              )}
            </div>
          </div>

          {report.issues.length > 0 && (
            <div className="space-y-2">
              {report.issues.map((issue, idx) => (
                <div
                  key={idx}
                  className={`px-4 py-2.5 rounded-xl border text-sm flex items-start gap-2.5 ${
                    issue.severity === 'error'
                      ? 'bg-red-50 border-red-200 text-red-800'
                      : 'bg-amber-50 border-amber-200 text-amber-950'
                  }`}
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{issue.message}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* EXAMS & RUBRICS MANAGEMENT */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileText className="w-5 h-5 text-blue-700" />
              1. Bộ đề luyện thi Toán & Hướng dẫn chấm (Word .docx / PDF hoặc cập nhật từng đề)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Tệp đề hiện tại: <strong>{report?.wordFilename || 'Chưa tải lên'}</strong> ·{' '}
              <span>
                Đọc trực tiếp công thức Equation (OMML) trong Word &amp; PDF chuẩn hóa sang LaTeX
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1.5 bg-slate-100 border border-slate-200 rounded-xl px-2.5 py-1.5">
              <label
                htmlFor="docx-upload-grade"
                className="text-xs font-bold text-slate-700 whitespace-nowrap"
              >
                Tải đề cho:
              </label>
              <select
                id="docx-upload-grade"
                value={uploadGradeLevel}
                disabled={uploadingDocx}
                onChange={(e) => setUploadGradeLevel(Number(e.target.value))}
                className="px-2 py-1 rounded-lg bg-white border border-slate-300 text-sm font-bold text-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-600 cursor-pointer"
              >
                {GRADE_LEVELS.map((g) => (
                  <option key={g} value={g}>
                    Khối {g}
                  </option>
                ))}
              </select>
              <select
                aria-label="Chế độ lưu khi tải đề mới"
                value={uploadImportMode}
                disabled={uploadingDocx}
                onChange={(e) =>
                  setUploadImportMode(e.target.value === 'overwrite' ? 'overwrite' : 'append')
                }
                className="px-2 py-1 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600 cursor-pointer"
              >
                <option value="append">Chèn thêm (không đè đề cũ)</option>
                <option value="overwrite">Ghi đè nếu trùng số đề</option>
              </select>
            </div>

            <label
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors ${
                uploadingDocx ? 'opacity-70 pointer-events-none' : 'cursor-pointer'
              }`}
            >
              {uploadingDocx ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Sparkles className="w-4 h-4" />
              )}
              {uploadingDocx
                ? `Đang tách đề & chuẩn hóa công thức Khối ${uploadGradeLevel}...`
                : `AI tách Word / PDF – Khối ${uploadGradeLevel}`}
              <input
                type="file"
                accept=".docx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                disabled={uploadingDocx}
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadDocx(f);
                  e.target.value = '';
                }}
              />
            </label>
            <button
              type="button"
              onClick={() => openExamForEdit()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-semibold cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Thêm / Nhập tay 1 đề
            </button>
            <button
              type="button"
              disabled={loadingSampleToan9 || uploadingDocx}
              onClick={() => void handleLoadSampleToan9()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-900 text-sm font-semibold disabled:opacity-60 cursor-pointer"
            >
              {loadingSampleToan9 ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              Nạp đề mẫu Toán 9 (Đề 2)
            </button>
          </div>
        </div>

        {/* Grade Level Filter Strip for Exams */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExamGradeFilter('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              examGradeFilter === 'all'
                ? 'bg-blue-700 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            Tất cả khối ({exams.length})
          </button>
          {GRADE_LEVELS.map((g) => {
            const cnt = exams.filter((x) => (x.gradeLevel ?? 7) === g).length;
            return (
              <button
                key={g}
                type="button"
                onClick={() => setExamGradeFilter(g)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  examGradeFilter === g
                    ? 'bg-blue-700 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Khối {g} ({cnt})
              </button>
            );
          })}
        </div>

        {uploadingDocx && (
          <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 text-xs sm:text-sm text-blue-900 flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-blue-700 shrink-0" />
            <span>
              Hệ thống đang đọc tệp Word / PDF: nếu phát hiện ảnh, công thức ẩn hoặc thiếu chi tiết sẽ
              tự dựng bản ảnh PDF để đọc KIE bằng Gemini, sau đó xuất song song 1 bản LaTeX và 1 bản
              ảnh PDF cả đề &amp; đáp án phục vụ chấm AI...
            </span>
          </div>
        )}

        {aiDocCooldown && !uploadingDocx && (() => {
          const retryMs = aiDocCooldown.retryAtIso ? Date.parse(aiDocCooldown.retryAtIso) : null;
          const remainingMs = retryMs && Number.isFinite(retryMs) ? retryMs - cooldownNowMs : 0;
          const isReadyNow = retryMs !== null && Number.isFinite(retryMs) && remainingMs <= 0;

          return (
            <div
              className={`p-3.5 rounded-xl border text-xs sm:text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${
                isReadyNow
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                  : 'bg-red-50 border-red-300 text-red-900'
              }`}
            >
              <div className="flex items-start gap-2.5">
                <Clock
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    isReadyNow ? 'text-emerald-700' : 'text-red-700'
                  }`}
                />
                <div className="space-y-0.5">
                  {isReadyNow ? (
                    <>
                      <p className="font-bold">
                        Đã đến giờ mở lại lượt AI tách đề!
                      </p>
                      <p>
                        Cô/thầy có thể bấm nút <strong>AI tách Word / PDF</strong> ở trên để tiếp tục tách tự động đề và đáp án.
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="font-bold">{aiDocCooldown.reason}</p>
                      {aiDocCooldown.retryAtDisplay && (
                        <p className="font-semibold tabular-nums">
                          Thời điểm có thể dùng AI tách lại: {aiDocCooldown.retryAtDisplay}
                          {remainingMs > 0 ? ` (còn ${formatCountdownVi(remainingMs)})` : ''}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAiDocCooldown(null);
                  saveStoredAiDocCooldown(null);
                }}
                className="self-start sm:self-center px-3 py-1.5 rounded-lg bg-white border border-current/25 text-xs font-semibold hover:bg-white/80 whitespace-nowrap cursor-pointer"
              >
                Đã hiểu
              </button>
            </div>
          );
        })()}

        {docxFeedback && !uploadingDocx && (docxFeedback.type === 'success' || !aiDocCooldown) && (
          <div
            className={`p-3.5 rounded-xl border text-xs sm:text-sm ${
              docxFeedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            {docxFeedback.text}
          </div>
        )}

        {/* Manual Exam Create / Edit Form */}
        {showExamEditor && (
          <form
            onSubmit={handleSaveExam}
            className="bg-slate-50 border border-slate-200 rounded-xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-slate-900">
                Cập nhật nguyên văn Đề & Hướng dẫn chấm
              </h4>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setShowMathPreview((v) => !v)}
                  className="text-xs font-semibold text-blue-700 hover:text-blue-900 cursor-pointer"
                >
                  {showMathPreview ? 'Ẩn xem trước công thức' : 'Xem trước công thức toán'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowExamEditor(false)}
                  className="text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  Đóng
                </button>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-6 gap-3">
              <div className="sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-700 mb-1">Khối</label>
                <select
                  value={editExamGradeLevel}
                  onChange={(e) => setEditExamGradeLevel(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-bold text-blue-900"
                >
                  {GRADE_LEVELS.map((g) => (
                    <option key={g} value={g}>
                      Khối {g}
                    </option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-700 mb-1">Số đề</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  required
                  value={editExamNumber}
                  onChange={(e) => setEditExamNumber(Number(e.target.value) || 1)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono"
                />
              </div>
              <div className="sm:col-span-4">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Tiêu đề đề thi
                </label>
                <input
                  type="text"
                  required
                  value={editExamTitle}
                  onChange={(e) => setEditExamTitle(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Nguyên văn đề thi (hỗ trợ công thức LaTeX $...$ / $$...$$)
                </label>
                <textarea
                  rows={10}
                  required
                  value={editExamFullText}
                  onChange={(e) => setEditExamFullText(e.target.value)}
                  placeholder="Dán nguyên văn Đề thi Toán (Phần I và Phần II – Tự luận)..."
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-sans"
                />
                {showMathPreview && editExamFullText.trim() && (
                  <div className="p-3 rounded-lg border border-slate-200 bg-white text-sm text-slate-900 max-h-60 overflow-y-auto">
                    <p className="text-[11px] font-bold text-slate-500 mb-1.5">
                      Xem trước hiển thị công thức đề thi:
                    </p>
                    <MathText text={editExamFullText} />
                  </div>
                )}
              </div>
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-blue-800">
                  Hướng dẫn chấm & Biểu điểm (BẢO MẬT – chỉ lưu backend để AI và GV chấm)
                </label>
                <textarea
                  rows={10}
                  required
                  value={editExamRubricText}
                  onChange={(e) => setEditExamRubricText(e.target.value)}
                  placeholder="Dán nguyên văn Hướng dẫn chấm chi tiết của đề này..."
                  className="w-full px-3 py-2 rounded-lg border border-blue-200 bg-white text-sm font-sans"
                />
                {showMathPreview && editExamRubricText.trim() && (
                  <div className="p-3 rounded-lg border border-blue-200 bg-white text-sm text-slate-900 max-h-60 overflow-y-auto">
                    <p className="text-[11px] font-bold text-blue-700 mb-1.5">
                      Xem trước hiển thị công thức đáp án:
                    </p>
                    <MathText text={editExamRubricText} />
                  </div>
                )}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowExamEditor(false)}
                className="px-4 py-2 rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-700 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-blue-700 text-white text-sm font-bold hover:bg-blue-800 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                Lưu đề & Hướng dẫn chấm
              </button>
            </div>
          </form>
        )}

        {/* Extracted Exams Table */}
        <div className="overflow-x-auto border border-slate-200 rounded-xl">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <th className="py-2.5 px-4 text-left font-semibold w-24">Khối</th>
                <th className="py-2.5 px-4 text-left font-semibold w-24">Mã đề</th>
                <th className="py-2.5 px-4 text-left font-semibold">Tiêu đề đề ôn luyện</th>
                <th className="py-2.5 px-4 text-left font-semibold">Hướng dẫn chấm</th>
                <th className="py-2.5 px-4 text-left font-semibold">Trạng thái</th>
                <th className="py-2.5 px-4 text-right font-semibold">Cập nhật</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(() => {
                const visibleExams =
                  examGradeFilter === 'all'
                    ? exams
                    : exams.filter((x) => (x.gradeLevel ?? 7) === examGradeFilter);
                if (visibleExams.length === 0) {
                  return (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-500">
                        {examGradeFilter === 'all'
                          ? 'Chưa có đề nào. Hãy chọn khối rồi tải tệp Word/PDF (.docx, .pdf) hoặc nhấn "Thêm / Nhập tay 1 đề".'
                          : `Chưa có đề nào cho Khối ${examGradeFilter}. Hãy chọn Khối ${examGradeFilter} ở trên và tải tệp Word/PDF (.docx, .pdf) hoặc nhập tay.`}
                      </td>
                    </tr>
                  );
                }
                return visibleExams.map((ex) => (
                  <tr key={ex.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-bold text-blue-800 whitespace-nowrap">
                      Khối {ex.gradeLevel ?? 7}
                    </td>
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-700 whitespace-nowrap">
                      Đề {String(ex.examNumber).padStart(2, '0')}
                    </td>
                    <td className="py-2.5 px-4 font-medium text-slate-900">
                      <div>{ex.title}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-3">
                        {ex.hasVisualPdf && (
                          <button
                            type="button"
                            onClick={() => void handleDownloadExamVisualPdf(ex)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline cursor-pointer"
                          >
                            <Download className="w-3 h-3" />
                            Bản kép: LaTeX + PDF đề &amp; ĐA
                            {ex.visualPdfPageCount ? ` (${ex.visualPdfPageCount} trang)` : ''}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={exportingOmmlExamId === ex.id}
                          onClick={() => void handleExportExamOmmlDocx(ex)}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 hover:underline cursor-pointer disabled:opacity-60"
                          title="Xuất tệp Word (.docx) chuẩn Equation OMML sạch để AI và Microsoft Word đọc hiểu chính xác"
                        >
                          {exportingOmmlExamId === ex.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <FileText className="w-3 h-3" />
                          )}
                          <span>Xuất Word chuẩn OMML (AI)</span>
                        </button>
                        <label
                          className={`inline-flex items-center gap-1 text-xs font-semibold text-slate-600 hover:text-blue-700 hover:underline ${
                            attachingPdfExamId === ex.id
                              ? 'opacity-60 pointer-events-none'
                              : 'cursor-pointer'
                          }`}
                        >
                          {attachingPdfExamId === ex.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Upload className="w-3 h-3" />
                          )}
                          <span>
                            {ex.hasVisualPdf ? 'Đổi PDF / Word' : 'Gắn PDF / Word gốc'}
                          </span>
                          <input
                            type="file"
                            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                            disabled={attachingPdfExamId === ex.id}
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) void handleAttachExamVisualPdf(ex, f);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-xs">
                      {ex.hasRubric ? (
                        <span className="text-emerald-700 font-semibold">
                          Có ({ex.rubricText.length} ký tự)
                        </span>
                      ) : (
                        <span className="text-red-700 font-semibold">Thiếu hướng dẫn chấm</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-xs font-semibold">
                      {ex.isValid || (ex.fullText || '').trim().length >= 50 ? (
                        <span className="text-emerald-700">Hợp lệ</span>
                      ) : (
                        <span className="text-amber-700">Chưa hợp lệ</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openExamForEdit(ex)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          Sửa
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteExam(ex.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Xóa
                        </button>
                      </div>
                    </td>
                  </tr>
                ));
              })()}
            </tbody>
          </table>
        </div>
      </section>

      {/* DYNAMIC CLASSES & EXCEL STUDENT ROSTERS */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-emerald-700" />
              2. Quản lý các lớp & Danh sách học sinh (Excel .xls / .xlsx)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Hỗ trợ thêm lớp cho mọi khối (Khối 6, 7, 8, 9). Học sinh mỗi khối chỉ nhìn thấy và làm
              đề thuộc đúng khối của mình.
            </p>
          </div>

          <div className="space-y-1.5">
            <form onSubmit={handleAddClass} className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Chọn khối cho lớp mới"
                value={newClassGrade}
                onChange={(e) => setNewClassGrade(Number(e.target.value))}
                className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm font-bold text-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-600 cursor-pointer"
              >
                {GRADE_LEVELS.map((g) => (
                  <option key={g} value={g}>
                    Khối {g}
                  </option>
                ))}
              </select>
              <input
                ref={newClassInputRef}
                type="text"
                placeholder={`Tên lớp (VD: ${newClassGrade}A1)...`}
                value={newClassName}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewClassName(val);
                  const m = val.trim().match(/^(?:l[ớo]p\s*)?([6-9])/i);
                  if (m) setNewClassGrade(Number(m[1]));
                  if (addClassFeedback) setAddClassFeedback(null);
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-300 text-sm w-44 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="submit"
                disabled={addingClass}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                {addingClass ? 'Đang thêm...' : 'Thêm lớp'}
              </button>
            </form>
            {addClassFeedback && (
              <p
                className={`text-xs font-medium ${
                  addClassFeedback.type === 'error' ? 'text-red-600' : 'text-emerald-700'
                }`}
              >
                {addClassFeedback.text}
              </p>
            )}
          </div>
        </div>

        {/* Class Cards with Direct Excel Upload */}
        {classes.length === 0 ? (
          <div className="p-6 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-center text-sm text-slate-600">
            Chưa có lớp học nào. Cô/thầy hãy chọn khối, nhập tên lớp (ví dụ: 6A1, 7A5, 8A1, 9A1) và bấm <strong>Thêm lớp</strong> ở trên.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {classes.map((cls) => (
              <div
                key={cls.name}
                className={`rounded-xl border p-4 space-y-3 transition-colors ${
                  selectedRosterClass === cls.name
                    ? 'border-blue-500 bg-blue-50/30'
                    : 'border-slate-200 bg-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedRosterClass(cls.name)}
                    className="text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <p className="text-base font-bold text-slate-900">Lớp {cls.name}</p>
                      <span className="text-xs font-bold text-blue-800">Khối {cls.gradeLevel}</span>
                    </div>
                    <p className="text-xs text-slate-500">
                      <strong className="font-mono tabular-nums text-slate-800">
                        {cls.studentCount}
                      </strong>{' '}
                      học sinh · {cls.sourceFilename || 'Chưa nhập Excel'}
                    </p>
                  </button>
                  <button
                    type="button"
                    title={`Xóa lớp ${cls.name}`}
                    aria-label={`Xóa lớp ${cls.name}`}
                    onClick={() =>
                      onRequestDeleteClass
                        ? onRequestDeleteClass(cls)
                        : void handleDeleteClass(cls.name)
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 text-xs font-semibold cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Xóa lớp</span>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <label className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    Nhập Excel (.xls/.xlsx)
                    <input
                      type="file"
                      accept=".xls,.xlsx"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleUploadExcel(cls.name, f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => setSelectedRosterClass(cls.name)}
                    className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Xem DS
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Selected Class Roster Editor */}
        {selectedRosterClass && (
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm font-bold text-slate-900">
                Danh sách học sinh lớp {selectedRosterClass} ({rosterStudents.length} HS – giữ
                nguyên thứ tự gốc)
              </p>
              <form onSubmit={handleAddStudent} className="flex items-center gap-2">
                <input
                  type="text"
                  placeholder="Thêm 1 học sinh vào cuối lớp..."
                  value={newStudentName}
                  onChange={(e) => setNewStudentName(e.target.value)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs w-56"
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-700 text-white text-xs font-semibold hover:bg-blue-800 cursor-pointer"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  Thêm HS
                </button>
              </form>
            </div>

            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-white border-b border-slate-100 text-slate-500 text-xs">
                    <th className="py-2 px-4 text-center w-14">STT</th>
                    <th className="py-2 px-4 text-left">Họ và tên (nguyên dấu tiếng Việt)</th>
                    <th className="py-2 px-4 text-right w-36">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rosterStudents.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-8 text-center text-slate-500 text-xs">
                        Lớp {selectedRosterClass} chưa có học sinh. Hãy tải tệp Excel (.xls/.xlsx) ở
                        trên hoặc thêm thủ công.
                      </td>
                    </tr>
                  ) : (
                    rosterStudents.map((st, idx) => (
                      <tr key={st.id} className="hover:bg-slate-50/70">
                        <td className="py-2 px-4 text-center font-mono tabular-nums text-slate-500">
                          {idx + 1}
                        </td>
                        <td className="py-2 px-4 font-medium text-slate-900">
                          {editingStudentId === st.id ? (
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={editingStudentName}
                                onChange={(e) => setEditingStudentName(e.target.value)}
                                className="px-2.5 py-1 rounded border border-blue-400 text-sm flex-1"
                              />
                              <button
                                type="button"
                                onClick={() => void handleSaveStudentEdit(st.id)}
                                className="px-2.5 py-1 rounded bg-blue-700 text-white text-xs font-semibold cursor-pointer"
                              >
                                Lưu
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingStudentId(null)}
                                className="px-2 py-1 rounded bg-slate-200 text-slate-700 text-xs cursor-pointer"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            st.fullName
                          )}
                        </td>
                        <td className="py-2 px-4 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingStudentId(st.id);
                                setEditingStudentName(st.fullName);
                              }}
                              className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs cursor-pointer"
                            >
                              Sửa tên
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteStudent(st.id)}
                              className="px-2 py-1 rounded bg-red-50 hover:bg-red-100 text-red-700 text-xs cursor-pointer"
                            >
                              Xóa
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* BACKUP & AUDIT LOGS (Section M.10 & M.12) */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              3. Sao lưu dữ liệu & Nhật ký hoạt động hệ thống
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Tải bản sao lưu toàn bộ lớp, học sinh, đề thi, hướng dẫn chấm và kết quả chấm điểm.
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              void downloadProtectedFile('/api/teacher/backup', token, 'SaoLuu_LuyenThiToan.json')
            }
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-sm font-semibold text-slate-800 cursor-pointer"
          >
            <Download className="w-4 h-4" />
            Tải bản sao lưu JSON
          </button>
        </div>

        <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100 text-xs">
          {auditLogs.length === 0 ? (
            <div className="p-4 text-center text-slate-500">Chưa có nhật ký hoạt động.</div>
          ) : (
            auditLogs.slice(0, 30).map((log) => (
              <div key={log.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className="font-semibold text-slate-800">{log.actorName}</span>{' '}
                  <span className="text-slate-600">· {log.action}</span>
                  {log.targetId && (
                    <span className="text-slate-400"> ({log.targetId.slice(0, 24)})</span>
                  )}
                </div>
                <span className="font-mono tabular-nums text-slate-400 shrink-0">
                  {formatVnDateTime(log.createdAt)}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
