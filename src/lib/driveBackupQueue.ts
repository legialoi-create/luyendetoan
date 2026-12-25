import {
  mirrorSubmissionToDriveServer,
  saveSubmissionMetaDirect,
} from './googleDriveStorage.ts';

export interface DriveBackupQueueItem {
  submissionId: string;
  payload: Record<string, unknown>;
  statusRank: number;
  updatedAt: string;
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
}

export interface DriveBackupQueueState {
  pendingCount: number;
  syncing: boolean;
  lastError: string | null;
  lastSuccessAt: number | null;
}

const STORAGE_KEY = 'ltt_drive_backup_queue_v1';
const MAX_QUEUE_ITEMS = 120;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 300_000;

let memQueue: DriveBackupQueueItem[] | null = null;
let workerRunning = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let initializedListeners = false;
let queueState: DriveBackupQueueState = {
  pendingCount: 0,
  syncing: false,
  lastError: null,
  lastSuccessAt: null,
};
const stateListeners = new Set<(state: DriveBackupQueueState) => void>();

function getStatusRank(status: unknown): number {
  const s = String(status || '');
  if (s === 'confirmed_published' || s === 'confirmed') return 3;
  if (
    s === 'ai_graded_pending_review' ||
    s === 'awaiting_confirmation' ||
    s === 'needs_teacher_review'
  ) {
    return 2;
  }
  return 1;
}

function stripHeavyFields(raw: Record<string, unknown>): Record<string, unknown> {
  // Never store base64 data URLs or raw file blobs in the lightweight localStorage backup queue
  const copy: Record<string, unknown> = { ...raw };
  if (Array.isArray(copy.images)) {
    copy.images = (copy.images as Array<Record<string, unknown>>)
      .slice(0, 20)
      .map((img) => {
        if (!img || typeof img !== 'object') return img;
        const url = typeof img.url === 'string' ? img.url : '';
        return url.startsWith('data:') ? { ...img, url: '' } : img;
      });
  }
  return copy;
}

function loadQueue(): DriveBackupQueueItem[] {
  if (memQueue) return memQueue;
  if (typeof window === 'undefined') {
    memQueue = [];
    return memQueue;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      memQueue = [];
      return memQueue;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      memQueue = parsed.filter(
        (it): it is DriveBackupQueueItem =>
          Boolean(it && typeof it.submissionId === 'string' && it.payload && typeof it.payload === 'object')
      );
      return memQueue;
    }
  } catch {
    // Corrupted local queue; start fresh safely
  }
  memQueue = [];
  return memQueue;
}

function persistQueue(items: DriveBackupQueueItem[]): void {
  memQueue = items;
  if (typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(-MAX_QUEUE_ITEMS)));
    }
  } catch {
    // localStorage quota full — keep in memory for current session
  }
}

function emitState(partial: Partial<DriveBackupQueueState>): void {
  const q = loadQueue();
  queueState = {
    ...queueState,
    ...partial,
    pendingCount: q.length,
  };
  for (const listener of stateListeners) {
    try {
      listener(queueState);
    } catch {
      // ignore UI listener errors
    }
  }
}

function ensureNetworkListeners(): void {
  if (initializedListeners || typeof window === 'undefined') return;
  initializedListeners = true;
  window.addEventListener('online', () => {
    void flushDriveBackupQueueNow();
  });
  // If previous tab left unsent backups, resume quietly after page settles
  const existing = loadQueue();
  if (existing.length > 0) {
    queueState = { ...queueState, pendingCount: existing.length };
    scheduleNextFlush(2_500);
  }
}

function scheduleNextFlush(delayMs: number): void {
  if (typeof window === 'undefined') return;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void runQueueWorker(false);
  }, Math.max(500, delayMs));
}

async function sendSingleItemToDrive(payload: Record<string, unknown>): Promise<boolean> {
  // Always keep server memory cache immediately up to date without writing a duplicate JSON file
  void mirrorSubmissionToDriveServer(payload, { skipDrivePut: true }).catch(() => ({ ok: false }));

  try {
    const directRes = await saveSubmissionMetaDirect(payload);
    if (directRes?.ok) {
      return true;
    }
  } catch {
    // Fall back to server proxy below
  }

  try {
    const proxyRes = await mirrorSubmissionToDriveServer(payload, { skipDrivePut: false });
    return Boolean(proxyRes?.ok);
  } catch {
    return false;
  }
}

