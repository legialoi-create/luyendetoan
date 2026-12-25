export interface DriveStorageConfig {
  enabled: boolean;
  webhookUrl: string;
  backupWebhookUrl?: string;
}

const LOCAL_DRIVE_CONFIG_KEY = 'toan_thcs_gdrive_storage_v1';
const APPS_SCRIPT_URL_REGEX = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]{10,200}\/exec$/;
const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;

export const DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycbx1WqwU6yAR75qS0Eiu1I8vpFjLz92pTFBcabzpBwnr3YxvyTqckDEVTVoVofBdh6_i/exec';
const LEGACY_GOOGLE_DRIVE_WEBHOOK_URLS = new Set([
  'https://script.google.com/macros/s/AKfycbzci82ozrdh2YOL1xFzwQVo-RD6kPWXDcS0oGDbyUNwMr6TWqF0_4_XVJqP9z75q0mxjw/exec',
  'https://script.google.com/macros/s/AKfycbzonVbzrFztpMYPwsRGA8WGFHdEGi1zyUfoDb_l4fua4-obu1emQEObg7xcyTO5CqOa/exec',
]);

export function isLegacyGoogleDriveWebhookUrl(raw: string | null | undefined): boolean {
  return LEGACY_GOOGLE_DRIVE_WEBHOOK_URLS.has(String(raw || '').trim());
}

