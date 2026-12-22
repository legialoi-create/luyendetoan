const EXT_VERSION = '3.6.0';
const APP_SOURCE = 'TOAN_THCS_APP';
const EXT_SOURCE = 'TOAN_THCS_EXT';

function postToPage(type, extra = {}) {
  window.postMessage(
    {
      source: EXT_SOURCE,
      type,
      version: EXT_VERSION,
      ...extra,
    },
    '*'
  );
}

function isRuntimeAvailable() {
  try {
    return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

if (isRuntimeAvailable()) {
  postToPage('EXTENSION_READY');
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.source !== APP_SOURCE) {
    return;
  }

  if (data.type === 'PING_EXTENSION') {
    if (isRuntimeAvailable()) {
      postToPage('EXTENSION_READY');
    } else {
      postToPage('EXTENSION_STALE');
    }
    return;
  }

  if (data.type === 'CANCEL_MATH_GRADING') {
    if (isRuntimeAvailable()) {
      try {
        chrome.runtime.sendMessage({
          type: 'CANCEL_GEMINI_JOB',
          jobId: data.jobId || undefined,
          error: data.error || 'Đã hủy tác vụ chấm trên Gemini.',
        });
      } catch {
        // Bỏ qua nếu runtime cũ đã bị vô hiệu
      }
    }
    return;
  }

  if (data.type === 'START_MATH_GRADING') {
    if (!isRuntimeAvailable()) {
      const errMsg =
        'Tiện ích vừa được cập nhật/tải lại. Cô/thầy bấm F5 tải lại trang web này rồi bấm lại nút Chấm bằng AI nhé!';
      postToPage('JOB_START_FAILED', { jobId: data.jobId, error: errMsg });
      postToPage('MATH_GRADING_ERROR', {
        jobId: data.jobId,
        submissionId: data.submissionId,
        error: errMsg,
      });
      return;
    }

    const attachmentDataUrl =
      data.attachmentDataUrl || data.gradingPdfBase64 || data.pdfBase64 || '';
    const attachmentFileName =
      data.attachmentFileName || data.fileName || 'bai_lam_tron_bo.pdf';
    const attachmentMimeType =
      data.attachmentMimeType ||
      (String(attachmentDataUrl).startsWith('data:application/pdf')
        ? 'application/pdf'
        : 'image/jpeg');

    try {
      chrome.runtime.sendMessage(
        {
          type: 'START_GEMINI_JOB',
          payload: {
            jobId: data.jobId,
            submissionId: data.submissionId,
            studentName: data.studentName || '',
            examId: data.examId || '',
            examTitle: data.examTitle || '',
            mcqScore: data.mcqScore ?? null,
            mcqSummary: data.mcqSummary ?? null,
            geminiUrl: data.geminiUrl,
            skillCommand: data.skillCommand || '@cham-toan-thcs',
            promptText: data.promptText || '',
            attachmentDataUrl,
            attachmentFileName,
            attachmentMimeType,
          },
        },
        (response) => {
          if (chrome.runtime.lastError || !response?.ok) {
            const failMsg =
              chrome.runtime.lastError?.message ||
              response?.error ||
              'Không thể khởi động tiện ích Chrome Toán THCS.';
            postToPage('JOB_START_FAILED', { jobId: data.jobId, error: failMsg });
            postToPage('MATH_GRADING_ERROR', {
              jobId: data.jobId,
              submissionId: data.submissionId,
              error: failMsg,
            });
          } else {
            postToPage('JOB_STARTED', {
              jobId: data.jobId,
              queued: Boolean(response?.queued),
              queuePosition: response?.queuePosition || 0,
            });
            postToPage('MATH_GRADING_PROGRESS', {
              jobId: data.jobId,
              submissionId: data.submissionId,
              stage: response?.queued ? 'queued' : 'started',
              message: response?.queued
                ? `Đã xếp bài vào hàng đợi (#${response?.queuePosition || 1}).`
                : 'Đã mở tab Gemini và bắt đầu tự động chấm bằng tiện ích Toán THCS.',
            });
          }
        }
      );
    } catch (err) {
      const msg =
        err instanceof Error && err.message.includes('context invalidated')
          ? 'Tiện ích vừa được tải lại. Cô/thầy bấm F5 tải lại trang web này rồi bấm lại nhé!'
          : err?.message || 'Không gửi được lệnh tới tiện ích Chrome Toán THCS.';
      postToPage('JOB_START_FAILED', { jobId: data.jobId, error: msg });
      postToPage('MATH_GRADING_ERROR', {
        jobId: data.jobId,
        submissionId: data.submissionId,
        error: msg,
      });
    }
  }
});

if (isRuntimeAvailable()) {
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'DELIVER_GEMINI_RESULT') {
        postToPage('MATH_GRADING_RESULT', {
          jobId: message.jobId,
          submissionId: message.submissionId,
          rawText: message.rawText,
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'DELIVER_GEMINI_ERROR') {
        postToPage('MATH_GRADING_ERROR', {
          jobId: message.jobId,
          submissionId: message.submissionId,
          error: message.error,
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'DELIVER_GEMINI_PROGRESS') {
        postToPage('MATH_GRADING_PROGRESS', {
          jobId: message.jobId,
          submissionId: message.submissionId,
          stage: message.stage,
          message: message.message,
        });
        sendResponse({ ok: true });
      }
    });
  } catch {
    // Bỏ qua nếu runtime cũ đã bị vô hiệu
  }
}
