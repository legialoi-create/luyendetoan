import mammoth from 'mammoth';
import type { ExamQuestion, QuestionId } from '../../src/types.js';
import { QUESTION_DEFINITIONS } from '../../src/types.js';
import { createAiClientForKey, getGeminiApiKeys } from './geminiGrading.js';
import {
  extractTextWithOmmlFromDocxBuffer,
  normalizePlainMathOutsideDelimiters,
} from './ommlToLatex.js';
import {
  detectDeclaredExamCount,
  extractQuestionsFromExamText,
  splitExamsFromLinesDeterministic,
} from '../../src/lib/docxClientParser.js';

const GEMINI_DOC_MODEL = 'gemini-4-hydrogen';

export interface AiQuotaCooldownInfo {
  quotaExhausted: boolean;
  isAuthOrKeyError: boolean;
  httpStatus: number;
  retryAtIso: string | null;
  retryAtDisplay: string | null;
  retryAfterText: string | null;
  reason: string;
}

export class DocSplitterAiError extends Error {
  readonly cooldown: AiQuotaCooldownInfo;
  constructor(cooldown: AiQuotaCooldownInfo) {
    super(cooldown.reason);
    this.name = 'DocSplitterAiError';
    this.cooldown = cooldown;
  }
}

let cachedDocSplitterCooldown: AiQuotaCooldownInfo | null = null;

export function getDocSplitterAiCooldown(): AiQuotaCooldownInfo | null {
  if (!cachedDocSplitterCooldown) return null;
  if (cachedDocSplitterCooldown.retryAtIso) {
    const retryMs = Date.parse(cachedDocSplitterCooldown.retryAtIso);
    if (Number.isFinite(retryMs) && Date.now() >= retryMs) {
      cachedDocSplitterCooldown = null;
      return null;
    }
  }
  return cachedDocSplitterCooldown;
}

export interface ParsedExamEntry {
  examNumber: number;
  id: string;
  title: string;
  fullText: string;
  readingPassage: string;
  questions: ExamQuestion[];
  rubricText: string;
  hasRubric: boolean;
  isValid: boolean;
  warnings: string[];
}

export interface WordParseResult {
  declaredExamCountInTitle: number | null;
  exams: ParsedExamEntry[];
  warnings: string[];
  rawTextLength: number;
  analysisMode: 'ai' | 'fallback';
  aiSummary: string;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Convert mammoth HTML to structured plain text while preserving tables,
 * poem line breaks, indentation, footnotes, and paragraph spacing.
 */
function htmlToStructuredText(html: string): string {
  let text = html;

  // Convert table rows to pipe-separated readable rows so rubric tables stay intact
  text = text.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, rowContent: string) => {
    const cells: string[] = [];
    const cellRegex = /<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
    let m: RegExpExecArray | null;
    while ((m = cellRegex.exec(rowContent)) !== null) {
      const cellText = decodeHtmlEntities(
        m[1]
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/p>/gi, '\n')
          .replace(/<[^>]+>/g, '')
      )
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n')
        .trim();
      cells.push(cellText);
    }
    return '\n' + cells.join(' | ') + '\n';
  });

  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|blockquote|table)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');

  text = decodeHtmlEntities(text);

  const lines = text.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/g, ''));
  const normalized: string[] = [];
  let emptyRun = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      emptyRun += 1;
      if (emptyRun <= 1) {
        normalized.push('');
      }
    } else {
      emptyRun = 0;
      normalized.push(line);
    }
  }
  return normalized.join('\n').trim();
}

function parseScoreFromText(text: string, fallback: number): number {
  const m = text.match(/\(?\s*(\d+(?:[.,]\d+)?)\s*(?:điểm|đ)\s*\)?/i);
  if (!m) return fallback;
  const val = parseFloat(m[1].replace(',', '.'));
  if (!Number.isFinite(val) || val <= 0 || val > 10) return fallback;
  return val;
}

interface AiDocSplitResponse {
  declaredExamCountInTitle: number;
  summary: string;
  warnings: string[];
  exams: Array<{
    examNumber: number;
    title: string;
    examStartLine: number;
    examEndLine: number;
    rubricStartLine: number;
    rubricEndLine: number;
    warnings: string[];
  }>;
}

