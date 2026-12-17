import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { db, logAudit } from './db.js';

export const TEACHER_USERNAME = 'thuyloi1970';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000; // 12 hours

interface TeacherRow {
  username: string;
  password_hash: string;
  must_change_password: number;
  failed_attempts: number;
  locked_until: number;
  created_at: string;
  updated_at: string;
}

export interface AuthenticatedTeacherRequest extends Request {
  teacher?: {
    username: string;
    mustChangePassword: boolean;
    tokenHash: string;
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hexKey] = parts;
  const expected = Buffer.from(hexKey, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function getTokenSigningSecret(): Buffer {
  const secret =
    (process.env.SESSION_SECRET || '').trim() ||
    (process.env.TEACHER_INITIAL_PASSWORD || '').trim() ||
    (process.env.GEMINI_API_KEY || '').trim() ||
    'nam-cua-viet-session-signing-key-2026';
  return crypto.createHash('sha256').update(secret).digest();
}

export function generateSecureToken(): { raw: string; hash: string } {
  const payload = Buffer.from(
    JSON.stringify({
      u: TEACHER_USERNAME,
      exp: Date.now() + SESSION_DURATION_MS,
      n: crypto.randomBytes(12).toString('hex'),
    })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getTokenSigningSecret())
    .update(payload)
    .digest('base64url');
  const raw = `v1.${payload}.${sig}`;
  return { raw, hash: hashToken(raw) };
}

export function ensureTeacherBootstrap(): void {
  const envPass = (process.env.TEACHER_INITIAL_PASSWORD || '').trim();
  const existing = db
    .prepare('SELECT * FROM teacher_users WHERE username = ?')
    .get(TEACHER_USERNAME) as TeacherRow | undefined;

  if (!existing && envPass.length > 0) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO teacher_users (username, password_hash, must_change_password, failed_attempts, locked_until, created_at, updated_at)
       VALUES (?, ?, 0, 0, 0, ?, ?)`
    ).run(TEACHER_USERNAME, hashPassword(envPass), now, now);
    logAudit('system', 'system', 'teacher_account_initialized_from_env', 'teacher', TEACHER_USERNAME);
  } else if (existing && existing.must_change_password === 1) {
    db.prepare(
      `UPDATE teacher_users SET must_change_password = 0, updated_at = ? WHERE username = ?`
    ).run(new Date().toISOString(), TEACHER_USERNAME);
  }
}

export function getTeacherAuthState(): {
  needsInitialSetup: boolean;
  envPasswordConfigured: boolean;
  username: string;
} {
  ensureTeacherBootstrap();
  const existing = db
    .prepare('SELECT username FROM teacher_users WHERE username = ?')
    .get(TEACHER_USERNAME) as { username: string } | undefined;
  const envPass = (process.env.TEACHER_INITIAL_PASSWORD || '').trim();
  return {
    needsInitialSetup: !existing,
    envPasswordConfigured: envPass.length > 0,
    username: TEACHER_USERNAME,
  };
}

export function setupInitialTeacherPassword(newPassword: string): { ok: boolean; error?: string } {
  ensureTeacherBootstrap();
  const existing = db
    .prepare('SELECT username FROM teacher_users WHERE username = ?')
    .get(TEACHER_USERNAME) as { username: string } | undefined;

  if (existing) {
    return { ok: false, error: 'Tài khoản giáo viên đã được khởi tạo trước đó.' };
  }

  const validation = validatePasswordStrength(newPassword);
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO teacher_users (username, password_hash, must_change_password, failed_attempts, locked_until, created_at, updated_at)
     VALUES (?, ?, 0, 0, 0, ?, ?)`
  ).run(TEACHER_USERNAME, hashPassword(newPassword), now, now);

  logAudit('teacher', TEACHER_USERNAME, 'teacher_initial_password_claimed', 'teacher', TEACHER_USERNAME);
  return { ok: true };
}

export function validatePasswordStrength(password: string): { valid: boolean; message?: string } {
  if (typeof password !== 'string' || password.length < 8) {
    return { valid: false, message: 'Mật khẩu phải có ít nhất 8 ký tự.' };
  }
  if (password.length > 128) {
    return { valid: false, message: 'Mật khẩu quá dài (tối đa 128 ký tự).' };
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return { valid: false, message: 'Mật khẩu cần chứa cả chữ cái và chữ số.' };
  }
  return { valid: true };
}

export function loginTeacher(
  username: string,
  password: string
): {
  ok: boolean;
  statusCode: number;
  error?: string;
  token?: string;
  mustChangePassword?: boolean;
  remainingAttempts?: number;
  lockedMinutes?: number;
} {
  ensureTeacherBootstrap();

  if (username.trim() !== TEACHER_USERNAME) {
    logAudit('system', 'anonymous', 'teacher_login_failed_unknown_user', 'teacher', username.trim().slice(0, 40));
    return { ok: false, statusCode: 401, error: 'Tên đăng nhập hoặc mật khẩu không đúng.' };
  }

  const user = db
    .prepare('SELECT * FROM teacher_users WHERE username = ?')
    .get(TEACHER_USERNAME) as TeacherRow | undefined;

  if (!user) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Tài khoản giáo viên chưa được khởi tạo mật khẩu lần đầu.',
    };
  }

  const nowMs = Date.now();
  if (user.locked_until > nowMs) {
    const lockedMinutes = Math.ceil((user.locked_until - nowMs) / 60000);
    return {
      ok: false,
      statusCode: 429,
      error: `Tài khoản đang tạm khóa do đăng nhập sai nhiều lần. Vui lòng thử lại sau ${lockedMinutes} phút.`,
      lockedMinutes,
    };
  }

  // Allow either stored hash or configured TEACHER_INITIAL_PASSWORD from environment
  const envPass = (process.env.TEACHER_INITIAL_PASSWORD || '').trim();
  const isStoredValid = verifyPassword(password, user.password_hash);
  const isEnvOverrideValid = envPass.length > 0 && password === envPass;

  if (!isStoredValid && !isEnvOverrideValid) {
    const nextAttempts = user.failed_attempts + 1;
    const lockedUntil = nextAttempts >= MAX_FAILED_ATTEMPTS ? nowMs + LOCKOUT_DURATION_MS : 0;
    db.prepare(
      `UPDATE teacher_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE username = ?`
    ).run(nextAttempts, lockedUntil, new Date().toISOString(), TEACHER_USERNAME);

    logAudit('teacher', TEACHER_USERNAME, 'teacher_login_failed', 'teacher', TEACHER_USERNAME, {
      failedAttempts: nextAttempts,
      locked: lockedUntil > 0,
    });

    if (lockedUntil > 0) {
      return {
        ok: false,
        statusCode: 429,
        error: 'Bạn đã nhập sai quá 5 lần. Tài khoản tạm khóa 15 phút để bảo vệ dữ liệu.',
        lockedMinutes: 15,
      };
    }

    return {
      ok: false,
      statusCode: 401,
      error: `Tên đăng nhập hoặc mật khẩu không đúng. Còn ${MAX_FAILED_ATTEMPTS - nextAttempts} lần thử.`,
      remainingAttempts: MAX_FAILED_ATTEMPTS - nextAttempts,
    };
  }

  // Reset failed attempts & issue stateless signed session token
  db.prepare(
    `UPDATE teacher_users SET failed_attempts = 0, locked_until = 0, must_change_password = 0, updated_at = ? WHERE username = ?`
  ).run(new Date().toISOString(), TEACHER_USERNAME);

  // Clean expired sessions
  db.prepare('DELETE FROM teacher_sessions WHERE expires_at < ?').run(nowMs);

  const { raw, hash } = generateSecureToken();
  db.prepare(
    `INSERT INTO teacher_sessions (token_hash, username, expires_at, created_at)
     VALUES (?, ?, ?, ?)`
  ).run(hash, TEACHER_USERNAME, nowMs + SESSION_DURATION_MS, new Date().toISOString());

  logAudit('teacher', TEACHER_USERNAME, 'teacher_login_success', 'teacher', TEACHER_USERNAME, {
    mustChangePassword: false,
  });

  return {
    ok: true,
    statusCode: 200,
    token: raw,
    mustChangePassword: false,
  };
}

