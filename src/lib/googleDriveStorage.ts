export interface DriveStorageConfig {
  enabled: boolean;
  webhookUrl: string;
}

const LOCAL_DRIVE_CONFIG_KEY = 'toan_thcs_gdrive_storage_v1';
const APPS_SCRIPT_URL_REGEX = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{10,200}\/exec$/;
const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;

export const DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycbzonVbzrFztpMYPwsRGA8WGFHdEGi1zyUfoDb_l4fua4-obu1emQEObg7xcyTO5CqOa/exec';
const LEGACY_GOOGLE_DRIVE_WEBHOOK_URLS = new Set([
  'https://script.google.com/macros/s/AKfycbzci82ozrdh2YOL1xFzwQVo-RD6kPWXDcS0oGDbyUNwMr6TWqF0_4_XVJqP9z75q0mxjw/exec',
]);

export const GOOGLE_DRIVE_APPS_SCRIPT_CODE = `// Kho lưu trữ song song Toán THCS trên Google Drive (Ảnh, PDF, Bản sao dự phòng & Danh mục nhanh)
const ROOT_FOLDER_NAME = 'LuyenThiToan_BaiLam';

function getOrCreateFolder_(parent, name) {
  var safeName = String(name || 'Khac').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 80);
  var it = parent.getFoldersByName(safeName);
  if (it.hasNext()) return it.next();
  return parent.createFolder(safeName);
}

function getFolderIfExists_(parent, name) {
  var safeName = String(name || 'Khac').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 80);
  var it = parent.getFoldersByName(safeName);
  return it.hasNext() ? it.next() : null;
}

function findFileInFolder_(folder, fileName) {
  var safeName = String(fileName || '').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 120);
  var it = folder.getFilesByName(safeName);
  return it.hasNext() ? it.next() : null;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'ping') {
    var root = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
    return jsonOut_({ ok: true, version: 2, folderName: root.getName(), folderId: root.getId() });
  }
  if (p.action === 'get' && p.id) {
    try {
      var file = DriveApp.getFileById(String(p.id));
      var blob = file.getBlob();
      return jsonOut_({
        ok: true,
        fileId: file.getId(),
        name: file.getName(),
        mimeType: blob.getContentType() || 'application/octet-stream',
        base64Data: Utilities.base64Encode(blob.getBytes()),
      });
    } catch (err) {
      return jsonOut_({ ok: false, error: String(err) });
    }
  }
  if (p.action === 'getJson' && p.fileName) {
    try {
      var root = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      var folder = p.folder ? getFolderIfExists_(root, p.folder) : root;
      if (!folder) return jsonOut_({ ok: false, notFound: true });
      var target = findFileInFolder_(folder, p.fileName);
      if (!target) return jsonOut_({ ok: false, notFound: true });
      return jsonOut_({
        ok: true,
        fileId: target.getId(),
        updatedAt: target.getLastUpdated().toISOString(),
        data: JSON.parse(target.getBlob().getDataAsString('UTF-8')),
      });
    } catch (err) {
      return jsonOut_({ ok: false, error: String(err) });
    }
  }
  if (p.action === 'listJson') {
    try {
      var rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      var targetFolder = p.folder ? getFolderIfExists_(rootFolder, p.folder) : rootFolder;
      if (!targetFolder) return jsonOut_({ ok: true, items: [] });
      var maxItems = Math.min(200, Math.max(1, Number(p.limit || 100)));
      var files = targetFolder.getFiles();
      var rawList = [];
      while (files.hasNext() && rawList.length < maxItems * 2) {
        var f = files.next();
        if (String(f.getName()).indexOf('.json') === -1) continue;
        rawList.push({ file: f, updatedMs: f.getLastUpdated().getTime() });
      }
      rawList.sort(function (a, b) { return b.updatedMs - a.updatedMs; });
      var items = [];
      for (var i = 0; i < Math.min(maxItems, rawList.length); i++) {
        try {
          items.push({
            fileId: rawList[i].file.getId(),
            fileName: rawList[i].file.getName(),
            data: JSON.parse(rawList[i].file.getBlob().getDataAsString('UTF-8')),
          });
        } catch (ignore) {}
      }
      return jsonOut_({ ok: true, items: items });
    } catch (err) {
      return jsonOut_({ ok: false, error: String(err) });
    }
  }
  return jsonOut_({ ok: true, version: 2, service: 'LuyenThiToan_DualStorage' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'ping') {
      var rootPing = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      return jsonOut_({ ok: true, version: 2, folderName: rootPing.getName(), folderId: rootPing.getId() });
    }
    if (body.action === 'delete' && Array.isArray(body.fileIds)) {
      var deleted = 0;
      body.fileIds.forEach(function (id) {
        try {
          DriveApp.getFileById(String(id)).setTrashed(true);
          deleted++;
        } catch (ignore) {}
      });
      return jsonOut_({ ok: true, deleted: deleted });
    }
    if (body.action === 'deleteJson' && body.fileName) {
      var rootDel = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      var folderDel = body.folder ? getFolderIfExists_(rootDel, body.folder) : rootDel;
      var delCount = 0;
      if (folderDel) {
        var targetDel = findFileInFolder_(folderDel, body.fileName);
        if (targetDel) {
          targetDel.setTrashed(true);
          delCount = 1;
        }
      }
      return jsonOut_({ ok: true, deleted: delCount });
    }
    if (body.action === 'putJson') {
      var rootJ = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      var folderName = String(body.folder || '_system');
      var targetJ = getOrCreateFolder_(rootJ, folderName);
      var safeJsonName = String(body.fileName || 'data.json').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 120);
      var jsonStr = typeof body.jsonData === 'string' ? body.jsonData : JSON.stringify(body.jsonData || {});
      var existing = findFileInFolder_(targetJ, safeJsonName);
      var savedFile;
      if (existing) {
        existing.setContent(jsonStr);
        savedFile = existing;
      } else {
        var jsonBlob = Utilities.newBlob(jsonStr, 'application/json; charset=utf-8', safeJsonName);
        savedFile = targetJ.createFile(jsonBlob);
      }
      return jsonOut_({
        ok: true,
        fileId: savedFile.getId(),
        fileName: savedFile.getName(),
        updatedAt: savedFile.getLastUpdated().toISOString(),
      });
    }
    if (!body.base64Data) {
      return jsonOut_({ ok: false, error: 'Missing base64Data' });
    }
    var rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
    var folderKey = body.folder || body.className || '';
    var targetFolder = folderKey ? getOrCreateFolder_(rootFolder, folderKey) : rootFolder;
    var bytes = Utilities.base64Decode(String(body.base64Data));
    var mimeType = String(body.mimeType || 'image/jpeg');
    var fileName = String(body.fileName || 'bai_lam.jpg').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 120);
    var blob = Utilities.newBlob(bytes, mimeType, fileName);
    var file = targetFolder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Access.VIEW);
    var isImg = mimeType.indexOf('image/') === 0;
    return jsonOut_({
      ok: true,
      fileId: file.getId(),
      name: file.getName(),
      mimeType: mimeType,
      url: isImg
        ? 'https://lh3.googleusercontent.com/d/' + file.getId()
        : 'https://drive.google.com/uc?export=download&id=' + file.getId(),
      viewUrl: file.getUrl(),
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}`;