function formatVnDateOnly(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function formatVnClockDisplay(targetMs: number, nowMs: number): string {
  const timeStr = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(targetMs));
  const dateStr = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(targetMs));

  const todayVn = formatVnDateOnly(nowMs);
  const tomorrowVn = formatVnDateOnly(nowMs + 24 * 60 * 60 * 1000);
  const targetVn = formatVnDateOnly(targetMs);

  if (targetVn === todayVn) {
    return `${timeStr} hôm nay (${dateStr}, giờ VN)`;
  }
  if (targetVn === tomorrowVn) {
    return `${timeStr} ngày mai (${dateStr}, giờ VN)`;
  }
  return `${timeStr} ngày ${dateStr} (giờ VN)`;
}

function formatDurationVi(ms: number): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  if (totalSec < 60) {
    return `khoảng ${totalSec} giây`;
  }
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin < 60) {
    return `khoảng ${totalMin} phút`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `khoảng ${hours} giờ ${mins} phút` : `khoảng ${hours} giờ`;
}

function getNextPacificMidnightMs(nowMs: number): number {
  const pacDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
  const [yStr, mStr, dStr] = pacDateStr.split('-');
  const nextUtcMidnight = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1));
  const ny = nextUtcMidnight.getUTCFullYear();
  const nm = nextUtcMidnight.getUTCMonth();
  const nd = nextUtcMidnight.getUTCDate();

  // Guess 08:01 UTC (00:01 PST) and adjust by -1h if Pacific is in PDT (UTC-7)
  let candidate = Date.UTC(ny, nm, nd, 8, 1, 0);
  const pacHourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    hour12: false,
  }).format(new Date(candidate));
  if (Number(pacHourStr) === 1) {
    candidate -= 60 * 60 * 1000;
  }
  if (candidate <= nowMs) {
    candidate += 24 * 60 * 60 * 1000;
  }
  return candidate;
}

function extractRetryDelayMs(rawErrorText: string): number | null {
  const minSecMatch = rawErrorText.match(/retry\s+in\s+(\d+)\s*m(?:in(?:ute)?s?)?\s*(?:(\d+(?:\.\d+)?)\s*s)?/i);
  if (minSecMatch) {
    const mins = parseInt(minSecMatch[1], 10);
    const secs = minSecMatch[2] ? parseFloat(minSecMatch[2]) : 0;
    const total = (mins * 60 + secs) * 1000;
    if (Number.isFinite(total) && total > 0) return Math.ceil(total);
  }
  const secMatch =
    rawErrorText.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i) ||
    rawErrorText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (secMatch) {
    const secs = parseFloat(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs * 1000);
  }
  return null;
}

