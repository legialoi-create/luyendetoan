import type { ClassInfo, IntegrityIssue, IntegrityReport } from '../../src/types.js';
import { db, getConfig, setConfig } from '../db.js';

export function listClassesWithCounts(): ClassInfo[] {
  const rows = db
    .prepare(
      `SELECT c.name, c.grade_level, c.sort_order, c.source_filename, COUNT(s.id) AS student_count
       FROM classes c
       LEFT JOIN students s ON s.class_name = c.name
       GROUP BY c.name
       ORDER BY c.grade_level ASC, c.sort_order ASC, c.name ASC`
    )
    .all() as Array<{
    name: string;
    grade_level: number;
    sort_order: number;
    source_filename: string | null;
    student_count: number;
  }>;

  return rows.map((r) => ({
    name: r.name,
    gradeLevel: r.grade_level ?? 7,
    sortOrder: r.sort_order,
    sourceFilename: r.source_filename,
    studentCount: r.student_count,
  }));
}

export function buildIntegrityReport(): IntegrityReport {
  const examRows = db
    .prepare(
      `SELECT id, exam_number, title, is_valid, has_rubric, source_filename
       FROM exams
       ORDER BY exam_number ASC`
    )
    .all() as Array<{
    id: string;
    exam_number: number;
    title: string;
    is_valid: number;
    has_rubric: number;
    source_filename: string;
  }>;

  const rubricCountRow = db.prepare('SELECT COUNT(*) as cnt FROM exam_rubrics').get() as {
    cnt: number;
  };

  const classes = listClassesWithCounts();
  const class7A5 = classes.find((c) => c.name === '7A5');
  const class7A6 = classes.find((c) => c.name === '7A6');
  const students7A5 = class7A5?.studentCount ?? 0;
  const students7A6 = class7A6?.studentCount ?? 0;
  const totalStudents = classes.reduce((acc, c) => acc + c.studentCount, 0);

  const declaredStr = getConfig('declared_exam_count');
  const declaredExamCountInTitle = declaredStr ? parseInt(declaredStr, 10) : null;
  const wordFilename = getConfig('word_source_filename');
  const excel7A5Filename = class7A5?.sourceFilename ?? getConfig('excel_7a5_filename');
  const excel7A6Filename = class7A6?.sourceFilename ?? getConfig('excel_7a6_filename');
  const confirmedSetting = getConfig('source_data_confirmed');
  const isExplicitlyPaused = confirmedSetting === 'false';
  const confirmedAt = getConfig('source_data_confirmed_at');
  const confirmedBy = getConfig('source_data_confirmed_by');
  const storedWarningsRaw = getConfig('import_warnings_json');

  const issues: IntegrityIssue[] = [];

  if (storedWarningsRaw) {
    try {
      const parsed = JSON.parse(storedWarningsRaw) as IntegrityIssue[];
      if (Array.isArray(parsed)) {
        issues.push(...parsed);
      }
    } catch {
      // Ignore malformed stored warnings
    }
  }

  const validExamsCount = examRows.filter((e) => e.is_valid === 1).length;

  if (examRows.length === 0) {
    issues.push({
      severity: 'error',
      code: 'NO_EXAMS',
      message: 'Chưa nhập tệp Word (.docx) hoặc tạo đề ôn luyện và hướng dẫn chấm.',
    });
  } else {
    if (declaredExamCountInTitle !== null && declaredExamCountInTitle !== examRows.length) {
      issues.push({
        severity: 'warning',
        code: 'TITLE_COUNT_MISMATCH',
        message: `Tiêu đề tệp Word ghi ${declaredExamCountInTitle} đề nhưng số đề trích xuất thực tế là ${examRows.length} đề.`,
      });
    }
    for (const ex of examRows) {
      if (ex.has_rubric !== 1) {
        issues.push({
          severity: 'error',
          code: `MISSING_RUBRIC_${ex.exam_number}`,
          message: `${ex.title} chưa có Hướng dẫn chấm hợp lệ (không được phép cho học sinh làm đề này).`,
        });
      }
    }
  }

  for (const cls of classes) {
    if (cls.studentCount === 0) {
      issues.push({
        severity: totalStudents === 0 ? 'error' : 'warning',
        code: `NO_STUDENTS_${cls.name}`,
        message: `Lớp ${cls.name} chưa có danh sách học sinh (hãy nhập tệp Excel .xls/.xlsx hoặc thêm học sinh).`,
      });
    }
  }

  const isReadyForActivation = validExamsCount > 0;

  return {
    examsExtracted: examRows.length,
    validExamsCount,
    rubricsExtracted: rubricCountRow.cnt,
    declaredExamCountInTitle,
    students7A5,
    students7A6,
    classes,
    wordFilename,
    excel7A5Filename,
    excel7A6Filename,
    isReadyForActivation,
    isConfirmedActive: isReadyForActivation && !isExplicitlyPaused,
    confirmedAt,
    confirmedBy,
    issues,
  };
}

export function setImportWarnings(issues: IntegrityIssue[]): void {
  setConfig('import_warnings_json', JSON.stringify(issues));
}
