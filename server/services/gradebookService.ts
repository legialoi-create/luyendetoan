import type {
  AnalyticsSummary,
  ClassExamStats,
  ClassName,
  GradebookRow,
  GradingResult,
  QuestionId,
  SubmissionStatus,
  SummaryGradebookRow,
} from '../../src/types.js';
import { QUESTION_DEFINITIONS } from '../../src/types.js';
import { db } from '../db.js';

function toDisplayStatus(
  subStatus: SubmissionStatus | null,
  officialScore: number | null
): GradebookRow['displayStatus'] {
  if (!subStatus) return 'Chưa thi';
  if (subStatus === 'confirmed' && officialScore !== null) return 'Đã xác nhận';
  if (
    subStatus === 'pending_ocr' ||
    subStatus === 'ocr_processing' ||
    subStatus === 'reconstructing' ||
    subStatus === 'grading' ||
    subStatus === 'generating_feedback'
  ) {
    return 'Đang chấm';
  }
  if (subStatus === 'needs_teacher_review' || subStatus === 'error') {
    return 'Cần GV kiểm tra';
  }
  return 'Chờ xác nhận';
}

/**
 * Strictly preserves exact original Excel order via ORDER BY s.order_index ASC.
 */
export function getClassExamGradebook(
  className: ClassName,
  examId: string
): { rows: GradebookRow[]; stats: ClassExamStats } {
  const joined = db
    .prepare(
      `SELECT
         s.id AS student_id,
         s.order_index,
         s.full_name,
         sub.id AS submission_id,
         sub.status AS submission_status,
         sub.ai_score_total,
         sub.official_score_total,
         sub.submitted_at,
         sub.confirmed_at
       FROM students s
       LEFT JOIN submissions sub
         ON sub.student_id = s.id AND sub.exam_id = ?
       WHERE s.class_name = ?
       ORDER BY s.order_index ASC`
    )
    .all(examId, className) as Array<{
    student_id: number;
    order_index: number;
    full_name: string;
    submission_id: string | null;
    submission_status: SubmissionStatus | null;
    ai_score_total: number | null;
    official_score_total: number | null;
    submitted_at: string | null;
    confirmed_at: string | null;
  }>;

  const rows: GradebookRow[] = joined.map((r, idx) => {
    const isConfirmed = r.submission_status === 'confirmed' && r.official_score_total !== null;
    return {
      stt: idx + 1,
      studentId: r.student_id,
      fullName: r.full_name,
      className,
      submissionId: r.submission_id,
      submissionStatus: r.submission_status,
      aiScore: r.ai_score_total !== null ? Number(r.ai_score_total) : null,
      officialScore: isConfirmed ? Number(r.official_score_total) : null,
      displayStatus: toDisplayStatus(r.submission_status, r.official_score_total),
      submittedAt: r.submitted_at,
      confirmedAt: r.confirmed_at,
    };
  });

  // Compute P6 statistics strictly excluding unsubmitted & unconfirmed from official averages
  const officialScores = rows
    .filter((r) => r.officialScore !== null)
    .map((r) => r.officialScore as number);

  const submittedCount = rows.filter((r) => r.submissionId !== null).length;
  const gradingCount = rows.filter((r) => r.displayStatus === 'Đang chấm').length;
  const awaitingConfirmationCount = rows.filter(
    (r) => r.displayStatus === 'Chờ xác nhận' || r.displayStatus === 'Cần GV kiểm tra'
  ).length;
  const confirmedCount = officialScores.length;

  const stats: ClassExamStats = {
    totalStudents: rows.length,
    submittedCount,
    notSubmittedCount: rows.length - submittedCount,
    gradingCount,
    awaitingConfirmationCount,
    confirmedCount,
    averageOfficialScore:
      officialScores.length > 0
        ? Math.round((officialScores.reduce((a, b) => a + b, 0) / officialScores.length) * 100) /
          100
        : null,
    highestOfficialScore: officialScores.length > 0 ? Math.max(...officialScores) : null,
    lowestOfficialScore: officialScores.length > 0 ? Math.min(...officialScores) : null,
  };

  return { rows, stats };
}

