import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const IS_VERCEL = Boolean(process.env.VERCEL);
export const DATA_DIR = IS_VERCEL
  ? path.resolve('/tmp', 'nguvan-data')
  : path.resolve(process.cwd(), 'data');
export const UPLOAD_DIR = path.resolve(DATA_DIR, 'uploads');
const DB_PATH = path.resolve(DATA_DIR, 'nguvan7.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

if (IS_VERCEL && !fs.existsSync(DB_PATH)) {
  const bundledSeed = path.resolve(process.cwd(), 'data', 'nguvan7.db');
  if (fs.existsSync(bundledSeed)) {
    try {
      fs.copyFileSync(bundledSeed, DB_PATH);
    } catch {
      // Ignore if bundled seed cannot be copied; tables will initialize fresh
    }
  }
}

export const db = new Database(DB_PATH);
db.pragma(IS_VERCEL ? 'journal_mode = DELETE' : 'journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  -- Domain 1: Source exams & backend-only rubrics
  CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    grade_level INTEGER NOT NULL DEFAULT 7,
    exam_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    full_text TEXT NOT NULL,
    reading_passage TEXT NOT NULL DEFAULT '',
    questions_json TEXT NOT NULL,
    is_valid INTEGER NOT NULL DEFAULT 0,
    has_rubric INTEGER NOT NULL DEFAULT 0,
    source_filename TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(grade_level, exam_number)
  );

  CREATE TABLE IF NOT EXISTS exam_rubrics (
    exam_id TEXT PRIMARY KEY REFERENCES exams(id) ON DELETE CASCADE,
    full_rubric_text TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Domain 2: Dynamic classes (grouped by grade_level 6, 7, 8, 9) & student rosters
  CREATE TABLE IF NOT EXISTS classes (
    name TEXT PRIMARY KEY,
    grade_level INTEGER NOT NULL DEFAULT 7,
    sort_order INTEGER NOT NULL DEFAULT 1,
    source_filename TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_name TEXT NOT NULL REFERENCES classes(name) ON DELETE CASCADE,
    order_index INTEGER NOT NULL,
    full_name TEXT NOT NULL,
    source_row INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(class_name, order_index)
  );

  -- Domain 3: Submissions, images, drafts, grading & history
  CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    client_submission_key TEXT UNIQUE,
    access_token_hash TEXT NOT NULL,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    class_name TEXT NOT NULL REFERENCES classes(name) ON DELETE CASCADE,
    student_name TEXT NOT NULL,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    exam_title TEXT NOT NULL,
    status TEXT NOT NULL,
    progress_step INTEGER NOT NULL DEFAULT 1,
    progress_message TEXT NOT NULL DEFAULT '',
    submitted_at TEXT NOT NULL,
    duration_used_sec INTEGER NOT NULL DEFAULT 0,
    typed_answers_json TEXT NOT NULL DEFAULT '{}',
    ocr_result_json TEXT,
    ai_result_json TEXT,
    teacher_adjusted_json TEXT,
    ai_score_reading REAL,
    ai_score_paragraph REAL,
    ai_score_essay REAL,
    ai_score_total REAL,
    official_score_reading REAL,
    official_score_paragraph REAL,
    official_score_essay REAL,
    official_score_total REAL,
    teacher_private_note TEXT NOT NULL DEFAULT '',
    confirmed_by TEXT,
    confirmed_at TEXT,
    adjustment_reason TEXT,
    error_message TEXT,
    UNIQUE(student_id, exam_id)
  );

  CREATE TABLE IF NOT EXISTS submission_images (
    id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL,
    page_order INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_submission_images_sub ON submission_images(submission_id, question_id, page_order);

  CREATE TABLE IF NOT EXISTS submission_drafts (
    draft_key TEXT PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    class_name TEXT NOT NULL,
    exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    typed_answers_json TEXT NOT NULL DEFAULT '{}',
    remaining_seconds INTEGER NOT NULL DEFAULT 5400,
    image_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS grade_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    ai_total REAL,
    previous_official_total REAL,
    new_official_total REAL,
    actor TEXT NOT NULL,
    reason TEXT,
    snapshot_json TEXT,
    created_at TEXT NOT NULL
  );

  -- Teacher authentication (strictly single account: thuyloi1970)
  CREATE TABLE IF NOT EXISTS teacher_users (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS teacher_sessions (
    token_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL REFERENCES teacher_users(username) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Security & operational audit logs
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_type TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL
  );
`);

export function inferGradeLevelFromClassName(className: string, fallback = 7): number {
  const m = String(className || '')
    .trim()
    .match(/^(?:l[ớo]p\s*)?(\d{1,2})/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 6 && n <= 9) return n;
  }
  return fallback;
}

// Safe, idempotent migrations for existing live databases (preserves all existing exams, rubrics, classes, students & submissions)
{
  // 1. Ensure classes.grade_level exists and backfill from class name prefix
  const classCols = db.prepare('PRAGMA table_info(classes)').all() as Array<{ name: string }>;
  if (!classCols.some((c) => c.name === 'grade_level')) {
    db.exec('ALTER TABLE classes ADD COLUMN grade_level INTEGER NOT NULL DEFAULT 7');
    const allClasses = db.prepare('SELECT name FROM classes').all() as Array<{ name: string }>;
    const upd = db.prepare('UPDATE classes SET grade_level = ? WHERE name = ?');
    for (const c of allClasses) {
      upd.run(inferGradeLevelFromClassName(c.name, 7), c.name);
    }
  }

  // 2. Ensure exams.grade_level exists and UNIQUE constraint is (grade_level, exam_number)
  const examCols = db.prepare('PRAGMA table_info(exams)').all() as Array<{ name: string }>;
  const examMaster = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'exams'")
    .get() as { sql?: string } | undefined;
  const hasGradeCol = examCols.some((c) => c.name === 'grade_level');
  const hasCompositeUnique = Boolean(
    examMaster?.sql && /UNIQUE\s*\(\s*grade_level\s*,\s*exam_number\s*\)/i.test(examMaster.sql)
  );

  if (!hasGradeCol || !hasCompositeUnique) {
    db.pragma('foreign_keys = OFF');
    try {
      const migrateExams = db.transaction(() => {
        db.exec(`
          CREATE TABLE exams_v2 (
            id TEXT PRIMARY KEY,
            grade_level INTEGER NOT NULL DEFAULT 7,
            exam_number INTEGER NOT NULL,
            title TEXT NOT NULL,
            full_text TEXT NOT NULL,
            reading_passage TEXT NOT NULL DEFAULT '',
            questions_json TEXT NOT NULL,
            is_valid INTEGER NOT NULL DEFAULT 0,
            has_rubric INTEGER NOT NULL DEFAULT 0,
            source_filename TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(grade_level, exam_number)
          );
        `);

        if (hasGradeCol) {
          db.exec(`
            INSERT INTO exams_v2 (
              id, grade_level, exam_number, title, full_text, reading_passage,
              questions_json, is_valid, has_rubric, source_filename, created_at, updated_at
            )
            SELECT
              id, grade_level, exam_number, title, full_text, reading_passage,
              questions_json, is_valid, has_rubric, source_filename, created_at, updated_at
            FROM exams;
          `);
        } else {
          db.exec(`
            INSERT INTO exams_v2 (
              id, grade_level, exam_number, title, full_text, reading_passage,
              questions_json, is_valid, has_rubric, source_filename, created_at, updated_at
            )
            SELECT
              id, 7, exam_number, title, full_text, reading_passage,
              questions_json, is_valid, has_rubric, source_filename, created_at, updated_at
            FROM exams;
          `);
        }

        db.exec('DROP TABLE exams; ALTER TABLE exams_v2 RENAME TO exams;');
      });
      migrateExams();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}

// Seed default 7A5 and 7A6 classes only on a brand-new empty database
{
  const clsCount = (db.prepare('SELECT COUNT(*) as cnt FROM classes').get() as { cnt: number }).cnt;
  if (clsCount === 0) {
    const now = new Date().toISOString();
    const insertClass = db.prepare(
      `INSERT OR IGNORE INTO classes (name, grade_level, sort_order, source_filename, created_at) VALUES (?, ?, ?, NULL, ?)`
    );
    insertClass.run('7A5', 7, 1, now);
    insertClass.run('7A6', 7, 2, now);
  }
}

export function getConfig(key: string): string | null {
  const row = db
    .prepare('SELECT value FROM system_config WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setConfig(key: string, value: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO system_config (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, now);
}

export function logAudit(
  actorType: 'teacher' | 'student' | 'system',
  actorName: string,
  action: string,
  targetType?: string | null,
  targetId?: string | null,
  details?: Record<string, unknown> | null
): void {
  let safeDetails: string | null = null;
  if (details) {
    const scrubbed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details)) {
      if (/pass|secret|token|key/i.test(k)) {
        continue;
      }
      scrubbed[k] = v;
    }
    safeDetails = JSON.stringify(scrubbed);
  }
  db.prepare(
    `INSERT INTO audit_logs (actor_type, actor_name, action, target_type, target_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    actorType,
    actorName,
    action,
    targetType ?? null,
    targetId ?? null,
    safeDetails,
    new Date().toISOString()
  );
}

export function resolveSafeUploadPath(fileName: string): string {
  const baseName = path.basename(fileName);
  const resolved = path.resolve(UPLOAD_DIR, baseName);
  if (!resolved.startsWith(UPLOAD_DIR + path.sep)) {
    throw new Error('Invalid upload file path');
  }
  return resolved;
}