async function runQueueWorker(ignoreBackoff: boolean): Promise<void> {
  if (workerRunning) return;
  const items = loadQueue();
  if (items.length === 0) {
    emitState({ syncing: false, lastError: null });
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    emitState({
      syncing: false,
      lastError: 'Mất kết nối mạng — sẽ tự sao lưu khi có mạng trở lại.',
    });
    return;
  }

  workerRunning = true;
  emitState({ syncing: true });

  try {
    let lastError: string | null = null;
    while (true) {
      const current = loadQueue();
      if (current.length === 0) break;
      const now = Date.now();
      const idx = ignoreBackoff
        ? 0
        : current.findIndex((it) => !it.nextRetryAt || it.nextRetryAt <= now);
      if (idx === -1) break;

      const target = current[idx];
      const ok = await sendSingleItemToDrive(target.payload);

      // Re-read queue in case a newer version of the same submission arrived while uploading
      const latest = loadQueue();
      const latestIdx = latest.findIndex((it) => it.submissionId === target.submissionId);
      if (latestIdx === -1) continue;

      if (ok) {
        const latestItem = latest[latestIdx];
        const unchanged =
          latestItem.statusRank <= target.statusRank &&
          latestItem.updatedAt <= target.updatedAt;
        if (unchanged) {
          latest.splice(latestIdx, 1);
          persistQueue(latest);
        }
        emitState({ syncing: latest.length > 0, lastSuccessAt: Date.now(), lastError: null });
      } else {
        const nextAttempts = (latest[latestIdx].attempts || 0) + 1;
        const backoffMs = Math.min(
          MAX_RETRY_MS,
          BASE_RETRY_MS * Math.pow(2, Math.min(nextAttempts - 1, 5))
        );
        const errMsg = 'Chưa gửi được bản sao lưu lên Google Drive — hệ thống sẽ tự thử lại.';
        latest[latestIdx] = {
          ...latest[latestIdx],
          attempts: nextAttempts,
          nextRetryAt: Date.now() + backoffMs,
          lastError: errMsg,
        };
        persistQueue(latest);
        lastError = errMsg;
        emitState({ syncing: false, lastError });
        break;
      }
    }

    const remaining = loadQueue();
    if (remaining.length > 0) {
      const soonest = remaining.reduce(
        (min, it) => Math.min(min, it.nextRetryAt || Date.now() + BASE_RETRY_MS),
        Date.now() + MAX_RETRY_MS
      );
      scheduleNextFlush(Math.max(1_000, soonest - Date.now()));
    } else if (!lastError) {
      emitState({ syncing: false, lastError: null });
    }
  } finally {
    workerRunning = false;
    const remaining = loadQueue();
    emitState({ syncing: false, pendingCount: remaining.length });
  }
}

export function enqueueDriveBackup(payload: Record<string, unknown>): void {
  ensureNetworkListeners();
  const subId = String(payload.id || payload.submissionId || '').trim();
  if (!subId) return;

  const cleanPayload = stripHeavyFields({ ...payload, id: subId, submissionId: subId });
  const statusRank = getStatusRank(cleanPayload.status);
  const updatedAt = String(
    cleanPayload.updatedAt || cleanPayload.confirmedAt || cleanPayload.submittedAt || new Date().toISOString()
  );

  const items = [...loadQueue()];
  const existingIdx = items.findIndex((it) => it.submissionId === subId);
  if (existingIdx !== -1) {
    const prev = items[existingIdx];
    if (statusRank > prev.statusRank || (statusRank === prev.statusRank && updatedAt >= prev.updatedAt)) {
      items[existingIdx] = {
        submissionId: subId,
        payload: cleanPayload,
        statusRank,
        updatedAt,
        attempts: 0,
        nextRetryAt: 0,
        lastError: null,
      };
    }
  } else {
    items.push({
      submissionId: subId,
      payload: cleanPayload,
      statusRank,
      updatedAt,
      attempts: 0,
      nextRetryAt: 0,
      lastError: null,
    });
  }

  persistQueue(items);
  // Keep server RAM cache warm immediately without writing a duplicate Drive file
  void mirrorSubmissionToDriveServer(cleanPayload, { skipDrivePut: true }).catch(() => ({
    ok: false,
  }));
  emitState({ pendingCount: items.length });
  scheduleNextFlush(150);
}

export function flushDriveBackupQueueNow(): Promise<void> {
  ensureNetworkListeners();
  const items = loadQueue();
  if (items.length > 0) {
    persistQueue(items.map((it) => ({ ...it, nextRetryAt: 0 })));
  }
  return runQueueWorker(true);
}

export function getDriveBackupQueueState(): DriveBackupQueueState {
  ensureNetworkListeners();
  return { ...queueState, pendingCount: loadQueue().length };
}

export function subscribeDriveBackupQueue(
  listener: (state: DriveBackupQueueState) => void
): () => void {
  ensureNetworkListeners();
  stateListeners.add(listener);
  try {
    listener({ ...queueState, pendingCount: loadQueue().length });
  } catch {
    // ignore
  }
  return () => {
    stateListeners.delete(listener);
  };
}