export const GOOGLE_DRIVE_APPS_SCRIPT_CODE = `// Kho lưu trữ song song Toán THCS v3 trên Google Drive + Google Sheets Hộp đen
// Hướng dẫn: Dán toàn bộ mã -> Lưu -> Chạy thử hàm authorizePermissions_() 1 lần để cấp quyền Drive & Sheets -> Deploy Web App (Anyone).
const ROOT_FOLDER_NAME = 'LuyenThiToan_BaiLam';
const SUBMISSIONS_DIR_NAME = '01_BaiLam_HocSinh';
const SYSTEM_BACKUP_DIR_NAME = '02_DuPhong_HeThong';
const PENDING_SYNC_DIR_NAME = 'pending_firestore_sync';
const CATALOG_SNAPSHOT_FILE = 'catalog_snapshot.json';
const BACKUP_SHEET_NAME = '03_SoDiem_DuPhong';

function authorizePermissions_() {
  var root = getRootFolder_();
  var sheet = getOrCreateBackupSheet_(root);
  return { ok: true, rootId: root.getId(), sheetId: sheet.getId() };
}

function sanitizeSegment_(val, fallback, maxLen) {
  var s = String(val || fallback || 'Khac')
    .normalize('NFD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[\\\\/:*?"<>|]/g, '_')
    .replace(/\\s+/g, '_')
    .slice(0, maxLen || 80);
  return s || (fallback || 'Khac');
}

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

function getRootFolder_() {
  return getOrCreateFolder_(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
}

function getOrCreateStudentSubmissionFolder_(root, className, examId, orderIndex, studentName, submissionId) {
  var baiLamRoot = getOrCreateFolder_(root, SUBMISSIONS_DIR_NAME);
  var classFolder = getOrCreateFolder_(baiLamRoot, sanitizeSegment_(className, 'Lop', 32));
  var examFolder = getOrCreateFolder_(classFolder, sanitizeSegment_(examId, 'DeThi', 64));
  var stt = ('00' + String(Number(orderIndex || 0))).slice(-2);
  var stuSlug = sanitizeSegment_(studentName, 'HocSinh', 40);
  var subSlug = sanitizeSegment_(submissionId, 'Sub', 40);
  var leafName = stt + '_' + stuSlug + '_' + subSlug;
  return getOrCreateFolder_(examFolder, leafName);
}

function getOrCreateBackupSheet_(root) {
  var it = root.getFilesByName(BACKUP_SHEET_NAME);
  var ss;
  if (it.hasNext()) {
    ss = SpreadsheetApp.openById(it.next().getId());
  } else {
    ss = SpreadsheetApp.create(BACKUP_SHEET_NAME);
    var file = DriveApp.getFileById(ss.getId());
    root.addFile(file);
    try {
      DriveApp.getRootFolder().removeFile(file);
    } catch (ignore) {}
  }
  var sheet = ss.getSheets()[0];
  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      'SubmissionID', 'ThoiGianNop', 'Lop', 'STT', 'HoTen', 'MaDe',
      'DiemTN', 'DiemTL_AI', 'DiemTL_GV', 'TongChinhThuc', 'TrangThai',
      'ThuMucDrive', 'CapNhatLuc'
    ]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function upsertBackupSheetRow_(root, meta, folderUrl) {
  try {
    var sheet = getOrCreateBackupSheet_(root);
    var subId = String(meta.submissionId || meta.id || '');
    if (!subId) return false;
    var lastRow = sheet.getLastRow();
    var targetRow = -1;
    if (lastRow > 1) {
      var idCol = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (var i = 0; i < idCol.length; i++) {
        if (String(idCol[i][0]) === subId) {
          targetRow = i + 2;
          break;
        }
      }
    }
    var rowData = [
      subId,
      String(meta.submittedAt || ''),
      String(meta.className || ''),
      meta.orderIndex !== undefined && meta.orderIndex !== null ? Number(meta.orderIndex) : '',
      String(meta.studentName || ''),
      String(meta.examId || ''),
      meta.mcqScore !== undefined && meta.mcqScore !== null ? Number(meta.mcqScore) : '',
      meta.aiEssayScore !== undefined && meta.aiEssayScore !== null ? Number(meta.aiEssayScore) : '',
      meta.finalEssayScore !== undefined && meta.finalEssayScore !== null ? Number(meta.finalEssayScore) : '',
      meta.finalTotalScore !== undefined && meta.finalTotalScore !== null ? Number(meta.finalTotalScore) : '',
      String(meta.status || ''),
      folderUrl || '',
      new Date().toISOString()
    ];
    if (targetRow > 0) {
      sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
    } else {
      sheet.appendRow(rowData);
    }
    return true;
  } catch (err) {
    return false;
  }
}

function saveOrUpdateJsonFile_(folder, fileName, jsonObj) {
  var safeJsonName = String(fileName || 'data.json').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 120);
  var jsonStr = typeof jsonObj === 'string' ? jsonObj : JSON.stringify(jsonObj || {});
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(8000);
    var it = folder.getFilesByName(safeJsonName);
    var first = null;
    while (it.hasNext()) {
      var f = it.next();
      if (!first) {
        first = f;
        first.setContent(jsonStr);
      } else {
        try { f.setTrashed(true); } catch (ignore) {}
      }
    }
    if (first) return first;
    var jsonBlob = Utilities.newBlob(jsonStr, 'application/json; charset=utf-8', safeJsonName);
    return folder.createFile(jsonBlob);
  } finally {
    if (locked) lock.releaseLock();
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'ping' || p.action === 'health_check') {
    var root = getRootFolder_();
    return jsonOut_({ ok: true, version: 3, folderName: root.getName(), folderId: root.getId() });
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
  if (p.action === 'get_catalog_snapshot') {
    try {
      var rootCat = getRootFolder_();
      var sysFolder = getFolderIfExists_(rootCat, SYSTEM_BACKUP_DIR_NAME);
      if (!sysFolder) return jsonOut_({ ok: false, notFound: true });
      var catFile = findFileInFolder_(sysFolder, CATALOG_SNAPSHOT_FILE);
      if (!catFile) return jsonOut_({ ok: false, notFound: true });
      return jsonOut_({
        ok: true,
        fileId: catFile.getId(),
        updatedAt: catFile.getLastUpdated().toISOString(),
        catalog: JSON.parse(catFile.getBlob().getDataAsString('UTF-8')),
      });
    } catch (err) {
      return jsonOut_({ ok: false, error: String(err) });
    }
  }
  if (p.action === 'getJson' && p.fileName) {
    try {
      var rootJ = getRootFolder_();
      var folder = p.folder ? getFolderIfExists_(rootJ, p.folder) : rootJ;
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
      var rootFolder = getRootFolder_();
      var targetFolder = p.folder ? getFolderIfExists_(rootFolder, p.folder) : rootFolder;
      if (!targetFolder) return jsonOut_({ ok: true, items: [] });
      var maxItems = Math.min(1000, Math.max(1, Number(p.limit || 100)));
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
  return jsonOut_({ ok: true, version: 3, service: 'LuyenThiToan_DualStorage' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = String(body.action || '');

    if (action === 'ping' || action === 'health_check') {
      var rootPing = getRootFolder_();
      var sheetPing = getOrCreateBackupSheet_(rootPing);
      return jsonOut_({
        ok: true,
        version: 3,
        folderName: rootPing.getName(),
        folderId: rootPing.getId(),
        sheetId: sheetPing.getId(),
        freeSpaceStatus: 'ok'
      });
    }

    if (action === 'upload_student_batch') {
      var filesInput = Array.isArray(body.files) ? body.files : [];
      if (filesInput.length === 0) {
        return jsonOut_({ ok: false, error: 'Missing files batch' });
      }
      var rootBatch = getRootFolder_();
      var leafFolder = getOrCreateStudentSubmissionFolder_(
        rootBatch,
        body.className,
        body.examId,
        body.orderIndex,
        body.studentName,
        body.submissionId
      );
      var uploadedFiles = [];
      for (var i = 0; i < filesInput.length; i++) {
        var item = filesInput[i] || {};
        if (!item.base64Data) continue;
        var safeName = String(item.name || ('trang_' + (i + 1) + '.jpg'))
          .replace(/[\\\\/:*?"<>|]/g, '_')
          .slice(0, 120);
        var existingFile = findFileInFolder_(leafFolder, safeName);
        var saved;
        var itemMime = String(item.mimeType || 'image/jpeg');
        if (existingFile) {
          saved = existingFile;
        } else {
          var bytes = Utilities.base64Decode(String(item.base64Data));
          var blob = Utilities.newBlob(bytes, itemMime, safeName);
          saved = leafFolder.createFile(blob);
          try {
            saved.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Access.VIEW);
          } catch (ignore) {}
        }
        var isImg = itemMime.indexOf('image/') === 0;
        uploadedFiles.push({
          fileId: saved.getId(),
          name: saved.getName(),
          mimeType: itemMime,
          pageOrder: Number(item.pageOrder || (i + 1)),
          questionId: String(item.questionId || 'full_submission'),
          url: isImg
            ? 'https://lh3.googleusercontent.com/d/' + saved.getId()
            : 'https://drive.google.com/uc?export=download&id=' + saved.getId(),
          viewUrl: saved.getUrl()
        });
      }
      return jsonOut_({
        ok: true,
        folderId: leafFolder.getId(),
        folderUrl: leafFolder.getUrl(),
        files: uploadedFiles
      });
    }

    if (action === 'save_submission_meta') {
      var meta = body.meta || body.submission || body;
      var subId = String(meta.submissionId || meta.id || '');
      if (!subId) return jsonOut_({ ok: false, error: 'Missing submissionId' });
      var rootMeta = getRootFolder_();
      var targetSubFolder = meta.driveFolderId
        ? DriveApp.getFolderById(String(meta.driveFolderId))
        : getOrCreateStudentSubmissionFolder_(
            rootMeta,
            meta.className,
            meta.examId,
            meta.orderIndex,
            meta.studentName,
            subId
          );
      saveOrUpdateJsonFile_(targetSubFolder, subId + '.json', meta);
      var idxDir = getOrCreateFolder_(rootMeta, '_submissions');
      saveOrUpdateJsonFile_(idxDir, subId + '.json', meta);
      if (meta.firestoreFailed === true || meta.pendingFirestoreSync === true) {
        var sysDir = getOrCreateFolder_(rootMeta, SYSTEM_BACKUP_DIR_NAME);
        var pendingDir = getOrCreateFolder_(sysDir, PENDING_SYNC_DIR_NAME);
        saveOrUpdateJsonFile_(pendingDir, subId + '.json', meta);
      }
      var sheetUpdated = upsertBackupSheetRow_(rootMeta, meta, targetSubFolder.getUrl());
      return jsonOut_({
        ok: true,
        submissionId: subId,
        folderId: targetSubFolder.getId(),
        sheetRowUpdated: sheetUpdated
      });
    }

    if (action === 'list_pending_firestore_sync') {
      var rootPending = getRootFolder_();
      var sysPending = getFolderIfExists_(rootPending, SYSTEM_BACKUP_DIR_NAME);
      var pendingFolder = sysPending ? getFolderIfExists_(sysPending, PENDING_SYNC_DIR_NAME) : null;
      if (!pendingFolder) return jsonOut_({ ok: true, items: [] });
      var it = pendingFolder.getFiles();
      var list = [];
      while (it.hasNext() && list.length < 200) {
        var f = it.next();
        if (String(f.getName()).indexOf('.json') === -1) continue;
        try {
          list.push({
            fileId: f.getId(),
            fileName: f.getName(),
            data: JSON.parse(f.getBlob().getDataAsString('UTF-8'))
          });
        } catch (ignore) {}
      }
      return jsonOut_({ ok: true, items: list });
    }

    if (action === 'mark_synced_firestore') {
      var syncSubId = String(body.submissionId || '');
      if (!syncSubId) return jsonOut_({ ok: false, error: 'Missing submissionId' });
      var rootMark = getRootFolder_();
      var sysMark = getFolderIfExists_(rootMark, SYSTEM_BACKUP_DIR_NAME);
      var pendingMark = sysMark ? getFolderIfExists_(sysMark, PENDING_SYNC_DIR_NAME) : null;
      var removed = 0;
      if (pendingMark) {
        var fileMark = findFileInFolder_(pendingMark, syncSubId + '.json');
        if (fileMark) {
          fileMark.setTrashed(true);
          removed = 1;
        }
      }
      return jsonOut_({ ok: true, removed: removed });
    }

    if (action === 'save_catalog_snapshot') {
      var rootSaveCat = getRootFolder_();
      var sysSaveCat = getOrCreateFolder_(rootSaveCat, SYSTEM_BACKUP_DIR_NAME);
      var savedCat = saveOrUpdateJsonFile_(sysSaveCat, CATALOG_SNAPSHOT_FILE, body.catalog || {});
      return jsonOut_({
        ok: true,
        fileId: savedCat.getId(),
        updatedAt: savedCat.getLastUpdated().toISOString()
      });
    }

    if (action === 'get_catalog_snapshot') {
      var rootGetCat = getRootFolder_();
      var sysGetCat = getFolderIfExists_(rootGetCat, SYSTEM_BACKUP_DIR_NAME);
      if (!sysGetCat) return jsonOut_({ ok: false, notFound: true });
      var catF = findFileInFolder_(sysGetCat, CATALOG_SNAPSHOT_FILE);
      if (!catF) return jsonOut_({ ok: false, notFound: true });
      return jsonOut_({
        ok: true,
        fileId: catF.getId(),
        updatedAt: catF.getLastUpdated().toISOString(),
        catalog: JSON.parse(catF.getBlob().getDataAsString('UTF-8'))
      });
    }

    if (action === 'delete' && Array.isArray(body.fileIds)) {
      var deleted = 0;
      body.fileIds.forEach(function (id) {
        try {
          DriveApp.getFileById(String(id)).setTrashed(true);
          deleted++;
        } catch (ignore) {}
      });
      return jsonOut_({ ok: true, deleted: deleted });
    }

    if (action === 'deleteJson' && body.fileName) {
      var rootDel = getRootFolder_();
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

    if (action === 'putJson') {
      var rootJ = getRootFolder_();
      var folderName = String(body.folder || SYSTEM_BACKUP_DIR_NAME);
      var targetJ = getOrCreateFolder_(rootJ, folderName);
      var savedFile = saveOrUpdateJsonFile_(targetJ, body.fileName || 'data.json', body.jsonData || {});
      return jsonOut_({
        ok: true,
        fileId: savedFile.getId(),
        fileName: savedFile.getName(),
        updatedAt: savedFile.getLastUpdated().toISOString(),
      });
    }

    if (!body.base64Data) {
      return jsonOut_({ ok: false, error: 'Missing base64Data or unknown action' });
    }
    var rootFolder = getRootFolder_();
    var folderKey = body.folder || body.className || '';
    var targetFolder = folderKey ? getOrCreateFolder_(rootFolder, folderKey) : rootFolder;
    var singleBytes = Utilities.base64Decode(String(body.base64Data));
    var mimeType = String(body.mimeType || 'image/jpeg');
    var fileName = String(body.fileName || 'bai_lam.jpg').replace(/[\\\\/:*?"<>|]/g, '_').slice(0, 120);
    var singleBlob = Utilities.newBlob(singleBytes, mimeType, fileName);
    var file = targetFolder.createFile(singleBlob);
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Access.VIEW);
    } catch (ignore) {}
    var isSingleImg = mimeType.indexOf('image/') === 0;
    return jsonOut_({
      ok: true,
      fileId: file.getId(),
      name: file.getName(),
      mimeType: mimeType,
      url: isSingleImg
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
        backupWebhookUrl: '',
      };
    }
    const raw = window.localStorage.getItem(LOCAL_DRIVE_CONFIG_KEY);
    if (!raw) {
      return {
        enabled: true,
        webhookUrl: defaultWebhook,
        backupWebhookUrl: '',
      };
    }
    const parsed = JSON.parse(raw) as Partial<DriveStorageConfig>;
    const storedWebhook = normalizeGoogleDriveWebhookUrl(parsed.webhookUrl);
    const storedBackup = normalizeGoogleDriveWebhookUrl(parsed.backupWebhookUrl);
    const backupWebhookUrl = isValidGoogleDriveWebhookUrl(storedBackup) ? storedBackup : '';
    if (!isValidGoogleDriveWebhookUrl(storedWebhook) || LEGACY_GOOGLE_DRIVE_WEBHOOK_URLS.has(storedWebhook)) {
      return {
        enabled: true,
        webhookUrl: defaultWebhook,
        backupWebhookUrl,
      };
    }
    return {
      enabled: parsed.enabled !== false,
      webhookUrl: storedWebhook,
      backupWebhookUrl,
    };
  } catch {
    return { enabled: true, webhookUrl: defaultWebhook, backupWebhookUrl: '' };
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
        backupWebhookUrl: normalizeGoogleDriveWebhookUrl(config.backupWebhookUrl),
      })
    );
  } catch {
    // ignore storage errors
  }
}

function getEffectiveWebhooks(overridePrimary?: string | null, overrideBackup?: string | null): {
  primary: string;
  backup: string | null;
} {
  const cfg = loadLocalDriveConfig();
  const candPrimary = normalizeGoogleDriveWebhookUrl(overridePrimary);
  const candBackup = normalizeGoogleDriveWebhookUrl(overrideBackup);
  const primary = isValidGoogleDriveWebhookUrl(candPrimary)
    ? candPrimary
    : isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? cfg.webhookUrl
      : DEFAULT_GOOGLE_DRIVE_WEBHOOK_URL;
  const backup = isValidGoogleDriveWebhookUrl(candBackup)
    ? candBackup
    : isValidGoogleDriveWebhookUrl(cfg.backupWebhookUrl)
      ? normalizeGoogleDriveWebhookUrl(cfg.backupWebhookUrl)
      : null;
  return { primary, backup: backup && backup !== primary ? backup : null };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Direct browser POST to Google Apps Script using Content-Type: text/plain;charset=utf-8
 * to avoid CORS preflight and bypass Vercel 4.5MB payload caps.
 */
export async function postAppsScriptDirect<T extends { ok?: boolean; error?: string }>(
  payload: Record<string, unknown>,
  options?: {
    webhookUrl?: string | null;
    backupWebhookUrl?: string | null;
    timeoutMs?: number;
  }
): Promise<T> {
  const { primary, backup } = getEffectiveWebhooks(
    options?.webhookUrl,
    options?.backupWebhookUrl
  );
  const urls = backup ? [primary, backup] : [primary];
  const bodyStr = JSON.stringify(payload);
  let lastError: Error = new Error('Không thể kết nối Google Apps Script.');

  for (const targetUrl of urls) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
      controller && (options?.timeoutMs || 30000) > 0
        ? setTimeout(() => controller.abort(), options?.timeoutMs || 30000)
        : null;
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8',
        },
        body: bodyStr,
        redirect: 'follow',
        signal: controller?.signal,
      });
      if (!res.ok) {
        lastError = new Error(`Google Apps Script trả HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      const parsed = JSON.parse(text) as T;
      if (parsed && parsed.ok === false) {
        lastError = new Error(parsed.error || 'Apps Script báo lỗi thực thi.');
        continue;
      }
      return parsed;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Lỗi mạng khi gửi lên Apps Script.');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastError;
}