export function classifyDocSplitterError(err: unknown): AiQuotaCooldownInfo {
  const nowMs = Date.now();
  const msg = err instanceof Error ? err.message : String(err || '');
  let serialized = msg;
  try {
    serialized = `${msg} ${JSON.stringify(err)}`;
  } catch {
    // ignore circular error object
  }

  if (/API_KEY_INVALID|PERMISSION_DENIED|Chưa cấu hình GEMINI_API_KEY|401|403/i.test(serialized)) {
    return {
      quotaExhausted: false,
      isAuthOrKeyError: true,
      httpStatus: 400,
      retryAtIso: null,
      retryAtDisplay: null,
      retryAfterText: null,
      reason:
        'Chưa có khóa GEMINI_API_KEY hợp lệ trên máy chủ để AI tách đề. Vui lòng kiểm tra Settings > Secrets.',
    };
  }

  const explicitDelayMs = extractRetryDelayMs(serialized);

  if (/503|UNAVAILABLE|high demand|overloaded|service unavailable/i.test(serialized)) {
    const delayMs = explicitDelayMs ?? 3 * 60 * 1000;
    const retryAtMs = nowMs + delayMs;
    const retryAtDisplay = formatVnClockDisplay(retryAtMs, nowMs);
    const retryAfterText = formatDurationVi(delayMs);
    return {
      quotaExhausted: true,
      isAuthOrKeyError: false,
      httpStatus: 503,
      retryAtIso: new Date(retryAtMs).toISOString(),
      retryAtDisplay,
      retryAfterText,
      reason: `AI gemini-4-hydrogen đang quá tải tạm thời (503). Có thể dùng AI tách đề lại sau ${retryAfterText} (vào lúc ${retryAtDisplay}).`,
    };
  }

  const isDailyQuota = /PerDay|RPD|GenerateRequestsPerDay|RequestsPerDay|limit:\s*0|free_tier/i.test(
    serialized
  );
  if (isDailyQuota) {
    const retryAtMs = getNextPacificMidnightMs(nowMs);
    const retryAtDisplay = formatVnClockDisplay(retryAtMs, nowMs);
    const retryAfterText = formatDurationVi(retryAtMs - nowMs);
    return {
      quotaExhausted: true,
      isAuthOrKeyError: false,
      httpStatus: 429,
      retryAtIso: new Date(retryAtMs).toISOString(),
      retryAtDisplay,
      retryAfterText,
      reason: `AI đã hết lượt tách đề miễn phí trong ngày (429). Hệ thống sẽ mở lại lượt AI vào lúc ${retryAtDisplay} (${retryAfterText} nữa).`,
    };
  }

  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests/i.test(serialized)) {
    const isPerMinute = /TokensPerMinute|TPM|InputTokensPerMinute|OutputTokensPerMinute|RequestsPerMinute|RPM/i.test(
      serialized
    );
    const delayMs = explicitDelayMs ?? (isPerMinute ? 65 * 1000 : 2 * 60 * 1000);
    const retryAtMs = nowMs + delayMs;
    const retryAtDisplay = formatVnClockDisplay(retryAtMs, nowMs);
    const retryAfterText = formatDurationVi(delayMs);
    const dailyResetMs = getNextPacificMidnightMs(nowMs);
    const dailyResetDisplay = formatVnClockDisplay(dailyResetMs, nowMs);
    const suffix = explicitDelayMs || isPerMinute
      ? ''
      : ` Nếu sau giờ trên vẫn báo hết lượt thì tài khoản đã chạm hạn mức ngày và sẽ mở lại lúc ${dailyResetDisplay}.`;

    return {
      quotaExhausted: true,
      isAuthOrKeyError: false,
      httpStatus: 429,
      retryAtIso: new Date(retryAtMs).toISOString(),
      retryAtDisplay,
      retryAfterText,
      reason: `AI tạm hết lượt gọi để tách đề (429). Có thể dùng AI tách lại sau ${retryAfterText} (từ ${retryAtDisplay}).${suffix}`,
    };
  }

  const fallbackDelayMs = 60 * 1000;
  const retryAtMs = nowMs + fallbackDelayMs;
  const retryAtDisplay = formatVnClockDisplay(retryAtMs, nowMs);
  const retryAfterText = formatDurationVi(fallbackDelayMs);
  return {
    quotaExhausted: true,
    isAuthOrKeyError: false,
    httpStatus: 503,
    retryAtIso: new Date(retryAtMs).toISOString(),
    retryAtDisplay,
    retryAfterText,
    reason: `AI tạm thời gián đoạn khi tách đề (${msg.slice(0, 120) || 'lỗi kết nối'}). Có thể thử tách lại sau ${retryAfterText} (lúc ${retryAtDisplay}).`,
  };
}