export function normalizeGoogleDriveWebhookUrl(raw: string | null | undefined): string {
  return String(raw || '').trim();
}

export function isValidGoogleDriveWebhookUrl(raw: string | null | undefined): boolean {
  const clean = normalizeGoogleDriveWebhookUrl(raw);
  return APPS_SCRIPT_URL_REGEX.test(clean);
}

export function extractGoogleDriveFileId(url: string | null | undefined): string | null {
  const s = String(url || '').trim();
  if (!s) return null;

  const proxiedMatch = s.match(/[?&]fileId=([a-zA-Z0-9_-]{10,120})/);
  if (proxiedMatch && DRIVE_FILE_ID_REGEX.test(proxiedMatch[1])) {
    return proxiedMatch[1];
  }
  const lh3Match = s.match(/https?:\/\/lh\d*\.googleusercontent\.com\/d\/([a-zA-Z0-9_-]{10,120})/);
  if (lh3Match && DRIVE_FILE_ID_REGEX.test(lh3Match[1])) {
    return lh3Match[1];
  }
  const driveFileMatch = s.match(/https?:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,120})/);
  if (driveFileMatch && DRIVE_FILE_ID_REGEX.test(driveFileMatch[1])) {
    return driveFileMatch[1];
  }
  const driveIdParam = s.match(/https?:\/\/drive\.google\.com\/[^?]*\?[&a-zA-Z0-9_=-]*id=([a-zA-Z0-9_-]{10,120})/);
  if (driveIdParam && DRIVE_FILE_ID_REGEX.test(driveIdParam[1])) {
    return driveIdParam[1];
  }
  return null;
}