/**
 * Section P4: 7-exam summary gradebook per class.
 * Strictly official confirmed scores only; strictly original Excel student order.
 */
export function getClassSummaryGradebook(className: ClassName): {
  exams: Array<{ id: string; examNumber: number; title: string }>;
  rows: SummaryGradebookRow[];
} {
  const clsRow = db
    .prepare('SELECT grade_level FROM classes WHERE name = ?')
    .get(className) as { grade_level: number } | undefined;
  const gradeLevel = clsRow?.grade_level ?? 7;

  const exams = db
    .prepare(
      'SELECT id, exam_number, title FROM exams WHERE grade_level = ? ORDER BY exam_number ASC'
    )
    .all(gradeLevel) as Array<{ id: string; exam_number: number; title: string }>;

  const students = db
    .prepare(
      'SELECT id, order_index, full_name FROM students WHERE class_name = ? ORDER BY order_index ASC'
    )
    .all(className) as Array<{ id: number; order_index: number; full_name: string }>;

  const confirmedSubs = db
    .prepare(
      `SELECT student_id, exam_id, official_score_total
       FROM submissions
       WHERE class_name = ? AND status = 'confirmed' AND official_score_total IS NOT NULL`
    )
    .all(className) as Array<{
    student_id: number;
    exam_id: string;
    official_score_total: number;
  }>;

  const scoreLookup = new Map<string, number>();
  for (const s of confirmedSubs) {
    scoreLookup.set(`${s.student_id}::${s.exam_id}`, Number(s.official_score_total));
  }

  const rows: SummaryGradebookRow[] = students.map((st, idx) => {
    const scoresByExam: Record<string, number | null> = {};
    for (const ex of exams) {
      const val = scoreLookup.get(`${st.id}::${ex.id}`);
      scoresByExam[ex.id] = val !== undefined ? val : null;
    }
    return {
      stt: idx + 1,
      studentId: st.id,
      fullName: st.full_name,
      className,
      scoresByExam,
    };
  });

  return {
    exams: exams.map((e) => ({ id: e.id, examNumber: e.exam_number, title: e.title })),
    rows,
  };
}

/**
 * Section L4: Detailed analytics across classes, exams, sections, and weak questions.
 */