function stripJsonCodeFence(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Use Gemini AI (Interactions API) to analyze the numbered Word document lines
 * and return exact line boundaries for every exam and its corresponding rubric/answer key.
 * Slicing the original lines guarantees 100% verbatim preservation with zero paraphrasing.
 */
async function analyzeDocxWithGemini(
  lines: string[],
  fallbackDeclaredCount: number | null
): Promise<WordParseResult | null> {
  let apiKeys: string[];
  try {
    apiKeys = getGeminiApiKeys();
  } catch (err) {
    throw new DocSplitterAiError(classifyDocSplitterError(err));
  }

  const numberedDoc = lines.map((line, idx) => `L${idx + 1}: ${line}`).join('\n');

  const prompt = `Bạn là chuyên gia phân tích cấu trúc đề thi môn Toán THCS (Việt Nam).
Dưới đây là toàn bộ nội dung trích xuất từ tệp Word (.docx) của giáo viên (các công thức Word Equation OMML đã được chuẩn hóa sẵn sang LaTeX dạng $...$ và $$...$$), mỗi dòng được đánh số L1 đến L${lines.length}.

NHIỆM VỤ:
Hãy đọc toàn bộ tài liệu và XÁC ĐỊNH CHÍNH XÁC PHẠM VI DÒNG (examStartLine..examEndLine và rubricStartLine..rubricEndLine) để tách từng ĐỀ ÔN LUYỆN / ĐỀ THI và HƯỚNG DẪN CHẤM / ĐÁP ÁN tương ứng.

QUY TẮC NGHIÊM NGẶT:
1. Bỏ qua phần lý thuyết / đề cương ôn tập chung ở đầu tài liệu (nếu có); chỉ tách các ĐỀ THỰC TẾ.
2. Không tự bịa thêm đề hoặc đáp án không có trong tài liệu.
3. Đề và Đáp án / Hướng dẫn chấm có thể nằm xen kẽ (Đề 1 -> Đáp án/Hướng dẫn chấm 1 -> Đề 2 -> Đáp án 2...) HOẶC nằm tách riêng (tất cả Đề 1..N trước, sau đó mới tới phần Đáp án / Hướng dẫn chấm cho Đề 1..N), hoặc chỉ có 1 đề kèm 1 đáp án. Hãy ghép ĐÚNG Đáp án / Hướng dẫn chấm với ĐÚNG số đề tương ứng!
4. examStartLine..examEndLine phải bao trọn NGUYÊN VĂN đề thi (tiêu đề đề, Phần I Trắc nghiệm / Cơ bản, dữ kiện bài toán, công thức LaTeX $...$ / $$...$$, tất cả câu hỏi, thang điểm, Phần II Tự luận) và KHÔNG lẫn phần Hướng dẫn chấm / Đáp án vào đề thi.
5. rubricStartLine..rubricEndLine phải bao trọn NGUYÊN VĂN Hướng dẫn chấm / Đáp án / Biểu điểm / Lời giải chuẩn của đề đó (kể cả các dòng bảng biểu có dấu | và công thức toán LaTeX). Nếu một đề KHÔNG có hướng dẫn chấm trong tệp, đặt rubricStartLine = 0 và rubricEndLine = 0.
6. Nếu tiêu đề hoặc lời giới thiệu tài liệu ghi số lượng đề (ví dụ "Bộ 8 đề ôn luyện...") hãy ghi vào declaredExamCountInTitle (nếu không ghi thì đặt 0). Nếu số lượng ghi ở tiêu đề khác với số đề thực tế, ghi rõ cảnh báo vào mảng warnings.
7. Đánh số examNumber theo đúng thứ tự thực tế trong tài liệu (1, 2, 3...).

=== NỘI DUNG TỆP WORD ĐÃ ĐÁNH SỐ DÒNG (TỔNG ${lines.length} DÒNG) ===
${numberedDoc}`;

  let rawOutputText = '';
  let lastDocErr: unknown;
  for (const key of apiKeys) {
    const ai = createAiClientForKey(key);
    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_DOC_MODEL,
        input: prompt,
        store: false,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              declaredExamCountInTitle: {
                type: 'integer',
                description: 'Số lượng đề ghi trên tiêu đề tài liệu (0 nếu không nêu rõ).',
              },
              summary: {
                type: 'string',
                description: 'Tóm tắt ngắn gọn bằng tiếng Việt về cấu trúc tài liệu và kết quả tách.',
              },
              warnings: {
                type: 'array',
                items: { type: 'string' },
              },
              exams: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    examNumber: { type: 'integer' },
                    title: { type: 'string' },
                    examStartLine: { type: 'integer' },
                    examEndLine: { type: 'integer' },
                    rubricStartLine: { type: 'integer' },
                    rubricEndLine: { type: 'integer' },
                    warnings: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                  required: [
                    'examNumber',
                    'title',
                    'examStartLine',
                    'examEndLine',
                    'rubricStartLine',
                    'rubricEndLine',
                    'warnings',
                  ],
                },
              },
            },
            required: ['declaredExamCountInTitle', 'summary', 'warnings', 'exams'],
          },
        },
      });
      rawOutputText = (interaction.output_text || '').trim();
      lastDocErr = undefined;
      break;
    } catch (err) {
      lastDocErr = err;
      const msg = err instanceof Error ? err.message : String(err || '');
      if (!/429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|quota|rate.?limit|too many requests/i.test(msg)) {
        const cooldown = classifyDocSplitterError(err);
        cachedDocSplitterCooldown = cooldown;
        throw new DocSplitterAiError(cooldown);
      }
    }
  }
  if (lastDocErr) {
    const cooldown = classifyDocSplitterError(lastDocErr);
    cachedDocSplitterCooldown = cooldown;
    throw new DocSplitterAiError(cooldown);
  }

  cachedDocSplitterCooldown = null;

  let parsed: AiDocSplitResponse;
  try {
    parsed = JSON.parse(stripJsonCodeFence(rawOutputText || '{}')) as AiDocSplitResponse;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.exams) || parsed.exams.length === 0) {
    return null;
  }

  const totalLines = lines.length;
  const usedNumbers = new Set<number>();
  const exams: ParsedExamEntry[] = [];
  const docWarnings: string[] = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
    : [];

  for (let idx = 0; idx < parsed.exams.length; idx++) {
    const item = parsed.exams[idx];
    let examNum = Number(item.examNumber);
    if (!Number.isInteger(examNum) || examNum < 1 || examNum > 50 || usedNumbers.has(examNum)) {
      examNum = idx + 1;
      while (usedNumbers.has(examNum)) examNum += 1;
    }
    usedNumbers.add(examNum);

    const eStart = Math.max(1, Math.min(totalLines, Math.floor(Number(item.examStartLine) || 1)));
    const eEnd = Math.max(eStart, Math.min(totalLines, Math.floor(Number(item.examEndLine) || eStart)));
    const examText = lines.slice(eStart - 1, eEnd).join('\n').trim();
    if (examText.length < 60) {
      continue;
    }

    let rubricText = '';
    const rStart = Math.floor(Number(item.rubricStartLine) || 0);
    const rEnd = Math.floor(Number(item.rubricEndLine) || 0);
    if (rStart >= 1 && rStart <= totalLines && rEnd >= rStart) {
      const clampedREnd = Math.min(totalLines, rEnd);
      rubricText = lines.slice(rStart - 1, clampedREnd).join('\n').trim();
    }

    const { readingPassage, questions } = extractQuestionsFromExamText(examText);
    const hasRubric = rubricText.length >= 30;
    const examWarnings: string[] = Array.isArray(item.warnings)
      ? item.warnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
      : [];

    if (!hasRubric) {
      examWarnings.push(`Đề ${examNum} chưa tìm thấy Hướng dẫn chấm tương ứng trong tệp Word.`);
    }

    const cleanTitle =
      (item.title || '').trim() || `Đề ôn luyện số ${String(examNum).padStart(2, '0')}`;

    exams.push({
      examNumber: examNum,
      id: `de-${String(examNum).padStart(2, '0')}`,
      title: cleanTitle,
      fullText: examText,
      readingPassage,
      questions,
      rubricText,
      hasRubric,
      isValid: examText.length >= 60,
      warnings: examWarnings,
    });
  }

  if (exams.length === 0) {
    return null;
  }

  exams.sort((a, b) => a.examNumber - b.examNumber);

  const aiDeclared =
    Number.isInteger(parsed.declaredExamCountInTitle) && parsed.declaredExamCountInTitle > 0
      ? parsed.declaredExamCountInTitle
      : fallbackDeclaredCount;

  if (aiDeclared !== null && aiDeclared !== exams.length) {
    const mismatchMsg = `Mâu thuẫn số lượng đề: Tiêu đề tài liệu ghi ${aiDeclared} đề nhưng AI trích xuất được ${exams.length} đề thực tế.`;
    if (!docWarnings.some((w) => w.includes(String(aiDeclared)))) {
      docWarnings.push(mismatchMsg);
    }
  }

  return {
    declaredExamCountInTitle: aiDeclared,
    exams,
    warnings: docWarnings,
    rawTextLength: lines.join('\n').length,
    analysisMode: 'ai',
    aiSummary:
      (parsed.summary || '').trim() ||
      `AI đã phân tích và tách nguyên văn ${exams.length} đề ôn luyện cùng ${exams.filter((e) => e.hasRubric).length} hướng dẫn chấm.`,
  };
}

