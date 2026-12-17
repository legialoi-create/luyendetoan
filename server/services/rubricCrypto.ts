import crypto from 'crypto';

function getEncryptionKey(): Buffer {
  const secret =
    (process.env.RUBRIC_ENCRYPTION_KEY || '').trim() ||
    (process.env.GEMINI_API_KEY || '').trim() ||
    'nam-cua-viet-literature-rubric-key-2026';
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Encrypts a plaintext teacher rubric into an opaque AES-256-GCM string
 * so it can be stored safely alongside public exam metadata without students reading it.
 */
export function encryptRubric(plaintext: string): string {
  const clean = (plaintext || '').trim();
  if (!clean) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a rubric previously produced by encryptRubric().
 * Returns empty string if input is empty or invalid.
 */
export function decryptRubric(ciphertext: string): string {
  const raw = (ciphertext || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('v1:')) return '';
  const parts = raw.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}