export function changeTeacherPassword(
  currentPassword: string,
  newPassword: string
): { ok: boolean; error?: string } {
  const user = db
    .prepare('SELECT * FROM teacher_users WHERE username = ?')
    .get(TEACHER_USERNAME) as TeacherRow | undefined;

  if (!user) {
    return { ok: false, error: 'Không tìm thấy tài khoản giáo viên.' };
  }

  const envPass = (process.env.TEACHER_INITIAL_PASSWORD || '').trim();
  const isValidCurrent =
    verifyPassword(currentPassword, user.password_hash) ||
    (user.must_change_password === 1 && envPass.length > 0 && currentPassword === envPass);

  if (!isValidCurrent) {
    return { ok: false, error: 'Mật khẩu hiện tại không chính xác.' };
  }

  if (currentPassword === newPassword) {
    return { ok: false, error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' };
  }

  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    return { ok: false, error: strength.message };
  }

  db.prepare(
    `UPDATE teacher_users
     SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = 0, updated_at = ?
     WHERE username = ?`
  ).run(hashPassword(newPassword), new Date().toISOString(), TEACHER_USERNAME);

  logAudit('teacher', TEACHER_USERNAME, 'teacher_password_changed', 'teacher', TEACHER_USERNAME);
  return { ok: true };
}

