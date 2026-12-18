import {
  addStudentFirestore,
  batchConfirmHighConfidenceSubmissionsFirestore,
  confirmIntegrityFirestore,
  confirmSubmissionAdminFirestore,
  createClassFirestore,
  deleteClassFirestore,
  deleteExamFirestore,
  deleteStudentFirestore,
  deleteSubmissionAdminFirestore,
  downloadBackupJsonFirestore,
  downloadGradebookExcelFirestore,
  getClassExamGradebookFirestore,
  getClassSummaryGradebookFirestore,
  getDualStorageSyncStatusFirestore,
  getPublicExamDetailFirestore,
  getPublicStatusFirestore,
  getPublicStudentsByClassFirestore,
  getPublicSubmissionFirestore,
  getPublicSubmissionLookupFirestore,
  getSubmissionDetailAdminFirestore,
  getTeacherAnalyticsFirestore,
  getTeacherDashboardFirestore,
  importExamsDocxFirestore,
  importOfflineEmergencyZipFirestore,
  importStudentsExcelFirestore,
  listAuditLogsFirestore,
  listClassStudentsAdminFirestore,
  listSubmissionsAdminFirestore,
  listTeacherExamsFirestore,
  regradeSubmissionAdminFirestore,
  saveAiGradingPendingReviewFirestore,
  saveManualExamFirestore,
  submitStudentExamFirestore,
  syncDualStorageNowFirestore,
  updateStudentFirestore,
} from './firestoreStore.ts';

