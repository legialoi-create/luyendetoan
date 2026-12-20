(function () {
  const OVERLAY_ID = 'toan-thcs-gemini-skill-overlay';
  const HANDLED_JOBS = (window.__toanThcsHandledJobs = window.__toanThcsHandledJobs || new Set());
  const TYPED_JOBS = (window.__toanThcsTypedJobs = window.__toanThcsTypedJobs || new Set());
  const REQUIRED_MATH_QUESTION_IDS = [
    'reading_1',
    'reading_2',
    'reading_3',
    'reading_4',
    'writing_paragraph',
    'writing_essay',
  ];
  let isRunning = false;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isInSidebar(el) {
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(
      el.closest(
        'bard-sidenav, nav, [role="navigation"], [data-test-id*="sidenav"], side-navigation-content, .sidenav, infinite-scroller'
      )
    );
  }

  function isElementVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.display !== 'none' &&
      style.visibility !== 'hidden'
    );
  }

  function showOverlay(text, opts = {}) {
    let box = document.getElementById(OVERLAY_ID);
    if (!box) {
      box = document.createElement('div');
      box.id = OVERLAY_ID;
      box.style.cssText = [
        'position:fixed',
        'right:20px',
        'bottom:20px',
        'z-index:2147483647',
        'max-width:410px',
        'background:#0f172a',
        'color:#f8fafc',
        'border:1px solid #334155',
        'border-radius:14px',
        'padding:14px 16px',
        'box-shadow:0 12px 32px rgba(15,23,42,0.38)',
        'font-family:system-ui,-apple-system,sans-serif',
        'font-size:13px',
        'line-height:1.45',
      ].join(';');
      document.body.appendChild(box);
    }

    box.innerHTML = '';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:700;margin-bottom:4px;color:#93c5fd;';
    title.textContent = opts.title || 'Toán THCS · Tự động chấm Skill (v3.6.0)';
    box.appendChild(title);

    const body = document.createElement('div');
    body.textContent = text;
    box.appendChild(body);

    const actions = Array.isArray(opts.actions) ? opts.actions : [];
    if (actions.length > 0 || opts.onCancel) {
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;';

      for (const act of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = act.label;
        b.style.cssText = act.primary
          ? 'padding:6px 11px;border-radius:8px;border:1px solid #2563eb;background:#2563eb;color:#ffffff;font-size:12px;font-weight:700;cursor:pointer;'
          : 'padding:6px 11px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f8fafc;font-size:12px;font-weight:600;cursor:pointer;';
        b.onclick = act.onClick;
        btnRow.appendChild(b);
      }

      if (opts.onCancel) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = opts.cancelLabel || 'Hủy tự động';
        btn.style.cssText =
          'padding:6px 11px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#cbd5e1;font-size:12px;font-weight:600;cursor:pointer;';
        btn.onclick = opts.onCancel;
        btnRow.appendChild(btn);
      }

      box.appendChild(btnRow);
    }
  }

  function removeOverlay(delayMs = 0) {
    setTimeout(() => {
      const box = document.getElementById(OVERLAY_ID);
      if (box) box.remove();
    }, delayMs);
  }

  function queryAllDeep(selector, root = document) {
    const out = [];
    const visited = new Set();
    const visit = (node) => {
      if (!node || visited.has(node) || !node.querySelectorAll) return;
      visited.add(node);
      try {
        for (const item of node.querySelectorAll(selector)) {
          if (!isInSidebar(item)) out.push(item);
        }
      } catch {
        // Bỏ qua selector không hợp lệ trong shadowRoot
      }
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
  }

  function findComposer() {
    const selectors = [
      'rich-textarea div[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea[aria-label]',
    ];
    for (const sel of selectors) {
      const nodes = queryAllDeep(sel);
      for (const el of nodes) {
        if (isInSidebar(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 15) {
          return el;
        }
      }
    }
    return null;
  }

  function resolveComposerArea(composer) {
    if (!composer) return document.body;
    return (
      composer.closest(
        'input-area-v2, .input-area-container, .input-box-container, .text-input-field, form'
      ) ||
      composer.parentElement?.parentElement?.parentElement ||
      composer.parentElement ||
      document.body
    );
  }

  function hasUploadInProgress(composerArea) {
    if (!composerArea) return false;
    const nodes = queryAllDeep(
      'mat-progress-bar, mat-spinner, [role="progressbar"], .loading-spinner',
      composerArea
    );
    return nodes.some((el) => isElementVisible(el) && !isInSidebar(el));
  }

  function findSendButton(composerArea) {
    const scope = composerArea || document;
    const prioritized = queryAllDeep(
      'button[data-test-id="send-button"], button.send-button, button[aria-label*="Send message"], button[aria-label*="Gửi tin nhắn"]',
      scope
    );
    for (const btn of prioritized) {
      if (!isElementVisible(btn) || isInSidebar(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('stop') || aria.includes('dừng')) continue;
      return btn;
    }

    const candidates = queryAllDeep('button', scope);
    for (const btn of candidates) {
      if (!isElementVisible(btn) || isInSidebar(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const testId = (btn.getAttribute('data-test-id') || '').toLowerCase();
      const cls = (btn.className || '').toLowerCase();
      if (aria.includes('stop') || aria.includes('dừng') || cls.includes('stop-button')) continue;
      if (
        aria.includes('send') ||
        aria.includes('gửi') ||
        testId.includes('send') ||
        cls.includes('send-button')
      ) {
        return btn;
      }
    }
    if (scope !== document) {
      return findSendButton(document);
    }
    return null;
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function isGeminiStreaming() {
    const candidates = Array.from(document.querySelectorAll('button'));
    for (const btn of candidates) {
      if (!isElementVisible(btn) || isInSidebar(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const matTooltip = (btn.getAttribute('mattooltip') || '').toLowerCase();
      const testId = (btn.getAttribute('data-test-id') || '').toLowerCase();
      const cls = (btn.className || '').toLowerCase();
      const iconText = (btn.textContent || '').trim().toLowerCase();
      if (
        aria.includes('stop') ||
        aria.includes('dừng') ||
        matTooltip.includes('stop') ||
        matTooltip.includes('dừng') ||
        testId.includes('stop') ||
        cls.includes('stop-button') ||
        iconText === 'stop' ||
        iconText === 'stop_circle'
      ) {
        return true;
      }
    }
    const spinners = Array.from(
      document.querySelectorAll('[aria-busy="true"][role="progressbar"], .loading-spinner, mat-spinner')
    );
    if (spinners.some((el) => isElementVisible(el) && !isInSidebar(el))) {
      return true;
    }
    return false;
  }

  function getModelResponseElements() {
    const selectors = [
      'model-response',
      'message-content',
      '[data-message-author-role="model"]',
      '.model-response-text',
    ];
    for (const sel of selectors) {
      const found = Array.from(document.querySelectorAll(sel));
      if (found.length > 0) return found;
    }
    return [];
  }

  async function startNewChatIfNeeded() {
    const existingResponses = getModelResponseElements().length;
    const existingUserTurns = document.querySelectorAll('user-query, [data-message-author-role="user"]').length;
    if (existingResponses === 0 && existingUserTurns === 0) {
      return;
    }

    const candidates = Array.from(document.querySelectorAll('button, a'));
    const newChatBtn = candidates.find((el) => {
      if (!isElementVisible(el)) return false;
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      const tooltip = (el.getAttribute('mattooltip') || '').toLowerCase();
      const testId = (el.getAttribute('data-test-id') || '').toLowerCase();
      const txt = (el.textContent || '').trim().toLowerCase();
      const href = (el.getAttribute('href') || '').toLowerCase();
      return (
        aria.includes('new chat') ||
        aria.includes('cuộc trò chuyện mới') ||
        aria.includes('trò chuyện mới') ||
        tooltip.includes('new chat') ||
        tooltip.includes('cuộc trò chuyện mới') ||
        testId.includes('new-chat') ||
        txt === 'new chat' ||
        txt === 'cuộc trò chuyện mới' ||
        (href === '/app' && isInSidebar(el))
      );
    });

    if (newChatBtn) {
      newChatBtn.click();
      for (let i = 0; i < 16; i++) {
        await sleep(250);
        if (
          getModelResponseElements().length === 0 &&
          document.querySelectorAll('user-query, [data-message-author-role="user"]').length === 0
        ) {
          break;
        }
      }
      await sleep(300);
    }
  }

  function collectTextDeep(root) {
    if (!root) return '';
    const chunks = [];

    function walk(node) {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const val = node.nodeValue || '';
        if (val) chunks.push(val);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
        return;
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = (node.tagName || '').toLowerCase();
        const cls = typeof node.className === 'string' ? node.className.toLowerCase() : '';
        if (
          tag === 'script' ||
          tag === 'style' ||
          tag === 'svg' ||
          tag === 'mat-icon' ||
          tag === 'button' ||
          tag === 'model-thoughts' ||
          cls.includes('thoughts-container') ||
          cls.includes('thought-process')
        ) {
          return;
        }
      }

      if (node.shadowRoot && node.tagName && node.tagName.includes('-')) {
        walk(node.shadowRoot);
      }

      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        walk(children[i]);
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = (node.tagName || '').toLowerCase();
        if (tag === 'p' || tag === 'div' || tag === 'li' || tag === 'br' || tag === 'pre' || tag === 'tr') {
          chunks.push('\n');
        }
      }
    }

    walk(root);
    return chunks.join('');
  }

  function repairLatexBackslashes(str) {
    return str.replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\');
  }

  function isValidMathGradingJson(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    if (!Array.isArray(parsed.questions) && !(parsed.scores && typeof parsed.scores === 'object')) {
      return false;
    }
    if (Array.isArray(parsed.questions)) {
      const ids = new Set(
        parsed.questions.map((q) => String(q?.questionId || q?.id || '').trim().toLowerCase())
      );
      const matchedCount = REQUIRED_MATH_QUESTION_IDS.filter((reqId) => ids.has(reqId)).length;
      if (parsed.questions.length >= 6 && matchedCount === 0 && !parsed.scores) {
        return false;
      }
    }
    return true;
  }

  function tryParseGradeJsonSnippet(snippet) {
    if (!snippet || snippet.length < 20) return null;
    const cleaned = snippet
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u00A0\u200B\uFEFF]/g, ' ')
      .replace(/^\s*\/\/.*$/gm, '')
      .trim();
    const latexEscaped = repairLatexBackslashes(cleaned);

    const attempts = [
      cleaned,
      cleaned.replace(/,\s*([}\]])/g, '$1'),
      latexEscaped,
      latexEscaped.replace(/,\s*([}\]])/g, '$1'),
      latexEscaped
        .replace(/:\s*(\d+),(\d+)(\s*[,}\]])/g, ': $1.$2$3')
        .replace(/,\s*([}\]])/g, '$1'),
    ];

    for (const attempt of attempts) {
      try {
        const parsed = JSON.parse(attempt);
        if (isValidMathGradingJson(parsed)) {
          return parsed;
        }
      } catch {
        // Thử phương án chuẩn hóa tiếp theo
      }
    }
    return null;
  }

  function extractBalancedBraceSpans(text) {
    const spans = [];
    const len = text.length;
    const stack = [];
    let inString = false;
    let escaped = false;

    for (let i = 0; i < len; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        stack.push(i);
      } else if (ch === '}' && stack.length > 0) {
        const start = stack.pop();
        if (i - start >= 30) {
          spans.push(text.slice(start, i + 1));
        }
      }
    }
    return spans;
  }

  function extractValidResultJsonObject(text) {
    if (!text || text.length < 30) return null;
    if (!text.includes('"questions"') && !text.includes('"scores"')) return null;

    // 1. Ưu tiên thẻ <GRADING_JSON>...</GRADING_JSON>
    const tagMatches = [];
    const tagRegex = /<GRADING_JSON>\s*([\s\S]*?)<\/GRADING_JSON>/gi;
    let tm;
    while ((tm = tagRegex.exec(text)) !== null) {
      if (tm[1]) tagMatches.push(tm[1].trim());
    }
    for (let i = tagMatches.length - 1; i >= 0; i--) {
      const parsed = tryParseGradeJsonSnippet(tagMatches[i]);
      if (parsed) return parsed;
    }

    // 2. Fallback khối ```json ... ```
    const fenceMatches = [];
    const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRegex.exec(text)) !== null) {
      if (m[1]) fenceMatches.push(m[1].trim());
    }
    for (let i = fenceMatches.length - 1; i >= 0; i--) {
      const parsed = tryParseGradeJsonSnippet(fenceMatches[i]);
      if (parsed) return parsed;
    }

    // 3. Fallback dò cặp ngoặc nhọn cân bằng
    const spans = extractBalancedBraceSpans(text);
    for (let i = spans.length - 1; i >= 0; i--) {
      if (!spans[i].includes('"questions"') && !spans[i].includes('"scores"')) continue;
      const parsed = tryParseGradeJsonSnippet(spans[i]);
      if (parsed) return parsed;
    }

    return null;
  }

  function gatherCandidateTextsFromRoot(root) {
    const texts = [];
    if (!root) return texts;

    const codeNodes = root.querySelectorAll(
      'code-block, pre, code, .code-container, .cm-content, [data-test-id*="code"]'
    );
    for (let i = codeNodes.length - 1; i >= 0; i--) {
      const node = codeNodes[i];
      const deep = collectTextDeep(node).trim();
      if (deep) texts.push(deep);
      const tc = (node.textContent || '').trim();
      if (tc && tc !== deep) texts.push(tc);
    }

    const bodyNodes = root.querySelectorAll('message-content, .model-response-text, .markdown');
    for (let i = bodyNodes.length - 1; i >= 0; i--) {
      const node = bodyNodes[i];
      const deep = collectTextDeep(node).trim();
      if (deep) texts.push(deep);
      const it = (node.innerText || '').trim();
      if (it && it !== deep) texts.push(it);
    }

    const rootDeep = collectTextDeep(root).trim();
    if (rootDeep) texts.push(rootDeep);
    const rootInner = (root.innerText || '').trim();
    if (rootInner && rootInner !== rootDeep) texts.push(rootInner);
    const rootTc = (root.textContent || '').trim();
    if (rootTc && rootTc !== rootDeep && rootTc !== rootInner) texts.push(rootTc);

    return texts;
  }

  function findValidGradeFromResponseOrPage(latestEl) {
    if (latestEl) {
      const localTexts = gatherCandidateTextsFromRoot(latestEl);
      for (const txt of localTexts) {
        const parsed = extractValidResultJsonObject(txt);
        if (parsed) return { parsed, rawSourceText: txt };
      }
    }

    const pageCodeNodes = document.querySelectorAll(
      'immersive-editor, [class*="canvas"], code-block, pre, .cm-content'
    );
    for (let i = pageCodeNodes.length - 1; i >= 0; i--) {
      const node = pageCodeNodes[i];
      const deep = collectTextDeep(node).trim();
      const parsedDeep = extractValidResultJsonObject(deep);
      if (parsedDeep) return { parsed: parsedDeep, rawSourceText: deep };

      const tc = (node.textContent || '').trim();
      const parsedTc = extractValidResultJsonObject(tc);
      if (parsedTc) return { parsed: parsedTc, rawSourceText: tc };
    }

    return null;
  }

  function getComposerText(composer) {
    if (!composer) return '';
    return String(composer.tagName === 'TEXTAREA' ? composer.value || '' : composer.textContent || '');
  }

  function insertTextIntoComposer(composer, text) {
    composer.focus();
    if (composer.tagName === 'TEXTAREA') {
      composer.value = (composer.value || '') + text;
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }

    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(composer);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    const inserted = document.execCommand('insertText', false, text);
    if (!inserted) {
      composer.textContent = (composer.textContent || '') + text;
      composer.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: text,
          inputType: 'insertText',
        })
      );
    }
  }

  async function submitFollowUpMessage(text) {
    const composer = findComposer();
    if (!composer) return false;
    const composerArea = resolveComposerArea(composer);
    insertTextIntoComposer(composer, text);
    await sleep(300);
    const sendBtn = findSendButton(composerArea);
    if (sendBtn && isButtonEnabled(sendBtn)) {
      sendBtn.click();
      return true;
    }
    composer.focus();
    composer.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
      })
    );
    return true;
  }

  async function tryAttachPackageFile(jobId, fileName, mimeType) {
    try {
      const mainRes = await chrome.runtime.sendMessage({
        type: 'ATTACH_FILE_MAIN_WORLD',
        jobId,
        fileName,
        mimeType,
      });
      return Boolean(mainRes?.ok && mainRes?.attached);
    } catch {
      return false;
    }
  }

  async function selectMatchingSkillSuggestionIfOpen(skillCmd) {
    const cleanNeedle = String(skillCmd || '')
      .replace(/^[@/]+/, '')
      .toLowerCase();
    if (!cleanNeedle) return false;

    for (let attempt = 0; attempt < 6; attempt++) {
      const options = Array.from(
        document.querySelectorAll('[role="option"], mat-option, .mention-menu-item, [role="menuitem"]')
      ).filter((el) => isElementVisible(el) && !isInSidebar(el));

      const match = options.find((opt) =>
        (opt.textContent || '').toLowerCase().includes(cleanNeedle)
      );
      if (match) {
        match.click();
        await sleep(350);
        return true;
      }
      await sleep(180);
    }
    return false;
  }

  function waitForMutationOrTick(timeoutMs = 900) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        // Khi DOM phản hồi thay đổi, chờ thêm chút để ổn định rồi kiểm tra
        clearTimeout(debounce);
        debounce = setTimeout(finish, 260);
      });
      let debounce = setTimeout(finish, timeoutMs);
      const timer = setTimeout(finish, timeoutMs);
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
  }

  async function runAutomation(job) {
    if (isRunning || HANDLED_JOBS.has(job.jobId)) return;
    HANDLED_JOBS.add(job.jobId);
    isRunning = true;

    let cancelled = false;
    const onCancel = () => {
      cancelled = true;
      chrome.runtime.sendMessage({
        type: 'CANCEL_GEMINI_JOB',
        jobId: job.jobId,
        error: 'Giáo viên đã hủy thao tác tự động trên Gemini.',
      });
      removeOverlay();
    };

    const deliverParsedResult = async (parsedObj) => {
      if (parsedObj && Array.isArray(parsedObj.questions)) {
        const sumQ = parsedObj.questions.reduce(
          (acc, q) => acc + (typeof q?.score === 'number' ? q.score : Number(q?.score) || 0),
          0
        );
        const rounded = Math.min(10, Math.round(sumQ * 4) / 4);
        if (!parsedObj.scores || typeof parsedObj.scores !== 'object') {
          parsedObj.scores = {};
        }
        parsedObj.scores.rawTotal = Math.round(sumQ * 100) / 100;
        if (typeof parsedObj.scores.total !== 'number') {
          parsedObj.scores.total = rounded;
        }
      }
      const wrappedPayload = `<GRADING_JSON>\n${JSON.stringify(parsedObj, null, 2)}\n</GRADING_JSON>`;
      showOverlay('Đã nhận đủ điểm JSON! Đang tự động đổ về trạng thái Chờ giáo viên xác nhận...', {
        title: 'Hoàn tất chấm bài',
      });
      await chrome.runtime.sendMessage({
        type: 'GEMINI_RESULT_READY',
        jobId: job.jobId,
        rawText: wrappedPayload,
      });
      removeOverlay(2500);
    };

    try {
      showOverlay(
        `Đang mở phiên chat mới trên Gemini cho bài của ${job.studentName || 'học sinh'}...`,
        { onCancel }
      );

      let composer = null;
      for (let i = 0; i < 60 && !cancelled; i++) {
        composer = findComposer();
        if (composer) break;
        await sleep(400);
      }

      if (cancelled) return;
      if (!composer) {
        showOverlay(
          'Không tìm thấy ô nhập chat trên Gemini (có thể chưa đăng nhập Google). Cô/thầy đăng nhập xong rồi tải tệp PDF bài làm lên và gõ lệnh Skill.',
          { title: 'Cần đăng nhập Google Gemini', onCancel, cancelLabel: 'Đóng' }
        );
        return;
      }

      // Luôn mở phiên chat mới để tránh lẫn ngữ cảnh giữa các học sinh
      await startNewChatIfNeeded();
      composer = findComposer() || composer;

      const composerArea = resolveComposerArea(composer);
      const initialResponseCount = getModelResponseElements().length;

      const fileName = job.attachmentFileName || job.imageFileName || 'bai_lam_tron_bo.pdf';
      const mimeType = job.attachmentMimeType || 'application/pdf';

      const rawSkillCmd = String(job.skillCommand || '@cham-toan-thcs').trim();
      const skillCmd = rawSkillCmd || '@cham-toan-thcs';

      // 1. Insert @cham-toan-thcs skill chip & instruction FIRST (prevents + upload menu from stealing focus/closing mention dropdown)
      showOverlay(`Đang chọn Skill ${skillCmd} và nhập hướng dẫn ngắn...`, { onCancel });
      if (!TYPED_JOBS.has(job.jobId)) {
        TYPED_JOBS.add(job.jobId);
        const existingText = getComposerText(composer).trim();
        if (!existingText.includes(skillCmd)) {
          insertTextIntoComposer(composer, `${skillCmd} `);
          await sleep(240);
          await selectMatchingSkillSuggestionIfOpen(skillCmd);
        }
        const mcqHintParts = [];
        if (job.mcqSummary) mcqHintParts.push(`TN máy đối chiếu: ${job.mcqSummary}`);
        if (typeof job.mcqScore === 'number' && Number.isFinite(job.mcqScore)) {
          mcqHintParts.push(`điểm gợi ý ${job.mcqScore}đ`);
        }
        const mcqHint = mcqHintParts.length > 0 ? ` (${mcqHintParts.join(', ')})` : '';
        const singleInstruction =
          `Chấm bài PDF đính kèm (Mục 1–3, PHỤ LỤC A = đề & đáp án gốc, PHỤ LỤC B = bài viết tay HS)${mcqHint}. Phần II Tự luận BẮT BUỘC viết tay — nếu đánh máy hoặc ảnh văn bản đánh máy thì cho 0đ kèm cảnh báo. KHÔNG mở Canvas, KHÔNG chép lại đề; tóm tắt tối đa 3 dòng rồi trả NGAY 1 khối <GRADING_JSON>...</GRADING_JSON> đủ 6 mã chuẩn hóa.`;
        if (!getComposerText(composer).includes('<GRADING_JSON>')) {
          insertTextIntoComposer(composer, singleInstruction);
        }
      }

      await sleep(160);
      if (cancelled) return;

      // 2. Now attach the PDF from Service Worker RAM (menu & focus are cleanly available)
      showOverlay('Đang đính kèm tệp PDF trọn bộ từ bộ nhớ tạm...', { onCancel });
      let attached = await tryAttachPackageFile(job.jobId, fileName, mimeType);
      if (!attached && !cancelled) {
        await sleep(450);
        attached = await tryAttachPackageFile(job.jobId, fileName, mimeType);
      }

      if (cancelled) return;

      const clickSendPrompt = async () => {
        let sendBtn = null;
        for (let i = 0; i < 65 && !cancelled; i++) {
          const uploading = hasUploadInProgress(composerArea);
          sendBtn = findSendButton(composerArea);
          if (!uploading && sendBtn && isButtonEnabled(sendBtn)) break;
          await sleep(140);
        }
        if (cancelled) return;

        if (sendBtn && isButtonEnabled(sendBtn)) {
          sendBtn.click();
        } else {
          composer.focus();
          composer.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
            })
          );
        }
      };

      if (!attached) {
        showOverlay(
          `Chưa tự đính kèm được tệp PDF (${fileName}). Cô/thầy bấm "Thử gắn lại PDF" hoặc kéo thả tệp PDF vào khung chat rồi bấm Gửi — tiện ích vẫn tự kéo điểm JSON về!`,
          {
            onCancel,
            actions: [
              {
                label: 'Thử gắn lại PDF',
                primary: true,
                onClick: async () => {
                  showOverlay('Đang thử gắn lại tệp PDF từ bộ nhớ tạm...', { onCancel });
                  const retried = await tryAttachPackageFile(job.jobId, fileName, mimeType);
                  if (retried) {
                    showOverlay(`Đã gắn PDF & gọi ${skillCmd}. Đang bấm Gửi...`, { onCancel });
                    await clickSendPrompt();
                    showOverlay(
                      `Gemini đang chấm bài bằng ${skillCmd}... Hệ thống sẽ tự động lấy JSON về trạng thái Chờ giáo viên xác nhận.`,
                      { onCancel }
                    );
                  } else {
                    showOverlay(
                      'Vẫn chưa tự gắn được tệp PDF (có thể Gemini vừa đổi giao diện hoặc RAM nền đã giải phóng). Cô/thầy bấm nút "+" -> Tải tệp lên rồi bấm Gửi nhé!',
                      { onCancel }
                    );
                  }
                },
              },
            ],
          }
        );
      } else {
        showOverlay(`Đã gắn PDF & gọi ${skillCmd}. Đang bấm Gửi...`, { onCancel });
        await clickSendPrompt();

        await chrome.runtime.sendMessage({
          type: 'UPDATE_JOB_STAGE',
          jobId: job.jobId,
          stage: 'waiting_for_reply',
          message: `Gemini đang chấm bài bằng ${skillCmd}...`,
        });

        showOverlay(
          `Gemini đang chấm bài bằng ${skillCmd}... Hệ thống sẽ tự động lấy JSON về trạng thái Chờ giáo viên xác nhận.`,
          { onCancel }
        );
      }

      let lastSnapshot = '';
      let lastFailedScanText = '';
      let stableTextTicks = 0;
      let autoPromptedForJson = false;
      let noJsonWarningShown = false;

      for (let tick = 0; tick < 420 && !cancelled; tick++) {
        await waitForMutationOrTick(600);

        const responses = getModelResponseElements();
        if (responses.length === 0 || responses.length <= initialResponseCount) {
          continue;
        }

        const latestEl = responses[responses.length - 1];
        const latestText = (collectTextDeep(latestEl) || latestEl?.innerText || '').trim();
        const streaming = isGeminiStreaming();

        if (latestText && latestText === lastSnapshot) {
          stableTextTicks += 1;
        } else {
          lastSnapshot = latestText;
          lastFailedScanText = '';
          stableTextTicks = 0;
        }

        const hasClosingJsonTag = /<\/GRADING_JSON>/i.test(latestText);
        if (
          latestText.length > 30 &&
          ((!streaming && hasClosingJsonTag && stableTextTicks >= 1) ||
            (!streaming && stableTextTicks >= 2) ||
            stableTextTicks >= 5)
        ) {
          let found = null;
          if (latestText !== lastFailedScanText) {
            found = findValidGradeFromResponseOrPage(latestEl);
            if (!found) lastFailedScanText = latestText;
          }
          if (found) {
            await deliverParsedResult(found.parsed);
            return;
          } else {
            // Auto-nudge Gemini ONCE if it finished answering without the <GRADING_JSON> wrapper
            if (!autoPromptedForJson && !streaming && latestText.length > 150 && stableTextTicks >= 4) {
              autoPromptedForJson = true;
              stableTextTicks = 0;
              showOverlay('Gemini chưa bọc thẻ <GRADING_JSON> — đang tự động nhắc xuất JSON chuẩn...', {
                onCancel,
              });
              const sentNudge = await submitFollowUpMessage(
                'Hãy xuất kết quả chấm trên thành DUY NHẤT 1 khối bọc trong <GRADING_JSON>...</GRADING_JSON> đúng chuẩn hóa (gồm ocr, scores, đủ 6 mã reading_1..4, writing_paragraph, writing_essay với criteria từng câu, summary; thoát dấu \\\\ nếu viết LaTeX, tổng tối đa 10 làm tròn 0.25) để hệ thống lấy điểm về.'
              );
              if (sentNudge) {
                continue;
              }
            }
            if (!noJsonWarningShown && stableTextTicks >= 7) {
              noJsonWarningShown = true;
              showOverlay(
                'Gemini đã trả lời xong nhưng chưa thấy thẻ <GRADING_JSON>...</GRADING_JSON>. Cô/thầy bấm nút dưới để tự nhắc Gemini xuất khối JSON theo đúng chuẩn:',
                {
                  onCancel,
                  actions: [
                    {
                      label: 'Tự nhắc Gemini xuất JSON',
                      primary: true,
                      onClick: async () => {
                        noJsonWarningShown = false;
                        stableTextTicks = 0;
                        showOverlay(
                          'Đang gửi yêu cầu xuất <GRADING_JSON> đủ 6 mã điểm...',
                          { onCancel }
                        );
                        await submitFollowUpMessage(
                          'Hãy xuất kết quả chấm trên thành DUY NHẤT 1 khối bọc trong <GRADING_JSON>...</GRADING_JSON> đúng chuẩn hóa (gồm ocr, scores, đủ 6 mã reading_1..4, writing_paragraph, writing_essay với criteria từng câu, summary; thoát dấu \\\\ nếu viết LaTeX, tổng tối đa 10 làm tròn 0.25) để hệ thống lấy điểm về.'
                        );
                      },
                    },
                    {
                      label: 'Quét lại JSON ngay',
                      primary: false,
                      onClick: async () => {
                        const res = getModelResponseElements();
                        const latest = res[res.length - 1];
                        const retryFound = findValidGradeFromResponseOrPage(latest);
                        if (retryFound) {
                          cancelled = true;
                          await deliverParsedResult(retryFound.parsed);
                        } else {
                          showOverlay(
                            'Vẫn chưa tìm thấy khối JSON hợp lệ trên trang. Hãy bấm "Tự nhắc Gemini xuất JSON" hoặc copy khối JSON dán tay vào ô nhận điểm trên web.',
                            { onCancel }
                          );
                        }
                      },
                    },
                  ],
                }
              );
            }
          }
        }
      }
    } finally {
      isRunning = false;
    }
  }

  // Lắng nghe lệnh đẩy trực tiếp từ background (khi tái sử dụng tab Gemini đang mở)
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'EXECUTE_GEMINI_JOB' && message.job) {
      if (isRunning || HANDLED_JOBS.has(message.job.jobId)) {
        sendResponse({ accepted: false });
        return;
      }
      chrome.runtime.sendMessage({ type: 'CLAIM_ACTIVE_JOB_FOR_TAB' }, (res) => {
        if (!chrome.runtime.lastError && res?.ok && res.job) {
          void runAutomation(res.job);
        }
      });
      sendResponse({ accepted: true });
    }
  });

  // Chủ động nhận tác vụ khi tab Gemini mới tải xong
  let attempts = 0;
  let polling = true;
  const probeTimer = setInterval(() => {
    if (!polling) return;
    attempts += 1;
    chrome.runtime.sendMessage({ type: 'CLAIM_ACTIVE_JOB_FOR_TAB' }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res?.ok && res.job && polling) {
        polling = false;
        clearInterval(probeTimer);
        void runAutomation(res.job);
      } else if (attempts >= 50) {
        polling = false;
        clearInterval(probeTimer);
      }
    });
  }, 150);
})();