export async function checkAppsScriptHealth(
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<{
  ok: boolean;
  version?: number;
  folderName?: string;
  folderId?: string;
  sheetId?: string;
  error?: string;
}> {
  try {
    const res = await postAppsScriptDirect<{
      ok?: boolean;
      version?: number;
      folderName?: string;
      folderId?: string;
      sheetId?: string;
      error?: string;
    }>(
      { action: 'health_check' },
      { webhookUrl, backupWebhookUrl, timeoutMs: 8000 }
    );
    return {
      ok: Boolean(res.ok),
      version: res.version,
      folderName: res.folderName || 'LuyenThiToan_BaiLam',
      folderId: res.folderId,
      sheetId: res.sheetId,
      error: res.error,
    };
  } catch (err) {
    // Fallback to server-side ping if browser CORS/network policy rejects redirect
    const { primary } = getEffectiveWebhooks(webhookUrl, backupWebhookUrl);
    try {
      return await testGoogleDriveWebhook(primary);
    } catch {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Không kết nối được Google Drive Apps Script.',
      };
    }
  }
}

export interface BatchUploadInputFile {
  name: string;
  mimeType: string;
  pageOrder: number;
  questionId: string;
  base64Data: string;
}

export interface BatchUploadedFileResult {
  fileId: string;
  name: string;
  mimeType: string;
  pageOrder: number;
  questionId: string;
  url: string;
  viewUrl?: string;
}