export function buildTeacherAnalytics(): AnalyticsSummary {
  const classRows = db
    .prepare('SELECT name, grade_level FROM classes ORDER BY grade_level ASC, sort_order ASC, name ASC')
    .all() as Array<{ name: string; grade_level: number }>;

  const byClass = classRows.map((clsRow) => {
    const cls = clsRow.name;
    const totalStudents = (
      db.prepare('SELECT COUNT(*) as cnt FROM students WHERE class_name = ?').get(cls) as {
        cnt: number;
      }
    ).cnt;
    const subStats = db
      .prepare(
        `SELECT
           COUNT(*) as submitted_cnt,
           SUM(CASE WHEN status = 'confirmed' AND official_score_total IS NOT NULL THEN 1 ELSE 0 END) as confirmed_cnt,
           AVG(CASE WHEN status = 'confirmed' AND official_score_total IS NOT NULL THEN official_score_total END) as avg_score
         FROM submissions WHERE class_name = ?`
      )
      .get(cls) as {
      submitted_cnt: number;
      confirmed_cnt: number | null;
      avg_score: number | null;
    };

    return {
      className: cls,
      gradeLevel: clsRow.grade_level ?? 7,
      totalStudents,
      submittedCount: subStats.submitted_cnt || 0,
      confirmedCount: subStats.confirmed_cnt || 0,
      averageOfficialScore:
        subStats.avg_score !== null ? Math.round(subStats.avg_score * 100) / 100 : null,
    };
  });

  const exams = db
    .prepare('SELECT id, grade_level, title FROM exams ORDER BY grade_level ASC, exam_number ASC')
    .all() as Array<{ id: string; grade_level: number; title: string }>;

  const byExam = exams.map((ex) => {
    const st = db
      .prepare(
        `SELECT
           COUNT(*) as submitted_cnt,
           SUM(CASE WHEN status = 'confirmed' AND official_score_total IS NOT NULL THEN 1 ELSE 0 END) as confirmed_cnt,
           AVG(CASE WHEN status = 'confirmed' AND official_score_total IS NOT NULL THEN official_score_total END) as avg_score
         FROM submissions WHERE exam_id = ?`
      )
      .get(ex.id) as {
      submitted_cnt: number;
      confirmed_cnt: number | null;
      avg_score: number | null;
    };
    return {
      examId: ex.id,
      gradeLevel: ex.grade_level ?? 7,
      examTitle: ex.title,
      submittedCount: st.submitted_cnt || 0,
      confirmedCount: st.confirmed_cnt || 0,
      averageOfficialScore: st.avg_score !== null ? Math.round(st.avg_score * 100) / 100 : null,
    };
  });

  const sectionRow = db
    .prepare(
      `SELECT
         AVG(COALESCE(official_score_reading, ai_score_reading)) as reading_avg,
         AVG(COALESCE(official_score_paragraph, ai_score_paragraph)) as paragraph_avg,
         AVG(COALESCE(official_score_essay, ai_score_essay)) as essay_avg
       FROM submissions
       WHERE status IN ('confirmed', 'awaiting_confirmation', 'needs_teacher_review')`
    )
    .get() as {
    reading_avg: number | null;
    paragraph_avg: number | null;
    essay_avg: number | null;
  };

  // Analyze per-question performance & frequent improvement notes
  const gradedSubs = db
    .prepare(
      `SELECT COALESCE(teacher_adjusted_json, ai_result_json) as result_json
       FROM submissions
       WHERE COALESCE(teacher_adjusted_json, ai_result_json) IS NOT NULL`
    )
    .all() as Array<{ result_json: string }>;

  const qAccum = new Map<
    QuestionId,
    { sumScore: number; sumMax: number; count: number; issues: string[] }
  >();
  for (const def of QUESTION_DEFINITIONS) {
    qAccum.set(def.id, { sumScore: 0, sumMax: 0, count: 0, issues: [] });
  }

  for (const row of gradedSubs) {
    try {
      const parsed = JSON.parse(row.result_json) as GradingResult;
      if (!Array.isArray(parsed.questions)) continue;
      for (const q of parsed.questions) {
        const bucket = qAccum.get(q.questionId);
        if (!bucket) continue;
        bucket.sumScore += Number(q.score || 0);
        bucket.sumMax += Number(q.maxScore || 0);
        bucket.count += 1;
        if (q.maxScore > 0 && q.score / q.maxScore < 0.7 && q.improvements) {
          if (bucket.issues.length < 3) {
            bucket.issues.push(q.improvements.slice(0, 140));
          }
        }
      }
    } catch {
      // Ignore malformed rows
    }
  }

  const commonWeakQuestions = QUESTION_DEFINITIONS.map((def) => {
    const b = qAccum.get(def.id)!;
    const avgScore = b.count > 0 ? Math.round((b.sumScore / b.count) * 100) / 100 : 0;
    const avgMax = b.count > 0 ? Math.round((b.sumMax / b.count) * 100) / 100 : def.defaultMaxScore;
    const ratio = b.sumMax > 0 ? Math.round((b.sumScore / b.sumMax) * 100) : 0;
    return {
      questionId: def.id,
      label: `${def.section === 'reading' ? 'Đọc hiểu – ' : 'Viết – '}${def.label}`,
      averageRatio: ratio,
      averageScore: avgScore,
      maxScore: avgMax,
      sampleCount: b.count,
      frequentIssues: b.issues,
    };
  }).sort((a, b) => a.averageRatio - b.averageRatio);

  return {
    byClass,
    byExam,
    bySection: {
      readingAvg:
        sectionRow.reading_avg !== null ? Math.round(sectionRow.reading_avg * 100) / 100 : null,
      paragraphAvg:
        sectionRow.paragraph_avg !== null ? Math.round(sectionRow.paragraph_avg * 100) / 100 : null,
      essayAvg: sectionRow.essay_avg !== null ? Math.round(sectionRow.essay_avg * 100) / 100 : null,
    },
    commonWeakQuestions,
  };
}
