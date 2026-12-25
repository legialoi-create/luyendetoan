import { useEffect, useMemo, useState } from 'react';
import { Download, Eye, Plus, Search, Trash2 } from 'lucide-react';
import type {
  ClassExamStats,
  ClassInfo,
  GradebookRow,
  SummaryGradebookRow,
  TeacherExam,
} from '../../types.ts';
import { apiJson, downloadProtectedFile } from '../../lib/api.ts';
import { formatVnScore } from '../../lib/draftDb.ts';
import { getNextSelectedClassAfterChange } from '../../lib/classUtils.ts';

interface TeacherGradebookTabProps {
  token: string;
  classes: ClassInfo[];
  exams: TeacherExam[];
  preferredClass?: string | null;
  onPreferredClassConsumed?: () => void;
  onOpenSubmission: (submissionId: string) => void;
  onAddClass?: () => void;
  onDeleteClass?: (cls: ClassInfo) => void;
}

type StatusFilter =
  | 'all'
  | 'submitted'
  | 'not_submitted'
  | 'grading'
  | 'awaiting'
  | 'confirmed';

export function TeacherGradebookTab({
  token,
  classes,
  exams,
  preferredClass,
  onPreferredClassConsumed,
  onOpenSubmission,
  onAddClass,
  onDeleteClass,
}: TeacherGradebookTabProps) {
  const [selectedClass, setSelectedClass] = useState<string>(classes[0]?.name || '');
  const [viewMode, setViewMode] = useState<'exam' | 'summary'>('exam');
  const [selectedExamId, setSelectedExamId] = useState<string>(exams[0]?.id || '');

  const [rows, setRows] = useState<GradebookRow[]>([]);
  const [stats, setStats] = useState<ClassExamStats | null>(null);
  const [summaryData, setSummaryData] = useState<{
    exams: Array<{ id: string; examNumber: number; title: string }>;
    rows: SummaryGradebookRow[];
  } | null>(null);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentClassObj = useMemo(
    () => classes.find((c) => c.name === selectedClass) || null,
    [classes, selectedClass]
  );
  const currentClassGrade = currentClassObj?.gradeLevel ?? 7;

  const classExams = useMemo(
    () => exams.filter((e) => (e.gradeLevel ?? 7) === currentClassGrade),
    [exams, currentClassGrade]
  );

  useEffect(() => {
    if (preferredClass && classes.some((c) => c.name === preferredClass)) {
      setSelectedClass(preferredClass);
      onPreferredClassConsumed?.();
    }
  }, [preferredClass, classes, onPreferredClassConsumed]);

  useEffect(() => {
    if (preferredClass && classes.some((c) => c.name === preferredClass)) return;
    const next = getNextSelectedClassAfterChange(classes, selectedClass, null);
    if (next !== selectedClass) {
      setSelectedClass(next);
    }
  }, [classes, selectedClass, preferredClass]);

  useEffect(() => {
    if (classExams.length === 0) {
      if (selectedExamId !== '') setSelectedExamId('');
      return;
    }
    if (!classExams.some((e) => e.id === selectedExamId)) {
      setSelectedExamId(classExams[0].id);
    }
  }, [classExams, selectedExamId]);

  useEffect(() => {
    if (!selectedClass) {
      setRows([]);
      setStats(null);
      setSummaryData(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);

    if (viewMode === 'exam') {
      if (!selectedExamId) {
        setRows([]);
        setStats(null);
        setLoading(false);
        return;
      }
      apiJson<{ rows: GradebookRow[]; stats: ClassExamStats }>(
        `/api/teacher/gradebook/${encodeURIComponent(selectedClass)}/exam/${encodeURIComponent(selectedExamId)}`,
        {},
        token
      )
        .then((res) => {
          if (!active) return;
          setRows(res.rows);
          setStats(res.stats);
        })
        .catch((err) => {
          if (active) setError(err instanceof Error ? err.message : 'Lỗi tải sổ điểm.');
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    } else {
      apiJson<{
        exams: Array<{ id: string; examNumber: number; title: string }>;
        rows: SummaryGradebookRow[];
      }>(`/api/teacher/gradebook/${encodeURIComponent(selectedClass)}/summary`, {}, token)
        .then((res) => {
          if (!active) return;
          setSummaryData(res);
        })
        .catch((err) => {
          if (active) setError(err instanceof Error ? err.message : 'Lỗi tải bảng tổng hợp.');
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }

    return () => {
      active = false;
    };
  }, [selectedClass, selectedExamId, viewMode, token]);

  const filteredExamRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((r) => {
      if (q && !r.fullName.toLowerCase().includes(q)) return false;
      if (statusFilter === 'submitted') return r.submissionId !== null;
      if (statusFilter === 'not_submitted') return r.displayStatus === 'Chưa thi';
      if (statusFilter === 'grading') return r.displayStatus === 'Đang chấm';
      if (statusFilter === 'awaiting') {
        return r.displayStatus === 'Chờ xác nhận' || r.displayStatus === 'Cần GV kiểm tra';
      }
      if (statusFilter === 'confirmed') return r.displayStatus === 'Đã xác nhận';
      return true;
    });
  }, [rows, searchQuery, statusFilter]);

  const filteredSummaryRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!summaryData) return [];
    if (!q) return summaryData.rows;
    return summaryData.rows.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [summaryData, searchQuery]);

  async function handleExport(mode: 'exam' | 'summary') {
    if (!selectedClass) return;
    setExporting(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        mode,
        className: selectedClass,
      });
      if (mode === 'exam' && selectedExamId) {
        qs.set('examId', selectedExamId);
      }
      await downloadProtectedFile(
        `/api/teacher/export/excel?${qs.toString()}`,
        token,
        `SoDiem_${selectedClass}.xlsx`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xuất tệp Excel.');
    } finally {
      setExporting(false);
    }
  }

  const currentExam = classExams.find((e) => e.id === selectedExamId);

  return (
    <div className="space-y-6">
      {/* Class Selector + View Mode + Excel Export */}
      <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Dynamic Class Tabs (7A5, 7A6, + any added classes) */}
          <div className="flex flex-wrap items-center gap-2">
            {classes.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 bg-slate-100 p-1 rounded-xl">
                {classes.map((cls) => (
                  <button
                    key={cls.name}
                    type="button"
                    onClick={() => {
                      setSelectedClass(cls.name);
                      onPreferredClassConsumed?.();
                    }}
                    className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      selectedClass === cls.name
                        ? 'bg-white text-blue-800 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Sổ điểm lớp {cls.name} ({cls.studentCount})
                  </button>
                ))}
              </div>
            ) : (
              <span className="text-sm font-medium text-slate-600 bg-slate-100 px-3.5 py-2 rounded-xl">
                Chưa có lớp nào
              </span>
            )}
            {onAddClass && (
              <button
                type="button"
                onClick={onAddClass}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-blue-700 bg-white hover:bg-blue-50 text-blue-800 text-sm font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Thêm lớp</span>
              </button>
            )}
            {onDeleteClass && currentClassObj && (
              <button
                type="button"
                aria-label={`Xóa lớp ${currentClassObj.name}`}
                onClick={() => onDeleteClass(currentClassObj)}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-sm font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>Xóa lớp {currentClassObj.name}</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={
                exporting ||
                !selectedClass ||
                (viewMode === 'exam' ? !selectedExamId : classExams.length === 0)
              }
              onClick={() => void handleExport(viewMode)}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-bold disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              XUẤT SỔ ĐIỂM EXCEL (
              {viewMode === 'exam'
                ? 'Theo đề'
                : classExams.length > 0
                  ? `Tổng hợp ${classExams.length} đề Khối ${currentClassGrade}`
                  : `Tổng hợp Khối ${currentClassGrade}`}
              )
            </button>
          </div>
        </div>

        {/* Sub-controls: Exam vs Summary + Search */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center bg-slate-100 p-1 rounded-lg">
              <button
                type="button"
                onClick={() => setViewMode('exam')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                  viewMode === 'exam'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Bảng điểm theo từng đề
              </button>
              <button
                type="button"
                onClick={() => setViewMode('summary')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                  viewMode === 'summary'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {classExams.length > 0
                  ? `Bảng tổng hợp (${classExams.length} đề Khối ${currentClassGrade})`
                  : `Bảng tổng hợp Khối ${currentClassGrade}`}
              </button>
            </div>

            {viewMode === 'exam' && (
              <select
                value={selectedExamId}
                onChange={(e) => setSelectedExamId(e.target.value)}
                className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {classExams.length === 0 ? (
                  <option value="">Chưa có đề ôn luyện Khối {currentClassGrade}</option>
                ) : (
                  classExams.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      Đề {String(ex.examNumber).padStart(2, '0')} – {ex.title}
                    </option>
                  ))
                )}
              </select>
            )}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              placeholder="Tìm theo họ và tên..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-2 rounded-lg border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
        </div>

        {/* Quick Status Filter Buttons (Section P5) */}
        {viewMode === 'exam' && (
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['all', 'Tất cả học sinh'],
                ['submitted', 'Đã thi'],
                ['not_submitted', 'Chưa thi'],
                ['grading', 'Đang chấm'],
                ['awaiting', 'Chờ xác nhận'],
                ['confirmed', 'Đã xác nhận điểm'],
              ] as Array<[StatusFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  statusFilter === key
                    ? 'bg-blue-700 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Section P6 Statistics Strip for Selected Class + Exam */}
      {viewMode === 'exam' && stats && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
          {[
            ['Tổng HS', stats.totalStudents],
            ['Đã thi', stats.submittedCount],
            ['Chưa thi', stats.notSubmittedCount],
            ['Đang chấm', stats.gradingCount],
            ['Chờ xác nhận', stats.awaitingConfirmationCount],
            ['Đã xác nhận', stats.confirmedCount],
            [
              'Điểm TB chính thức',
              stats.averageOfficialScore !== null ? formatVnScore(stats.averageOfficialScore) : '—',
            ],
            [
              'Cao / Thấp nhất',
              stats.highestOfficialScore !== null && stats.lowestOfficialScore !== null
                ? `${formatVnScore(stats.highestOfficialScore)} / ${formatVnScore(stats.lowestOfficialScore)}`
                : '—',
            ],
          ].map(([label, val]) => (
            <div
              key={String(label)}
              className="bg-white border border-slate-200 rounded-xl p-3.5"
            >
              <p className="text-xs text-slate-500">{label}</p>
              <p className="text-lg font-bold font-mono tabular-nums text-slate-900 mt-1">{val}</p>
            </div>
          ))}
        </div>
      )}

      {/* Gradebook Table */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-bold text-slate-900">
            {!selectedClass
              ? 'Chưa có lớp học nào'
              : viewMode === 'exam'
                ? `Sổ điểm lớp ${selectedClass} – ${currentExam ? `Đề ${String(currentExam.examNumber).padStart(2, '0')}` : 'Chưa chọn đề'}`
                : `Bảng tổng hợp điểm chính thức – Lớp ${selectedClass}`}
          </p>
          <p className="text-xs text-slate-500">
            Giữ nguyên thứ tự danh sách Excel gốc · Ô chưa thi/chưa xác nhận để trống (không ghi 0)
          </p>
        </div>

        {!selectedClass ? (
          <div className="py-12 px-4 text-center text-sm text-slate-500 space-y-2">
            <p>Chưa có lớp nào trong hệ thống. Cô/thầy hãy bấm nút <strong>Thêm lớp</strong> ở trên để tạo lớp mới.</p>
          </div>
        ) : loading ? (
          <div className="py-12 text-center text-sm text-slate-500">Đang tải sổ điểm...</div>
        ) : viewMode === 'exam' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="py-3 px-4 text-center font-semibold w-14">STT</th>
                  <th className="py-3 px-4 text-left font-semibold">Họ và tên</th>
                  <th className="py-3 px-4 text-right font-semibold">Điểm AI tạm thời</th>
                  <th className="py-3 px-4 text-right font-semibold">
                    Điểm chính thức{' '}
                    {currentExam ? `(Đề ${String(currentExam.examNumber).padStart(2, '0')})` : ''}
                  </th>
                  <th className="py-3 px-4 text-left font-semibold">Trạng thái</th>
                  <th className="py-3 px-4 text-right font-semibold">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredExamRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-slate-500">
                      Chưa có học sinh nào khớp bộ lọc (hoặc chưa nhập danh sách lớp {selectedClass}).
                    </td>
                  </tr>
                ) : (
                  filteredExamRows.map((row) => (
                    <tr key={row.studentId} className="hover:bg-slate-50/80">
                      <td className="py-3 px-4 text-center font-mono tabular-nums text-slate-500">
                        {row.stt}
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-900">{row.fullName}</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600">
                        {row.aiScore !== null ? formatVnScore(row.aiScore) : ''}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-blue-900">
                        {row.officialScore !== null ? formatVnScore(row.officialScore) : ''}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold">
                        <span
                          className={
                            row.displayStatus === 'Đã xác nhận'
                              ? 'text-emerald-700'
                              : row.displayStatus === 'Chờ xác nhận'
                                ? 'text-amber-700'
                                : row.displayStatus === 'Cần GV kiểm tra'
                                  ? 'text-red-700'
                                  : row.displayStatus === 'Đang chấm'
                                    ? 'text-blue-700'
                                    : 'text-slate-400'
                          }
                        >
                          {row.displayStatus}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {row.submissionId ? (
                          <button
                            type="button"
                            onClick={() => onOpenSubmission(row.submissionId!)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            Kiểm tra / Chốt điểm
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto">
            {(summaryData?.exams.length || 0) === 0 ? (
              <div className="py-12 px-4 text-center text-sm text-slate-500">
                Chưa có đề ôn luyện nào được cập nhật. Cô/thầy hãy vào mục{' '}
                <strong>Đề &amp; Danh sách lớp</strong> để tải lên tệp đề, bảng tổng hợp sẽ tự động
                tạo cột theo đúng số đề hiện có.
              </div>
            ) : (
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-3 px-3 text-center font-semibold sticky left-0 bg-slate-50 z-10 w-14">
                      STT
                    </th>
                    <th className="py-3 px-4 text-left font-semibold sticky left-14 bg-slate-50 z-10 min-w-[200px]">
                      Họ và tên
                    </th>
                    {(summaryData?.exams || []).map((ex) => (
                      <th
                        key={ex.id}
                        className="py-3 px-3 text-right font-semibold whitespace-nowrap min-w-[84px]"
                      >
                        Đề {String(ex.examNumber).padStart(2, '0')}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredSummaryRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={2 + (summaryData?.exams.length || 0)}
                        className="py-10 text-center text-slate-500"
                      >
                        Chưa có danh sách học sinh cho lớp {selectedClass}.
                      </td>
                    </tr>
                  ) : (
                    filteredSummaryRows.map((row) => (
                      <tr key={row.studentId} className="hover:bg-slate-50/80">
                        <td className="py-2.5 px-3 text-center font-mono tabular-nums text-slate-500 sticky left-0 bg-white">
                          {row.stt}
                        </td>
                        <td className="py-2.5 px-4 font-medium text-slate-900 sticky left-14 bg-white">
                          {row.fullName}
                        </td>
                        {(summaryData?.exams || []).map((ex) => {
                          const score = row.scoresByExam[ex.id];
                          return (
                            <td
                              key={ex.id}
                              className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-blue-900"
                            >
                              {score !== null && score !== undefined ? formatVnScore(score) : ''}
                            </td>
                          );
                        })}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