const RETRY_DELAYS_MS = [1500, 4000, 8000];

export async function uploadStudentBatchesDirect(params: {
  className: string;
  examId: string;
  orderIndex: number;
  studentName: string;
  submissionId: string;
  files: BatchUploadInputFile[];
  webhookUrl?: string | null;
  backupWebhookUrl?: string | null;
  onProgress?: (info: {
    completedFiles: number;
    totalFiles: number;
    batchIndex: number;
    totalBatches: number;
  }) => void;
}): Promise<{
  driveFolderId: string | null;
  driveFiles: BatchUploadedFileResult[];
}> {
  const BATCH_SIZE = 4;
  const allFiles = params.files;
  if (allFiles.length === 0) {
    return { driveFolderId: null, driveFiles: [] };
  }

  const totalBatches = Math.ceil(allFiles.length / BATCH_SIZE);
  let driveFolderId: string | null = null;
  const collected: BatchUploadedFileResult[] = [];

  for (let b = 0; b < totalBatches; b += 1) {
    const slice = allFiles.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    // Random jitter 300-1200ms to prevent burst throttling across concurrent classroom submits
    const jitterMs = 300 + Math.floor(Math.random() * 900);
    await sleepMs(jitterMs);

    let batchSuccess = false;
    let lastErr: Error = new Error('Không thể tải lô ảnh bài làm lên Google Drive.');

    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        const res = await postAppsScriptDirect<{
          ok?: boolean;
          folderId?: string;
          files?: BatchUploadedFileResult[];
          error?: string;
        }>(
          {
            action: 'upload_student_batch',
            className: params.className,
            examId: params.examId,
            orderIndex: params.orderIndex,
            studentName: params.studentName,
            submissionId: params.submissionId,
            files: slice,
          },
          {
            webhookUrl: params.webhookUrl,
            backupWebhookUrl: params.backupWebhookUrl,
            timeoutMs: 45000,
          }
        );

        if (res.folderId) {
          driveFolderId = res.folderId;
        }
        const batchOut = Array.isArray(res.files) ? res.files : [];
        if (batchOut.length > 0) {
          collected.push(...batchOut);
          batchSuccess = true;
          break;
        }
        lastErr = new Error('Apps Script không trả về thông tin tệp đã lưu.');
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error('Lỗi tải lô ảnh lên Drive.');
      }
      if (attempt < RETRY_DELAYS_MS.length - 1) {
        await sleepMs(RETRY_DELAYS_MS[attempt]);
      }
    }

    if (!batchSuccess) {
      // Fallback: try v2 single-file proxy upload if v3 batch action isn't deployed yet
      const isUnknownAction = /unknown action|Missing base64Data/i.test(lastErr.message);
      if (isUnknownAction) {
        const cfg = getEffectiveWebhooks(params.webhookUrl, params.backupWebhookUrl);
        for (const item of slice) {
          const single = await uploadImageToGoogleDrive({
            webhookUrl: cfg.primary,
            base64Data: item.base64Data,
            mimeType: item.mimeType,
            fileName: `${params.submissionId}_${item.name}`,
            className: params.className,
          });
          collected.push({
            fileId: single.fileId,
            name: item.name,
            mimeType: item.mimeType,
            pageOrder: item.pageOrder,
            questionId: item.questionId,
            url: single.url,
          });
        }
        batchSuccess = true;
      } else {
        throw lastErr;
      }
    }

    params.onProgress?.({
      completedFiles: Math.min(allFiles.length, collected.length),
      totalFiles: allFiles.length,
      batchIndex: b + 1,
      totalBatches,
    });
  }

  return { driveFolderId, driveFiles: collected };
}