/**
 * Deterministic fallback parser when Gemini API is unavailable.
 */
function parseExamsWithRegexFallback(
  lines: string[],
  declaredExamCountInTitle: number[],
  baseWarnings: string[]
): WordParseResult {
  const res = splitExamsFromLinesDeterministic(lines, 7, 'de-toan.docx', baseWarnings);
  const declared = declaredExamCountInTitle[0] ?? res.declaredExamCountInTitle;
  return {
    declaredExamCountInTitle: declared,
    exams: res.exams.map((e) => ({
      examNumber: e.examNumber,
      id: e.id,
      title: e.title,
      fullText: e.fullText,
      readingPassage: e.readingPassage,
      questions: e.questions,
      rubricText: e.rubricText,
      hasRubric: e.hasRubric,
      isValid: e.isValid,
      warnings: e.warnings,
    })),
    warnings: res.warnings,
    rawTextLength: lines.join('\n').length,
    analysisMode: 'fallback',
    aiSummary: `Trích xuất theo cấu trúc tiêu đề được ${res.exams.length} đề và ${res.exams.filter((e) => e.hasRubric).length} hướng dẫn chấm.`,
  };
}

/**
 * Primary Word (.docx) importer: parses native Word document XML directly via JSZip + XMLParser
 * so every Word Equation (OMML <m:oMath> / <m:oMathPara>) is converted cleanly into LaTeX
 * ($...$ / $$...$$), then invokes Gemini AI to separate exams and rubrics by line boundaries.
 */