export function logoutTeacher(tokenHash: string): void {
  db.prepare('DELETE FROM teacher_sessions WHERE token_hash = ?').run(tokenHash);
  logAudit('teacher', TEACHER_USERNAME, 'teacher_logout', 'teacher', TEACHER_USERNAME);
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function verifyTeacherToken(rawToken: string): {
  username: string;
  mustChangePassword: boolean;
  tokenHash: string;
} | null {
  const tokenHash = hashToken(rawToken);
  const nowMs = Date.now();

  // Verify stateless HMAC-signed tokens first (works across Vercel serverless cold starts)
  if (rawToken.startsWith('v1.')) {
    const parts = rawToken.split('.');
    if (parts.length === 3) {
      const [, payloadB64, sigB64] = parts;
      const expectedSig = crypto
        .createHmac('sha256', getTokenSigningSecret())
        .update(payloadB64)
        .digest('base64url');
      const expectedBuf = Buffer.from(expectedSig);
      const actualBuf = Buffer.from(sigB64);
      if (
        expectedBuf.length === actualBuf.length &&
        crypto.timingSafeEqual(expectedBuf, actualBuf)
      ) {
        try {
          const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
            u?: string;
            exp?: number;
          };
          if (decoded.u === TEACHER_USERNAME && typeof decoded.exp === 'number' && decoded.exp > nowMs) {
            return {
              username: TEACHER_USERNAME,
              mustChangePassword: false,
              tokenHash,
            };
          }
        } catch {
          return null;
        }
      }
      return null;
    }
  }

  const session = db
    .prepare(
      `SELECT s.username, s.expires_at
       FROM teacher_sessions s
       WHERE s.token_hash = ?`
    )
    .get(tokenHash) as
    | { username: string; expires_at: number }
    | undefined;

  if (!session || session.expires_at < nowMs) {
    if (session) {
      db.prepare('DELETE FROM teacher_sessions WHERE token_hash = ?').run(tokenHash);
    }
    return null;
  }

  return {
    username: session.username,
    mustChangePassword: false,
    tokenHash,
  };
}

export function requireTeacherAuth(allowDuringPasswordChange = false) {
  return (req: AuthenticatedTeacherRequest, res: Response, next: NextFunction): void => {
    const rawToken = extractBearerToken(req);
    if (!rawToken) {
      res.status(401).json({ error: 'Vui lòng đăng nhập tài khoản giáo viên.' });
      return;
    }

    const verified = verifyTeacherToken(rawToken);
    if (!verified) {
      res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.' });
      return;
    }

    if (verified.mustChangePassword && !allowDuringPasswordChange) {
      res.status(403).json({
        error: 'Bạn phải đổi mật khẩu khởi tạo ở lần đăng nhập đầu tiên trước khi sử dụng hệ thống.',
        mustChangePassword: true,
      });
      return;
    }

    req.teacher = verified;
    next();
  };
}