export function toProxiedDriveImageUrl(
  url: string | null | undefined,
  webhookUrl?: string | null
): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (raw.startsWith('data:') || raw.startsWith('blob:')) return raw;
  const fileId = extractGoogleDriveFileId(raw);
  if (!fileId) return raw;
  const qs = new URLSearchParams({ fileId });
  const candidateWebhook = normalizeGoogleDriveWebhookUrl(webhookUrl);
  const cleanWebhook = isValidGoogleDriveWebhookUrl(candidateWebhook)
    ? candidateWebhook
    : loadLocalDriveConfig().webhookUrl;
  if (isValidGoogleDriveWebhookUrl(cleanWebhook)) {
    qs.set('webhook', cleanWebhook);
  }
  return `/api/storage/gdrive-image?${qs.toString()}`;
}

export function toProxiedDriveFileUrl(
  url: string | null | undefined,
  webhookUrl?: string | null
): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (raw.startsWith('data:') || raw.startsWith('blob:')) return raw;
  const fileId = extractGoogleDriveFileId(raw);
  if (!fileId) return raw;
  const qs = new URLSearchParams({ fileId });
  const candidateWebhook = normalizeGoogleDriveWebhookUrl(webhookUrl);
  const cleanWebhook = isValidGoogleDriveWebhookUrl(candidateWebhook)
    ? candidateWebhook
    : loadLocalDriveConfig().webhookUrl;
  if (isValidGoogleDriveWebhookUrl(cleanWebhook)) {
    qs.set('webhook', cleanWebhook);
  }
  return `/api/storage/gdrive-file?${qs.toString()}`;
}

export function loadLocalDriveConfig(): DriveStorageConfig {
  const envWebhook = normalizeGoogleDriveWebhookUrl(
    (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_GOOGLE_DRIVE_WEBHOOK_URL
  );
  const defaultWebhook = isValidGoogleDriveWebhookUrl(envWebhook)
    ? envWebhook
    : DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
  try {
    if (typeof window === 'undefined') {
      return {
        enabled: true,
        webhookUrl: defaultWebhook,
      };
    }
    const raw = window.localStorage.getItem(LOCAL_DRIVE_CONFIG_KEY);
    if (!raw) {
      return {
        enabled: true,
        webhookUrl: defaultWebhook,
      };
    }
    const parsed = JSON.parse(raw) as Partial<DriveStorageConfig>;
    const storedWebhook = normalizeGoogleDriveWebhookUrl(parsed.webhookUrl);
    if (!isValidGoogleDriveWebhookUrl(storedWebhook) || LEGACY_GOOGLE_DRIVE_WEBHOOK_URLS.has(storedWebhook)) {
      return {
        enabled: true,
        webhookUrl: defaultWebhook,
      };
    }
    return {
      enabled: parsed.enabled !== false,
      webhookUrl: storedWebhook,
    };
  } catch {
    return { enabled: true, webhookUrl: defaultWebhook };
  }
}

export function saveLocalDriveConfig(config: DriveStorageConfig): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(
      LOCAL_DRIVE_CONFIG_KEY,
      JSON.stringify({
        enabled: Boolean(config.enabled),
        webhookUrl: normalizeGoogleDriveWebhookUrl(config.webhookUrl),
      })
    );
  } catch {
    // ignore storage errors
  }
}