function parseBodyJson(body: BodyInit | null | undefined): Record<string, unknown> {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Unified API facade:
 * - Routes all persistent data operations (/api/public/* and /api/teacher/*) directly to Firebase Firestore.
 * - Routes stateless AI / file-parsing endpoints (/api/ai/*) to the Express serverless backend.
 */
export async function apiJson<T>(
  url: string,
  options: RequestInit = {},
  bearerToken?: string | null
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const [pathname, queryStr = ''] = url.split('?');
  const qs = new URLSearchParams(queryStr);

  // --- PUBLIC / STUDENT FIRESTORE ROUTES ---
  if (pathname === '/api/public/status' && method === 'GET') {
    return (await getPublicStatusFirestore()) as T;
  }

  const publicStudentsMatch = pathname.match(/^\/api\/public\/classes\/([^/]+)\/students$/);
  if (publicStudentsMatch && method === 'GET') {
    return (await getPublicStudentsByClassFirestore(decodeURIComponent(publicStudentsMatch[1]))) as T;
  }

  const publicExamMatch = pathname.match(/^\/api\/public\/exams\/([^/]+)$/);
  if (publicExamMatch && method === 'GET') {
    return (await getPublicExamDetailFirestore(decodeURIComponent(publicExamMatch[1]))) as T;
  }

  if (pathname === '/api/public/drafts/sync' && method === 'POST') {
    // Drafts are persisted locally in IndexedDB (draftDb.ts); no server round-trip needed.
    return { ok: true } as T;
  }

  if (pathname === '/api/public/submissions' && method === 'POST') {
    if (!(options.body instanceof FormData)) {
      throw new Error('Dữ liệu nộp bài không hợp lệ.');
    }
    return (await submitStudentExamFirestore(options.body)) as T;
  }

  if (pathname === '/api/public/submission-lookup' && method === 'GET') {
    const className = qs.get('className') || '';
    const studentId = Number(qs.get('studentId') || 0);
    const examId = qs.get('examId') || '';
    return (await getPublicSubmissionLookupFirestore(className, studentId, examId)) as T;
  }

  const publicSubMatch = pathname.match(/^\/api\/public\/submissions\/([^/]+)$/);
  if (publicSubMatch && method === 'GET') {
    return (await getPublicSubmissionFirestore(decodeURIComponent(publicSubMatch[1]))) as T;
  }

  // --- TEACHER / ADMIN FIRESTORE ROUTES ---
  if (pathname === '/api/teacher/dashboard' && method === 'GET') {
    return (await getTeacherDashboardFirestore()) as T;
  }

  if (pathname === '/api/teacher/exams' && method === 'GET') {
    return (await listTeacherExamsFirestore()) as T;
  }

  if (pathname === '/api/teacher/exams' && method === 'POST') {
    const body = parseBodyJson(options.body);
    return (await saveManualExamFirestore(
      body as Parameters<typeof saveManualExamFirestore>[0]
    )) as T;
  }

  if (pathname === '/api/teacher/exams/import-docx' && method === 'POST') {
    if (!(options.body instanceof FormData)) {
      throw new Error('Thiếu tệp Word đề thi.');
    }
    return (await importExamsDocxFirestore(options.body)) as T;
  }

  const teacherExamMatch = pathname.match(/^\/api\/teacher\/exams\/([^/]+)$/);
  if (teacherExamMatch && method === 'DELETE') {
    return (await deleteExamFirestore(decodeURIComponent(teacherExamMatch[1]))) as T;
  }

  if (pathname === '/api/teacher/classes' && method === 'POST') {
    const body = parseBodyJson(options.body);
    return (await createClassFirestore(
      String(body.name || ''),
      body.gradeLevel !== undefined ? Number(body.gradeLevel) : undefined
    )) as T;
  }

  const teacherClassMatch = pathname.match(/^\/api\/teacher\/classes\/([^/]+)$/);
  if (teacherClassMatch && method === 'DELETE') {
    return (await deleteClassFirestore(decodeURIComponent(teacherClassMatch[1]))) as T;
  }

  const teacherClassStudentsMatch = pathname.match(/^\/api\/teacher\/classes\/([^/]+)\/students$/);
  if (teacherClassStudentsMatch && method === 'GET') {
    return (await listClassStudentsAdminFirestore(
      decodeURIComponent(teacherClassStudentsMatch[1])
    )) as T;
  }

  if (teacherClassStudentsMatch && method === 'POST') {
    const body = parseBodyJson(options.body);
    return (await addStudentFirestore(decodeURIComponent(teacherClassStudentsMatch[1]), {
      fullName: String(body.fullName || ''),
      orderIndex: body.orderIndex !== undefined ? Number(body.orderIndex) : undefined,
    })) as T;
  }

  const teacherClassImportMatch = pathname.match(
    /^\/api\/teacher\/classes\/([^/]+)\/import-excel$/
  );
  if (teacherClassImportMatch && method === 'POST') {
    if (!(options.body instanceof FormData)) {
      throw new Error('Thiếu tệp Excel danh sách lớp.');
    }
    return (await importStudentsExcelFirestore(
      decodeURIComponent(teacherClassImportMatch[1]),
      options.body
    )) as T;
  }

  const teacherStudentMatch = pathname.match(/^\/api\/teacher\/students\/([^/]+)$/);
  if (teacherStudentMatch && (method === 'PATCH' || method === 'PUT')) {
    const body = parseBodyJson(options.body);
    return (await updateStudentFirestore(Number(decodeURIComponent(teacherStudentMatch[1])), {
      fullName: body.fullName !== undefined ? String(body.fullName) : undefined,
      orderIndex: body.orderIndex !== undefined ? Number(body.orderIndex) : undefined,
    })) as T;
  }

  if (teacherStudentMatch && method === 'DELETE') {
    return (await deleteStudentFirestore(Number(decodeURIComponent(teacherStudentMatch[1])))) as T;
  }

  if (pathname === '/api/teacher/integrity/confirm' && method === 'POST') {
    const body = parseBodyJson(options.body);
    return (await confirmIntegrityFirestore(
      body.active !== undefined ? Boolean(body.active) : true
    )) as T;
  }

  if (pathname === '/api/teacher/submissions' && method === 'GET') {
    return (await listSubmissionsAdminFirestore(qs)) as T;
  }

  const teacherSubConfirmMatch = pathname.match(/^\/api\/teacher\/submissions\/([^/]+)\/confirm$/);
  if (teacherSubConfirmMatch && (method === 'PUT' || method === 'POST')) {
    const body = parseBodyJson(options.body);
    return (await confirmSubmissionAdminFirestore(
      decodeURIComponent(teacherSubConfirmMatch[1]),
      body as Parameters<typeof confirmSubmissionAdminFirestore>[1]
    )) as T;
  }

  const teacherSubAiGradeMatch = pathname.match(/^\/api\/teacher\/submissions\/([^/]+)\/ai-grade$/);
  if (teacherSubAiGradeMatch && (method === 'PUT' || method === 'POST')) {
    const body = parseBodyJson(options.body);
    return (await saveAiGradingPendingReviewFirestore(
      decodeURIComponent(teacherSubAiGradeMatch[1]),
      body as Parameters<typeof saveAiGradingPendingReviewFirestore>[1]
    )) as T;
  }

  if (pathname === '/api/teacher/submissions/batch-confirm' && method === 'POST') {
    const body = parseBodyJson(options.body);
    const targetIds = Array.isArray(body.submissionIds)
      ? body.submissionIds.map((x) => String(x))
      : undefined;
    return (await batchConfirmHighConfidenceSubmissionsFirestore(targetIds)) as T;
  }

  if (pathname === '/api/teacher/dual-storage/status' && method === 'GET') {
    return (await getDualStorageSyncStatusFirestore()) as T;
  }

  if (pathname === '/api/teacher/dual-storage/sync' && method === 'POST') {
    return (await syncDualStorageNowFirestore()) as T;
  }

  if (pathname === '/api/teacher/offline-zip/import' && method === 'POST') {
    if (!(options.body instanceof FormData)) {
      throw new Error('Thiếu tệp gói nộp bài ngoại tuyến (.zip).');
    }
    const zipFile = options.body.get('file');
    if (!(zipFile instanceof File)) {
      throw new Error('Tệp gói nộp bài ngoại tuyến (.zip) không hợp lệ.');
    }
    return (await importOfflineEmergencyZipFirestore(zipFile)) as T;
  }

  const teacherSubRegradeMatch = pathname.match(/^\/api\/teacher\/submissions\/([^/]+)\/regrade$/);
  if (teacherSubRegradeMatch && method === 'POST') {
    return (await regradeSubmissionAdminFirestore(
      decodeURIComponent(teacherSubRegradeMatch[1])
    )) as T;
  }

  const teacherSubDetailMatch = pathname.match(/^\/api\/teacher\/submissions\/([^/]+)$/);
  if (teacherSubDetailMatch && method === 'GET') {
    return (await getSubmissionDetailAdminFirestore(
      decodeURIComponent(teacherSubDetailMatch[1])
    )) as T;
  }

  if (teacherSubDetailMatch && method === 'DELETE') {
    return (await deleteSubmissionAdminFirestore(
      decodeURIComponent(teacherSubDetailMatch[1])
    )) as T;
  }

  const gradebookExamMatch = pathname.match(
    /^\/api\/teacher\/gradebook\/([^/]+)\/exam\/([^/]+)$/
  );
  if (gradebookExamMatch && method === 'GET') {
    return (await getClassExamGradebookFirestore(
      decodeURIComponent(gradebookExamMatch[1]),
      decodeURIComponent(gradebookExamMatch[2])
    )) as T;
  }

  const gradebookSummaryMatch = pathname.match(/^\/api\/teacher\/gradebook\/([^/]+)\/summary$/);
  if (gradebookSummaryMatch && method === 'GET') {
    return (await getClassSummaryGradebookFirestore(
      decodeURIComponent(gradebookSummaryMatch[1])
    )) as T;
  }

  if (pathname === '/api/teacher/analytics' && method === 'GET') {
    return (await getTeacherAnalyticsFirestore()) as T;
  }

  if (pathname === '/api/teacher/audit-logs' && method === 'GET') {
    return (await listAuditLogsFirestore()) as T;
  }

  // --- FALLBACK: Direct Express Serverless Endpoint (/api/ai/*, /api/local-seed-export) ---
  const headers = new Headers(options.headers || {});
  if (bearerToken) {
    headers.set('Authorization', `Bearer ${bearerToken}`);
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...options,
    headers,
  });

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : null;

  if (!response.ok) {
    const errMsg =
      (data && typeof data.error === 'string' && data.error) ||
      `Yêu cầu thất bại (mã ${response.status}).`;
    const err = new Error(errMsg) as Error & { status?: number; payload?: unknown };
    err.status = response.status;
    err.payload = data;
    throw err;
  }

  return data as T;
}

export async function downloadProtectedFile(
  url: string,
  bearerToken: string,
  fallbackFilename: string
): Promise<void> {
  if (url.startsWith('/api/teacher/export/excel')) {
    await downloadGradebookExcelFirestore(url, fallbackFilename);
    return;
  }
  if (url.startsWith('/api/teacher/backup')) {
    await downloadBackupJsonFirestore(fallbackFilename);
    return;
  }
  if (
    url.startsWith('/api/storage/gdrive-file') ||
    url.startsWith('/api/storage/gdrive-image') ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('https://')
  ) {
    const res = await fetch(
      url,
      bearerToken && !url.startsWith('/api/storage/') && !url.startsWith('data:')
        ? { headers: { Authorization: `Bearer ${bearerToken}` } }
        : undefined
    );
    if (!res.ok) {
      throw new Error('Không thể tải tệp bài làm từ kho lưu trữ.');
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = fallbackFilename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    return;
  }
  throw new Error('Không hỗ trợ tải đường dẫn này.');
}
