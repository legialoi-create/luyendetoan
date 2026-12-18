const EXT_VERSION = '3.0.0';

function postToPage(type, extra = {}) {
  window.postMessage(
    {
      source: 'NGU_VAN_EXT',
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
  if (!data || typeof data !== 'object' || (data.source !== 'NGU_VAN_APP' && data.source !== 'TOAN_THCS_APP')) {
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

  if (data.type === 'START_GEMINI_SKILL_GRADE') {
    if (!isRuntimeAvailable()) {
      postToPage('JOB_START_FAILED', {
        jobId: data.jobId,
        error:
          'Tiện ích vừa được cập nhật/tải lại. Cô/thầy bấm F5 tải lại trang web này rồi bấm lại nút AI chấm nhé!',
      });
      return;
    }

    const attachmentDataUrl = data.gradingPdfBase64 || data.attachmentDataUrl || data.imageDataUrl || '';
    const attachmentFileName = data.attachmentFileName || data.imageFileName || 'bai_lam_tron_bo.pdf';
    const attachmentMimeType =
      data.attachmentMimeType ||
      (attachmentDataUrl.startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');

    try {
      chrome.runtime.sendMessage(
        {
          type: 'START_GEMINI_JOB',
          payload: {
            jobId: data.jobId,
            submissionId: data.submissionId,
            studentName: data.studentName,
            examTitle: data.examTitle || '',
            mcqScore: data.mcqScore ?? null,
            mcqSummary: data.mcqSummary ?? null,
            geminiUrl: data.geminiUrl,
            skillCommand: data.skillCommand || '@cham-toan-thcs',
            gradingSkillPrompt: data.gradingSkillPrompt || '',
            promptText: data.promptText,
            attachmentDataUrl,
            attachmentFileName,
            attachmentMimeType,
            imageDataUrl: attachmentDataUrl,
            imageFileName: attachmentFileName,
          },
        },
        (response) => {
          if (chrome.runtime.lastError || !response?.ok) {
            postToPage('JOB_START_FAILED', {
              jobId: data.jobId,
              error:
                chrome.runtime.lastError?.message ||
                response?.error ||
                'Không thể khởi động tiện ích Chrome.',
            });
          } else {
            postToPage('JOB_STARTED', {
              jobId: data.jobId,
              queued: Boolean(response?.queued),
              queuePosition: response?.queuePosition || 0,
            });
          }
        }
      );
    } catch (err) {
      postToPage('JOB_START_FAILED', {
        jobId: data.jobId,
        error:
          err instanceof Error && err.message.includes('context invalidated')
            ? 'Tiện ích vừa được tải lại. Cô/thầy bấm F5 tải lại trang web này rồi bấm lại nhé!'
            : err?.message || 'Không gửi được lệnh tới tiện ích Chrome.',
      });
    }
  }
});

if (isRuntimeAvailable()) {
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'DELIVER_GEMINI_RESULT') {
        postToPage('GEMINI_SKILL_RESULT', {
          jobId: message.jobId,
          submissionId: message.submissionId,
          rawText: message.rawText,
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'DELIVER_GEMINI_ERROR') {
        postToPage('GEMINI_SKILL_ERROR', {
          jobId: message.jobId,
          submissionId: message.submissionId,
          error: message.error,
        });
        sendResponse({ ok: true });
      }
    });
  } catch {
    // Ignore stale runtime
  }
}
