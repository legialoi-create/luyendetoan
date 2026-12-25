import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  BookOpenCheck,
  Check,
  CheckCircle2,
  Clock,
  CloudUpload,
  Copy,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  HardDrive,
  LayoutDashboard,
  Loader2,
  LogOut,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import type { AnalyticsSummary, ClassInfo, IntegrityReport, TeacherExam } from '../../types.ts';
import {
  GRADE_LEVELS,
  isSubmissionConfirmedStatus,
  isSubmissionPendingReviewStatus,
} from '../../types.ts';
import { apiJson } from '../../lib/api.ts';
import {
  autoPurgeExpiredPendingImagesFirestore,
  backfillSubmissionLookupAdminFirestore,
  checkLocalSeedAvailable,
  getDriveStorageConfigFirestore,
  getDualStorageSyncStatusFirestore,
  getExamImageStorageStatsFirestore,
  importBackupJsonDualStorageFirestore,
  publishPublicCatalogSnapshotFirestore,
  purgeExamPendingImagesAdminFirestore,
  saveDriveStorageConfigFirestore,
  subscribeBackgroundDriveSync,
  subscribeBackgroundDriveSyncState,
  syncDualStorageNowFirestore,
  syncLocalSqliteSeedToFirestore,
  triggerBackgroundDriveCatchupNowFirestore,
  type BackgroundDriveSyncState,
  type DualStorageSyncStatus,
  type ExamImageStorageSummary,
  type LocalSeedCheckResult,
} from '../../lib/firestoreStore.ts';
import {
  DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL,
  GOOGLE_DRIVE_APPS_SCRIPT_CODE,
  isValidGoogleDriveWebhookUrl,
  loadLocalDriveConfig,
  testGoogleDriveWebhook,
} from '../../lib/googleDriveStorage.ts';
import { formatVnDateTime, formatVnScore } from '../../lib/draftDb.ts';
import {
  copyTextToClipboard,
  DEFAULT_GEMINI_GEM_URL,
  DEFAULT_GEMINI_SKILL_COMMAND,
  downloadChromeExtensionZip,
  GEMINI_CUSTOM_GEM_SKILL,
  getSavedGeminiGemUrl,
  getSavedGeminiSkillCommand,
  probeGeminiExtensionInfo,
  REQUIRED_EXTENSION_VERSION,
  saveGeminiGemUrl,
  saveGeminiSkillCommand,
} from '../../lib/geminiManualBridge.ts';
import { normalizeClassCode } from '../../lib/classUtils.ts';

import { BatchAiGradingPanel, type BatchAiCandidate } from './BatchAiGradingPanel.tsx';

const TeacherDataImportTab = lazy(() =>
  import('./TeacherDataImportTab.tsx').then((m) => ({ default: m.TeacherDataImportTab }))
);
const TeacherGradebookTab = lazy(() =>
  import('./TeacherGradebookTab.tsx').then((m) => ({ default: m.TeacherGradebookTab }))
);
const TeacherSubmissionReviewModal = lazy(() =>
  import('./TeacherSubmissionReviewModal.tsx').then((m) => ({
    default: m.TeacherSubmissionReviewModal,
  }))
);

interface UngradedSubmissionRow {
  id: string;
  student_name: string;
  class_name: string;
  exam_id: string;
  exam_title: string;
  status: string;
  ai_score_total: number | null;
  official_score_total: number | null;
  submitted_at: string;
  confirmed_at: string | null;
  pending_image_count: number;
  error_message: string | null;
  needs_teacher_review?: boolean;
  review_reason?: string | null;
  confidence?: string | null;
  has_ai_alert?: boolean;
  integrity_alert_label?: string | null;
}

interface DashboardData {
  integrity: IntegrityReport;
  kpis: {
    students7A5: number;
    students7A6: number;
    totalStudents: number;
    totalSubmissions: number;
    gradingCount: number;
    aiGradedCount: number;
    awaitingConfirmationCount: number;
    confirmedCount: number;
    ungradedCount?: number;
  };
  ungradedSubmissions?: UngradedSubmissionRow[];
  recentSubmissions: Array<{
    id: string;
    student_name: string;
    class_name: string;
    exam_id: string;
    exam_title: string;
    status: string;
    ai_score_total: number | null;
    official_score_total: number | null;
    submitted_at: string;
    confirmed_at: string | null;
    ai_retry_pending?: boolean;
    ai_retry_count?: number;
    next_ai_retry_at?: string | null;
    pending_image_count?: number;
    error_message?: string | null;
    needs_teacher_review?: boolean;
    review_reason?: string | null;
    confidence?: string | null;
    has_ai_alert?: boolean;
    integrity_alert_label?: string | null;
  }>;
}

interface SubmissionRow {
  id: string;
  student_name: string;
  class_name: string;
  exam_id: string;
  exam_title: string;
  status: string;
  ai_score_total: number | null;
  official_score_total: number | null;
  submitted_at: string;
  ai_retry_pending?: boolean;
  ai_retry_count?: number;
  next_ai_retry_at?: string | null;
  last_ai_retry_at?: string | null;
  pending_image_count?: number;
  error_message?: string | null;
  needs_teacher_review?: boolean;
  review_reason?: string | null;
  confidence?: string | null;
  has_ai_alert?: boolean;
  integrity_alert_label?: string | null;
}

interface TeacherPortalProps {
  token: string;
  username: string;
  onLogout: () => void;
}

type TeacherTab =
  | 'dashboard'
  | 'gradebook'
  | 'submissions'
  | 'analytics'
  | 'data'
  | 'security';

function statusVietnamese(status: string): string {
  switch (status) {
    case 'confirmed':
    case 'confirmed_published':
      return 'Đã chấm & công bố';
    case 'awaiting_confirmation':
    case 'ai_graded_pending_review':
      return 'AI đã chấm · Chờ xác nhận';
    case 'pending_media_sync':
      return 'Đã nộp · Đang đồng bộ ảnh Drive';
    case 'submitted':
    case 'needs_teacher_review':
    case 'error':
    default:
      return 'Chưa chấm · Chờ GV chấm';
  }
}