export async function parseExamsFromDocx(buffer: Buffer): Promise<WordParseResult> {
  const baseWarnings: string[] = [];
  let structuredText = '';
  let ommlCount = 0;

  try {
    const ommlRes = await extractTextWithOmmlFromDocxBuffer(buffer);
    if (ommlRes.usedXmlParser && ommlRes.text.trim().length > 0) {
      structuredText = ommlRes.text;
      ommlCount = ommlRes.ommlCount;
    }
  } catch {
    // Fall through to mammoth fallback
  }

  if (!structuredText) {
    const htmlResult = await mammoth.convertToHtml({ buffer });
    structuredText = normalizePlainMathOutsideDelimiters(htmlToStructuredText(htmlResult.value || ''));

    if (htmlResult.messages.length > 0) {
      const seriousWarnings = htmlResult.messages
        .filter((msg) => msg.type === 'warning' || msg.type === 'error')
        .slice(0, 5);
      for (const w of seriousWarnings) {
        baseWarnings.push(`Lưu ý đọc định dạng Word: ${w.message}`);
      }
    }
  }

  const declaredCount = detectDeclaredExamCount(structuredText);

  if (!structuredText || structuredText.length < 80) {
    return {
      declaredExamCountInTitle: declaredCount,
      exams: [],
      warnings: ['Tệp Word không có nội dung văn bản đọc được hoặc tệp bị trống.'],
      rawTextLength: structuredText.length,
      analysisMode: 'fallback',
      aiSummary: '',
    };
  }

  const lines = structuredText.split('\n');
  const ommlNote =
    ommlCount > 0
      ? ` Đã đọc trực tiếp ${ommlCount} công thức Word Equation (OMML) và chuẩn hóa sang LaTeX.`
      : '';

  // Step 1: Run AI-powered verbatim splitting; surface quota/cooldown error instead of silently masking it
  const aiResult = await analyzeDocxWithGemini(lines, declaredCount);
  if (aiResult && aiResult.exams.length > 0) {
    aiResult.warnings = [...baseWarnings, ...aiResult.warnings];
    aiResult.aiSummary = `${aiResult.aiSummary}${ommlNote}`.trim();
    return aiResult;
  }

  // Step 2: Only if AI returned empty structure without error, fall back to regex structure detection
  const fallbackRes = parseExamsWithRegexFallback(
    lines,
    declaredCount !== null ? [declaredCount] : [],
    baseWarnings
  );
  fallbackRes.aiSummary = `${fallbackRes.aiSummary}${ommlNote}`.trim();
  return fallbackRes;
}

interface AiPdfExtractedExamResponse {
  declaredExamCountInTitle: number;
  summary: string;
  warnings: string[];
  exams: Array<{
    examNumber: number;
    title: string;
    fullText: string;
    rubricText: string;
    warnings: string[];
  }>;
}

/**
 * Primary PDF (.pdf) importer using @google/genai Interactions API:
 * extracts verbatim exam text & rubrics and standardizes EVERY mathematical equation/formula
 * (even PDF exports of Word OMML equations) into clean LaTeX ($...$ inline, $$...$$ display).
 */
