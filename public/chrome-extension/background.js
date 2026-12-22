const JOB_STORAGE_KEY = 'toan_gemini_active_job_v3';
const JOB_TTL_MS = 10 * 60 * 1000;
const RESPONSE_TIMEOUT_MS = 4 * 60 * 1000;

let inMemoryJob = null;
const pendingJobQueue = [];
let activeWatchdogTimer = null;

function stripHeavyAttachmentFields(job) {
  if (!job) return job;
  const copy = { ...job };
  delete copy.attachmentDataUrl;
  delete copy.imageDataUrl;
  delete copy.gradingPdfBase64;
  return copy;
}

function normalizeSkillCommand(raw) {
  const s = String(raw || '').trim();
  return s || '@cham-toan-thcs';
}

function clearWatchdog() {
  if (activeWatchdogTimer !== null) {
    clearTimeout(activeWatchdogTimer);
    activeWatchdogTimer = null;
  }
}

async function saveActiveJob(job) {
  inMemoryJob = job;
  try {
    // Only persist lightweight metadata to disk — keep heavy multi-MB base64 PDF strictly in RAM
    await chrome.storage.local.set({ [JOB_STORAGE_KEY]: stripHeavyAttachmentFields(job) });
  } catch (err) {
    console.warn('Không thể ghi chrome.storage.local, dùng bộ nhớ tạm Service Worker:', err);
  }
}

async function clearActiveJob() {
  clearWatchdog();
  inMemoryJob = null;
  try {
    await chrome.storage.local.remove(JOB_STORAGE_KEY);
  } catch {
    // Bỏ qua lỗi xóa storage
  }
}

async function getActiveJob() {
  if (inMemoryJob && Date.now() - (inMemoryJob.createdAt || 0) <= JOB_TTL_MS) {
    return inMemoryJob;
  }
  try {
    const data = await chrome.storage.local.get(JOB_STORAGE_KEY);
    const job = data[JOB_STORAGE_KEY];
    if (!job) return null;
    if (Date.now() - (job.createdAt || 0) > JOB_TTL_MS) {
      await clearActiveJob();
      return null;
    }
    inMemoryJob = job;
    return job;
  } catch {
    return inMemoryJob;
  }
}

async function sendToSourceTab(job, payload) {
  if (!job || !job.sourceTabId) return false;
  let delivered = false;
  try {
    await chrome.tabs.sendMessage(
      job.sourceTabId,
      payload,
      typeof job.sourceFrameId === 'number' ? { frameId: job.sourceFrameId } : undefined
    );
    delivered = true;
  } catch {
    // Thử gửi lại tới tất cả frame nếu frame ban đầu không phản hồi
  }
  if (!delivered) {
    try {
      await chrome.tabs.sendMessage(job.sourceTabId, payload);
      delivered = true;
    } catch {
      delivered = false;
    }
  }
  return delivered;
}

function armWatchdog(jobId) {
  clearWatchdog();
  activeWatchdogTimer = setTimeout(async () => {
    const current = await getActiveJob();
    if (!current || current.jobId !== jobId) return;
    await sendToSourceTab(current, {
      type: 'DELIVER_GEMINI_ERROR',
      jobId: current.jobId,
      submissionId: current.submissionId,
      error: 'Gemini không phản hồi kết quả JSON trong thời gian chờ (4 phút). Cô/thầy kiểm tra tab Gemini và thử lại nhé.',
    });
    await clearActiveJob();
    await startNextQueuedJobIfAny();
  }, RESPONSE_TIMEOUT_MS);
}

function waitForTabLoaded(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (!chrome.runtime.lastError && tab && tab.status === 'complete') {
        finish();
      }
    });
  });
}