export async function prepareHighResPhotoForDrive(
  blob: Blob
): Promise<{ base64Data: string; mimeType: 'image/jpeg' } | null> {
  if (!blob.type || !blob.type.startsWith('image/')) return null;
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image_load_failed'));
      el.src = objectUrl;
    });

    const maxDim = 2560;
    let width = img.naturalWidth || img.width || 1200;
    let height = img.naturalHeight || img.height || 1200;
    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    // Stay safely under Vercel's 4.5MB request body cap (~2.4MB base64 max) while keeping high clarity on Drive
    for (const quality of [0.92, 0.86, 0.78, 0.68]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      if (b64.length >= 10 && b64.length <= 2400000) {
        return { base64Data: b64, mimeType: 'image/jpeg' };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function blobToBase64Payload(blob: Blob, maxBase64Len = 3_200_000): Promise<string | null> {
  if (typeof FileReader === 'undefined') return null;
  if (blob.size <= 0 || blob.size > Math.floor((maxBase64Len * 3) / 4)) {
    return null;
  }
  return await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      const b64 = comma >= 0 ? res.slice(comma + 1) : res;
      resolve(b64.length >= 4 && b64.length <= maxBase64Len ? b64 : null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

export async function testGoogleDriveWebhook(webhookUrl: string): Promise<{
  ok: boolean;
  version?: number;
  folderName?: string;
  folderId?: string;
  error?: string;
}> {
  const cleanUrl = normalizeGoogleDriveWebhookUrl(webhookUrl);
  if (!isValidGoogleDriveWebhookUrl(cleanUrl)) {
    return {
      ok: false,
      error:
        'Đường dẫn Apps Script chưa đúng mẫu (phải bắt đầu bằng https://script.google.com/macros/s/.../exec).',
    };
  }
  const res = await fetch('/api/storage/gdrive-ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhookUrl: cleanUrl }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    version?: number;
    folderName?: string;
    folderId?: string;
    error?: string;
  };
  if (!res.ok || !data.ok) {
    return {
      ok: false,
      error: data.error || `Không kết nối được Apps Script (HTTP ${res.status}).`,
    };
  }
  return {
    ok: true,
    version: data.version,
    folderName: data.folderName || 'LuyenThiToan_BaiLam',
    folderId: data.folderId,
  };
}

export async function uploadImageToGoogleDrive(params: {
  webhookUrl: string;
  base64Data: string;
  mimeType: string;
  fileName: string;
  className: string;
  folder?: string;
}): Promise<{ fileId: string; url: string }> {
  const cleanUrl = normalizeGoogleDriveWebhookUrl(params.webhookUrl);
  if (!isValidGoogleDriveWebhookUrl(cleanUrl)) {
    throw new Error('Cấu hình đường dẫn Google Drive Apps Script không hợp lệ.');
  }
  const res = await fetch('/api/storage/gdrive-upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      webhookUrl: cleanUrl,
      base64Data: params.base64Data,
      mimeType: params.mimeType || 'image/jpeg',
      fileName: params.fileName,
      className: params.className,
      folder: params.folder,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    fileId?: string;
    url?: string;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.fileId) {
    throw new Error(data.error || `Lỗi tải ảnh lên Google Drive (HTTP ${res.status}).`);
  }
  return {
    fileId: data.fileId,
    url: data.url || `https://lh3.googleusercontent.com/d/${data.fileId}`,
  };
}

export async function uploadPdfToGoogleDrive(params: {
  webhookUrl: string;
  blob: Blob;
  fileName: string;
  className: string;
  folder?: string;
}): Promise<{ fileId: string; url: string; sizeBytes: number }> {
  const base64Data = await blobToBase64Payload(params.blob, 3_200_000);
  if (!base64Data) {
    throw new Error('Tệp PDF vượt quá giới hạn truyền tải 2,4 MB lên Drive.');
  }
  const uploaded = await uploadImageToGoogleDrive({
    webhookUrl: params.webhookUrl,
    base64Data,
    mimeType: 'application/pdf',
    fileName: params.fileName,
    className: params.className,
    folder: params.folder,
  });
  return {
    fileId: uploaded.fileId,
    url: `https://drive.google.com/uc?export=download&id=${uploaded.fileId}`,
    sizeBytes: params.blob.size,
  };
}

export async function deleteDriveFilesViaWebhook(
  webhookUrl: string,
  fileIds: string[]
): Promise<{ deleted: number }> {
  const cleanUrl = normalizeGoogleDriveWebhookUrl(webhookUrl);
  const validIds = fileIds.filter((id) => DRIVE_FILE_ID_REGEX.test(id));
  if (!isValidGoogleDriveWebhookUrl(cleanUrl) || validIds.length === 0) {
    return { deleted: 0 };
  }
  try {
    const res = await fetch('/api/storage/gdrive-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookUrl: cleanUrl, fileIds: validIds }),
    });
    const data = (await res.json().catch(() => ({}))) as { deleted?: number };
    return { deleted: Number(data.deleted) || 0 };
  } catch {
    return { deleted: 0 };
  }
}

export async function fetchPublicCatalogSnapshotFromServer(): Promise<{
  available: boolean;
  stale?: boolean;
  catalog?: Record<string, unknown>;
}> {
  try {
    const cfg = loadLocalDriveConfig();
    const qs = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? `?webhook=${encodeURIComponent(cfg.webhookUrl)}`
      : '';
    const res = await fetch(`/api/storage/public-catalog${qs}`, { method: 'GET' });
    if (!res.ok) return { available: false };
    return (await res.json()) as {
      available: boolean;
      stale?: boolean;
      catalog?: Record<string, unknown>;
    };
  } catch {
    return { available: false };
  }
}

export async function pushPublicCatalogSnapshotToServer(
  catalog: Record<string, unknown>
): Promise<{ ok: boolean; syncedToDrive?: boolean }> {
  try {
    const cfg = loadLocalDriveConfig();
    const res = await fetch('/api/storage/public-catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        webhookUrl: cfg.webhookUrl,
        catalog,
      }),
    });
    if (!res.ok) return { ok: false };
    return (await res.json()) as { ok: boolean; syncedToDrive?: boolean };
  } catch {
    return { ok: false };
  }
}