export async function parseExamsFromPdf(buffer: Buffer): Promise<WordParseResult> {
  if (!buffer || buffer.length < 100) {
    return {
      declaredExamCountInTitle: null,
      exams: [],
      warnings: ['Tệp PDF bị trống hoặc không hợp lệ.'],
      rawTextLength: 0,
      analysisMode: 'ai',
      aiSummary: '',
    };
  }

  let apiKeys: string[];
  try {
    apiKeys = getGeminiApiKeys();
  } catch (err) {
    throw new DocSplitterAiError(classifyDocSplitterError(err));
  }

  const prompt = `Bạn là chuyên gia số hóa đề thi Toán THCS (Việt Nam) từ tệp PDF.

NHIỆM VỤ:
Đọc toàn bộ tệp PDF đính kèm (có thể chứa 1 hoặc nhiều đề thi Toán kèm Hướng dẫn chấm / Đáp án), trích xuất NGUYÊN VĂN nội dung từng đề và đáp án tương ứng, ĐỒNG THỜI CHUẨN HÓA MỌI CÔNG THỨC TOÁN HỌC sang cú pháp LaTeX chuẩn.

QUY TẮC BẮT BUỘC:
1. Chuẩn hóa công thức toán (tương đương chuẩn Word Equation OMML -> LaTeX):
   - Công thức cùng dòng đặt trong cặp dấu \`$...$\` (ví dụ: \`$x^2 - 4x + 3 = 0$\`, \`$\\frac{x+1}{x-2}$\`, \`$\\sqrt{x+1}$\`, \`$\\widehat{ABC} = 60^\\circ$\`, \`$\\triangle ABC \\sim \\triangle DEF$\`, \`$\\overline{AB} \\perp \\overline{CD}$\`, \`$x \\ge 0$\`, \`$x \\ne 2$\`).
   - Hệ phương trình hoặc công thức độc lập xuống dòng đặt trong cặp \`$$...$$\` (ví dụ: \`$$\\begin{cases} 2x + y = 5 \\\\ x - y = 1 \\end{cases}$$\`).
   - KHÔNG làm mất số mũ, chỉ số dưới, phân số, dấu căn, ký hiệu góc, đoạn thẳng, độ, hay bất đẳng thức.
2. Giữ nguyên văn tiếng Việt có dấu, đánh số câu hỏi (Phần I, Phần II, Câu 1, Câu 2...), điểm số từng câu, và định dạng bảng biểu điểm bằng dấu \`|\` giữa các cột.
3. Tách chính xác từng đề (\`fullText\`) và ghép đúng Hướng dẫn chấm / Đáp án (\`rubricText\`) của đúng số đề đó (không lẫn đáp án vào \`fullText\`). Nếu đề không có đáp án trong PDF, để \`rubricText = ""\`.
4. Nếu tiêu đề tài liệu ghi rõ số lượng đề, ghi vào \`declaredExamCountInTitle\` (ngược lại để 0). Không tự bịa thêm đề hoặc đáp án không có trong PDF.`;

  const pdfBase64 = buffer.toString('base64');
  let rawOutputText = '';
  let lastDocErr: unknown;

  for (const key of apiKeys) {
    const ai = createAiClientForKey(key);
    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_DOC_MODEL,
        input: [
          {
            type: 'document',
            mime_type: 'application/pdf',
            data: pdfBase64,
          },
          {
            type: 'text',
            text: prompt,
          },
        ],
        store: false,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              declaredExamCountInTitle: { type: 'integer' },
              summary: { type: 'string' },
              warnings: {
                type: 'array',
                items: { type: 'string' },
              },
              exams: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    examNumber: { type: 'integer' },
                    title: { type: 'string' },
                    fullText: { type: 'string' },
                    rubricText: { type: 'string' },
                    warnings: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                  required: ['examNumber', 'title', 'fullText', 'rubricText', 'warnings'],
                },
              },
            },
            required: ['declaredExamCountInTitle', 'summary', 'warnings', 'exams'],
          },
        },
      });
      rawOutputText = (interaction.output_text || '').trim();
      lastDocErr = undefined;
      break;
    } catch (err) {
      lastDocErr = err;
      const msg = err instanceof Error ? err.message : String(err || '');
      if (!/429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|quota|rate.?limit|too many requests/i.test(msg)) {
        const cooldown = classifyDocSplitterError(err);
        cachedDocSplitterCooldown = cooldown;
        throw new DocSplitterAiError(cooldown);
      }
    }
  }

  if (lastDocErr) {
    const cooldown = classifyDocSplitterError(lastDocErr);
    cachedDocSplitterCooldown = cooldown;
    throw new DocSplitterAiError(cooldown);
  }

  cachedDocSplitterCooldown = null;

  let parsed: AiPdfExtractedExamResponse;
  try {
    parsed = JSON.parse(stripJsonCodeFence(rawOutputText || '{}')) as AiPdfExtractedExamResponse;
  } catch {
    return {
      declaredExamCountInTitle: null,
      exams: [],
      warnings: ['AI chưa đọc được cấu trúc văn bản từ tệp PDF này. Cô/thầy thử lưu PDF dạng văn bản (không phải ảnh scan mờ) hoặc dùng tệp Word (.docx).'],
      rawTextLength: 0,
      analysisMode: 'ai',
      aiSummary: '',
    };
  }

  const docWarnings: string[] = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
    : [];

  const usedNumbers = new Set<number>();
  const exams: ParsedExamEntry[] = [];
  const rawExams = Array.isArray(parsed.exams) ? parsed.exams : [];

  for (let idx = 0; idx < rawExams.length; idx++) {
    const item = rawExams[idx];
    let examNum = Number(item.examNumber);
    if (!Number.isInteger(examNum) || examNum < 1 || examNum > 50 || usedNumbers.has(examNum)) {
      examNum = idx + 1;
      while (usedNumbers.has(examNum)) examNum += 1;
    }
    usedNumbers.add(examNum);

    const examText = normalizePlainMathOutsideDelimiters((item.fullText || '').trim());
    if (examText.length < 60) continue;

    const rubricText = normalizePlainMathOutsideDelimiters((item.rubricText || '').trim());
    const { readingPassage, questions } = extractQuestionsFromExamText(examText);
    const hasRubric = rubricText.length >= 30;
    const examWarnings: string[] = Array.isArray(item.warnings)
      ? item.warnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
      : [];

    if (!hasRubric) {
      examWarnings.push(`Đề ${examNum} chưa tìm thấy Hướng dẫn chấm tương ứng trong tệp PDF.`);
    }

    const cleanTitle =
      (item.title || '').trim() || `Đề ôn luyện số ${String(examNum).padStart(2, '0')}`;

    exams.push({
      examNumber: examNum,
      id: `de-${String(examNum).padStart(2, '0')}`,
      title: cleanTitle,
      fullText: examText,
      readingPassage,
      questions,
      rubricText,
      hasRubric,
      isValid: examText.length >= 60,
      warnings: examWarnings,
    });
  }

  exams.sort((a, b) => a.examNumber - b.examNumber);

  const declaredCount =
    Number.isInteger(parsed.declaredExamCountInTitle) && parsed.declaredExamCountInTitle > 0
      ? parsed.declaredExamCountInTitle
      : null;

  if (declaredCount !== null && declaredCount !== exams.length) {
    docWarnings.push(
      `Mâu thuẫn số lượng đề: Tiêu đề tài liệu ghi ${declaredCount} đề nhưng AI trích xuất được ${exams.length} đề thực tế.`
    );
  }

  return {
    declaredExamCountInTitle: declaredCount,
    exams,
    warnings: docWarnings,
    rawTextLength: exams.reduce((acc, e) => acc + e.fullText.length + e.rubricText.length, 0),
    analysisMode: 'ai',
    aiSummary:
      (parsed.summary || '').trim() ||
      `AI đã trích xuất từ PDF được ${exams.length} đề thi (công thức toán đã chuẩn hóa sang LaTeX) và ${exams.filter((e) => e.hasRubric).length} hướng dẫn chấm.`,
  };
}

/**
 * Unified exam document importer accepting both Word (.docx with OMML) and PDF (.pdf).
 */
export async function parseExamsFromDocument(
  buffer: Buffer,
  filename: string
): Promise<WordParseResult> {
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.pdf')) {
    return parseExamsFromPdf(buffer);
  }
  return parseExamsFromDocx(buffer);
}