export async function saveSubmissionMetaDirect(
  meta: Record<string, unknown>,
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<{ ok: boolean; folderId?: string; sheetRowUpdated?: boolean }> {
  try {
    const res = await postAppsScriptDirect<{
      ok?: boolean;
      folderId?: string;
      sheetRowUpdated?: boolean;
      error?: string;
    }>(
      { action: 'save_submission_meta', meta },
      { webhookUrl, backupWebhookUrl, timeoutMs: 18000 }
    );
    return {
      ok: Boolean(res.ok),
      folderId: res.folderId,
      sheetRowUpdated: res.sheetRowUpdated,
    };
  } catch {
    return { ok: false };
  }
}

export async function listPendingFirestoreSyncDirect(
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<Array<{ fileId: string; fileName: string; data: Record<string, unknown> }>> {
  try {
    const res = await postAppsScriptDirect<{
      ok?: boolean;
      items?: Array<{ fileId: string; fileName: string; data: Record<string, unknown> }>;
    }>(
      { action: 'list_pending_firestore_sync' },
      { webhookUrl, backupWebhookUrl, timeoutMs: 18000 }
    );
    return Array.isArray(res.items) ? res.items : [];
  } catch {
    return [];
  }
}

export async function markSyncedFirestoreDirect(
  submissionId: string,
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<boolean> {
  try {
    const res = await postAppsScriptDirect<{ ok?: boolean }>(
      { action: 'mark_synced_firestore', submissionId },
      { webhookUrl, backupWebhookUrl, timeoutMs: 12000 }
    );
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

export async function saveCatalogSnapshotDirect(
  catalog: Record<string, unknown>,
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<boolean> {
  try {
    const res = await postAppsScriptDirect<{ ok?: boolean }>(
      { action: 'save_catalog_snapshot', catalog },
      { webhookUrl, backupWebhookUrl, timeoutMs: 15000 }
    );
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

export async function getCatalogSnapshotDirect(
  webhookUrl?: string | null,
  backupWebhookUrl?: string | null
): Promise<{ available: boolean; catalog?: Record<string, unknown> }> {
  try {
    const res = await postAppsScriptDirect<{
      ok?: boolean;
      notFound?: boolean;
      catalog?: Record<string, unknown>;
    }>(
      { action: 'get_catalog_snapshot' },
      { webhookUrl, backupWebhookUrl, timeoutMs: 10000 }
    );
    if (res.ok && res.catalog) {
      return { available: true, catalog: res.catalog };
    }
    return { available: false };
  } catch {
    return { available: false };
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

    const maxDim = 1600;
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

    for (const quality of [0.8, 0.72]) {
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
  submission: Record<string, unknown>,
  options?: { skipDrivePut?: boolean }
): Promise<{ ok: boolean; syncedToDrive?: boolean }> {
  try {
    const cfg = loadLocalDriveConfig();
    const res = await fetch('/api/storage/drive-submission', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        webhookUrl: cfg.webhookUrl,
        submission,
        ...(options?.skipDrivePut ? { skipDrivePut: true } : {}),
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

let clientDriveListCache: {
  ts: number;
  submissions: Array<Record<string, unknown>>;
  driveCount: number;
} | null = null;
let clientDriveListInFlight: Promise<{
  ok: boolean;
  submissions: Array<Record<string, unknown>>;
  driveCount: number;
  timedOutOrFailed?: boolean;
}> | null = null;
const CLIENT_DRIVE_LIST_CACHE_TTL_MS = 90_000;

function getClientSubStatusRank(status: unknown): number {
  const s = String(status || '');
  if (s === 'confirmed_published' || s === 'confirmed') return 3;
  if (s === 'ai_graded_pending_review' || s === 'awaiting_confirmation' || s === 'needs_teacher_review') {
    return 2;
  }
  return 1;
}

function dedupeDriveSubmissionRecords(
  rawItems: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of rawItems) {
    const maybeData =
      entry && typeof entry.data === 'object' && entry.data !== null
        ? (entry.data as Record<string, unknown>)
        : entry;
    const rawId = typeof maybeData?.id === 'string' ? maybeData.id : '';
    const id = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (!id) continue;
    const next: Record<string, unknown> = { ...maybeData, id };
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, next);
      continue;
    }
    const prevRank = getClientSubStatusRank(prev.status);
    const nextRank = getClientSubStatusRank(next.status);
    if (nextRank > prevRank) {
      byId.set(id, next);
    } else if (nextRank === prevRank) {
      const prevTs = String(prev.updatedAt || prev.submittedAt || '');
      const nextTs = String(next.updatedAt || next.submittedAt || '');
      if (nextTs >= prevTs) byId.set(id, next);
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    String(b.submittedAt || b.createdAt || '').localeCompare(
      String(a.submittedAt || a.createdAt || '')
    )
  );
}

async function fetchDriveSubmissionsDirectBrowser(webhookUrl: string): Promise<{
  ok: boolean;
  submissions: Array<Record<string, unknown>>;
  driveCount: number;
  timedOutOrFailed: boolean;
}> {
  try {
    const qs = new URLSearchParams({
      action: 'listJson',
      folder: '_submissions',
      limit: '500',
    });
    const resp = await fetch(`${webhookUrl}?${qs.toString()}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!resp.ok) {
      return { ok: false, submissions: [], driveCount: 0, timedOutOrFailed: true };
    }
    const json = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      items?: Array<Record<string, unknown>>;
    } | null;
    if (!json || json.ok === false || !Array.isArray(json.items)) {
      return { ok: false, submissions: [], driveCount: 0, timedOutOrFailed: true };
    }
    const deduped = dedupeDriveSubmissionRecords(json.items);
    return {
      ok: true,
      submissions: deduped,
      driveCount: json.items.length,
      timedOutOrFailed: false,
    };
  } catch {
    return { ok: false, submissions: [], driveCount: 0, timedOutOrFailed: true };
  }
}

export async function listDriveSubmissionsFromServer(
  options?: { force?: boolean; cacheOnly?: boolean }
): Promise<{
  ok: boolean;
  submissions: Array<Record<string, unknown>>;
  driveCount: number;
  timedOutOrFailed?: boolean;
}> {
  const force = Boolean(options?.force);
  const cacheOnly = Boolean(options?.cacheOnly);
  const now = Date.now();
  if (
    !force &&
    clientDriveListCache &&
    (cacheOnly || now - clientDriveListCache.ts < CLIENT_DRIVE_LIST_CACHE_TTL_MS)
  ) {
    return {
      ok: true,
      submissions: clientDriveListCache.submissions,
      driveCount: clientDriveListCache.driveCount,
      timedOutOrFailed: false,
    };
  }

  // Fast <50ms probe of server RAM cache before deciding whether to scan Drive
  const probeServerCache = async () => {
    try {
      const res = await fetch('/api/storage/drive-submissions?cacheOnly=1', {
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        submissions?: Array<Record<string, unknown>>;
        driveCount?: number;
      };
      const subs = Array.isArray(data.submissions) ? data.submissions : [];
      const cnt = Number(data.driveCount) || subs.length;
      if (subs.length > 0) {
        clientDriveListCache = { ts: Date.now(), submissions: subs, driveCount: cnt };
        return { ok: true, submissions: subs, driveCount: cnt, timedOutOrFailed: false };
      }
    } catch {
      // Cache-only probe must never block UI
    }
    return null;
  };

  if (cacheOnly) {
    const cached = await probeServerCache();
    return cached || { ok: true, submissions: [], driveCount: 0, timedOutOrFailed: false };
  }

  if (clientDriveListInFlight) {
    return await clientDriveListInFlight;
  }

  clientDriveListInFlight = (async () => {
    const cfg = loadLocalDriveConfig();
    const webhookUrl = isValidGoogleDriveWebhookUrl(cfg.webhookUrl) ? cfg.webhookUrl : '';

    if (!force) {
      const warmServer = await probeServerCache();
      if (warmServer && warmServer.submissions.length > 0) {
        return warmServer;
      }
    }

    // Go directly from browser to Google Apps Script (CORS *, avoids 55s server / 60s Vercel timeout double-wait)
    if (webhookUrl) {
      const direct = await fetchDriveSubmissionsDirectBrowser(webhookUrl);
      if (direct.ok) {
        clientDriveListCache = {
          ts: Date.now(),
          submissions: direct.submissions,
          driveCount: direct.driveCount,
        };
        return direct;
      }
    }

    // Fallback to server proxy only if direct browser call failed
    try {
      const params = new URLSearchParams();
      if (webhookUrl) params.set('webhook', webhookUrl);
      if (force) params.set('force', '1');
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`/api/storage/drive-submissions${qs}`, {
        signal: AbortSignal.timeout(58_000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          ok?: boolean;
          submissions?: Array<Record<string, unknown>>;
          driveCount?: number;
          timedOutOrFailed?: boolean;
        };
        const serverSubmissions = Array.isArray(data.submissions) ? data.submissions : [];
        const serverDriveCount = Number(data.driveCount) || serverSubmissions.length;
        if (serverSubmissions.length > 0) {
          clientDriveListCache = {
            ts: Date.now(),
            submissions: serverSubmissions,
            driveCount: serverDriveCount,
          };
          return {
            ok: data.ok !== false && !data.timedOutOrFailed,
            submissions: serverSubmissions,
            driveCount: serverDriveCount,
            timedOutOrFailed: Boolean(data.timedOutOrFailed),
          };
        }
      }
    } catch {
      // ignore
    }

    if (clientDriveListCache) {
      return {
        ok: false,
        submissions: clientDriveListCache.submissions,
        driveCount: clientDriveListCache.driveCount,
        timedOutOrFailed: true,
      };
    }

    return {
      ok: false,
      submissions: [],
      driveCount: 0,
      timedOutOrFailed: true,
    };
  })().finally(() => {
    clientDriveListInFlight = null;
  });

  return await clientDriveListInFlight;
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

export interface ExamVisualMeta {
  examId: string;
  gradeLevel: number;
  pdfFileId: string | null;
  pdfUrl: string | null;
  pageCount: number;
  sourceFilename: string;
  hasLaTeX: boolean;
  extractionMode?: 'xml' | 'xml_plus_visual_pdf' | 'visual_pdf';
  updatedAt: string;
}

const EXAM_VISUAL_DRIVE_FOLDER = '04_DeThi_AnhPDF';

async function blobToBase64Local(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(new Error('Không thể đọc dữ liệu PDF đề thi.'));
    reader.readAsDataURL(blob);
  });
}

export async function uploadExamVisualPdfDirect(
  blob: Blob,
  fileName: string
): Promise<{ fileId: string; url: string }> {
  const base64Data = await blobToBase64Local(blob);
  const safeName = (fileName || 'de-thi-anh.pdf').trim() || 'de-thi-anh.pdf';
  const cfg = loadLocalDriveConfig();

  try {
    const res = await postAppsScriptDirect<{
      ok?: boolean;
      fileId?: string;
      url?: string;
      error?: string;
    }>(
      {
        base64Data,
        mimeType: 'application/pdf',
        fileName: safeName,
        folder: EXAM_VISUAL_DRIVE_FOLDER,
      },
      { timeoutMs: 60000 }
    );
    if (!res.fileId) {
      throw new Error(res.error || 'Google Drive không trả về mã tệp PDF đề thi.');
    }
    return {
      fileId: res.fileId,
      url: res.url || `https://drive.google.com/file/d/${res.fileId}/view`,
    };
  } catch (directErr) {
    // Fallback via server proxy only if payload fits within server JSON limit (~2.5MB raw)
    if (base64Data.length <= 3_400_000 && isValidGoogleDriveWebhookUrl(cfg.webhookUrl)) {
      return await uploadImageToGoogleDrive({
        webhookUrl: cfg.webhookUrl,
        base64Data,
        mimeType: 'application/pdf',
        fileName: safeName,
        className: 'DeThi',
        folder: EXAM_VISUAL_DRIVE_FOLDER,
      });
    }
    throw directErr;
  }
}

const EXAM_VISUAL_CLIENT_CACHE_TTL_MS = 300_000;
let examVisualListClientCache: { ts: number; items: ExamVisualMeta[] } | null = null;
const examVisualByIdClientCache = new Map<string, { ts: number; meta: ExamVisualMeta | null }>();

export function getCachedExamVisualMeta(examId: string): ExamVisualMeta | null {
  return examVisualByIdClientCache.get(examId)?.meta ?? null;
}

export function getCachedExamVisualMetas(): ExamVisualMeta[] {
  return examVisualListClientCache?.items ?? [];
}

export async function saveExamVisualMetaOnServer(
  idToken: string | null,
  meta: ExamVisualMeta
): Promise<{ ok: boolean; syncedToDrive?: boolean }> {
  if (!idToken || !meta.examId) return { ok: false };
  try {
    const cfg = loadLocalDriveConfig();
    const res = await fetch('/api/storage/exam-visual', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        webhookUrl: cfg.webhookUrl,
        ...meta,
      }),
    });
    if (!res.ok) return { ok: false };
    examVisualByIdClientCache.set(meta.examId, { ts: Date.now(), meta });
    examVisualListClientCache = null;
    return (await res.json()) as { ok: boolean; syncedToDrive?: boolean };
  } catch {
    return { ok: false };
  }
}

export async function fetchExamVisualMetaFromServer(
  idToken: string | null,
  examId: string
): Promise<ExamVisualMeta | null> {
  if (!idToken || !examId) return null;
  const cached = examVisualByIdClientCache.get(examId);
  if (cached && Date.now() - cached.ts < EXAM_VISUAL_CLIENT_CACHE_TTL_MS) {
    return cached.meta;
  }
  try {
    const cfg = loadLocalDriveConfig();
    const qs = new URLSearchParams({ examId });
    if (isValidGoogleDriveWebhookUrl(cfg.webhookUrl)) {
      qs.set('webhook', cfg.webhookUrl);
    }
    const res = await fetch(`/api/storage/exam-visual?${qs.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { available?: boolean; meta?: ExamVisualMeta };
    const meta = data.available && data.meta ? data.meta : null;
    examVisualByIdClientCache.set(examId, { ts: Date.now(), meta });
    return meta;
  } catch {
    return null;
  }
}

export async function listExamVisualMetasFromServer(
  idToken: string | null
): Promise<ExamVisualMeta[]> {
  if (!idToken) return [];
  if (
    examVisualListClientCache &&
    Date.now() - examVisualListClientCache.ts < EXAM_VISUAL_CLIENT_CACHE_TTL_MS
  ) {
    return examVisualListClientCache.items;
  }
  try {
    const cfg = loadLocalDriveConfig();
    const qs = new URLSearchParams({ list: '1' });
    if (isValidGoogleDriveWebhookUrl(cfg.webhookUrl)) {
      qs.set('webhook', cfg.webhookUrl);
    }
    const res = await fetch(`/api/storage/exam-visual?${qs.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return examVisualListClientCache?.items || [];
    const data = (await res.json()) as {
      items?: ExamVisualMeta[];
      metas?: ExamVisualMeta[];
    };
    const items = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.metas)
        ? data.metas
        : [];
    const ts = Date.now();
    examVisualListClientCache = { ts, items };
    for (const item of items) {
      if (item?.examId) {
        examVisualByIdClientCache.set(item.examId, { ts, meta: item });
      }
    }
    return items;
  } catch {
    return examVisualListClientCache?.items || [];
  }
}

export async function deleteExamVisualMetaOnServer(
  idToken: string | null,
  examId: string
): Promise<boolean> {
  if (!idToken || !examId) return false;
  try {
    const cfg = loadLocalDriveConfig();
    const qs = isValidGoogleDriveWebhookUrl(cfg.webhookUrl)
      ? `?webhook=${encodeURIComponent(cfg.webhookUrl)}`
      : '';
    const res = await fetch(`/api/storage/exam-visual/${encodeURIComponent(examId)}${qs}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (res.ok) {
      examVisualByIdClientCache.delete(examId);
      examVisualListClientCache = null;
    }
    return res.ok;
  } catch {
    return false;
  }
}