export async function mirrorSubmissionToDriveServer(
  submission: Record<string, unknown>
): Promise<{ ok: boolean; syncedToDrive?: boolean }> {
  try {
    const cfg = loadLocalDriveConfig();
    const res = await fetch('/api/storage/drive-submission', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        webhookUrl: cfg.webhookUrl,
        submission,
      }),
    });
    if (!res.ok) return { ok: false };
    return (await res.json()) as { ok: boolean; syncedToDrive?: boolean };
  } catch {
    return { ok: false };
  }
}

export async function fetchDriveSubmissionById(
  submissionId: string
): Promise<Record<string, unknown> | null> {
  try {
    const cfg = loadLocalDriveConfig();
    const qs = new URLSearchParams({ id: submissionId });
    if (isValidGoogleDriveWebhookUrl(cfg.webhookUrl)) {
      qs.set('webhook', cfg.webhookUrl);
    }
    const res = await fetch(`/api/storage/drive-submission?${qs.toString()}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { available?: boolean; submission?: Record<string, unknown> };
    return data.available && data.submission ? data.submission : null;
  } catch {
    return null;
  }
}

export async function listDriveSubmissionsFromServer(): Promise<{
  submissions: Array<Record<string, unknown>>;
  driveCount: number;
}> {
  try {
    const cfg = loadLocalDriveConfig();
    const qs = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? `?webhook=${encodeURIComponent(cfg.webhookUrl)}`
      : '';
    const res = await fetch(`/api/storage/drive-submissions${qs}`);
    if (!res.ok) return { submissions: [], driveCount: 0 };
    const data = (await res.json()) as {
      submissions?: Array<Record<string, unknown>>;
      driveCount?: number;
    };
    return {
      submissions: Array.isArray(data.submissions) ? data.submissions : [],
      driveCount: Number(data.driveCount) || 0,
    };
  } catch {
    return { submissions: [], driveCount: 0 };
  }
}

export async function deleteDriveSubmissionFromServer(
  idToken: string | null,
  submissionId: string
): Promise<boolean> {
  if (!idToken || !submissionId) return false;
  try {
    const cfg = loadLocalDriveConfig();
    const qs = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? `?webhook=${encodeURIComponent(cfg.webhookUrl)}`
      : '';
    const res = await fetch(
      `/api/storage/drive-submission/${encodeURIComponent(submissionId)}${qs}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchTeacherMirrorFromServer(
  idToken: string | null
): Promise<{ available: boolean; mirror?: Record<string, unknown> }> {
  if (!idToken) return { available: false };
  try {
    const cfg = loadLocalDriveConfig();
    const qs = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? `?webhook=${encodeURIComponent(cfg.webhookUrl)}`
      : '';
    const res = await fetch(`/api/storage/teacher-mirror${qs}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return { available: false };
    return (await res.json()) as { available: boolean; mirror?: Record<string, unknown> };
  } catch {
    return { available: false };
  }
}

export async function pushTeacherMirrorToServer(
  idToken: string | null,
  mirror: Record<string, unknown>
): Promise<{ ok: boolean; syncedToDrive?: boolean }> {
  if (!idToken) return { ok: false };
  try {
    const cfg = loadLocalDriveConfig();
    const res = await fetch('/api/storage/teacher-mirror', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        webhookUrl: cfg.webhookUrl,
        mirror,
      }),
    });
    if (!res.ok) return { ok: false };
    return (await res.json()) as { ok: boolean; syncedToDrive?: boolean };
  } catch {
    return { ok: false };
  }
}


