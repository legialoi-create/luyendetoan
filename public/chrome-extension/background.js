const JOB_STORAGE_KEY = 'toan_thcs_gemini_job_queue';
const JOB_TTL_MS = 10 * 60 * 1000;
let inMemoryJob = null;
const pendingJobQueue = [];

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
  if (!s || s === '@@cham-ngu-van-thcs' || s === '@cham-ngu-van-thcs') {
    return '@cham-toan-thcs';
  }
  return s;
}

async function saveActiveJob(job) {
  inMemoryJob = job;
  try {
    await chrome.storage.local.set({ [JOB_STORAGE_KEY]: job });
  } catch (err) {
    console.warn('Could not persist job to chrome.storage.local, using in-memory job:', err);
  }
}

async function clearActiveJob() {
  inMemoryJob = null;
  try {
    await chrome.storage.local.remove(JOB_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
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

async function openOrReuseGeminiTab(targetUrl) {
  try {
    const existingTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    if (existingTabs && existingTabs.length > 0 && existingTabs[0].id) {
      const tabId = existingTabs[0].id;
      await chrome.tabs.update(tabId, { url: targetUrl, active: true });
      return tabId;
    }
  } catch {
    // Fallback to creating a new tab
  }
  const createdTab = await chrome.tabs.create({ url: targetUrl, active: true });
  return createdTab.id;
}

async function launchJob(job) {
  inMemoryJob = job;
  const tabId = await openOrReuseGeminiTab(job.targetUrl || 'https://gemini.google.com/app');
  job.geminiTabId = tabId;
  job.stage = 'awaiting_automation';
  await saveActiveJob(job);
  return tabId;
}

async function startNextQueuedJobIfAny() {
  if (pendingJobQueue.length === 0) return;
  const nextJob = pendingJobQueue.shift();
  if (nextJob) {
    try {
      await launchJob(nextJob);
    } catch (err) {
      console.warn('Failed to start queued Gemini job:', err);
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
            // ignore selector mismatch inside shadow root
          }
          const all = node.querySelectorAll('*');
          for (const el of all) {
            if (el.shadowRoot && !isInSidebar(el)) {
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
          'uploader-file-preview, file-preview, [data-test-id*="file-preview"], [data-test-id*="attachment"], .file-preview, .attachment-preview, .attachment-chip, .file-chip, img[src^="blob:"], [data-test-id*="image-preview"], button[aria-label*="Remove"], button[aria-label*="Xóa tệp"], button[aria-label*="Xóa ảnh"]',
          composerArea
        );
        let score = chipNodes.length;
        const areaText = (composerArea.innerText || composerArea.textContent || '').toLowerCase();
        if (cleanBaseName && areaText.includes(cleanBaseName)) {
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

      const waitForAttachmentConfirm = async (beforeScore, timeoutMs = 3500) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (countComposerAttachments() > beforeScore) {
            // Wait for upload progress bar/spinner inside composer to settle
            const uploadStart = Date.now();
            while (hasUploadProgressInComposer() && Date.now() - uploadStart < 10000) {
              await sleep(300);
            }
            await sleep(250);
            return true;
          }
          await sleep(250);
        }
        return false;
      };

      // Parse dataUrl into File & DataTransfer
      const parts = String(rawUrl).split(',');
      const mimeMatch = (parts[0] || '').match(/:(.*?);/);
      const mime = explicitMime || (mimeMatch ? mimeMatch[1] : 'application/pdf');
      const bstr = atob(parts[1] || '');
      const u8 = new Uint8Array(bstr.length);
      for (let i = 0; i < bstr.length; i++) u8[i] = bstr.charCodeAt(i);
      const file = new File([u8], targetName, { type: mime });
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

      // For images only: MAIN-world paste is quick & reliable
      if (!isPdf) {
        composer.focus();
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        composer.dispatchEvent(pasteEvt);
        if (await waitForAttachmentConfirm(before, 1800)) {
          return { attached: true, via: 'main_paste' };
        }
      }

      // Strategy 1 (Primary for PDF & Files): Find or reveal <input type="file"> WITHOUT opening OS file picker
      let input = pickBestFileInput();
      if (!input) {
        const origInputClick = HTMLInputElement.prototype.click;
        HTMLInputElement.prototype.click = function interceptedInputClick() {
          // Suppress native OS file chooser dialog while triggering Gemini's upload trigger
          window.__geminiInterceptedFileInput = this;
          return undefined;
        };

        try {
          window.__geminiInterceptedFileInput = null;
          const uploadTriggers = queryAllDeep(
            'button[aria-label*="Add"], button[aria-label*="Thêm"], button[aria-label*="Upload"], button[aria-label*="Tải"], button[mattooltip*="Add"], button[mattooltip*="Upload"], [data-test-id*="upload"], [data-test-id*="add-file"], .upload-card-button',
            composerArea
          ).filter((el) => isVisible(el) && !isInSidebar(el));

          for (const btn of uploadTriggers) {
            btn.click();
            await sleep(320);

            input = window.__geminiInterceptedFileInput || pickBestFileInput();
            if (input) break;

            // If clicking '+' opened a menu, click the "Upload files" / "Tải tệp" menu item
            const menuItems = queryAllDeep(
              '[role="menuitem"], .mat-mdc-menu-item, .cdk-overlay-pane button, .cdk-overlay-pane [role="option"]'
            ).filter((el) => isVisible(el) && !isInSidebar(el));

            const fileMenuItem = menuItems.find((m) => {
              const txt = `${m.textContent || ''} ${m.getAttribute('aria-label') || ''}`.toLowerCase();
              return (
                txt.includes('upload') ||
                txt.includes('tải tệp') ||
                txt.includes('tải lên') ||
                txt.includes('from computer') ||
                txt.includes('từ máy tính') ||
                txt.includes('file')
              );
            });

            if (fileMenuItem) {
              fileMenuItem.click();
              await sleep(350);
              input = window.__geminiInterceptedFileInput || pickBestFileInput();
              if (input) break;
            }
          }
        } finally {
          HTMLInputElement.prototype.click = origInputClick;
          delete window.__geminiInterceptedFileInput;
        }
      }

      if (input) {
        try {
          input.files = dt.files;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          if (await waitForAttachmentConfirm(before, 3800)) {
            return { attached: true, via: 'main_file_input' };
          }
        } catch {
          // Proceed to Drag & Drop fallback below
        }
      }

      // Strategy 2: Full dragenter -> dragover -> drop sequence onto Gemini dropzone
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
              // ignore readonly dataTransfer
            }
          }
          zone.dispatchEvent(evt);
          await sleep(80);
        }
        if (await waitForAttachmentConfirm(before, 2200)) {
          return { attached: true, via: 'main_dropzone' };
        }
      }

      // Fallback confirmation check if input was accepted silently
      if (input && input.files && input.files.length > 0 && countComposerAttachments() > 0) {
        return { attached: true, via: 'main_file_input_chip' };
      }

      return { attached: false, reason: 'no_composer_attachment_detected' };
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

      const attachmentDataUrl = payload.gradingPdfBase64 || payload.attachmentDataUrl || payload.imageDataUrl || '';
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
        targetUrl,
        skillCommand: normalizeSkillCommand(payload.skillCommand),
        gradingSkillPrompt: payload.gradingSkillPrompt || '',
        promptText: payload.promptText || '',
        attachmentDataUrl,
        attachmentFileName,
        attachmentMimeType,
        imageDataUrl: attachmentDataUrl,
        imageFileName: attachmentFileName,
        sourceTabId,
        sourceFrameId,
        geminiTabId: null,
        stage: 'queued',
        createdAt: Date.now(),
      };

      const currentActive = await getActiveJob();
      if (currentActive && currentActive.stage !== 'completed') {
        pendingJobQueue.push(job);
        sendResponse({ ok: true, queued: true, queuePosition: pendingJobQueue.length });
        return;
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
        sendResponse({ ok: true, job: claimed });
        return;
      }

      sendResponse({ ok: true, job });
    })();
    return true;
  }

  if (message.type === 'UPDATE_JOB_STAGE') {
    (async () => {
      const job = await getActiveJob();
      if (job && job.jobId === message.jobId) {
        await saveActiveJob({ ...job, stage: message.stage });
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

      if (job.sourceTabId) {
        const resultMsg = {
          type: 'DELIVER_GEMINI_RESULT',
          jobId: job.jobId,
          submissionId: job.submissionId,
          rawText: message.rawText,
        };
        let delivered = false;
        try {
          await chrome.tabs.sendMessage(
            job.sourceTabId,
            resultMsg,
            typeof job.sourceFrameId === 'number' ? { frameId: job.sourceFrameId } : undefined
          );
          delivered = true;
        } catch (err) {
          console.warn('Primary frame delivery failed, retrying all frames:', err);
        }

        if (!delivered) {
          try {
            await chrome.tabs.sendMessage(job.sourceTabId, resultMsg);
            delivered = true;
          } catch (fallbackErr) {
            console.warn('Could not deliver result to source tab:', fallbackErr);
          }
        }

        if (delivered) {
          try {
            await chrome.tabs.update(job.sourceTabId, { active: true });
          } catch {
            // Ignore tab focus error
          }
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
        if (job.sourceTabId) {
          try {
            await chrome.tabs.sendMessage(
              job.sourceTabId,
              {
                type: 'DELIVER_GEMINI_ERROR',
                jobId: job.jobId,
                submissionId: job.submissionId,
                error: message.error || 'Đã hủy tác vụ chấm trên Gemini.',
              },
              typeof job.sourceFrameId === 'number' ? { frameId: job.sourceFrameId } : undefined
            );
          } catch {
            // Ignore closed source tab
          }
        }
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
      const dataUrl = message.attachmentDataUrl || message.imageDataUrl;
      const fileName = message.fileName || message.attachmentFileName || 'bai_lam_tron_bo.pdf';
      const mimeType =
        message.mimeType ||
        message.attachmentMimeType ||
        (String(dataUrl || '').startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');

      if (!tabId || !dataUrl) {
        sendResponse({ ok: false, attached: false });
        return;
      }

      const outcome = await attachFileInMainWorld(tabId, dataUrl, fileName, mimeType);
      // Immediately drop bulky base64 PDF payload from RAM and chrome.storage.local after attaching
      const active = await getActiveJob();
      if (active && outcome?.attached) {
        await saveActiveJob(stripHeavyAttachmentFields(active));
      }
      sendResponse({ ok: true, ...outcome });
    })().catch((err) => {
      sendResponse({ ok: false, attached: false, error: err?.message || 'exec_failed' });
    });
    return true;
  }
});