async function openOrReuseGeminiTab(targetUrl) {
  try {
    const existingTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    if (existingTabs && existingTabs.length > 0 && existingTabs[0].id) {
      const existing = existingTabs[0];
      const tabId = existing.id;
      const curUrl = String(existing.url || '');
      // Avoid slow full reload when an active Gemini /app tab is already open — automator clicks New Chat inside SPA
      const alreadyOnTarget =
        curUrl.startsWith(targetUrl) ||
        (targetUrl === 'https://gemini.google.com/app' && curUrl.startsWith('https://gemini.google.com/app'));
      if (alreadyOnTarget) {
        await chrome.tabs.update(tabId, { active: true });
        return tabId;
      }
      await chrome.tabs.update(tabId, { url: targetUrl, active: true });
      await waitForTabLoaded(tabId, 16000);
      return tabId;
    }
  } catch {
    // Fallback mở tab mới
  }
  const createdTab = await chrome.tabs.create({ url: targetUrl, active: true });
  if (createdTab.id) {
    await waitForTabLoaded(createdTab.id, 18000);
  }
  return createdTab.id;
}

async function pushJobToGeminiTab(tabId, job) {
  const lightJob = stripHeavyAttachmentFields(job);
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, {
        type: 'EXECUTE_GEMINI_JOB',
        job: lightJob,
      });
      if (res && res.accepted) {
        return true;
      }
    } catch {
      // Content script có thể đang khởi tạo sau khi tải trang
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function launchJob(job) {
  inMemoryJob = job;
  job.stage = 'opening_gemini';
  await saveActiveJob(job);
  armWatchdog(job.jobId);

  await sendToSourceTab(job, {
    type: 'DELIVER_GEMINI_PROGRESS',
    jobId: job.jobId,
    submissionId: job.submissionId,
    stage: 'opening_gemini',
    message: 'Đang mở Google Gemini và khởi tạo phiên chat mới...',
  });

  const tabId = await openOrReuseGeminiTab(job.targetUrl || 'https://gemini.google.com/app');
  job.geminiTabId = tabId;
  job.stage = 'awaiting_automation';
  await saveActiveJob(job);

  // Chủ động đẩy tác vụ sang tab Gemini (hỗ trợ cả trường hợp tái sử dụng tab cũ không reload trang)
  void pushJobToGeminiTab(tabId, job);
  return tabId;
}

async function startNextQueuedJobIfAny() {
  if (pendingJobQueue.length === 0) return;
  const nextJob = pendingJobQueue.shift();
  if (nextJob) {
    try {
      await launchJob(nextJob);
    } catch (err) {
      await sendToSourceTab(nextJob, {
        type: 'DELIVER_GEMINI_ERROR',
        jobId: nextJob.jobId,
        submissionId: nextJob.submissionId,
        error: err?.message || 'Không khởi chạy được bài tiếp theo trong hàng đợi.',
      });
      await clearActiveJob();
      await startNextQueuedJobIfAny();
    }
  }
}

async function attachFileInMainWorld(tabId, dataUrl, fileName, mimeType) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [dataUrl, fileName || 'bai_lam_tron_bo.pdf', mimeType || 'application/pdf'],
    func: async (rawUrl, targetName, explicitMime) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      const isInSidebar = (el) => {
        if (!el || typeof el.closest !== 'function') return false;
        return Boolean(
          el.closest(
            'bard-sidenav, nav, [role="navigation"], [data-test-id*="sidenav"], side-navigation-content, .sidenav, infinite-scroller'
          )
        );
      };

      const isVisible = (el) => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden'
        );
      };

      const queryAllDeep = (selector, root = document) => {
        const out = [];
        const visitedRoots = new Set();
        const visit = (node) => {
          if (!node || visitedRoots.has(node) || !node.querySelectorAll) return;
          visitedRoots.add(node);
          try {
            const matched = node.querySelectorAll(selector);
            for (const item of matched) {
              if (!isInSidebar(item)) out.push(item);
            }
          } catch {
            // Bỏ qua selector không hợp lệ trong shadowRoot
          }
          // Only custom elements (hyphenated tag names) host open shadowRoots on Gemini
          const all = node.querySelectorAll('*');
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (el.shadowRoot && el.tagName && el.tagName.includes('-') && !isInSidebar(el)) {
              visit(el.shadowRoot);
            }
          }
        };
        visit(root);
        return out;
      };

      const findComposer = () => {
        const sels = [
          'rich-textarea div[contenteditable="true"]',
          'div.ql-editor[contenteditable="true"]',
          'div[role="textbox"][contenteditable="true"]',
          'textarea[aria-label]',
        ];
        for (const sel of sels) {
          for (const el of queryAllDeep(sel)) {
            if (isInSidebar(el)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 40 && rect.height > 15) return el;
          }
        }
        return null;
      };

      const composer = findComposer();
      if (!composer) return { attached: false, reason: 'no_composer' };

      const composerArea =
        composer.closest(
          'input-area-v2, .input-area-container, .input-box-container, .text-input-field, form'
        ) ||
        composer.parentElement?.parentElement?.parentElement ||
        composer.parentElement ||
        document.body;

      const cleanBaseName = String(targetName || '')
        .replace(/\.[^.]+$/, '')
        .toLowerCase();

      const countComposerAttachments = () => {
        const chipNodes = queryAllDeep(
          'uploader-file-preview, file-preview, [data-test-id*="file-preview"], [data-test-id*="attachment-chip"], .file-preview, .attachment-preview, .attachment-chip, .file-chip, img[src^="blob:"], [data-test-id*="image-preview"], button[aria-label*="Remove file"], button[aria-label*="Remove attachment"], button[aria-label*="Xóa tệp"], button[aria-label*="Xóa ảnh"], button[aria-label*="Gỡ tệp"], button[aria-label*="Remove"]',
          composerArea
        );
        let score = chipNodes.length;
        const areaText = (composerArea.innerText || composerArea.textContent || '').toLowerCase();
        if (cleanBaseName && areaText.includes(cleanBaseName)) {
          score += 2;
        }
        if (isPdf && areaText.includes('.pdf')) {
          score += 1;
        }
        return score;
      };

      const hasUploadProgressInComposer = () => {
        const progressNodes = queryAllDeep(
          'mat-progress-bar, mat-spinner, [role="progressbar"], .loading-spinner, [aria-label*="Uploading"], [aria-label*="Đang tải"]',
          composerArea
        );
        return progressNodes.some((el) => isVisible(el));
      };

      const waitForAttachmentConfirm = async (beforeScore, timeoutMs = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (countComposerAttachments() > beforeScore) {
            const uploadStart = Date.now();
            while (hasUploadProgressInComposer() && Date.now() - uploadStart < 15000) {
              await sleep(120);
            }
            await sleep(120);
            return true;
          }
          await sleep(110);
        }
        return false;
      };

      // Native fast base64 -> Blob decoding (avoids slow JS charCodeAt loop on multi-MB PDFs)
      const parts = String(rawUrl).split(',');
      const mimeMatch = (parts[0] || '').match(/:(.*?);/);
      const mime = explicitMime || (mimeMatch ? mimeMatch[1] : 'application/pdf');
      let file;
      try {
        const blobRes = await fetch(rawUrl);
        const blob = await blobRes.blob();
        file = new File([blob], targetName, { type: mime });
      } catch {
        const bstr = atob(parts[1] || '');
        const u8 = new Uint8Array(bstr.length);
        for (let i = 0; i < bstr.length; i++) u8[i] = bstr.charCodeAt(i);
        file = new File([u8], targetName, { type: mime });
      }
      const dt = new DataTransfer();
      dt.items.add(file);

      const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(targetName);
      const before = countComposerAttachments();

      const pickBestFileInput = () => {
        const localInputs = queryAllDeep('input[type="file"]', composerArea);
        const allInputs = localInputs.length > 0 ? localInputs : queryAllDeep('input[type="file"]');
        if (allInputs.length === 0) return null;
        if (isPdf) {
          const pdfFriendly = allInputs.find((inp) => {
            const acc = (inp.getAttribute('accept') || '').toLowerCase();
            return !acc || acc.includes('pdf') || acc.includes('*/*') || acc.includes('application');
          });
          if (pdfFriendly) return pdfFriendly;
        }
        return allInputs[allInputs.length - 1];
      };

      const findUploadTriggers = (scope) => {
        const explicit = queryAllDeep(
          'button[aria-label*="Open upload file menu"], button[aria-label*="Upload file"], button[aria-label*="Add files"], button[aria-label*="Add"], button[aria-label*="Thêm"], button[aria-label*="Upload"], button[aria-label*="Tải"], button[aria-label*="tệp"], button[aria-label*="đính kèm"], button[aria-label*="trình đơn"], button[mattooltip*="Add"], button[mattooltip*="Upload"], button[mattooltip*="Thêm"], button[mattooltip*="Tải"], [data-test-id*="upload-file"], [data-test-id*="upload"], [data-test-id*="add-file"], .upload-card-button',
          scope
        ).filter((el) => isVisible(el) && !isInSidebar(el));

        // Also catch the bare "+" / "add" icon button inside Gemini's rounded composer box
        const iconButtons = queryAllDeep('button', scope).filter((el) => {
          if (!isVisible(el) || isInSidebar(el)) return false;
          const rawTxt = (el.textContent || '').trim().toLowerCase();
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          if (aria.includes('stop') || aria.includes('dừng') || aria.includes('send') || aria.includes('gửi') || aria.includes('mic')) {
            return false;
          }
          return rawTxt === '+' || rawTxt === 'add' || rawTxt === 'add_circle' || rawTxt === 'attach_file' || rawTxt === 'upload_file';
        });

        const seen = new Set();
        const merged = [];
        for (const el of [...explicit, ...iconButtons]) {
          if (!seen.has(el)) {
            seen.add(el);
            merged.push(el);
          }
        }
        return merged;
      };

      const tryAssignInput = async (inp, viaLabel) => {
        if (!inp) return false;
        try {
          inp.files = dt.files;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          if (await waitForAttachmentConfirm(before, 4200)) {
            return { attached: true, via: viaLabel };
          }
        } catch {
          // Chuyển sang chiến lược khác
        }
        return false;
      };

      // Chiến lược 1: Dùng sẵn <input type="file"> nếu Gemini đã mount sẵn trong DOM (nhanh nhất, không nháy menu)
      const existingInput = pickBestFileInput();
      if (existingInput) {
        const res1 = await tryAssignInput(existingInput, 'main_existing_file_input');
        if (res1) return res1;
      }

      // Chiến lược 2: Mô phỏng kéo-thả (dragenter -> dragover -> drop) trực tiếp vào vùng nhập liệu Gemini
      const dropZones = [
        ...queryAllDeep('[xap-file-drop-zone], .file-drop-zone', composerArea),
        ...queryAllDeep('input-area-v2, rich-textarea', composerArea),
        composerArea,
        composer,
      ].filter((z) => z && !isInSidebar(z));

      for (const zone of dropZones) {
        for (const evtType of ['dragenter', 'dragover', 'drop']) {
          const evt = new DragEvent(evtType, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer: dt,
          });
          if (evtType === 'dragover' && evt.dataTransfer) {
            try {
              evt.dataTransfer.dropEffect = 'copy';
            } catch {
              // Bỏ qua nếu dataTransfer chỉ đọc
            }
          }
          zone.dispatchEvent(evt);
          await sleep(90);
        }
        if (await waitForAttachmentConfirm(before, 2600)) {
          return { attached: true, via: 'main_dropzone' };
        }
      }

      // Chiến lược 3: Mở nút "+" / menu tải tệp (tiếng Việt & tiếng Anh) và chặn hộp thoại file của hệ điều hành
      let input = null;
      const origInputClick = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function interceptedInputClick() {
        window.__geminiInterceptedFileInput = this;
        return undefined;
      };

      try {
        window.__geminiInterceptedFileInput = null;
        let uploadTriggers = findUploadTriggers(composerArea);
        if (uploadTriggers.length === 0) {
          uploadTriggers = findUploadTriggers(document);
        }

        for (const btn of uploadTriggers) {
          btn.click();
          await sleep(220);

          input = window.__geminiInterceptedFileInput || pickBestFileInput();
          if (input) break;

          const menuItems = queryAllDeep(
            '[role="menuitem"], .mat-mdc-menu-item, .cdk-overlay-pane button, .cdk-overlay-pane [role="option"], .cdk-overlay-pane li'
          ).filter((el) => isVisible(el) && !isInSidebar(el));

          const fileMenuItem = menuItems.find((m) => {
            const txt = `${m.textContent || ''} ${m.getAttribute('aria-label') || ''}`.toLowerCase();
            return (
              txt.includes('upload') ||
              txt.includes('tải tệp') ||
              txt.includes('tải lên') ||
              txt.includes('tải file') ||
              txt.includes('chọn tệp') ||
              txt.includes('from computer') ||
              txt.includes('từ máy tính') ||
              txt.includes('thêm tệp') ||
              txt.includes('file')
            );
          });

          if (fileMenuItem) {
            fileMenuItem.click();
            await sleep(260);
            input = window.__geminiInterceptedFileInput || pickBestFileInput();
            if (input) break;
          }
        }
      } finally {
        HTMLInputElement.prototype.click = origInputClick;
        delete window.__geminiInterceptedFileInput;
      }

      if (input) {
        const res3 = await tryAssignInput(input, 'main_menu_file_input');
        if (res3) return res3;
      }

      // Chiến lược 4: Fallback cuối cùng bằng sự kiện paste trực tiếp vào composer
      try {
        composer.focus();
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        composer.dispatchEvent(pasteEvt);
        if (await waitForAttachmentConfirm(before, 2000)) {
          return { attached: true, via: 'main_paste_fallback' };
        }
      } catch {
        // Bỏ qua lỗi paste
      }

      // Đóng menu "+" nếu còn mở để giao diện sạch sẽ cho cô/thầy
      try {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } catch {
        // Ignore
      }

      return { attached: false, reason: input ? 'input_found_no_chip' : 'no_file_input_found' };
    },
  });

  return results?.[0]?.result || { attached: false };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'START_GEMINI_JOB') {
    (async () => {
      const payload = message.payload || {};
      const sourceTabId = sender.tab?.id ?? null;
      const sourceFrameId = sender.frameId ?? 0;
      const targetUrl =
        typeof payload.geminiUrl === 'string' && payload.geminiUrl.startsWith('https://gemini.google.com/')
          ? payload.geminiUrl
          : 'https://gemini.google.com/app';

      const attachmentDataUrl =
        payload.gradingPdfBase64 || payload.attachmentDataUrl || payload.imageDataUrl || '';
      const attachmentFileName =
        payload.attachmentFileName || payload.imageFileName || 'bai_lam_tron_bo.pdf';
      const attachmentMimeType =
        payload.attachmentMimeType ||
        (attachmentDataUrl.startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');

      const job = {
        jobId: payload.jobId,
        submissionId: payload.submissionId,
        studentName: payload.studentName || '',
        examTitle: payload.examTitle || '',
        mcqScore: payload.mcqScore ?? null,
        mcqSummary: payload.mcqSummary || null,
        targetUrl,
        skillCommand: normalizeSkillCommand(payload.skillCommand),
        promptText: payload.promptText || '',
        attachmentDataUrl,
        attachmentFileName,
        attachmentMimeType,
        sourceTabId,
        sourceFrameId,
        geminiTabId: null,
        stage: 'queued',
        createdAt: Date.now(),
      };

      const currentActive = await getActiveJob();
      if (currentActive && currentActive.stage !== 'completed') {
        let activeTabStillOpen = false;
        if (currentActive.geminiTabId) {
          try {
            await chrome.tabs.get(currentActive.geminiTabId);
            activeTabStillOpen = true;
          } catch {
            activeTabStillOpen = false;
          }
        }
        const jobAgeMs = Date.now() - (currentActive.createdAt || 0);
        if (!activeTabStillOpen && jobAgeMs > 8000) {
          await clearActiveJob();
        } else if (jobAgeMs > 5 * 60 * 1000) {
          await clearActiveJob();
        } else {
          pendingJobQueue.push(job);
          await sendToSourceTab(job, {
            type: 'DELIVER_GEMINI_PROGRESS',
            jobId: job.jobId,
            submissionId: job.submissionId,
            stage: 'queued',
            message: `Đang xếp hàng đợi ở vị trí #${pendingJobQueue.length}...`,
          });
          sendResponse({ ok: true, queued: true, queuePosition: pendingJobQueue.length });
          return;
        }
      }

      const tabId = await launchJob(job);
      sendResponse({ ok: true, queued: false, geminiTabId: tabId });
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'Không thể mở tab Gemini.' });
    });
    return true;
  }

  if (message.type === 'CLAIM_ACTIVE_JOB_FOR_TAB' || message.type === 'GET_ACTIVE_JOB_FOR_TAB') {
    (async () => {
      const job = await getActiveJob();
      const tabId = sender.tab?.id;
      if (!job || !tabId || job.geminiTabId !== tabId) {
        sendResponse({ ok: false, job: null });
        return;
      }

      if (message.type === 'CLAIM_ACTIVE_JOB_FOR_TAB') {
        if (job.stage !== 'awaiting_automation') {
          sendResponse({ ok: false, job: null, reason: 'already_claimed' });
          return;
        }
        const claimed = { ...job, stage: 'automating', claimedAt: Date.now() };
        inMemoryJob = claimed;
        await saveActiveJob(claimed);
        sendResponse({ ok: true, job: stripHeavyAttachmentFields(claimed) });
        return;
      }

      sendResponse({ ok: true, job: stripHeavyAttachmentFields(job) });
    })();
    return true;
  }

  if (message.type === 'UPDATE_JOB_STAGE') {
    (async () => {
      const job = await getActiveJob();
      if (job && job.jobId === message.jobId) {
        await saveActiveJob({ ...job, stage: message.stage });
        if (message.message) {
          await sendToSourceTab(job, {
            type: 'DELIVER_GEMINI_PROGRESS',
            jobId: job.jobId,
            submissionId: job.submissionId,
            stage: message.stage,
            message: message.message,
          });
        }
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'GEMINI_RESULT_READY') {
    (async () => {
      const job = await getActiveJob();
      if (!job || job.jobId !== message.jobId) {
        sendResponse({ ok: false });
        return;
      }

      const delivered = await sendToSourceTab(job, {
        type: 'DELIVER_GEMINI_RESULT',
        jobId: job.jobId,
        submissionId: job.submissionId,
        rawText: message.rawText,
      });

      if (delivered && job.sourceTabId) {
        try {
          await chrome.tabs.update(job.sourceTabId, { active: true });
        } catch {
          // Bỏ qua nếu tab nguồn đã đóng
        }
      }

      await clearActiveJob();
      await startNextQueuedJobIfAny();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'CANCEL_GEMINI_JOB') {
    (async () => {
      const job = await getActiveJob();
      if (job && (!message.jobId || job.jobId === message.jobId)) {
        await sendToSourceTab(job, {
          type: 'DELIVER_GEMINI_ERROR',
          jobId: job.jobId,
          submissionId: job.submissionId,
          error: message.error || 'Đã hủy tác vụ chấm trên Gemini.',
        });
        await clearActiveJob();
        await startNextQueuedJobIfAny();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'ATTACH_FILE_MAIN_WORLD' || message.type === 'ATTACH_IMAGE_MAIN_WORLD') {
    (async () => {
      const tabId = sender.tab?.id;
      const active = inMemoryJob;
      // Read heavy base64 PDF directly from Service Worker RAM — zero IPC round-trip from content script!
      const dataUrl =
        message.attachmentDataUrl ||
        message.imageDataUrl ||
        (active && (!message.jobId || active.jobId === message.jobId)
          ? active.attachmentDataUrl || active.imageDataUrl
          : '');
      const fileName =
        message.fileName ||
        message.attachmentFileName ||
        active?.attachmentFileName ||
        'bai_lam_tron_bo.pdf';
      const mimeType =
        message.mimeType ||
        message.attachmentMimeType ||
        active?.attachmentMimeType ||
        (String(dataUrl || '').startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');

      if (!tabId || !dataUrl) {
        sendResponse({ ok: false, attached: false });
        return;
      }

      const outcome = await attachFileInMainWorld(tabId, dataUrl, fileName, mimeType);
      // Giải phóng ngay chuỗi base64 PDF lớn khỏi RAM sau khi đã gắn xong vào Gemini
      if (outcome?.attached && inMemoryJob) {
        const stripped = stripHeavyAttachmentFields(inMemoryJob);
        await saveActiveJob(stripped);
      }
      sendResponse({ ok: true, ...outcome });
    })().catch((err) => {
      sendResponse({ ok: false, attached: false, error: err?.message || 'exec_failed' });
    });
    return true;
  }
});