export function TeacherPortal({ token, username, onLogout }: TeacherPortalProps) {
  const [activeTab, setActiveTab] = useState<TeacherTab>('dashboard');
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [exams, setExams] = useState<TeacherExam[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);

  // Submissions filter state (Section L2)
  const [subClassFilter, setSubClassFilter] = useState('');
  const [subExamFilter, setSubExamFilter] = useState('');
  const [subStatusFilter, setSubStatusFilter] = useState('');
  const [subSearch, setSubSearch] = useState('');
  const [subDate, setSubDate] = useState('');
  const [submissions, setSubmissions] = useState<SubmissionRow[]>([]);

  // Review modal state
  const [reviewingSubmissionId, setReviewingSubmissionId] = useState<string | null>(null);

  // Local SQLite -> Firestore one-click migration state
  const [localSeedInfo, setLocalSeedInfo] = useState<LocalSeedCheckResult | null>(null);
  const [syncingSeed, setSyncingSeed] = useState(false);
  const [syncErr, setSyncErr] = useState<string | null>(null);

  // Quick Add Class modal state (accessible from any teacher tab)
  const [showAddClassModal, setShowAddClassModal] = useState(false);
  const [newClassGrade, setNewClassGrade] = useState<number>(7);
  const [newClassName, setNewClassName] = useState('');
  const [newClassExcelFile, setNewClassExcelFile] = useState<File | null>(null);
  const [addingClass, setAddingClass] = useState(false);
  const [addClassErr, setAddClassErr] = useState<string | null>(null);
  const [portalNotice, setPortalNotice] = useState<string | null>(null);
  const [bgDriveSync, setBgDriveSync] = useState<BackgroundDriveSyncState>({
    running: false,
    recoveredCount: 0,
    driveOnlyCount: 0,
    lastError: null,
    lastCompletedAt: null,
  });

  // Confirm delete class modal state
  const [classToDelete, setClassToDelete] = useState<ClassInfo | null>(null);
  const [deletingClass, setDeletingClass] = useState(false);
  const [deleteClassErr, setDeleteClassErr] = useState<string | null>(null);
  const [preferredGradebookClass, setPreferredGradebookClass] = useState<string | null>(null);

  // Method 2: Skill setup modal, saved Gemini URL, Skill command & Chrome extension status
  const [showGemSkillModal, setShowGemSkillModal] = useState(false);
  const [gemUrlInput, setGemUrlInput] = useState(() => getSavedGeminiGemUrl());
  const [skillCmdInput, setSkillCmdInput] = useState(() => getSavedGeminiSkillCommand());
  const [extensionReady, setExtensionReady] = useState(false);
  const [extensionVersion, setExtensionVersion] = useState<string | null>(null);
  const [downloadingExtZip, setDownloadingExtZip] = useState(false);
  const [copiedGemSkill, setCopiedGemSkill] = useState(false);
  const [gemSetupFeedback, setGemSetupFeedback] = useState<string | null>(null);

  // Per-exam image storage cleanup ("Kết thúc thi & Xóa ảnh của đề")
  const [examImageStats, setExamImageStats] = useState<ExamImageStorageSummary[]>([]);
  const [examToEndImages, setExamToEndImages] = useState<ExamImageStorageSummary | null>(null);
  const [purgingExamImages, setPurgingExamImages] = useState(false);
  const [purgeExamImagesErr, setPurgeExamImagesErr] = useState<string | null>(null);

  // Google Drive image storage configuration (15 GB free via Apps Script Web App)
  const [driveEnabled, setDriveEnabled] = useState<boolean>(() => loadLocalDriveConfig().enabled);
  const [driveWebhookInput, setDriveWebhookInput] = useState<string>(
    () => loadLocalDriveConfig().webhookUrl
  );
  const [driveBackupWebhookInput, setDriveBackupWebhookInput] = useState<string>(
    () => loadLocalDriveConfig().backupWebhookUrl || ''
  );
  const [driveTesting, setDriveTesting] = useState(false);
  const [driveSaving, setDriveSaving] = useState(false);
  const [driveFeedback, setDriveFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [copiedAppsScript, setCopiedAppsScript] = useState(false);

  // Dual-storage 2-way sync, catalog publish, batch-confirm & offline zip / legacy backup import state
  const [dualSyncStatus, setDualSyncStatus] = useState<DualStorageSyncStatus | null>(null);
  const [syncingDualStorage, setSyncingDualStorage] = useState(false);
  const [publishingCatalog, setPublishingCatalog] = useState(false);
  const [batchConfirming, setBatchConfirming] = useState(false);
  const [batchAiCandidates, setBatchAiCandidates] = useState<BatchAiCandidate[] | null>(null);
  const [batchAiRunKey, setBatchAiRunKey] = useState(0);
  const [batchAiRunning, setBatchAiRunning] = useState(false);
  const [dualSyncFeedback, setDualSyncFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  );
  const [importingBackupJson, setImportingBackupJson] = useState(false);
  const [importingOfflineZip, setImportingOfflineZip] = useState(false);
  const [backupImportFeedback, setBackupImportFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);
  const offlineZipInputRef = useRef<HTMLInputElement | null>(null);

  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const refreshCore = useCallback(async () => {
    const [dashRes, examsRes] = await Promise.all([
      apiJson<DashboardData>('/api/teacher/dashboard', {}, token),
      apiJson<{ exams: TeacherExam[] }>('/api/teacher/exams', {}, token),
    ]);
    setDashboard(dashRes);
    setExams(examsRes.exams);
  }, [token]);

  const loadSubmissions = useCallback(async () => {
    const qs = new URLSearchParams();
    if (subClassFilter) qs.set('className', subClassFilter);
    if (subExamFilter) qs.set('examId', subExamFilter);
    if (subStatusFilter) qs.set('status', subStatusFilter);
    if (subSearch.trim()) qs.set('search', subSearch.trim());
    if (subDate) qs.set('date', subDate);
    const res = await apiJson<{ submissions: SubmissionRow[] }>(
      `/api/teacher/submissions?${qs.toString()}`,
      {},
      token
    );
    setSubmissions(res.submissions);
  }, [token, subClassFilter, subExamFilter, subStatusFilter, subSearch, subDate]);

  const loadAnalytics = useCallback(async () => {
    const res = await apiJson<{ analytics: AnalyticsSummary }>(
      '/api/teacher/analytics',
      {},
      token
    );
    setAnalytics(res.analytics);
  }, [token]);

  const loadExamImageStats = useCallback(async () => {
    try {
      const stats = await getExamImageStorageStatsFirestore();
      setExamImageStats(stats);
    } catch {
      // Non-fatal
    }
  }, []);

  const loadDriveConfig = useCallback(async () => {
    try {
      const cfg = await getDriveStorageConfigFirestore();
      if (!unmountedRef.current) {
        setDriveEnabled(cfg.enabled);
        setDriveWebhookInput(cfg.webhookUrl);
        setDriveBackupWebhookInput(cfg.backupWebhookUrl || '');
      }
    } catch {
      // Non-fatal
    }
  }, []);

  const loadDualSyncStatus = useCallback(async () => {
    try {
      const st = await getDualStorageSyncStatusFirestore();
      if (!unmountedRef.current) setDualSyncStatus(st);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void refreshCore();
    void loadDriveConfig();
    void loadDualSyncStatus();
    checkLocalSeedAvailable()
      .then((info) => setLocalSeedInfo(info))
      .catch(() => setLocalSeedInfo(null));
    void probeGeminiExtensionInfo(800).then((info) => {
      setExtensionReady(info.ready);
      if (info.version) setExtensionVersion(info.version);
    });
    void autoPurgeExpiredPendingImagesFirestore(30)
      .then((res) => {
        if (res.clearedImages > 0 && !unmountedRef.current) {
          setPortalNotice(
            `Hệ thống đã tự động dọn ${res.clearedImages} ảnh bài làm quá hạn 30 ngày (${res.clearedSubmissions} bài). Điểm số, bài gõ và nhận xét vẫn được giữ nguyên.`
          );
          void loadExamImageStats();
        }
      })
      .catch(() => {
        // Non-fatal
      });
    void backfillSubmissionLookupAdminFirestore().catch(() => {
      // Non-fatal
    });
  }, [refreshCore, loadExamImageStats, loadDriveConfig, loadDualSyncStatus]);

  useEffect(() => {
    const unsubRecovered = subscribeBackgroundDriveSync((recoveredCount) => {
      if (unmountedRef.current) return;
      void refreshCore();
      void loadSubmissions();
      if (recoveredCount > 0) {
        setPortalNotice(
          `Đã tự động bổ sung ${recoveredCount} bài nộp từ Google Drive sang Firestore — lần sau vào danh sách sẽ tải nhanh ngay.`
        );
      }
    });
    const unsubState = subscribeBackgroundDriveSyncState((state) => {
      if (!unmountedRef.current) setBgDriveSync(state);
    });
    return () => {
      unsubRecovered();
      unsubState();
    };
  }, [refreshCore, loadSubmissions]);

  useEffect(() => {
    if (activeTab === 'submissions') {
      void loadSubmissions();
      void loadExamImageStats();
    } else if (activeTab === 'security') {
      void loadExamImageStats();
      void loadDriveConfig();
      void loadDualSyncStatus();
    } else if (activeTab === 'analytics') {
      void loadAnalytics();
    }
  }, [activeTab, loadSubmissions, loadAnalytics, loadExamImageStats, loadDriveConfig, loadDualSyncStatus]);

  const ungradedSubmissions = useMemo(
    () =>
      dashboard?.ungradedSubmissions ??
      (dashboard?.recentSubmissions || []).filter((s) => !isSubmissionConfirmedStatus(s.status)),
    [dashboard?.ungradedSubmissions, dashboard?.recentSubmissions]
  );
  const ungradedCount = dashboard?.kpis.ungradedCount ?? ungradedSubmissions.length;
  const awaitingConfirmationCount =
    dashboard?.kpis.awaitingConfirmationCount ??
    ungradedSubmissions.filter((s) => isSubmissionPendingReviewStatus(s.status)).length;
  const ungradedForAi = useMemo<BatchAiCandidate[]>(
    () =>
      submissions
        .filter(
          (s) =>
            !isSubmissionConfirmedStatus(s.status) &&
            !isSubmissionPendingReviewStatus(s.status)
        )
        .map((s) => ({
          id: s.id,
          student_name: s.student_name,
          class_name: s.class_name,
          exam_id: s.exam_id,
          exam_title: s.exam_title,
        })),
    [submissions]
  );
  const dashboardUngradedForAi = useMemo<BatchAiCandidate[]>(
    () =>
      ungradedSubmissions
        .filter(
          (s) =>
            !isSubmissionConfirmedStatus(s.status) &&
            !isSubmissionPendingReviewStatus(s.status)
        )
        .map((s) => ({
          id: s.id,
          student_name: s.student_name,
          class_name: s.class_name,
          exam_id: s.exam_id,
          exam_title: s.exam_title,
        })),
    [ungradedSubmissions]
  );

  async function handleSyncLocalSeedToFirestore() {
    setSyncErr(null);
    setSyncingSeed(true);
    try {
      const res = await syncLocalSqliteSeedToFirestore();
      setPortalNotice(
        `Đã đồng bộ thành công lên Firebase Firestore: ${res.classesSynced} lớp, ${res.studentsSynced} học sinh và ${res.examsSynced} đề thi kèm hướng dẫn chấm.`
      );
      await refreshCore();
    } catch (err) {
      setSyncErr(err instanceof Error ? err.message : 'Không thể đồng bộ dữ liệu lên Firestore.');
    } finally {
      setSyncingSeed(false);
    }
  }

  async function handleCopyDriveAppsScript() {
    try {
      await copyTextToClipboard(GOOGLE_DRIVE_APPS_SCRIPT_CODE);
      setCopiedAppsScript(true);
      setTimeout(() => {
        if (!unmountedRef.current) setCopiedAppsScript(false);
      }, 2500);
    } catch {
      setCopiedAppsScript(false);
      setDriveFeedback({
        ok: false,
        message: 'Trình duyệt chặn tự động sao chép, cô/thầy vui lòng bấm "Xem / chép thủ công mã" bên dưới.',
      });
    }
  }

  async function handleTestDriveConnection() {
    setDriveFeedback(null);
    setDriveTesting(true);
    try {
      const res = await testGoogleDriveWebhook(driveWebhookInput);
      if (res.ok) {
        const isV2 = Number(res.version || 0) >= 2;
        setDriveFeedback({
          ok: true,
          message: isV2
            ? `Kết nối Google Drive bản v${res.version} thành công! Thư mục "${res.folderName || 'LuyenThiToan_BaiLam'}" đã sẵn sàng lưu ảnh, PDF và đồng bộ JSON 2 bên.`
            : `Kết nối Google Drive thành công (thư mục "${res.folderName || 'LuyenThiToan_BaiLam'}" — bản v1). Để lưu trực tiếp danh mục đề & bài làm JSON sang Drive, cô/thầy bấm "Sao chép mã Apps Script" bên trên rồi dán cập nhật & chọn "Triển khai -> Phiên bản mới" trên script.google.com.`,
        });
      } else {
        setDriveFeedback({
          ok: false,
          message: res.error || 'Chưa kết nối được Apps Script.',
        });
      }
    } catch (err) {
      setDriveFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Lỗi kiểm tra kết nối Google Drive.',
      });
    } finally {
      setDriveTesting(false);
    }
  }

  async function handleSyncDualStorageNow() {
    setSyncingDualStorage(true);
    setDualSyncFeedback(null);
    try {
      const res = await syncDualStorageNowFirestore();
      const parts = [
        res.catalogSyncedToDrive
          ? 'Đã đẩy danh mục đề & lớp mới lên Google Drive.'
          : 'Đã cập nhật bộ nhớ đệm máy chủ (nâng cấp Apps Script v2 để ghi thẳng danh mục lên Drive).',
      ];
      if (res.pushedDriveToFirestore > 0) {
        parts.push(`Đã đẩy ${res.pushedDriveToFirestore} bài/điểm lưu tạm từ Drive lên Firestore.`);
      }
      if (res.mirroredFirestoreToDrive > 0) {
        parts.push(`Đã sao lưu thêm ${res.mirroredFirestoreToDrive} bài từ Firestore sang Drive.`);
      }
      if (res.errors.length > 0) {
        parts.push(`Còn ${res.errors.length} mục chưa đồng bộ hết (có thể thử lại sau 15h).`);
      }
      setDualSyncFeedback({
        ok: res.errors.length === 0,
        message: parts.join(' '),
      });
      await Promise.all([loadDualSyncStatus(), refreshCore()]);
    } catch (err) {
      setDualSyncFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Không thể đồng bộ 2 bên lúc này.',
      });
    } finally {
      setSyncingDualStorage(false);
    }
  }

  async function handleImportBackupJsonFile(file: File | null) {
    if (!file) return;
    setImportingBackupJson(true);
    setBackupImportFeedback(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await importBackupJsonDualStorageFirestore(parsed);
      const msg = `Đã nhập dữ liệu từ "${file.name}": ${res.classesImported} lớp, ${res.studentsImported} học sinh, ${res.examsImported} đề thi, ${res.submissionsImported} bài nộp/điểm (sao lưu ${res.submissionsMirroredToDrive} bản sang Drive${res.skippedLowerPriority > 0 ? `, giữ nguyên ${res.skippedLowerPriority} điểm chính thức mới hơn` : ''}).`;
      setBackupImportFeedback({ ok: true, message: msg });
      setPortalNotice(msg);
      await Promise.all([loadDualSyncStatus(), refreshCore()]);
    } catch (err) {
      setBackupImportFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Không thể đọc tệp sao lưu .json.',
      });
    } finally {
      setImportingBackupJson(false);
      if (backupFileInputRef.current) backupFileInputRef.current.value = '';
    }
  }

  async function handlePublishPublicCatalog() {
    setPublishingCatalog(true);
    setDualSyncFeedback(null);
    try {
      const res = await publishPublicCatalogSnapshotFirestore();
      setDualSyncFeedback({
        ok: res.ok,
        message: res.ok
          ? `Đã xuất bản lại danh mục công khai v${res.catalogVersion} lên Firestore${res.syncedToDrive ? ' & Google Drive' : ''} — học sinh mở trang sẽ thấy đề mới ngay (<300ms).`
          : 'Chưa thể xuất bản danh mục nhanh lúc này.',
      });
      await loadDualSyncStatus();
    } catch (err) {
      setDualSyncFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Không thể xuất bản danh mục nhanh.',
      });
    } finally {
      setPublishingCatalog(false);
    }
  }

  async function handleBatchConfirmHighConfidence() {
    setBatchConfirming(true);
    try {
      const res = await apiJson<{ confirmedCount: number; skippedCount: number }>(
        '/api/teacher/submissions/batch-confirm',
        { method: 'POST', body: JSON.stringify({}) },
        token
      );
      if (res.confirmedCount > 0) {
        setPortalNotice(
          `Đã xác nhận & công bố hàng loạt ${res.confirmedCount} bài chấm AI đạt độ tin cậy cao (${res.skippedCount} bài giữ lại để GV xem trực tiếp).`
        );
      } else {
        setPortalNotice(
          'Chưa có bài "Chờ xác nhận" nào đủ điều kiện xác nhận hàng loạt (các bài có cảnh báo hoặc cần GV xem vẫn cần mở kiểm tra từng bài).'
        );
      }
      await Promise.all([refreshCore(), loadSubmissions()]);
    } catch (err) {
      setPortalNotice(
        err instanceof Error ? err.message : 'Không thể xác nhận hàng loạt lúc này.'
      );
    } finally {
      setBatchConfirming(false);
    }
  }

  function handleStartBatchAiGrading(overrideList?: BatchAiCandidate[]) {
    if (batchAiRunning) return;
    const list = overrideList ?? ungradedForAi;
    if (list.length === 0) {
      setPortalNotice(
        'Không có bài nào ở trạng thái "Chưa chấm" khớp bộ lọc hiện tại để đưa vào hàng đợi AI.'
      );
      return;
    }
    setActiveTab('submissions');
    setBatchAiCandidates([...list]);
    setBatchAiRunKey((prev) => prev + 1);
  }

  async function handleImportOfflineZipFile(file: File | null) {
    if (!file) return;
    setImportingOfflineZip(true);
    setBackupImportFeedback(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiJson<{
        submissionId: string;
        studentName: string;
        className: string;
        examTitle: string;
        imageCount: number;
      }>('/api/teacher/offline-zip/import', { method: 'POST', body: fd }, token);
      const msg = `Đã nhập gói nộp bài ngoại tuyến "${file.name}": Học sinh ${res.studentName} (${res.className}) · ${res.examTitle} (${res.imageCount} ảnh/tệp).`;
      setBackupImportFeedback({ ok: true, message: msg });
      setPortalNotice(msg);
      await Promise.all([loadDualSyncStatus(), refreshCore(), loadSubmissions()]);
    } catch (err) {
      setBackupImportFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Không thể đọc gói bài nộp Offline (.zip).',
      });
    } finally {
      setImportingOfflineZip(false);
      if (offlineZipInputRef.current) offlineZipInputRef.current.value = '';
    }
  }

  async function handleSaveDriveConfig(enable: boolean, overrideUrl?: string) {
    setDriveFeedback(null);
    setDriveSaving(true);
    try {
      const targetUrl = (overrideUrl ?? driveWebhookInput).trim() || DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
      const res = await saveDriveStorageConfigFirestore({
        enabled: enable,
        webhookUrl: targetUrl,
        backupWebhookUrl: driveBackupWebhookInput.trim(),
      });
      setDriveEnabled(res.config.enabled);
      setDriveWebhookInput(res.config.webhookUrl);
      setDriveBackupWebhookInput(res.config.backupWebhookUrl || '');
      setDriveFeedback({
        ok: true,
        message: res.config.enabled
          ? 'Đã lưu cấu hình Google Drive (Apps Script chính + dự phòng) để lưu ảnh bài làm và Sheets sổ điểm.'
          : 'Đã tạm tắt lưu sang Google Drive trên thiết bị này (ảnh mới sẽ lưu tạm trong outbox trình duyệt).',
      });
      setPortalNotice(
        res.config.enabled
          ? 'Đã bật kho lưu ảnh & sao lưu Google Drive (15 GB miễn phí).'
          : 'Đã tạm tắt kho lưu ảnh Google Drive trên trình duyệt này.'
      );
    } catch (err) {
      setDriveFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Không lưu được cấu hình Google Drive.',
      });
    } finally {
      setDriveSaving(false);
    }
  }

  function openAddClassModal() {
    setNewClassGrade(7);
    setNewClassName('');
    setNewClassExcelFile(null);
    setAddClassErr(null);
    setShowAddClassModal(true);
  }

  function handleQuickClassNameChange(val: string) {
    setNewClassName(val);
    if (addClassErr) setAddClassErr(null);
    const m = val.trim().match(/^(?:l[ớo]p\s*)?([6-9])/i);
    if (m) {
      setNewClassGrade(Number(m[1]));
    }
  }

  async function handleQuickAddClass(e: React.FormEvent) {
    e.preventDefault();
    setAddClassErr(null);
    const trimmed = newClassName.trim();
    if (!trimmed) {
      setAddClassErr('Vui lòng nhập tên lớp mới (ví dụ: 6A1, 7A7, 8A1, 9A1).');
      return;
    }

    setAddingClass(true);
    try {
      const res = await apiJson<{ classes: ClassInfo[] }>(
        '/api/teacher/classes',
        { method: 'POST', body: JSON.stringify({ name: trimmed, gradeLevel: newClassGrade }) },
        token
      );
      const normalizedCode = normalizeClassCode(trimmed);
      const createdName =
        res.classes.find((c) => c.name.toUpperCase() === normalizedCode)?.name || normalizedCode;

      let noticeText = `Đã thêm lớp ${createdName} (Khối ${newClassGrade}) thành công.`;

      if (newClassExcelFile) {
        const formData = new FormData();
        formData.append('file', newClassExcelFile);
        const excelRes = await apiJson<{ importedCount: number }>(
          `/api/teacher/classes/${encodeURIComponent(createdName)}/import-excel`,
          { method: 'POST', body: formData },
          token
        );
        noticeText = `Đã thêm lớp ${createdName} (Khối ${newClassGrade}) và nhập ${excelRes.importedCount} học sinh từ tệp Excel.`;
      }

      setPreferredGradebookClass(createdName);
      await refreshCore();
      setShowAddClassModal(false);
      setNewClassName('');
      setNewClassExcelFile(null);
      setPortalNotice(noticeText);
    } catch (err) {
      setAddClassErr(err instanceof Error ? err.message : 'Không thể thêm lớp mới.');
    } finally {
      setAddingClass(false);
    }
  }

  async function handleConfirmDeleteClass() {
    if (!classToDelete) return;
    setDeletingClass(true);
    setDeleteClassErr(null);
    try {
      await apiJson(
        `/api/teacher/classes/${encodeURIComponent(classToDelete.name)}`,
        { method: 'DELETE' },
        token
      );
      const removedName = classToDelete.name;
      if (preferredGradebookClass === removedName) {
        setPreferredGradebookClass(null);
      }
      setClassToDelete(null);
      setPortalNotice(`Đã xóa lớp ${removedName}.`);
      await refreshCore();
    } catch (err) {
      setDeleteClassErr(err instanceof Error ? err.message : 'Không thể xóa lớp này.');
    } finally {
      setDeletingClass(false);
    }
  }

  const [activatingSystem, setActivatingSystem] = useState(false);

  async function handleQuickActivateSystem() {
    setActivatingSystem(true);
    setSyncErr(null);
    try {
      await apiJson(
        '/api/teacher/integrity/confirm',
        { method: 'POST', body: JSON.stringify({ active: true }) },
        token
      );
      setPortalNotice(
        'Đã kích hoạt vận hành chính thức! Học sinh đã có thể chọn khối, lớp, họ tên và làm bài ngay.'
      );
      await refreshCore();
    } catch (err) {
      setSyncErr(err instanceof Error ? err.message : 'Không thể kích hoạt hệ thống.');
    } finally {
      setActivatingSystem(false);
    }
  }

  const classes = dashboard?.integrity.classes || [];

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      {/* Teacher Sub-Header & Navigation */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <p className="text-xs font-semibold text-blue-700">
            Khu vực quản trị giáo viên · Tài khoản {username}
          </p>
          <h1 className="text-xl font-bold text-slate-900 mt-0.5">
            Quản lý Luyện thi Toán – Trường THCS Nam Cửa Việt
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['dashboard', 'Tổng quan', LayoutDashboard],
              ['gradebook', 'Sổ điểm theo lớp', Table2],
              ['submissions', 'Bài nộp', FileCheck2],
              ['analytics', 'Thống kê', BarChart3],
              ['data', 'Đề & Danh sách lớp', Database],
              ['security', 'Tài khoản & Lưu trữ', ShieldCheck],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setActiveTab(key)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === key
                  ? 'bg-blue-700 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{label}</span>
              {key === 'submissions' && ungradedCount > 0 && (
                <span
                  className={`ml-0.5 px-1.5 py-0.5 rounded-full text-[11px] font-bold tabular-nums leading-none ${
                    activeTab === 'submissions'
                      ? 'bg-white text-red-700'
                      : 'bg-red-600 text-white'
                  }`}
                >
                  {ungradedCount}
                </span>
              )}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setGemSetupFeedback(null);
              setShowGemSkillModal(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-900 text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Sparkles className="w-4 h-4 text-blue-700" />
            Skill Gemini
          </button>
          <button
            type="button"
            onClick={openAddClassModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-bold whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Thêm lớp
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            Đăng xuất
          </button>
        </div>
      </div>

      {/* Compact System Health Strip */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-slate-700">Trạng thái 2 kho:</span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border font-semibold ${
              dualSyncStatus?.firestoreReachable !== false
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}
          >
            Firestore: {dualSyncStatus?.firestoreReachable !== false ? 'Sẵn sàng' : 'Đang chờ'}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border font-semibold ${
              dualSyncStatus?.driveReachable
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-slate-100 border-slate-200 text-slate-700'
            }`}
          >
            Google Drive:{' '}
            {dualSyncStatus?.driveReachable
              ? `Hoạt động (v${dualSyncStatus.appsScriptVersion || 3})`
              : 'Chưa kiểm tra'}
          </span>
          {(dualSyncStatus?.pendingFirestoreCount ?? 0) > 0 && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md border bg-amber-50 border-amber-200 text-amber-900 font-bold tabular-nums">
              {dualSyncStatus?.pendingFirestoreCount} bài chờ đẩy từ Drive → Firestore
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setActiveTab('security')}
          className="text-blue-700 hover:underline font-semibold cursor-pointer"
        >
          Đồng bộ &amp; cấu hình →
        </button>
      </div>

      {portalNotice && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-sm text-emerald-900">
          <span>{portalNotice}</span>
          <button
            type="button"
            aria-label="Đóng thông báo"
            onClick={() => setPortalNotice(null)}
            className="p-1 rounded-lg hover:bg-emerald-100 text-emerald-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {bgDriveSync.running && (
        <div className="px-4 py-3 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-between gap-3 text-sm text-blue-900">
          <div className="flex items-center gap-2.5 min-w-0">
            <RefreshCw className="w-4 h-4 animate-spin text-blue-700 shrink-0" />
            <span>
              Đang tự động rà soát ngầm bài nộp mới trên Google Drive và bổ sung sang Firestore (không ảnh hưởng thao tác, lần đầu mất khoảng 1 phút)...
            </span>
          </div>
        </div>
      )}

      {!bgDriveSync.running && bgDriveSync.lastError && (
        <div className="px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3 text-sm text-amber-950">
          <span>{bgDriveSync.lastError}</span>
          <button
            type="button"
            onClick={() => triggerBackgroundDriveCatchupNowFirestore()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Rà soát lại
          </button>
        </div>
      )}

      {/* TAB 1: DASHBOARD (Section L1) */}
      {activeTab === 'dashboard' && dashboard && (
        <div className="space-y-6">
          {localSeedInfo?.available &&
            (dashboard.integrity.examsExtracted === 0 || dashboard.kpis.totalStudents === 0) && (
              <div className="p-5 rounded-2xl bg-blue-50 border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <p className="font-bold text-blue-950">
                    Phát hiện dữ liệu đã nhập trước đó ({localSeedInfo.examsCount} đề,{' '}
                    {localSeedInfo.classesCount} lớp, {localSeedInfo.studentsCount} học sinh)
                  </p>
                  <p className="text-sm text-blue-900 mt-0.5">
                    Bấm một lần để đẩy toàn bộ đề thi, hướng dẫn chấm và danh sách học sinh này lên
                    Firebase Firestore lưu trữ lâu dài (dùng chung cho cả AI Studio và Vercel).
                  </p>
                  {syncErr && <p className="text-xs text-red-700 mt-1">{syncErr}</p>}
                </div>
                <button
                  type="button"
                  disabled={syncingSeed}
                  onClick={() => void handleSyncLocalSeedToFirestore()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
                >
                  {syncingSeed ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Đang đồng bộ lên Firestore...</span>
                    </>
                  ) : (
                    <>
                      <CloudUpload className="w-4 h-4" />
                      <span>Đồng bộ lên Firebase Firestore</span>
                    </>
                  )}
                </button>
              </div>
            )}

          {!dashboard.integrity.isConfirmedActive && (
            <div className="p-5 rounded-2xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <p className="font-bold text-amber-950">
                  Hệ thống chưa kích hoạt vận hành chính thức cho học sinh
                </p>
                <p className="text-sm text-amber-900 mt-0.5">
                  {dashboard.integrity.isReadyForActivation
                    ? 'Bộ đề và danh sách học sinh đã sẵn sàng. Hãy bấm nút kích hoạt bên phải để mở phần chọn khối, lớp, tên và đề cho học sinh.'
                    : 'Hãy vào mục "Đề & Danh sách lớp" để tải tệp Word đề thi và tệp Excel danh sách học sinh trước khi kích hoạt.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {dashboard.integrity.isReadyForActivation && (
                  <button
                    type="button"
                    disabled={activatingSystem}
                    onClick={() => void handleQuickActivateSystem()}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold whitespace-nowrap disabled:opacity-50 cursor-pointer"
                  >
                    {activatingSystem ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>Xác nhận & Kích hoạt ngay</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setActiveTab('data')}
                  className="px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold whitespace-nowrap cursor-pointer"
                >
                  Đề & Danh sách lớp
                </button>
              </div>
            </div>
          )}

          {/* KPI Grid (Section L1) */}
          <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              ['Tổng học sinh', dashboard.kpis.totalStudents, false],
              ['Tổng bài đã nộp', dashboard.kpis.totalSubmissions, false],
              ['Bài chưa chấm', ungradedCount, ungradedCount > 0],
              ['Đã chấm & xác nhận', dashboard.kpis.confirmedCount, false],
            ].map(([label, val, highlight]) => (
              <div
                key={String(label)}
                className={`rounded-2xl p-4 border ${
                  highlight
                    ? 'bg-red-50 border-red-300'
                    : 'bg-white border-slate-200'
                }`}
              >
                <p className={`text-xs ${highlight ? 'text-red-800 font-bold' : 'text-slate-500'}`}>
                  {label}
                </p>
                <p
                  className={`text-2xl font-bold font-mono tabular-nums mt-1.5 ${
                    highlight ? 'text-red-700' : 'text-slate-900'
                  }`}
                >
                  {val}
                </p>
              </div>
            ))}
          </div>

          {/* Ungraded Submissions Alert & Pending Teacher Grading Queue */}
          {ungradedSubmissions.length > 0 ? (
            <div className="bg-white border-2 border-amber-300 rounded-2xl overflow-hidden shadow-sm">
              <div className="px-5 py-4 bg-amber-50/90 border-b border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-amber-950 font-bold text-base">
                    <AlertTriangle className="w-5 h-5 text-red-600 shrink-0" />
                    <span>
                      Thông báo: Có {ungradedCount} bài học sinh chưa chấm (Đang chờ giáo viên chấm)
                    </span>
                  </div>
                  <p className="text-xs text-amber-900 leading-relaxed">
                    Hệ thống đã tắt tự động chấm. Mọi bài học sinh nộp đều chuyển vào danh sách chờ giáo viên chấm bằng Skill Gemini hoặc nhập điểm trực tiếp.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={batchAiRunning || dashboardUngradedForAi.length === 0}
                    onClick={() => handleStartBatchAiGrading(dashboardUngradedForAi)}
                    title={
                      dashboardUngradedForAi.length === 0
                        ? 'Hiện không có bài mới chưa chấm AI'
                        : 'Tự động chấm lần lượt tất cả bài chưa chấm qua Gemini'
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-bold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {batchAiRunning ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Sparkles className="w-4 h-4" />
                    )}
                    <span>
                      {batchAiRunning
                        ? 'Đang chạy hàng đợi AI...'
                        : `AI chấm tất cả (${dashboardUngradedForAi.length})`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={batchConfirming || awaitingConfirmationCount === 0}
                    onClick={() => void handleBatchConfirmHighConfidence()}
                    title={
                      awaitingConfirmationCount === 0
                        ? 'Chưa có bài AI chấm chờ giáo viên xác nhận'
                        : 'Xác nhận & công bố hàng loạt bài AI đã chấm độ tin cậy cao'
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {batchConfirming ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>Xác nhận hàng loạt ({awaitingConfirmationCount})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSubStatusFilter('ungraded');
                      setActiveTab('submissions');
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-700 hover:bg-amber-800 text-white text-xs sm:text-sm font-bold whitespace-nowrap cursor-pointer"
                  >
                    <BookOpenCheck className="w-4 h-4" />
                    <span>Xem tất cả bài chưa chấm ({ungradedCount})</span>
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 text-xs">
                      <th className="py-2.5 px-4 text-left font-semibold">Học sinh · Lớp</th>
                      <th className="py-2.5 px-4 text-left font-semibold">Đề</th>
                      <th className="py-2.5 px-4 text-left font-semibold">Giờ nộp &amp; Ảnh bài làm</th>
                      <th className="py-2.5 px-4 text-left font-semibold">Trạng thái</th>
                      <th className="py-2.5 px-4 text-right font-semibold">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {ungradedSubmissions.slice(0, 15).map((item) => (
                      <tr
                        key={item.id}
                        className={item.has_ai_alert ? 'bg-red-50/50 hover:bg-red-50/80' : 'hover:bg-amber-50/30'}
                      >
                        <td className="py-3 px-4">
                          <p className="font-semibold text-slate-900">{item.student_name}</p>
                          <p className="text-xs text-slate-500">Lớp {item.class_name}</p>
                        </td>
                        <td className="py-3 px-4 text-slate-700 text-xs sm:text-sm">
                          {item.exam_title}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-600 tabular-nums">
                          <p>{formatVnDateTime(item.submitted_at)}</p>
                          {(item.pending_image_count ?? 0) > 0 && (
                            <p className="text-blue-800 font-semibold mt-0.5">
                              {item.pending_image_count} ảnh bài làm đã lưu
                            </p>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs font-semibold">
                          <span className="inline-flex items-center gap-1.5 text-amber-900">
                            <Clock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                            <span>{statusVietnamese(item.status)}</span>
                          </span>
                          {item.needs_teacher_review && (
                            <span className="mt-1 ml-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                              Cần GV xem
                            </span>
                          )}
                          {item.review_reason && (
                            <p className="text-[11px] font-normal text-amber-800 mt-0.5">
                              {item.review_reason}
                            </p>
                          )}
                          {item.has_ai_alert && (
                            <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 border border-red-300 text-red-800 text-[11px] font-bold">
                              {item.integrity_alert_label || 'Cảnh báo sử dụng AI'}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => setReviewingSubmissionId(item.id)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                          >
                            <BookOpenCheck className="w-3.5 h-3.5" />
                            <span>
                              {isSubmissionPendingReviewStatus(item.status)
                                ? 'Duyệt điểm AI'
                                : 'Chấm bài ngay'}
                            </span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {ungradedSubmissions.length > 15 && (
                <div className="px-5 py-2.5 bg-slate-50 border-t border-slate-200 text-xs text-slate-600 flex items-center justify-between">
                  <span>Đang hiện 15/{ungradedSubmissions.length} bài chưa chấm mới nhất.</span>
                  <button
                    type="button"
                    onClick={() => {
                      setSubStatusFilter('ungraded');
                      setActiveTab('submissions');
                    }}
                    className="font-bold text-blue-700 hover:underline cursor-pointer"
                  >
                    Xem đủ {ungradedSubmissions.length} bài →
                  </button>
                </div>
              )}
            </div>
          ) : dashboard.kpis.totalSubmissions > 0 ? (
            <div className="px-5 py-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center gap-2.5 text-sm text-emerald-900 font-semibold">
              <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
              <span>Tất cả bài nộp ({dashboard.kpis.totalSubmissions} bài) đều đã được giáo viên chấm và xác nhận điểm.</span>
            </div>
          ) : null}

          {/* All Classes Overview */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold text-slate-900">Các lớp đang quản lý</h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={openAddClassModal}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Thêm lớp
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('data')}
                  className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs sm:text-sm font-semibold text-slate-700 cursor-pointer"
                >
                  Nhập Excel danh sách
                </button>
              </div>
            </div>
            {classes.length === 0 ? (
              <div className="p-5 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-center text-sm text-slate-600">
                Chưa có lớp học nào. Cô/thầy bấm nút <strong>Thêm lớp</strong> ở góc phải để thêm lớp mới.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {classes.map((c) => (
                  <div
                    key={c.name}
                    className="p-3.5 rounded-xl border border-slate-200 hover:border-blue-400 hover:bg-blue-50/20 transition-colors flex flex-col justify-between gap-2.5 bg-white"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setPreferredGradebookClass(c.name);
                        setActiveTab('gradebook');
                      }}
                      className="text-left w-full cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-bold text-slate-900">Lớp {c.name}</p>
                        <span className="text-xs font-bold text-blue-800">Khối {c.gradeLevel}</span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                        {c.studentCount} học sinh
                      </p>
                    </button>

                    <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPreferredGradebookClass(c.name);
                          setActiveTab('gradebook');
                        }}
                        className="text-xs font-semibold text-blue-800 hover:underline cursor-pointer"
                      >
                        Xem sổ điểm
                      </button>
                      <button
                        type="button"
                        aria-label={`Xóa lớp ${c.name}`}
                        onClick={() => {
                          setDeleteClassErr(null);
                          setClassToDelete(c);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 text-xs font-semibold transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Xóa lớp</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Recent Submissions */}
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Bài nộp mới nhất</h2>
              <button
                type="button"
                onClick={() => setActiveTab('submissions')}
                className="text-xs font-semibold text-blue-700 hover:underline cursor-pointer"
              >
                Xem tất cả bài nộp
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2.5 px-4 text-left font-semibold">Học sinh</th>
                    <th className="py-2.5 px-4 text-left font-semibold">Lớp</th>
                    <th className="py-2.5 px-4 text-left font-semibold">Đề</th>
                    <th className="py-2.5 px-4 text-right font-semibold">Điểm AI</th>
                    <th className="py-2.5 px-4 text-right font-semibold">Điểm chính thức</th>
                    <th className="py-2.5 px-4 text-left font-semibold">Trạng thái</th>
                    <th className="py-2.5 px-4 text-right font-semibold">Kiểm tra</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dashboard.recentSubmissions.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500">
                        Chưa có học sinh nào nộp bài.
                      </td>
                    </tr>
                  ) : (
                    dashboard.recentSubmissions.map((s) => {
                      const isUngraded = !isSubmissionConfirmedStatus(s.status);
                      const isPendingReview = isSubmissionPendingReviewStatus(s.status);
                      return (
                        <tr
                          key={s.id}
                          className={
                            s.has_ai_alert
                              ? 'bg-red-50/50 hover:bg-red-50/80'
                              : isUngraded
                                ? 'bg-amber-50/30 hover:bg-amber-50/60'
                                : 'hover:bg-slate-50/70'
                          }
                        >
                          <td className="py-2.5 px-4 font-medium text-slate-900">{s.student_name}</td>
                          <td className="py-2.5 px-4 text-slate-700">{s.class_name}</td>
                          <td className="py-2.5 px-4 text-slate-700">{s.exam_title}</td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                            {s.ai_score_total !== null ? formatVnScore(s.ai_score_total) : '—'}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums font-bold text-blue-900">
                            {s.official_score_total !== null
                              ? formatVnScore(s.official_score_total)
                              : '—'}
                          </td>
                          <td className="py-2.5 px-4 text-xs font-semibold text-slate-700">
                            <span
                              className={
                                !isUngraded
                                  ? 'text-emerald-700'
                                  : isPendingReview
                                    ? 'text-amber-800 font-bold'
                                    : 'text-red-700 font-bold'
                              }
                            >
                              {statusVietnamese(s.status)}
                            </span>
                            {s.needs_teacher_review && (
                              <span className="mt-1 ml-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                                Cần GV xem
                              </span>
                            )}
                            {s.has_ai_alert && (
                              <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 border border-red-300 text-red-800 text-[11px] font-bold">
                                {s.integrity_alert_label || 'Cảnh báo sử dụng AI'}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => setReviewingSubmissionId(s.id)}
                              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                                isUngraded
                                  ? 'bg-red-600 hover:bg-red-700 text-white font-bold'
                                  : 'bg-blue-50 hover:bg-blue-100 text-blue-800'
                              }`}
                            >
                              <Eye className="w-3.5 h-3.5" />
                              {isPendingReview ? 'Duyệt AI' : isUngraded ? 'Chấm bài' : 'Mở bài'}
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: GRADEBOOKS (Sections P2-P7) */}
      {activeTab === 'gradebook' && (
        <Suspense
          fallback={
            <div className="p-8 text-center text-sm text-slate-500">Đang tải sổ điểm...</div>
          }
        >
          <TeacherGradebookTab
            token={token}
            classes={classes}
            exams={exams}
            preferredClass={preferredGradebookClass}
            onOpenSubmission={(id) => setReviewingSubmissionId(id)}
            onAddClass={openAddClassModal}
            onDeleteClass={(cls) => {
              setDeleteClassErr(null);
              setClassToDelete(cls);
            }}
          />
        </Suspense>
      )}

      {/* Persistent Batch AI Grading Queue Panel (top of Submissions tab, stays mounted across tabs) */}
      {batchAiCandidates && (
        <div className={activeTab === 'submissions' ? 'mb-4' : 'hidden'}>
          <BatchAiGradingPanel
            token={token}
            candidates={batchAiCandidates}
            runKey={batchAiRunKey}
            isReviewModalOpen={Boolean(reviewingSubmissionId)}
            onSubmissionGraded={() => {
              void refreshCore();
              void loadSubmissions();
            }}
            onOpenSubmission={(id) => setReviewingSubmissionId(id)}
            onViewPendingReview={() => {
              setActiveTab('submissions');
              setSubStatusFilter('ai_graded_pending_review');
            }}
            onRunningChange={setBatchAiRunning}
            onClose={() => {
              setBatchAiCandidates(null);
              setBatchAiRunning(false);
            }}
          />
        </div>
      )}

      {/* TAB 3: FILTERED SUBMISSIONS LIST (Section L2) */}
      {activeTab === 'submissions' && (
        <div className="space-y-4">
          <div
            className={`p-4 rounded-2xl border-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              ungradedCount > 0
                ? 'bg-red-50 border-red-300'
                : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div
              className={`flex items-start gap-2.5 text-sm ${
                ungradedCount > 0 ? 'text-red-950' : 'text-slate-800'
              }`}
            >
              {ungradedCount > 0 ? (
                <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              )}
              <div>
                <p className="font-bold">
                  {ungradedCount > 0
                    ? `Thông báo: Hiện có ${ungradedCount} bài nộp chưa chấm/công bố`
                    : 'Tất cả bài nộp đã được chấm & công bố'}
                </p>
                <p
                  className={`text-xs mt-0.5 ${
                    ungradedCount > 0 ? 'text-red-900' : 'text-slate-600'
                  }`}
                >
                  Bấm &ldquo;AI chấm tất cả&rdquo; để chạy hàng đợi tự động qua Gemini theo bộ lọc bên dưới rồi bấm &ldquo;Xác nhận hàng loạt&rdquo; hoặc duyệt từng bài.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={batchAiRunning || ungradedForAi.length === 0}
                onClick={() => handleStartBatchAiGrading()}
                title={
                  ungradedForAi.length === 0
                    ? 'Không có bài chưa chấm khớp bộ lọc hiện tại'
                    : 'Tự động chấm lần lượt các bài chưa chấm qua Gemini'
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {batchAiRunning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>
                  {batchAiRunning
                    ? 'Đang chạy hàng đợi AI...'
                    : `AI chấm tất cả (${ungradedForAi.length})`}
                </span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setSubStatusFilter((prev) =>
                    prev === 'ai_graded_pending_review' ? '' : 'ai_graded_pending_review'
                  )
                }
                className={`px-3.5 py-2 rounded-xl border text-xs font-bold whitespace-nowrap cursor-pointer ${
                  subStatusFilter === 'ai_graded_pending_review'
                    ? 'bg-amber-700 border-amber-800 text-white'
                    : 'bg-white border-amber-300 text-amber-900 hover:bg-amber-100'
                }`}
              >
                Chờ xác nhận ({awaitingConfirmationCount})
              </button>
              <button
                type="button"
                disabled={batchConfirming || awaitingConfirmationCount === 0}
                onClick={() => void handleBatchConfirmHighConfidence()}
                title={
                  awaitingConfirmationCount === 0
                    ? 'Chưa có bài AI chấm chờ giáo viên xác nhận'
                    : 'Xác nhận & công bố hàng loạt bài AI đã chấm độ tin cậy cao'
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {batchConfirming ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                )}
                <span>Xác nhận hàng loạt ({awaitingConfirmationCount})</span>
              </button>
              {(ungradedCount > 0 || subStatusFilter === 'ungraded') && (
                <button
                  type="button"
                  onClick={() =>
                    setSubStatusFilter((prev) => (prev === 'ungraded' ? '' : 'ungraded'))
                  }
                  className={`px-3.5 py-2 rounded-xl border text-xs font-bold whitespace-nowrap cursor-pointer ${
                    subStatusFilter === 'ungraded'
                      ? 'bg-red-600 border-red-700 text-white'
                      : 'bg-white border-red-300 text-red-800 hover:bg-red-100'
                  }`}
                >
                  {subStatusFilter === 'ungraded'
                    ? 'Hiện tất cả bài nộp'
                    : `Chỉ xem bài chưa công bố (${ungradedCount})`}
                </button>
              )}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <select
              value={subClassFilter}
              onChange={(e) => setSubClassFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm bg-white"
            >
              <option value="">Tất cả các lớp</option>
              {classes.map((c) => (
                <option key={c.name} value={c.name}>
                  Lớp {c.name} (Khối {c.gradeLevel})
                </option>
              ))}
            </select>

            <select
              value={subExamFilter}
              onChange={(e) => setSubExamFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm bg-white"
            >
              <option value="">Tất cả các đề</option>
              {exams.map((ex) => (
                <option key={ex.id} value={ex.id}>
                  Khối {ex.gradeLevel} · Đề {String(ex.examNumber).padStart(2, '0')} – {ex.title}
                </option>
              ))}
            </select>

            <select
              value={subStatusFilter}
              onChange={(e) => setSubStatusFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm bg-white"
            >
              <option value="">Tất cả trạng thái</option>
              <option value="ungraded">Chưa công bố (Chờ chấm / Chờ xác nhận)</option>
              <option value="ai_graded_pending_review">AI đã chấm · Chờ xác nhận</option>
              <option value="needs_teacher_review_flag">Cần GV xem xét kỹ</option>
              <option value="submitted">Mới nộp · Chưa chấm</option>
              <option value="confirmed_published">Đã xác nhận &amp; công bố</option>
            </select>

            <input
              type="date"
              value={subDate}
              onChange={(e) => setSubDate(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm bg-white"
            />

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="Tên học sinh..."
                value={subSearch}
                onChange={(e) => setSubSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-300 text-sm"
              />
            </div>
          </div>

          {examImageStats.length > 0 && (
            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-bold text-slate-900">
                    Kết thúc kỳ thi &amp; Dọn ảnh bài làm theo từng đề
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Ảnh bài làm được giữ nguyên sau khi xác nhận để tránh mất ảnh nếu chấm lại, và sẽ <strong>tự động xóa sau 30 ngày</strong> nếu giáo viên quên dọn. Khi đã hoàn tất cả đề, có thể bấm xóa ngay bên dưới (điểm, bài gõ và nhận xét vẫn giữ nguyên).
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {examImageStats
                  .filter((st) => !subExamFilter || st.examId === subExamFilter)
                  .map((st) => (
                    <div
                      key={st.examId}
                      className="flex flex-wrap items-center gap-2.5 px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs"
                    >
                      <span className="font-bold text-slate-900">{st.examTitle}</span>
                      <span className="text-slate-600 tabular-nums">
                        {st.totalImages} ảnh ({st.submissionCount} bài
                        {st.unconfirmedCount > 0 ? ` · ${st.unconfirmedCount} bài chưa chốt` : ''})
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setPurgeExamImagesErr(null);
                          setExamToEndImages(st);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 font-bold whitespace-nowrap cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Kết thúc thi &amp; Dọn ảnh đề này</span>
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-3 px-4 text-center w-14 font-semibold">STT</th>
                    <th className="py-3 px-4 text-left font-semibold">Họ tên</th>
                    <th className="py-3 px-4 text-left font-semibold">Lớp</th>
                    <th className="py-3 px-4 text-left font-semibold">Đề</th>
                    <th className="py-3 px-4 text-left font-semibold">Thời gian nộp</th>
                    <th className="py-3 px-4 text-right font-semibold">Điểm AI</th>
                    <th className="py-3 px-4 text-left font-semibold">Trạng thái</th>
                    <th className="py-3 px-4 text-right font-semibold">Chi tiết</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {submissions.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-slate-500">
                        Không có bài nộp nào khớp bộ lọc.
                      </td>
                    </tr>
                  ) : (
                    submissions.map((s, idx) => {
                      const isUngraded = !isSubmissionConfirmedStatus(s.status);
                      const isPendingReview = isSubmissionPendingReviewStatus(s.status);
                      return (
                        <tr
                          key={s.id}
                          className={
                            s.has_ai_alert
                              ? 'bg-red-50/50 hover:bg-red-50/80'
                              : isUngraded
                                ? 'bg-amber-50/35 hover:bg-amber-50/70'
                                : 'hover:bg-slate-50/70'
                          }
                        >
                          <td className="py-3 px-4 text-center font-mono tabular-nums text-slate-500">
                            {idx + 1}
                          </td>
                          <td className="py-3 px-4 font-medium text-slate-900">{s.student_name}</td>
                          <td className="py-3 px-4 text-slate-700">{s.class_name}</td>
                          <td className="py-3 px-4 text-slate-700">{s.exam_title}</td>
                          <td className="py-3 px-4 text-xs text-slate-500 tabular-nums">
                            {formatVnDateTime(s.submitted_at)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-800">
                            {s.ai_score_total !== null ? formatVnScore(s.ai_score_total) : '—'}
                          </td>
                          <td className="py-3 px-4 text-xs font-semibold text-slate-700">
                            <p
                              className={
                                !isUngraded
                                  ? 'text-emerald-700'
                                  : isPendingReview
                                    ? 'text-amber-800 font-bold'
                                    : 'text-red-700 font-bold'
                              }
                            >
                              {statusVietnamese(s.status)}
                            </p>
                            {s.needs_teacher_review && (
                              <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold">
                                Cần GV xem
                              </span>
                            )}
                            {s.review_reason && (
                              <p className="text-[11px] font-normal text-amber-800 mt-0.5">
                                {s.review_reason}
                              </p>
                            )}
                            {s.has_ai_alert && (
                              <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-100 border border-red-300 text-red-800 text-[11px] font-bold">
                                {s.integrity_alert_label || 'Cảnh báo sử dụng AI'}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setReviewingSubmissionId(s.id)}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap cursor-pointer ${
                                  isPendingReview
                                    ? 'bg-amber-600 hover:bg-amber-700 text-white font-bold'
                                    : isUngraded
                                      ? 'bg-red-600 hover:bg-red-700 text-white font-bold'
                                      : 'bg-blue-50 hover:bg-blue-100 text-blue-800'
                                }`}
                              >
                                <BookOpenCheck className="w-3.5 h-3.5" />
                                {isPendingReview ? 'Duyệt & Công bố' : isUngraded ? 'Chấm bài' : 'Xem lại'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: ANALYTICS (Section L4) */}
      {activeTab === 'analytics' && analytics && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-2xl p-5">
              <p className="text-xs text-slate-500">Điểm TB Phần I – Trắc nghiệm / Cơ bản (tối đa 4,0)</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-blue-900 mt-1">
                {analytics.bySection.readingAvg !== null
                  ? formatVnScore(analytics.bySection.readingAvg)
                  : '—'}
              </p>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-5">
              <p className="text-xs text-slate-500">Điểm TB Phần II – Tự luận 1 (tối đa 2,0)</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-blue-900 mt-1">
                {analytics.bySection.paragraphAvg !== null
                  ? formatVnScore(analytics.bySection.paragraphAvg)
                  : '—'}
              </p>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-5">
              <p className="text-xs text-slate-500">Điểm TB Phần II – Tự luận 2 (tối đa 4,0)</p>
              <p className="text-2xl font-bold font-mono tabular-nums text-blue-900 mt-1">
                {analytics.bySection.essayAvg !== null
                  ? formatVnScore(analytics.bySection.essayAvg)
                  : '—'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-base font-bold text-slate-900">Thống kê theo lớp</h3>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 text-xs">
                    <th className="py-2 text-left">Lớp</th>
                    <th className="py-2 text-right">Sĩ số</th>
                    <th className="py-2 text-right">Bài nộp</th>
                    <th className="py-2 text-right">Đã xác nhận</th>
                    <th className="py-2 text-right">Điểm TB chính thức</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {analytics.byClass.map((c) => (
                    <tr key={c.className}>
                      <td className="py-2.5 font-semibold text-slate-900">{c.className}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{c.totalStudents}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{c.submittedCount}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{c.confirmedCount}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums font-bold text-blue-900">
                        {c.averageOfficialScore !== null
                          ? formatVnScore(c.averageOfficialScore)
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-base font-bold text-slate-900">Điểm trung bình theo đề</h3>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 text-xs">
                    <th className="py-2 text-left">Đề ôn luyện</th>
                    <th className="py-2 text-right">Bài nộp</th>
                    <th className="py-2 text-right">Đã xác nhận</th>
                    <th className="py-2 text-right">TB chính thức</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {analytics.byExam.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-500 text-xs">
                        Chưa có dữ liệu đề ôn luyện.
                      </td>
                    </tr>
                  ) : (
                    analytics.byExam.map((ex) => (
                      <tr key={ex.examId}>
                        <td className="py-2.5 font-medium text-slate-900">{ex.examTitle}</td>
                        <td className="py-2.5 text-right font-mono tabular-nums">
                          {ex.submittedCount}
                        </td>
                        <td className="py-2.5 text-right font-mono tabular-nums">
                          {ex.confirmedCount}
                        </td>
                        <td className="py-2.5 text-right font-mono tabular-nums font-bold text-blue-900">
                          {ex.averageOfficialScore !== null
                            ? formatVnScore(ex.averageOfficialScore)
                            : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Weak Questions & Knowledge Gaps */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              Những câu học sinh thường mắc lỗi & Kiến thức cần ôn tập thêm
            </h3>
            <div className="space-y-3">
              {analytics.commonWeakQuestions.map((q) => (
                <div
                  key={q.questionId}
                  className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-bold text-slate-900">{q.label}</p>
                    <span className="text-xs font-mono tabular-nums text-slate-700">
                      {q.sampleCount > 0
                        ? `TB ${formatVnScore(q.averageScore)} / ${formatVnScore(q.maxScore)} (${q.averageRatio}%) · ${q.sampleCount} bài`
                        : 'Chưa có bài chấm'}
                    </span>
                  </div>
                  {q.frequentIssues.length > 0 && (
                    <ul className="text-xs text-slate-600 space-y-1">
                      {q.frequentIssues.map((iss, idx) => (
                        <li key={idx}>• {iss}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: DATA IMPORT, EXAMS & DYNAMIC CLASSES */}
      {activeTab === 'data' && (
        <Suspense
          fallback={
            <div className="p-8 text-center text-sm text-slate-500">Đang tải công cụ nhập đề...</div>
          }
        >
          <TeacherDataImportTab
            token={token}
            report={dashboard?.integrity || null}
            exams={exams}
            onRefreshAll={refreshCore}
            onRequestDeleteClass={(cls) => {
              setDeleteClassErr(null);
              setClassToDelete(cls);
            }}
          />
        </Suspense>
      )}

      {/* TAB 6: ACCOUNT & FIRESTORE STORAGE */}
      {activeTab === 'security' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900">
                Tài khoản quản trị & Lưu trữ Firebase Firestore
              </h2>
              <p className="text-sm text-slate-600">
                Tài khoản Google đang đăng nhập: <strong>{username}</strong>.
              </p>
            </div>

            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900 space-y-1">
              <p className="font-bold">Lưu trữ đám mây lâu dài đã kích hoạt</p>
              <p>
                Toàn bộ đề thi, hướng dẫn chấm (bảo mật riêng cho giáo viên), lớp học, danh sách học
                sinh, bài làm và điểm số đều được lưu trực tiếp trên Firebase Firestore, đồng bộ giữa
                mọi thiết bị và bản triển khai Vercel. Ảnh nén bài làm được giữ nguyên ngay cả sau
                khi xác nhận điểm (tránh mất ảnh nếu lỡ bấm chấm lại), chỉ xóa khi giáo viên bấm{' '}
                <strong>Kết thúc thi &amp; Dọn ảnh đề này</strong> hoặc{' '}
                <strong>tự động dọn sau 30 ngày</strong> kể từ lúc nộp bài khi giáo viên mở cổng quản trị.
              </p>
            </div>

            {examImageStats.length > 0 && (
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                <p className="text-sm font-bold text-slate-900">
                  Dung lượng ảnh đang lưu theo từng đề ({examImageStats.reduce((s, x) => s + x.totalImages, 0)} ảnh)
                </p>
                <div className="space-y-2">
                  {examImageStats.map((st) => (
                    <div
                      key={st.examId}
                      className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-white border border-slate-200 text-xs"
                    >
                      <div>
                        <p className="font-bold text-slate-900">{st.examTitle}</p>
                        <p className="text-slate-600 tabular-nums mt-0.5">
                          {st.totalImages} ảnh · {st.submissionCount} bài (Đã chốt: {st.confirmedCount}, Chưa chốt: {st.unconfirmedCount})
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setPurgeExamImagesErr(null);
                          setExamToEndImages(st);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 font-bold whitespace-nowrap cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Kết thúc thi &amp; Dọn ảnh</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {localSeedInfo?.available && (
              <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-3">
                <div className="text-sm text-blue-950">
                  <p className="font-bold">Đồng bộ dữ liệu cục bộ sẵn có lên Firestore</p>
                  <p className="text-blue-900 mt-0.5">
                    Có sẵn {localSeedInfo.classesCount} lớp, {localSeedInfo.studentsCount} học sinh và{' '}
                    {localSeedInfo.examsCount} đề thi cục bộ. Bạn có thể đẩy toàn bộ lên Firestore bất
                    cứ lúc nào.
                  </p>
                </div>
                {syncErr && <p className="text-xs text-red-700">{syncErr}</p>}
                <button
                  type="button"
                  disabled={syncingSeed}
                  onClick={() => void handleSyncLocalSeedToFirestore()}
                  className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold disabled:opacity-60 cursor-pointer"
                >
                  {syncingSeed ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Đang đồng bộ...</span>
                    </>
                  ) : (
                    <>
                      <CloudUpload className="w-4 h-4" />
                      <span>Đồng bộ dữ liệu lên Firebase Firestore</span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* DUAL-STORAGE 2-WAY SYNC & LEGACY BACKUP IMPORT */}
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <p className="text-sm font-bold text-slate-900">
                    Lưu trữ song song 2 bên (Firestore ↔ Google Drive)
                  </p>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Thao tác giáo viên, đề thi, hướng dẫn chấm &amp; điểm đã xác nhận lưu trên Firestore; toàn bộ ảnh chụp và bài nộp của học sinh lưu thẳng sang Google Drive + Google Sheets (không ghi bài nộp mới vào Firestore để chống chạm trần hạn mức).
                  </p>
                </div>
              </div>

              {dualSyncStatus && (
                <div className="grid grid-cols-3 gap-2 text-center bg-white border border-slate-200 rounded-xl p-2.5">
                  <div>
                    <p className="text-[11px] text-slate-500">Bản sao bài nộp (Drive)</p>
                    <p className="text-sm font-bold text-slate-900 tabular-nums">
                      {dualSyncStatus.driveSubmissionCount}
                    </p>
                  </div>
                  <div className="border-x border-slate-100">
                    <p className="text-[11px] text-slate-500">Chờ đẩy lên Firestore</p>
                    <p
                      className={`text-sm font-bold tabular-nums ${
                        dualSyncStatus.pendingFirestoreCount > 0
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                      }`}
                    >
                      {dualSyncStatus.pendingFirestoreCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Đề đệm cho HS</p>
                    <p className="text-sm font-bold text-slate-900">
                      {dualSyncStatus.catalogCachedAvailable ? 'Sẵn sàng' : 'Chưa tạo'}
                    </p>
                  </div>
                </div>
              )}

              {dualSyncFeedback && (
                <div
                  className={`p-3 rounded-xl text-xs border ${
                    dualSyncFeedback.ok
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  {dualSyncFeedback.message}
                </div>
              )}

              {backupImportFeedback && (
                <div
                  className={`p-3 rounded-xl text-xs border ${
                    backupImportFeedback.ok
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  {backupImportFeedback.message}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={syncingDualStorage || importingBackupJson || publishingCatalog || importingOfflineZip}
                  onClick={() => void handleSyncDualStorageNow()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold disabled:opacity-60 cursor-pointer"
                >
                  {syncingDualStorage ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <RefreshCw className="w-4 h-4" />
                  )}
                  <span>Đồng bộ bài từ Drive về Firestore</span>
                </button>

                <button
                  type="button"
                  disabled={publishingCatalog || syncingDualStorage}
                  onClick={() => void handlePublishPublicCatalog()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-900 text-xs sm:text-sm font-bold disabled:opacity-60 cursor-pointer"
                >
                  {publishingCatalog ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4 text-blue-700" />
                  )}
                  <span>Xuất bản lại danh mục nhanh</span>
                </button>

                <input
                  ref={offlineZipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  className="hidden"
                  onChange={(e) => void handleImportOfflineZipFile(e.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  disabled={importingOfflineZip || syncingDualStorage}
                  onClick={() => offlineZipInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-950 text-xs sm:text-sm font-semibold disabled:opacity-60 cursor-pointer"
                >
                  {importingOfflineZip ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CloudUpload className="w-4 h-4 text-amber-700" />
                  )}
                  <span>Nhập gói bài nộp Offline (.zip)</span>
                </button>

                <input
                  ref={backupFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => void handleImportBackupJsonFile(e.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  disabled={importingBackupJson || syncingDualStorage}
                  onClick={() => backupFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-semibold disabled:opacity-60 cursor-pointer"
                >
                  {importingBackupJson ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Database className="w-4 h-4 text-slate-600" />
                  )}
                  <span>Nhập điểm &amp; dữ liệu cũ (.json)</span>
                </button>
              </div>
            </div>

            <div className="pt-1">
              <button
                type="button"
                onClick={onLogout}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                Đăng xuất tài khoản Google
              </button>
            </div>
          </div>

          <div className="space-y-6">
            {/* GOOGLE DRIVE IMAGE STORAGE CARD */}
            <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                    <HardDrive className="w-5 h-5 text-emerald-700" />
                    Kho lưu trữ ảnh Google Drive (15 GB miễn phí)
                  </h2>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Đường dẫn Google Apps Script mặc định đã được <strong>gắn cứng trực tiếp vào mã nguồn</strong>{' '}
                    và <strong>bật sẵn</strong> cho toàn bộ học sinh (không cần đọc/ghi cấu hình qua Firestore).
                    Mọi ảnh bài làm tự luận sẽ lưu thẳng vào Google Drive của cô/thầy để giữ độ nét gốc
                    và giảm ~99% hạn mức Firestore mỗi ngày.
                  </p>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold border ${
                    driveEnabled && isValidGoogleDriveWebhookUrl(driveWebhookInput)
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {driveEnabled && isValidGoogleDriveWebhookUrl(driveWebhookInput)
                    ? 'Đang bật mặc định (Google Drive)'
                    : 'Đang tạm tắt trên máy này'}
                </span>
              </div>

              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs sm:text-sm text-slate-700 space-y-2.5">
                <p className="font-bold text-slate-900">
                  Mã Google Apps Script v3 (Drive + Google Sheets 03_SoDiem_DuPhong):
                </p>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Khi dán mã mới lên <strong>script.google.com</strong>, cô/thầy chọn hàm{' '}
                  <code className="px-1 py-0.5 bg-white rounded border border-slate-200">authorizePermissions_</code>{' '}
                  bấm <strong>Run</strong> 1 lần để cấp quyền Google Drive + Google Sheets, rồi bấm{' '}
                  <strong>Deploy → Manage deployments → Edit → New version → Anyone</strong>.
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleCopyDriveAppsScript()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                  >
                    {copiedAppsScript ? (
                      <>
                        <Check className="w-4 h-4 text-emerald-400" />
                        <span>Đã sao chép mã Apps Script v3</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" />
                        <span>Sao chép mã Apps Script v3</span>
                      </>
                    )}
                  </button>
                  <a
                    href="https://script.google.com/home/start"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold"
                  >
                    <span>Mở script.google.com</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>

                <details className="pt-1">
                  <summary className="text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer select-none">
                    Xem / chép thủ công mã Apps Script v3
                  </summary>
                  <pre className="mt-2 p-3 rounded-lg bg-slate-900 text-slate-100 text-[11px] leading-relaxed overflow-x-auto max-h-56 select-all">
                    {GOOGLE_DRIVE_APPS_SCRIPT_CODE}
                  </pre>
                </details>
              </div>

              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label
                    htmlFor="gdrive-webhook-url"
                    className="block text-xs font-bold text-slate-700"
                  >
                    Đường dẫn Web app Google Apps Script chính (/exec)
                  </label>
                  <input
                    id="gdrive-webhook-url"
                    type="url"
                    value={driveWebhookInput}
                    onChange={(e) => {
                      setDriveWebhookInput(e.target.value);
                      if (driveFeedback) setDriveFeedback(null);
                    }}
                    placeholder={DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-mono text-xs sm:text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="gdrive-backup-webhook-url"
                    className="block text-xs font-bold text-slate-700"
                  >
                    Đường dẫn Web app dự phòng (/exec — tùy chọn tự động chuyển khi kho chính quá tải)
                  </label>
                  <input
                    id="gdrive-backup-webhook-url"
                    type="url"
                    value={driveBackupWebhookInput}
                    onChange={(e) => {
                      setDriveBackupWebhookInput(e.target.value);
                      if (driveFeedback) setDriveFeedback(null);
                    }}
                    placeholder="https://script.google.com/macros/s/.../exec (để trống nếu chưa cần)"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-mono text-xs sm:text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
              </div>

              {driveFeedback && (
                <div
                  className={`p-3 rounded-xl text-xs sm:text-sm border ${
                    driveFeedback.ok
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  {driveFeedback.message}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={driveTesting || driveSaving || !driveWebhookInput.trim()}
                  onClick={() => void handleTestDriveConnection()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-bold disabled:opacity-50 cursor-pointer"
                >
                  {driveTesting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                  )}
                  <span>Kiểm tra kết nối</span>
                </button>
                <button
                  type="button"
                  disabled={driveSaving || driveTesting || !driveWebhookInput.trim()}
                  onClick={() => void handleSaveDriveConfig(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-bold disabled:opacity-50 cursor-pointer"
                >
                  {driveSaving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CloudUpload className="w-4 h-4" />
                  )}
                  <span>Lưu trên máy &amp; Bật Drive</span>
                </button>
                {driveWebhookInput.trim() !== DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL && (
                  <button
                    type="button"
                    disabled={driveSaving || driveTesting}
                    onClick={() => void handleSaveDriveConfig(true, DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    Khôi phục URL mặc định
                  </button>
                )}
                {driveEnabled && (
                  <button
                    type="button"
                    disabled={driveSaving || driveTesting}
                    onClick={() => void handleSaveDriveConfig(false)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    Tạm tắt
                  </button>
                )}
              </div>
            </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-blue-700" />
                Chấm bài bằng Skill trên Google Gemini
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                Mọi bài học sinh nộp đều chờ giáo viên chấm. Khi mở từng bài, bấm nút <strong>Chấm bằng AI</strong> để hệ thống gom Đề + Đáp án + Bài trắc nghiệm + Bài viết tay sang 1 tệp PDF lưu vào bộ nhớ tạm, tự gọi Gemini đưa Skill (<strong>{skillCmdInput}</strong>) + PDF để chấm và tự động lấy kết quả về trạng thái <strong>Chờ giáo viên xác nhận</strong>.
              </p>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-bold text-slate-700">
                Lệnh gọi Skill trong khung chat Gemini
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={skillCmdInput}
                  onChange={(e) => setSkillCmdInput(e.target.value)}
                  placeholder={DEFAULT_GEMINI_SKILL_COMMAND}
                  className="flex-1 px-3 py-2 rounded-xl border border-slate-300 font-mono text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                <button
                  type="button"
                  onClick={() => {
                    const saved = saveGeminiSkillCommand(skillCmdInput);
                    setSkillCmdInput(saved);
                    setPortalNotice(`Đã lưu lệnh gọi Skill: ${saved}`);
                  }}
                  className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold whitespace-nowrap cursor-pointer"
                >
                  Lưu lệnh
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={downloadingExtZip}
                onClick={() => {
                  setDownloadingExtZip(true);
                  void downloadChromeExtensionZip()
                    .then(() =>
                      setPortalNotice(
                        `Đã tải gói toan_gemini_skill_extension.zip (bản ${REQUIRED_EXTENSION_VERSION}). Vào chrome://extensions xóa bản cũ (nếu có), giải nén vào thư mục cố định (VD: D:\\toan_gemini_skill_extension) rồi Load unpacked và bấm F5.`
                      )
                    )
                    .finally(() => setDownloadingExtZip(false));
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold disabled:opacity-50 cursor-pointer"
              >
                {downloadingExtZip ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Puzzle className="w-4 h-4" />
                )}
                <span>Tải Tiện ích Chrome v{REQUIRED_EXTENSION_VERSION} (.zip)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setGemSetupFeedback(null);
                  setShowGemSkillModal(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <Copy className="w-4 h-4" />
                Cấu hình &amp; hướng dẫn cài
              </button>
              <a
                href={DEFAULT_GEMINI_GEM_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-900 text-xs sm:text-sm font-semibold"
              >
                <span>Mở Google Gemini</span>
                <ExternalLink className="w-4 h-4" />
              </a>
            </div>
          </div>
          </div>
        </div>
      )}

      {/* Quick Add Class Modal */}
      {showAddClassModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => !addingClass && setShowAddClassModal(false)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-5 sm:p-6 space-y-4 shadow-2xl border border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
              <h3 className="text-lg font-bold text-slate-900">Thêm lớp mới</h3>
              <button
                type="button"
                disabled={addingClass}
                aria-label="Đóng"
                onClick={() => setShowAddClassModal(false)}
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleQuickAddClass} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-5">
                  <label
                    htmlFor="quick-new-class-grade"
                    className="block text-sm font-bold text-slate-800 mb-1.5"
                  >
                    Chọn khối
                  </label>
                  <select
                    id="quick-new-class-grade"
                    value={newClassGrade}
                    onChange={(e) => setNewClassGrade(Number(e.target.value))}
                    className="w-full min-h-[44px] px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-base font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700 cursor-pointer"
                  >
                    {GRADE_LEVELS.map((g) => (
                      <option key={g} value={g}>
                        Khối {g}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-7">
                  <label
                    htmlFor="quick-new-class-name"
                    className="block text-sm font-bold text-slate-800 mb-1.5"
                  >
                    Tên lớp mới
                  </label>
                  <input
                    id="quick-new-class-name"
                    type="text"
                    autoFocus
                    required
                    placeholder={`Ví dụ: ${newClassGrade}A1, ${newClassGrade}A2...`}
                    value={newClassName}
                    onChange={(e) => handleQuickClassNameChange(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-700"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-800 mb-1.5">
                  Danh sách học sinh Excel (không bắt buộc)
                </label>
                <label className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border border-dashed border-slate-300 bg-slate-50 hover:bg-blue-50/40 hover:border-blue-400 flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer transition-colors">
                  <FileSpreadsheet className="w-5 h-5 text-emerald-700 shrink-0" />
                  <span className="truncate">
                    {newClassExcelFile
                      ? newClassExcelFile.name
                      : 'Chọn tệp Excel (.xls / .xlsx) để nhập luôn danh sách lớp'}
                  </span>
                  <input
                    type="file"
                    accept=".xls,.xlsx"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0] || null;
                      setNewClassExcelFile(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>

              {addClassErr && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                  {addClassErr}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={addingClass}
                  onClick={() => setShowAddClassModal(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={addingClass}
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold disabled:opacity-50 cursor-pointer"
                >
                  {addingClass ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Đang lưu...</span>
                    </>
                  ) : (
                    <>
                      <Plus className="w-4 h-4" />
                      <span>Thêm lớp</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Delete Class Modal */}
      {classToDelete && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => !deletingClass && setClassToDelete(null)}
        >
          <div
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-5 sm:p-6 space-y-4 shadow-2xl border border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
              <h3 className="text-lg font-bold text-slate-900">Xác nhận xóa lớp</h3>
              <button
                type="button"
                disabled={deletingClass}
                aria-label="Đóng"
                onClick={() => setClassToDelete(null)}
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm text-slate-700 leading-relaxed">
              Cô/thầy có chắc chắn muốn xóa{' '}
              <strong>
                Lớp {classToDelete.name} (Khối {classToDelete.gradeLevel})
              </strong>{' '}
              gồm <strong className="tabular-nums">{classToDelete.studentCount} học sinh</strong>{' '}
              không? Danh sách học sinh và bài nộp thuộc lớp này cũng sẽ bị xóa khỏi hệ thống.
            </p>

            {deleteClassErr && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                {deleteClassErr}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deletingClass}
                onClick={() => setClassToDelete(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={deletingClass}
                onClick={() => void handleConfirmDeleteClass()}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-50 cursor-pointer"
              >
                {deletingClass ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Đang xóa...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    <span>Xóa lớp</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Method 2: Skill Setup Modal */}
      {showGemSkillModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => setShowGemSkillModal(false)}
        >
          <div
            className="bg-white w-full sm:max-w-3xl max-h-[90vh] flex flex-col rounded-t-3xl sm:rounded-2xl overflow-hidden shadow-2xl border border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-blue-700 shrink-0" />
                <div>
                  <h3 className="text-base sm:text-lg font-bold text-slate-900">
                    Thiết lập Skill chấm Toán THCS &amp; Tiện ích Chrome v{REQUIRED_EXTENSION_VERSION}
                  </h3>
                  <p className="text-xs text-slate-500">
                    Đóng gói 1 tệp PDF trọn bộ (16 Trắc nghiệm + 4–5 Tự luận), tự tải thẳng sang Gemini và kéo điểm &lt;GRADING_JSON&gt; về sổ điểm.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Đóng"
                onClick={() => setShowGemSkillModal(false)}
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold text-blue-950 flex items-center gap-1.5">
                      <Puzzle className="w-4 h-4 text-blue-700" />
                      <span>Tiện ích Google Chrome bản {REQUIRED_EXTENSION_VERSION} (Hàng đợi 1 tab + PDF)</span>
                    </p>
                    <p className="text-xs text-blue-900 mt-0.5">
                      {extensionReady
                        ? `Trạng thái: Đã phát hiện tiện ích (v${extensionVersion || 'đã cài'})! Sẵn sàng mở Gemini, gửi Skill & PDF lưu tạm và tự lấy kết quả về Chờ xác nhận.${extensionVersion && extensionVersion !== REQUIRED_EXTENSION_VERSION ? ` (Có bản mới ${REQUIRED_EXTENSION_VERSION} bên phải nếu cần cập nhật)` : ''}`
                        : `Trạng thái: Chưa phát hiện tiện ích trên trình duyệt này. Tải về bản ${REQUIRED_EXTENSION_VERSION} để bấm Chấm bằng AI gửi thẳng PDF sang Gemini.`}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={downloadingExtZip}
                    onClick={() => {
                      setDownloadingExtZip(true);
                      setGemSetupFeedback(null);
                      void downloadChromeExtensionZip()
                        .then(() =>
                          setGemSetupFeedback(
                            `Đã tải toan_gemini_skill_extension.zip! Làm theo 4 bước bên dưới (lưu ý giải nén vào thư mục cố định để Chrome không làm mất vào hôm sau).`
                          )
                        )
                        .catch((err) =>
                          setGemSetupFeedback(
                            err instanceof Error ? err.message : 'Không thể tải gói tiện ích.'
                          )
                        )
                        .finally(() => setDownloadingExtZip(false));
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap disabled:opacity-50 cursor-pointer"
                  >
                    {downloadingExtZip ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>Tải Tiện ích Chrome v{REQUIRED_EXTENSION_VERSION} (.zip)</span>
                  </button>
                </div>

                <ol className="text-xs text-blue-950 space-y-1 list-decimal list-inside">
                  <li>
                    Nếu đã cài bản cũ trong <code className="px-1 py-0.5 bg-white rounded border border-blue-200">chrome://extensions</code>, bấm <strong>Xóa (Remove)</strong> bản cũ trước.
                  </li>
                  <li>
                    Giải nén tệp <strong>toan_gemini_skill_extension.zip</strong> vào một <strong>thư mục cố định</strong> (ví dụ: <code className="px-1 py-0.5 bg-white rounded border border-blue-200">D:\toan_gemini_skill_extension</code>) và <strong>không xóa thư mục này</strong>.
                  </li>
                  <li>
                    Mở <code className="px-1 py-0.5 bg-white rounded border border-blue-200">chrome://extensions</code>, bật <strong>Chế độ dành cho nhà phát triển (Developer mode)</strong> ở góc phải.
                  </li>
                  <li>
                    Bấm <strong>Tải tiện ích đã giải nén (Load unpacked)</strong> chọn đúng thư mục cố định vừa giải nén, rồi bấm <strong>F5</strong> tải lại trang quản trị này.
                  </li>
                </ol>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-slate-700">
                    Lệnh gọi Skill trong chat Gemini
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={skillCmdInput}
                      onChange={(e) => setSkillCmdInput(e.target.value)}
                      placeholder={DEFAULT_GEMINI_SKILL_COMMAND}
                      className="flex-1 px-3 py-2 rounded-xl border border-slate-300 font-mono text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const saved = saveGeminiSkillCommand(skillCmdInput);
                        setSkillCmdInput(saved);
                        setGemSetupFeedback(`Đã lưu lệnh gọi Skill: ${saved}`);
                      }}
                      className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                    >
                      Lưu lệnh
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-slate-700">
                    Link Google Gemini (mặc định https://gemini.google.com/app)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="url"
                      value={gemUrlInput}
                      onChange={(e) => setGemUrlInput(e.target.value)}
                      placeholder={DEFAULT_GEMINI_GEM_URL}
                      className="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const saved = saveGeminiGemUrl(gemUrlInput);
                        setGemUrlInput(saved);
                        setGemSetupFeedback(`Đã lưu link Google Gemini: ${saved}`);
                      }}
                      className="px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                    >
                      Lưu link
                    </button>
                  </div>
                </div>
              </div>

              {gemSetupFeedback && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
                  {gemSetupFeedback}
                </div>
              )}

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800">
                    Nội dung Skill chấm Toán THCS (tự động bám theo thang điểm &amp; biểu điểm của từng đề trong ảnh)
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void copyTextToClipboard(GEMINI_CUSTOM_GEM_SKILL)
                          .then(() => {
                            setCopiedGemSkill(true);
                            setGemSetupFeedback('Đã sao chép toàn bộ nội dung Skill.');
                            setTimeout(() => setCopiedGemSkill(false), 2500);
                          })
                          .catch((err) =>
                            setGemSetupFeedback(
                              err instanceof Error ? err.message : 'Không thể sao chép Skill.'
                            )
                          );
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold whitespace-nowrap cursor-pointer"
                    >
                      {copiedGemSkill ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedGemSkill ? 'Đã sao chép Skill' : 'Sao chép Skill'}</span>
                    </button>
                    <a
                      href={DEFAULT_GEMINI_GEM_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold whitespace-nowrap"
                    >
                      <span>Mở Google Gemini</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </div>

                <textarea
                  readOnly
                  rows={11}
                  value={GEMINI_CUSTOM_GEM_SKILL}
                  className="w-full p-3 rounded-xl border border-slate-300 bg-slate-50 text-xs font-mono text-slate-800 leading-relaxed focus:outline-none"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Confirm End Exam & Purge Photos Modal */}
      {examToEndImages && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => !purgingExamImages && setExamToEndImages(null)}
        >
          <div
            className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl p-5 sm:p-6 space-y-4 shadow-2xl border border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
              <h3 className="text-lg font-bold text-slate-900">
                Kết thúc thi &amp; Xóa ảnh bài làm
              </h3>
              <button
                type="button"
                disabled={purgingExamImages}
                onClick={() => setExamToEndImages(null)}
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2.5 text-sm text-slate-700 leading-relaxed">
              <p>
                Xác nhận kết thúc kỳ thi cho đề{' '}
                <strong className="text-slate-900">{examToEndImages.examTitle}</strong> và xóa sạch{' '}
                <strong className="text-red-700 tabular-nums">
                  {examToEndImages.totalImages} ảnh chữ viết tay ({examToEndImages.submissionCount} bài nộp)
                </strong>
                ?
              </p>
              {examToEndImages.unconfirmedCount > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950">
                  <strong>Lưu ý:</strong> Đề này vẫn còn{' '}
                  <strong className="tabular-nums">{examToEndImages.unconfirmedCount} bài chưa xác nhận điểm chính thức</strong>. Nên chấm xong hết trước khi xóa ảnh.
                </div>
              )}
              <p className="text-xs text-slate-600">
                Điểm số, phần bài làm gõ chữ, văn bản OCR và toàn bộ nhận xét của giáo viên/AI vẫn được giữ nguyên lâu dài; chỉ xóa tệp ảnh để giải phóng dung lượng Firebase.
              </p>
            </div>

            {purgeExamImagesErr && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                {purgeExamImagesErr}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={purgingExamImages}
                onClick={() => setExamToEndImages(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={purgingExamImages}
                onClick={() => {
                  const target = examToEndImages;
                  setPurgingExamImages(true);
                  setPurgeExamImagesErr(null);
                  void purgeExamPendingImagesAdminFirestore(target.examId)
                    .then(async (res) => {
                      setExamToEndImages(null);
                      setPortalNotice(
                        `Đã kết thúc thi & dọn sạch ${res.clearedImages} ảnh (${res.clearedSubmissions} bài) của đề "${target.examTitle}". Điểm số, bài gõ và nhận xét vẫn giữ nguyên.`
                      );
                      await Promise.all([
                        loadExamImageStats(),
                        activeTab === 'submissions' ? loadSubmissions() : Promise.resolve(),
                      ]);
                    })
                    .catch((err) => {
                      setPurgeExamImagesErr(
                        err instanceof Error ? err.message : 'Không thể dọn ảnh của đề thi.'
                      );
                    })
                    .finally(() => setPurgingExamImages(false));
                }}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-50 cursor-pointer"
              >
                {purgingExamImages ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Đang dọn ảnh...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    <span>Kết thúc thi &amp; Xóa ảnh</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Submission Review Modal */}
      {reviewingSubmissionId && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center text-sm font-medium text-white">
              Đang mở bài làm...
            </div>
          }
        >
          <TeacherSubmissionReviewModal
            submissionId={reviewingSubmissionId}
            token={token}
            onClose={() => setReviewingSubmissionId(null)}
            onUpdated={() => {
              void refreshCore();
              void loadExamImageStats();
              if (activeTab === 'submissions') void loadSubmissions();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
