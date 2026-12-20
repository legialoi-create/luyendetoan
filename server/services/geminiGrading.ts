import fs from 'fs';
import mammoth from 'mammoth';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  ClassName,
  CriterionGrade,
  ExamQuestion,
  GradingResult,
  OcrQuestionResult,
  OcrResult,
  QuestionGrade,
  QuestionId,
  SubmissionAttachmentScope,
} from '../../src/types.js';
import { QUESTION_DEFINITIONS } from '../../src/types.js';
import { db, logAudit, resolveSafeUploadPath } from '../db.js';
import {
  extractTextWithOmmlFromDocxBuffer,
  normalizePlainMathOutsideDelimiters,
} from './ommlToLatex.js';

import {
  getActiveFreeModelLabel,
  runWithFreeGeminiModel,
} from './geminiModelResolver.js';

// Verbatim System Prompt for Math THCS Grading
const NGU_VAN_7_AI_GRADING_SYSTEM_PROMPT = `BẠN LÀ GIÁO VIÊN TOÁN THCS TẬN TÂM, CÔNG TÂM – KỸ NĂNG: TOAN_THCS_AI_GRADING_SKILL

NHIỆM VỤ: Chấm bài làm Toán của học sinh (đã nhận diện từ chữ viết tay, PDF hoặc Word OMML -> LaTeX) dựa trên ĐỀ THI và HƯỚNG DẪN CHẤM chính xác của đề đó.

NGUYÊN TẮC CHẤM BẮT BUỘC:

1. Đối chiếu chặt chẽ với Hướng dẫn chấm của đúng đề đã chọn; tách thành các tiêu chí/bước giải nhỏ kèm điểm tối đa.
2. Chấm theo bản chất toán học: CHẤP NHẬN cách giải khác đáp án mẫu (nhưng đúng logic toán học, đủ điều kiện xác định và kết quả đúng); KHÔNG bắt học sinh giải rập khuôn một cách duy nhất.
3. KHÔNG tự đặt thêm tiêu chí ngoài hướng dẫn chấm; KHÔNG cho điểm vượt quá điểm tối đa của từng câu; tổng điểm tối đa là 10,0 điểm (làm tròn đến 0,25).
4. KHÔNG tự suy diễn bước giải học sinh không viết; KHÔNG trừ điểm 2 lần cho cùng một lỗi tính toán kéo theo (nếu phù hợp biểu điểm).
5. Phân biệt rõ: lỗi kiến thức/điều kiện xác định, lỗi biến đổi đại số/hình học và lỗi tính toán nhầm dấu/số.
6. Nếu văn bản OCR có nhiều đoạn [KHÔNG ĐỌC RÕ] ảnh hưởng đến bước giải chính, đánh dấu cảnh báo cần giáo viên kiểm tra lại ảnh gốc trước khi chốt điểm.

TIÊU CHÍ RIÊNG TỪNG PHẦN:

- Phần I – Trắc nghiệm / Cơ bản (4,0đ): Chấm chính xác từng câu trắc nghiệm (A/B/C/D) hoặc từng ý nhỏ theo đúng biểu điểm của đề. Nếu bài làm Phần I được nhóm vào 4 mục reading_1..reading_4 (mỗi mục 1 nhóm câu trắc nghiệm), chấm đúng tổng điểm của các câu nằm trong nhóm đó.
- Phần II – Tự luận 1 & Tự luận 2 (6,0đ): Đánh giá từng bước biến đổi, điều kiện xác định, lập luận hình học (vẽ hình, giả thiết/kết luận, căn cứ định lý), và kết luận nghiệm/kết quả cho từng ý nhỏ (ví dụ 17a, 17b, 18a, 18b, 19a, 19b, 20a, 20b, 21).

QUY TẮC NHẬN XÉT TỪNG CÂU:

Mỗi câu bắt buộc nhận xét theo cấu trúc:

- Điểm đạt: x/y điểm.
- Phần làm tốt: Chỉ rõ bước giải hoặc ý học sinh đã làm đúng.
- Phần cần cải thiện: Chỉ rõ chỗ sai, thiếu điều kiện hoặc nhầm dấu.
- Gợi ý sửa: Hướng dẫn cụ thể cách sửa hoặc bổ sung để đạt điểm tối đa (khi trích dẫn biểu thức toán, viết chuẩn LaTeX $...$).

Ngôn ngữ nhẹ nhàng, tích cực, khích lệ.
Không nhận xét chung chung kiểu "Em cần cố gắng hơn".

ĐẦU RA:
Trả về dữ liệu JSON có cấu trúc rõ ràng gồm:
- Điểm từng câu.
- Điểm từng phần.
- Tổng điểm.
- Nhận xét từng câu.
- Tổng kết điểm tốt.
- Lỗi cần sửa.
- Gợi ý học tập.
- Lời động viên.
- Cờ cảnh báo OCR.
- Trạng thái mặc định: Chờ giáo viên xác nhận.`;

let nextKeyCursor = 0;

export function getGeminiApiKeys(): string[] {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEYS,
    process.env.GEMINI_API_KEY_1,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
  ];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    for (const part of raw.split(/[\s,;]+/)) {
      const clean = part.trim();
      if (!clean || clean === 'MY_GEMINI_API_KEY' || seen.has(clean)) continue;
      seen.add(clean);
      keys.push(clean);
    }
  }
  if (keys.length === 0) {
    throw new Error(
      'Chưa cấu hình GEMINI_API_KEY trên máy chủ. Vui lòng thiết lập khóa API trong mục Settings > Secrets.'
    );
  }
  return keys;
}

export function createAiClientForKey(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getAiClient(): GoogleGenAI {
  return createAiClientForKey(getGeminiApiKeys()[0]);
}

function updateSubmissionProgress(
  submissionId: string,
  status: string,
  step: number,
  message: string
): void {
  db.prepare(
    `UPDATE submissions SET status = ?, progress_step = ?, progress_message = ? WHERE id = ?`
  ).run(status, step, message, submissionId);
}

async function callWithRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Do not retry auth or invalid key errors
      if (/API_KEY_INVALID|PERMISSION_DENIED|403|401/i.test(msg)) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

type StoredSubmissionFile = {
  id: string;
  question_id: SubmissionAttachmentScope;
  file_name: string;
  mime_type: string;
  page_order: number;
  buffer?: Buffer;
};

function isWordFile(file: { mime_type: string; file_name: string }): boolean {
  const mime = (file.mime_type || '').toLowerCase();
  const name = (file.file_name || '').toLowerCase();
  return (
    mime.includes('wordprocessingml') ||
    mime === 'application/msword' ||
    name.endsWith('.docx') ||
    name.endsWith('.doc')
  );
}

function isPdfFile(file: { mime_type: string; file_name: string }): boolean {
  const mime = (file.mime_type || '').toLowerCase();
  const name = (file.file_name || '').toLowerCase();
  return mime === 'application/pdf' || name.endsWith('.pdf');
}

function readSubmissionFileBuffer(file: { file_name: string; buffer?: Buffer }): Buffer {
  if (file.buffer) return file.buffer;
  return fs.readFileSync(resolveSafeUploadPath(file.file_name));
}

async function extractTextFromWordFile(file: { file_name: string; buffer?: Buffer }): Promise<string> {
  const buf = readSubmissionFileBuffer(file);
  try {
    const ommlRes = await extractTextWithOmmlFromDocxBuffer(buf);
    if (ommlRes.usedXmlParser && ommlRes.text.trim()) {
      return ommlRes.text.trim();
    }
  } catch {
    // Fall back to mammoth below
  }
  try {
    const res = await mammoth.extractRawText({ buffer: buf });
    return normalizePlainMathOutsideDelimiters((res.value || '').trim());
  } catch {
    throw new Error('Không thể đọc tệp Word (hãy dùng định dạng .docx).');
  }
}

/**
 * Step 1A: Read whole-paper submissions (camera photos, PDF files, and/or Word files)
 * and faithfully map each section into the 6 official Grade 7 Literature questions.
 */
async function runFullPaperOcrAndSplit(
  ai: GoogleGenAI,
  examFullText: string,
  files: StoredSubmissionFile[]
): Promise<{
  byQuestionText: Partial<Record<QuestionId, string>>;
  warnings: string[];
  needsTeacherImageCheck: boolean;
}> {
  if (files.length === 0) {
    return { byQuestionText: {}, warnings: [], needsTeacherImageCheck: false };
  }

  const ordered = [...files].sort((a, b) => a.page_order - b.page_order);
  const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [];
  const extractedWordBlocks: string[] = [];
  const warnings: string[] = [];

  for (let idx = 0; idx < ordered.length; idx++) {
    const item = ordered[idx];
    if (isWordFile(item)) {
      try {
        const text = await extractTextFromWordFile(item);
        if (text) {
          extractedWordBlocks.push(`--- TỆP WORD ${idx + 1} ---\n${text}`);
        } else {
          warnings.push(`Tệp Word thứ ${idx + 1} không có nội dung văn bản.`);
        }
      } catch (err) {
        warnings.push(
          err instanceof Error
            ? err.message
            : `Không thể đọc tệp Word thứ ${idx + 1}, cần giáo viên kiểm tra tệp gốc.`
        );
      }
    } else if (isPdfFile(item)) {
      const buf = readSubmissionFileBuffer(item);
      parts.push({ text: `--- TỆP PDF BÀI LÀM ${idx + 1} ---` });
      parts.push({
        inlineData: {
          mimeType: 'application/pdf',
          data: buf.toString('base64'),
        },
      });
    } else {
      const buf = readSubmissionFileBuffer(item);
      parts.push({ text: `--- ẢNH CHỤP BÀI LÀM TRANG ${idx + 1} ---` });
      parts.push({
        inlineData: {
          mimeType: item.mime_type || 'image/jpeg',
          data: buf.toString('base64'),
        },
      });
    }
  }

  if (extractedWordBlocks.length > 0) {
    parts.push({
      text: `=== NỘI DUNG TRÍCH XUẤT TỪ TỆP WORD HỌC SINH NỘP ===\n${extractedWordBlocks.join('\n\n')}`,
    });
  }

  if (parts.length === 0) {
    return {
      byQuestionText: {},
      warnings: warnings.length > 0 ? warnings : ['Không đọc được nội dung từ tệp bài làm đính kèm.'],
      needsTeacherImageCheck: true,
    };
  }

  parts.push({
    text: `Bạn là hệ thống OCR và đọc bài làm môn Toán THCS từ ảnh chụp chữ viết tay, tệp PDF hoặc tệp Word nộp trọn bài.

=== ĐỀ THI ĐỂ ĐỐI CHIẾU CÂU HỎI ===
${examFullText.slice(0, 6000)}

NHIỆM VỤ:
1. Đọc toàn bộ bài làm của học sinh theo đúng thứ tự trang/tệp.
2. Tuân thủ nghiêm ngặt nguyên tắc OCR trung thực & chuẩn hóa công thức toán sang LaTeX:
   - Giữ nguyên tiếng Việt có dấu, giữ nguyên bước giải, lỗi tính toán của học sinh.
   - Mọi công thức toán, phân số, căn thức, lũy thừa, hệ phương trình, ký hiệu hình học viết theo LaTeX chuẩn trong cặp \`$...$\` hoặc \`$$...$$\`.
   - KHÔNG sửa bài, KHÔNG tự bổ sung bước giải, KHÔNG hoàn thiện phép tính dang dở.
   - Với chữ viết tay/số bị mờ/nhòe/mất góc không thể đọc chắc chắn, ghi đúng chuỗi [KHÔNG ĐỌC RÕ].
3. Tách chính xác bài làm của học sinh vào đúng 6 mục của đề Toán:
   - reading_1: Phần I - Câu 1
   - reading_2: Phần I - Câu 2
   - reading_3: Phần I - Câu 3
   - reading_4: Phần I - Câu 4
   - writing_paragraph: Phần II Tự luận - Câu 1
   - writing_essay: Phần II Tự luận - Câu 2
   Nếu học sinh bỏ trống câu nào, để chuỗi rỗng "".

Trả về JSON đúng lược đồ yêu cầu.`,
  });

  const { result: response } = await callWithRetry(() =>
    runWithFreeGeminiModel(ai, (model) =>
      ai.models.generateContent({
        model,
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
          type: Type.OBJECT,
          properties: {
            reading_1: { type: Type.STRING },
            reading_2: { type: Type.STRING },
            reading_3: { type: Type.STRING },
            reading_4: { type: Type.STRING },
            writing_paragraph: { type: Type.STRING },
            writing_essay: { type: Type.STRING },
            uncertainSegments: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            needsTeacherImageCheck: { type: Type.BOOLEAN },
          },
          required: [
            'reading_1',
            'reading_2',
            'reading_3',
            'reading_4',
            'writing_paragraph',
            'writing_essay',
            'uncertainSegments',
            'needsTeacherImageCheck',
          ],
        },
      },
    }))
  );

  const parsed = JSON.parse((response.text || '').trim()) as Record<QuestionId, string> & {
    uncertainSegments: string[];
    needsTeacherImageCheck: boolean;
  };

  const byQuestionText: Partial<Record<QuestionId, string>> = {};
  let totalUnclear = 0;
  for (const def of QUESTION_DEFINITIONS) {
    const val = String(parsed[def.id] || '').trim();
    if (val) {
      byQuestionText[def.id] = val;
      totalUnclear += (val.match(/\[KHÔNG ĐỌC RÕ\]/gi) || []).length;
    }
  }

  const uncertain = Array.isArray(parsed.uncertainSegments) ? parsed.uncertainSegments : [];
  const needsCheck =
    Boolean(parsed.needsTeacherImageCheck) ||
    totalUnclear >= 2 ||
    uncertain.length >= 2 ||
    warnings.length > 0;

  if (needsCheck && warnings.length === 0) {
    warnings.push(
      'Bài nộp trọn bài có phần chữ bị mờ hoặc [KHÔNG ĐỌC RÕ], cần giáo viên kiểm tra tệp/ảnh gốc trước khi chốt điểm.'
    );
  }

  return {
    byQuestionText,
    warnings,
    needsTeacherImageCheck: needsCheck,
  };
}

/**
 * Step 1B: Perform Vietnamese handwriting OCR independently per question
 * (supports photos, PDF, and Word .docx attachments).
 */
async function runOcrForQuestion(
  ai: GoogleGenAI,
  questionId: QuestionId,
  questionLabel: string,
  typedText: string,
  images: Array<{ id: string; file_name: string; mime_type: string; page_order: number; buffer?: Buffer }>
): Promise<OcrQuestionResult> {
  const cleanTyped = (typedText || '').trim();

  if (images.length === 0) {
    return {
      questionId,
      status: cleanTyped ? 'ok' : 'empty',
      typedText: cleanTyped,
      ocrText: '',
      combinedAnswer: cleanTyped,
      perPageTexts: [],
      uncertainSegments: [],
      needsTeacherImageCheck: false,
    };
  }

  const orderedImages = [...images].sort((a, b) => a.page_order - b.page_order);
  const parts: Array<
    { inlineData: { mimeType: string; data: string } } | { text: string }
  > = [];
  const wordTexts: string[] = [];

  for (let idx = 0; idx < orderedImages.length; idx++) {
    const img = orderedImages[idx];
    if (isWordFile(img)) {
      const extracted = await extractTextFromWordFile(img);
      if (extracted) wordTexts.push(extracted);
      continue;
    }
    const fileBuf = readSubmissionFileBuffer(img);
    parts.push({
      text: `--- TRANG ${idx + 1} / ${orderedImages.length} (${questionLabel}) ---`,
    });
    parts.push({
      inlineData: {
        mimeType: img.mime_type || 'image/jpeg',
        data: fileBuf.toString('base64'),
      },
    });
  }

  if (parts.length === 0 && wordTexts.length > 0) {
    const wordCombined = wordTexts.join('\n\n').trim();
    const combinedAnswer =
      wordCombined && cleanTyped
        ? `${wordCombined}\n\n[Phần học sinh gõ bổ sung]:\n${cleanTyped}`
        : wordCombined || cleanTyped;
    return {
      questionId,
      status: combinedAnswer ? 'ok' : 'empty',
      typedText: cleanTyped,
      ocrText: wordCombined,
      combinedAnswer,
      perPageTexts: wordTexts,
      uncertainSegments: [],
      needsTeacherImageCheck: false,
    };
  }

  if (wordTexts.length > 0) {
    parts.push({
      text: `--- NỘI DUNG TỆP WORD ĐÍNH KÈM ---\n${wordTexts.join('\n\n')}`,
    });
  }

  parts.push({
    text: `Bạn là hệ thống OCR chuyên đọc chữ viết tay và công thức Toán THCS cho mục "${questionLabel}".
HÃY ĐỌC THEO ĐÚNG THỨ TỰ TỪ TRANG 1 ĐẾN TRANG ${orderedImages.length} VÀ TUÂN THỦ NGHIÊM NGẶT CÁC NGUYÊN TẮC SAU:
1. Nhận diện chính xác tiếng Việt có dấu và các bước giải toán học.
2. Chuẩn hóa công thức toán (phân số, căn thức, số mũ, hệ phương trình, góc, tam giác) sang LaTeX trong cặp \`$...$\` hoặc \`$$...$$\`.
3. Giữ nguyên bước giải, lỗi dấu, lỗi tính toán của học sinh.
4. KHÔNG sửa bài, KHÔNG tự giải giùm hay bổ sung bước giải thiếu.
5. KHÔNG đoán bừa chữ số/biểu thức bị mờ, nhòe, mất góc.
6. Bắt buộc đánh dấu chính xác chuỗi [KHÔNG ĐỌC RÕ] tại những vị trí không thể nhận diện chắc chắn.

Trả về JSON theo đúng lược đồ:
- perPageTexts: mảng văn bản đã đọc theo đúng thứ tự từng trang (đủ ${orderedImages.length} phần tử).
- combinedText: toàn bộ nội dung bài làm của câu này sau khi ghép đúng thứ tự các trang, không bỏ sót trang nào.
- uncertainSegments: danh sách các vị trí/cụm từ bị mờ hoặc chưa chắc chắn (mảng rỗng nếu đọc rõ hoàn toàn).
- needsTeacherImageCheck: true nếu có chữ/số bị mờ/nhiều [KHÔNG ĐỌC RÕ] có thể ảnh hưởng đến kết quả bài làm; ngược lại false.`,
  });

  const { result: response } = await callWithRetry(() =>
    runWithFreeGeminiModel(ai, (model) =>
      ai.models.generateContent({
        model,
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
          type: Type.OBJECT,
          properties: {
            perPageTexts: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            combinedText: { type: Type.STRING },
            uncertainSegments: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            needsTeacherImageCheck: { type: Type.BOOLEAN },
          },
          required: ['perPageTexts', 'combinedText', 'uncertainSegments', 'needsTeacherImageCheck'],
        },
      },
    }))
  );

  const rawJson = (response.text || '').trim();
  const parsed = JSON.parse(rawJson) as {
    perPageTexts: string[];
    combinedText: string;
    uncertainSegments: string[];
    needsTeacherImageCheck: boolean;
  };

  const ocrText = (parsed.combinedText || '').trim();
  const unclearMatches = ocrText.match(/\[KHÔNG ĐỌC RÕ\]/gi) || [];
  const needsTeacherImageCheck =
    Boolean(parsed.needsTeacherImageCheck) ||
    unclearMatches.length >= 2 ||
    (parsed.uncertainSegments && parsed.uncertainSegments.length >= 2);

  let combinedAnswer = '';
  if (ocrText && cleanTyped) {
    combinedAnswer = `${ocrText}\n\n[Phần học sinh gõ bổ sung]:\n${cleanTyped}`;
  } else {
    combinedAnswer = ocrText || cleanTyped;
  }

  return {
    questionId,
    status: needsTeacherImageCheck || unclearMatches.length > 0 ? 'partial_unclear' : 'ok',
    typedText: cleanTyped,
    ocrText,
    combinedAnswer,
    perPageTexts: Array.isArray(parsed.perPageTexts) ? parsed.perPageTexts : [ocrText],
    uncertainSegments: Array.isArray(parsed.uncertainSegments) ? parsed.uncertainSegments : [],
    needsTeacherImageCheck,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Section I: Independent programmatic verification layer.
 * Ensures criteria bounds, section caps, exact summation, and 0.25 rounding ONLY on final total.
 */
export function verifyAndNormalizeGradingResult(
  raw: unknown,
  params: {
    className: ClassName;
    studentName: string;
    examId: string;
    examTitle: string;
    examQuestions: ExamQuestion[];
    ocrResult: OcrResult;
  }
): { valid: boolean; result?: GradingResult; reason?: string } {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, reason: 'Phản hồi JSON từ AI không hợp lệ.' };
  }

  const obj = raw as Record<string, unknown>;
  const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
  if (rawQuestions.length === 0) {
    return { valid: false, reason: 'Thiếu danh sách điểm từng câu trong phản hồi AI.' };
  }

  const qMap = new Map<string, Record<string, unknown>>();
  for (const item of rawQuestions) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).questionId === 'string') {
      qMap.set((item as Record<string, unknown>).questionId as string, item as Record<string, unknown>);
    }
  }

  const customMaxScoreById = new Map<QuestionId, number>();
  if (Array.isArray(params.examQuestions)) {
    for (const eq of params.examQuestions) {
      if (eq && typeof eq.maxScore === 'number' && eq.maxScore > 0 && eq.maxScore <= 10) {
        customMaxScoreById.set(eq.id, eq.maxScore);
      }
    }
  }
  const readingCap = roundTo2(
    clamp(
      (['reading_1', 'reading_2', 'reading_3', 'reading_4'] as QuestionId[]).reduce(
        (s, id) => s + (customMaxScoreById.get(id) ?? 1.0),
        0
      ),
      1,
      10
    )
  );
  const paragraphCap = roundTo2(clamp(customMaxScoreById.get('writing_paragraph') ?? 2.0, 0.5, 6.0));
  const essayCap = roundTo2(clamp(customMaxScoreById.get('writing_essay') ?? 4.0, 0.5, 6.0));

  const verifiedQuestions: QuestionGrade[] = [];
  for (const def of QUESTION_DEFINITIONS) {
    const maxScore = customMaxScoreById.get(def.id) ?? def.defaultMaxScore;

    const rawQ = qMap.get(def.id);
    if (!rawQ) {
      return { valid: false, reason: `Thiếu kết quả chấm cho ${def.id}.` };
    }

    const answerEmpty = !params.ocrResult.byQuestion[def.id]?.combinedAnswer.trim();

    const rawCriteria = Array.isArray(rawQ.criteria) ? rawQ.criteria : [];
    const verifiedCriteria: CriterionGrade[] = rawCriteria
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => {
        const cMax = clamp(Number(c.maxScore ?? 0), 0, maxScore);
        const cScore = answerEmpty ? 0 : clamp(Number(c.score ?? 0), 0, cMax);
        return {
          name: String(c.name || 'Tiêu chí chấm').trim(),
          maxScore: roundTo2(cMax),
          score: roundTo2(cScore),
          evidence: String(c.evidence || (answerEmpty ? 'Học sinh chưa làm câu này.' : '')).trim(),
          comment: String(c.comment || '').trim(),
        };
      });

    // Programmatic score verification: prefer sum of criteria if criteria sum fits maxScore; clamp strictly
    let qScore = 0;
    if (answerEmpty) {
      qScore = 0;
    } else if (verifiedCriteria.length > 0) {
      const criteriaSum = verifiedCriteria.reduce((acc, c) => acc + c.score, 0);
      qScore = roundTo2(clamp(criteriaSum, 0, maxScore));
    } else {
      qScore = roundTo2(clamp(Number(rawQ.score ?? 0), 0, maxScore));
    }

    verifiedQuestions.push({
      questionId: def.id,
      label: def.label,
      maxScore: roundTo2(maxScore),
      score: qScore,
      criteria: verifiedCriteria,
      strengths: String(
        rawQ.strengths ||
          (answerEmpty ? 'Chưa có nội dung trả lời cho câu này.' : 'Đã có cố gắng trình bày câu trả lời.')
      ).trim(),
      improvements: String(
        rawQ.improvements ||
          (answerEmpty ? 'Học sinh bỏ trống câu hỏi này.' : 'Cần rà soát lại các ý còn thiếu theo hướng dẫn chấm.')
      ).trim(),
      suggestion: String(
        rawQ.suggestion ||
          (answerEmpty ? 'Em hãy đọc kĩ đề và viết câu trả lời đầy đủ trong lần luyện tập tiếp theo.' : '')
      ).trim(),
    });
  }

  // Section I arithmetic verification rules 1..8
  const readingRaw = verifiedQuestions
    .filter((q) => q.questionId.startsWith('reading_'))
    .reduce((acc, q) => acc + q.score, 0);
  const reading = roundTo2(clamp(readingRaw, 0, readingCap));

  const paragraphQ = verifiedQuestions.find((q) => q.questionId === 'writing_paragraph')!;
  const paragraph = roundTo2(clamp(paragraphQ.score, 0, paragraphCap));

  const essayQ = verifiedQuestions.find((q) => q.questionId === 'writing_essay')!;
  const essay = roundTo2(clamp(essayQ.score, 0, essayCap));

  // Total = Reading + Paragraph + Essay; round ONLY final total to nearest 0.25, max 10.0
  const rawTotal = roundTo2(reading + paragraph + essay);
  const total = clamp(Math.round(rawTotal * 4) / 4, 0, 10.0);

  const rawSummary = (obj.summary && typeof obj.summary === 'object' ? obj.summary : {}) as Record<
    string,
    unknown
  >;

  const aiOcrObj = (obj.ocr && typeof obj.ocr === 'object' ? obj.ocr : {}) as Record<
    string,
    unknown
  >;
  const aiWarnings = Array.isArray(aiOcrObj.warnings)
    ? aiOcrObj.warnings.map((w) => String(w)).filter(Boolean)
    : [];
  const mergedWarnings = Array.from(new Set([...params.ocrResult.warnings, ...aiWarnings]));
  const needsTeacherImageCheck =
    params.ocrResult.needsTeacherImageCheck || Boolean(aiOcrObj.needsTeacherImageCheck);

  return {
    valid: true,
    result: {
      student: {
        class: params.className,
        fullName: params.studentName,
      },
      exam: {
        examId: params.examId,
        examTitle: params.examTitle,
      },
      ocr: {
        status: needsTeacherImageCheck ? 'Cần giáo viên kiểm tra ảnh gốc' : 'Nhận diện ổn định',
        warnings: mergedWarnings,
        needsTeacherImageCheck,
      },
      scores: {
        reading,
        paragraph,
        essay,
        rawTotal,
        total,
      },
      questions: verifiedQuestions,
      summary: {
        strengths: String(rawSummary.strengths || '').trim(),
        mistakes: String(rawSummary.mistakes || '').trim(),
        studySuggestions: String(rawSummary.studySuggestions || '').trim(),
        encouragement: String(rawSummary.encouragement || '').trim(),
      },
      reviewStatus: 'Chờ giáo viên xác nhận',
    },
  };
}

/**
 * Runs the full 5-step server-side pipeline for a student submission:
 * Step 1: OCR handwritten photos per question
 * Step 2: Reconstruct complete multi-page student answers
 * Step 3: Grade with NGU_VAN_7_AI_GRADING_SKILL against backend-only rubric
 * Step 4: Generate detailed feedback & programmatically verify all score arithmetic
 * Step 5: Persist AI result with status "Chờ giáo viên xác nhận"
 */
export async function processSubmissionPipeline(submissionId: string): Promise<void> {
  try {
    const sub = db
      .prepare('SELECT * FROM submissions WHERE id = ?')
      .get(submissionId) as
      | {
          id: string;
          student_id: number;
          class_name: ClassName;
          student_name: string;
          exam_id: string;
          exam_title: string;
          typed_answers_json: string;
        }
      | undefined;

    if (!sub) return;

    const examRow = db
      .prepare('SELECT id, title, full_text, questions_json FROM exams WHERE id = ?')
      .get(sub.exam_id) as
      | { id: string; title: string; full_text: string; questions_json: string }
      | undefined;

    const rubricRow = db
      .prepare('SELECT full_rubric_text FROM exam_rubrics WHERE exam_id = ?')
      .get(sub.exam_id) as { full_rubric_text: string } | undefined;

    if (!examRow || !rubricRow || !rubricRow.full_rubric_text.trim()) {
      db.prepare(
        `UPDATE submissions SET status = 'needs_teacher_review', progress_step = 5,
         progress_message = 'Thiếu hướng dẫn chấm chuẩn, đã chuyển giáo viên kiểm tra.',
         error_message = 'Đề thi chưa có Hướng dẫn chấm hợp lệ.' WHERE id = ?`
      ).run(submissionId);
      return;
    }

    const ai = getAiClient();
    const typedAnswers = JSON.parse(sub.typed_answers_json || '{}') as Partial<
      Record<QuestionId, string>
    >;
    const examQuestions = JSON.parse(examRow.questions_json || '[]') as ExamQuestion[];

    const allImages = db
      .prepare(
        `SELECT id, question_id, page_order, file_name, mime_type
         FROM submission_images
         WHERE submission_id = ?
         ORDER BY question_id ASC, page_order ASC`
      )
      .all(submissionId) as StoredSubmissionFile[];

    // STEP 1: OCR handwritten photos / read Word & PDF attachments
    updateSubmissionProgress(
      submissionId,
      'ocr_processing',
      1,
      'BƯỚC 1: Đang đọc bài làm (ảnh chụp / tệp Word / PDF).'
    );

    const byQuestion = {} as Record<QuestionId, OcrQuestionResult>;
    const ocrWarnings: string[] = [];
    let anyNeedsCheck = false;

    const fullPaperFiles = allImages.filter((f) => f.question_id === 'full_submission');
    let fullPaperMapped: Partial<Record<QuestionId, string>> = {};
    let fullPaperNeedsCheck = false;

    if (fullPaperFiles.length > 0) {
      try {
        const fullRes = await runFullPaperOcrAndSplit(ai, examRow.full_text, fullPaperFiles);
        fullPaperMapped = fullRes.byQuestionText;
        fullPaperNeedsCheck = fullRes.needsTeacherImageCheck;
        if (fullRes.warnings.length > 0) {
          ocrWarnings.push(...fullRes.warnings);
        }
        if (fullRes.needsTeacherImageCheck) {
          anyNeedsCheck = true;
        }
      } catch (fullErr) {
        const errText = fullErr instanceof Error ? fullErr.message : String(fullErr);
        anyNeedsCheck = true;
        fullPaperNeedsCheck = true;
        ocrWarnings.push(`Bài nộp trọn bài: Lỗi đọc tệp/ảnh (${errText}).`);
      }
    }

    for (const def of QUESTION_DEFINITIONS) {
      const qImages = allImages.filter((img) => img.question_id === def.id);
      const qTyped = typedAnswers[def.id] || '';
      const fromFullPaper = (fullPaperMapped[def.id] || '').trim();
      try {
        const res = await runOcrForQuestion(ai, def.id, def.label, qTyped, qImages);
        if (fromFullPaper) {
          const mergedOcr = res.ocrText
            ? `${fromFullPaper}\n\n${res.ocrText}`
            : fromFullPaper;
          const mergedCombined =
            mergedOcr && res.typedText
              ? `${mergedOcr}\n\n[Phần học sinh gõ bổ sung]:\n${res.typedText}`
              : mergedOcr || res.typedText;
          const hasUnclear = /\[KHÔNG ĐỌC RÕ\]/i.test(fromFullPaper);
          byQuestion[def.id] = {
            ...res,
            status:
              res.status === 'failed'
                ? 'failed'
                : hasUnclear || fullPaperNeedsCheck || res.needsTeacherImageCheck
                  ? 'partial_unclear'
                  : 'ok',
            ocrText: mergedOcr,
            combinedAnswer: mergedCombined,
            needsTeacherImageCheck: res.needsTeacherImageCheck || hasUnclear,
          };
        } else {
          byQuestion[def.id] = res;
        }
        if (res.needsTeacherImageCheck) {
          anyNeedsCheck = true;
          ocrWarnings.push(
            `${def.label}: Có đoạn chữ viết tay bị mờ hoặc [KHÔNG ĐỌC RÕ], cần giáo viên kiểm tra ảnh gốc trước khi chốt điểm.`
          );
        }
      } catch (ocrErr) {
        const errText = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
        anyNeedsCheck = true;
        ocrWarnings.push(`${def.label}: Lỗi nhận diện ảnh (${errText}).`);
        const fallbackCombined = [fromFullPaper, qTyped.trim()].filter(Boolean).join('\n\n');
        byQuestion[def.id] = {
          questionId: def.id,
          status: fallbackCombined ? 'partial_unclear' : 'failed',
          typedText: qTyped.trim(),
          ocrText: fromFullPaper,
          combinedAnswer: fallbackCombined,
          perPageTexts: [],
          uncertainSegments: ['Không thể nhận diện tự động ảnh của câu này.'],
          needsTeacherImageCheck: true,
        };
      }
    }

    // STEP 2: Reconstruct full student answers
    updateSubmissionProgress(
      submissionId,
      'reconstructing',
      2,
      'BƯỚC 2: Đang tái tạo nội dung bài làm.'
    );

    const ocrResult: OcrResult = {
      status: anyNeedsCheck ? 'warning' : 'ok',
      warnings: ocrWarnings,
      needsTeacherImageCheck: anyNeedsCheck,
      byQuestion,
    };

    db.prepare('UPDATE submissions SET ocr_result_json = ? WHERE id = ?').run(
      JSON.stringify(ocrResult),
      submissionId
    );

    // Check if there is any answer content at all; if OCR completely failed on images, hand off to teacher
    const anyOcrHardFailed = Object.values(byQuestion).some((q) => q.status === 'failed');

    // STEP 3: AI Grading using NGU_VAN_7_AI_GRADING_SKILL
    updateSubmissionProgress(submissionId, 'grading', 3, 'BƯỚC 3: AI đang chấm bài.');

    const questionScoreSpec = QUESTION_DEFINITIONS.map((def) => {
      const maxScore = def.defaultMaxScore;
      return `- questionId: "${def.id}" | Tên: ${def.label} | Điểm tối đa: ${maxScore}`;
    }).join('\n');

    const studentAnswersBlock = QUESTION_DEFINITIONS.map((def) => {
      const qOcr = byQuestion[def.id];
      const text = qOcr.combinedAnswer.trim();
      return `### ${def.label} (questionId: ${def.id})
Trạng thái OCR: ${qOcr.status}${qOcr.needsTeacherImageCheck ? ' [CẢNH BÁO: có phần mờ cần GV kiểm tra ảnh]' : ''}
Nội dung bài làm của học sinh:
${text ? text : '(HỌC SINH KHÔNG TRẢ LỜI CÂU NÀY)'}`;
    }).join('\n\n');

    const baseGradingPrompt = `THÔNG TIN HỌC SINH VÀ ĐỀ THI:
- Học sinh: ${sub.student_name}
- Lớp: ${sub.class_name}
- Đề thi: ${examRow.title} (${examRow.id})

THANG ĐIỂM CHUẨN 6 CÂU HỎI:
${questionScoreSpec}

=== NGUYÊN VĂN ĐỀ THI ===
${examRow.full_text}

=== HƯỚNG DẪN CHẤM CHÍNH THỨC (ĐÁP ÁN & BIỂU ĐIỂM) ===
${rubricRow.full_rubric_text}

=== BÀI LÀM ĐÃ TÁI TẠO CỦA HỌC SINH ===
${studentAnswersBlock}

YÊU CẦU ĐẦU RA JSON:
- Bắt buộc trả về ĐỦ ĐÚNG 6 câu hỏi trong mảng "questions" với đúng "questionId":
  "reading_1", "reading_2", "reading_3", "reading_4", "writing_paragraph", "writing_essay".
- Mỗi câu phải tách "criteria" gồm từng tiêu chí nhỏ (name, maxScore, score, evidence trích dẫn minh chứng thực tế trong bài làm học sinh, comment).
- Nếu học sinh không trả lời câu nào, cho 0 điểm cho câu đó và ghi rõ chưa làm.
- Nhận xét từng câu đúng cấu trúc: phần làm tốt (strengths), phần cần cải thiện (improvements), gợi ý sửa cụ thể (suggestion). Riêng câu Viết đoạn và Viết bài nêu 1 ưu điểm nổi bật, 1-2 hạn chế quan trọng nhất và 1 gợi ý cụ thể cho lần viết sau.
- Giọng điệu nhẹ nhàng, tích cực, khích lệ học sinh lớp 7, không nhận xét chung chung.`;

    const gradingResponseSchema = {
      type: Type.OBJECT,
      properties: {
        ocr: {
          type: Type.OBJECT,
          properties: {
            status: { type: Type.STRING },
            warnings: { type: Type.ARRAY, items: { type: Type.STRING } },
            needsTeacherImageCheck: { type: Type.BOOLEAN },
          },
          required: ['status', 'warnings', 'needsTeacherImageCheck'],
        },
        questions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              questionId: { type: Type.STRING },
              maxScore: { type: Type.NUMBER },
              score: { type: Type.NUMBER },
              criteria: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    maxScore: { type: Type.NUMBER },
                    score: { type: Type.NUMBER },
                    evidence: { type: Type.STRING },
                    comment: { type: Type.STRING },
                  },
                  required: ['name', 'maxScore', 'score', 'evidence', 'comment'],
                },
              },
              strengths: { type: Type.STRING },
              improvements: { type: Type.STRING },
              suggestion: { type: Type.STRING },
            },
            required: ['questionId', 'maxScore', 'score', 'criteria', 'strengths', 'improvements', 'suggestion'],
          },
        },
        summary: {
          type: Type.OBJECT,
          properties: {
            strengths: { type: Type.STRING },
            mistakes: { type: Type.STRING },
            studySuggestions: { type: Type.STRING },
            encouragement: { type: Type.STRING },
          },
          required: ['strengths', 'mistakes', 'studySuggestions', 'encouragement'],
        },
      },
      required: ['ocr', 'questions', 'summary'],
    };

    let verifiedResult: GradingResult | null = null;
    let lastValidationReason = '';

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt === 2) {
        updateSubmissionProgress(
          submissionId,
          'generating_feedback',
          4,
          'BƯỚC 4: Đang tạo nhận xét và kiểm tra lại bảng điểm.'
        );
      }

      const promptToSend =
        attempt === 1
          ? baseGradingPrompt
          : `${baseGradingPrompt}\n\nLƯU Ý SỬA LỖI CẤU TRÚC JSON LẦN TRƯỚC: ${lastValidationReason}. Hãy trả về đầy đủ đúng 6 questionId bắt buộc.`;

      const { result: gradeRes } = await callWithRetry(() =>
        runWithFreeGeminiModel(ai, (model) =>
          ai.models.generateContent({
            model,
            contents: promptToSend,
            config: {
              systemInstruction: NGU_VAN_7_AI_GRADING_SYSTEM_PROMPT,
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: gradingResponseSchema,
            },
          })
        )
      );

      updateSubmissionProgress(
        submissionId,
        'generating_feedback',
        4,
        'BƯỚC 4: Đang tạo nhận xét.'
      );

      try {
        const parsedRaw = JSON.parse((gradeRes.text || '').trim());
        const check = verifyAndNormalizeGradingResult(parsedRaw, {
          className: sub.class_name,
          studentName: sub.student_name,
          examId: examRow.id,
          examTitle: examRow.title,
          examQuestions,
          ocrResult,
        });
        if (check.valid && check.result) {
          verifiedResult = check.result;
          break;
        }
        lastValidationReason = check.reason || 'Cấu trúc JSON chấm điểm chưa đủ 6 câu.';
      } catch (parseErr) {
        lastValidationReason =
          parseErr instanceof Error ? parseErr.message : 'Lỗi phân tích JSON từ AI.';
      }
    }

    if (!verifiedResult) {
      db.prepare(
        `UPDATE submissions
         SET status = 'needs_teacher_review', progress_step = 5,
             progress_message = 'BƯỚC 5: Đã chuyển giáo viên kiểm tra trực tiếp.',
             error_message = ?
         WHERE id = ?`
      ).run(
        `AI chưa đủ căn cứ tạo bảng điểm chuẩn (${lastValidationReason}). Đã chuyển giáo viên kiểm tra ảnh gốc.`,
        submissionId
      );
      logAudit('system', 'ai_grader', 'submission_needs_teacher_review', 'submission', submissionId, {
        reason: lastValidationReason,
      });
      return;
    }

    const finalStatus =
      anyOcrHardFailed || verifiedResult.ocr.needsTeacherImageCheck
        ? 'needs_teacher_review'
        : 'awaiting_confirmation';

    db.prepare(
      `UPDATE submissions
       SET status = ?,
           progress_step = 5,
           progress_message = 'BƯỚC 5: Hoàn thành.',
           ai_result_json = ?,
           ai_score_reading = ?,
           ai_score_paragraph = ?,
           ai_score_essay = ?,
           ai_score_total = ?,
           error_message = NULL
       WHERE id = ?`
    ).run(
      finalStatus,
      JSON.stringify(verifiedResult),
      verifiedResult.scores.reading,
      verifiedResult.scores.paragraph,
      verifiedResult.scores.essay,
      verifiedResult.scores.total,
      submissionId
    );

    db.prepare(
      `INSERT INTO grade_history (submission_id, action, ai_total, previous_official_total, new_official_total, actor, reason, snapshot_json, created_at)
       VALUES (?, 'ai_graded', ?, NULL, NULL, 'NGU_VAN_7_AI_GRADING_SKILL', ?, ?, ?)`
    ).run(
      submissionId,
      verifiedResult.scores.total,
      verifiedResult.ocr.needsTeacherImageCheck
        ? 'AI chấm hoàn tất – có cảnh báo OCR cần giáo viên kiểm tra ảnh gốc.'
        : 'AI chấm hoàn tất – chờ giáo viên xác nhận.',
      JSON.stringify(verifiedResult.scores),
      new Date().toISOString()
    );

    logAudit('system', 'ai_grader', 'submission_graded', 'submission', submissionId, {
      className: sub.class_name,
      examId: sub.exam_id,
      aiTotal: verifiedResult.scores.total,
      status: finalStatus,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Lỗi không xác định trong quá trình AI chấm bài.';
    db.prepare(
      `UPDATE submissions
       SET status = 'error', progress_step = 5,
           progress_message = 'Xảy ra lỗi khi chấm bài tự động.',
           error_message = ?
       WHERE id = ?`
    ).run(message, submissionId);
    logAudit('system', 'ai_grader', 'submission_grading_error', 'submission', submissionId, {
      error: message.slice(0, 200),
    });
  }
}

export interface StatelessAttachmentInput {
  id: string;
  questionId: SubmissionAttachmentScope;
  originalName: string;
  mimeType: string;
  pageOrder: number;
  buffer: Buffer;
}

export interface StatelessGradingInput {
  className: ClassName;
  studentName: string;
  examId: string;
  examTitle: string;
  examFullText: string;
  examQuestions: ExamQuestion[];
  rubricText: string;
  typedAnswers: Partial<Record<QuestionId, string>>;
  attachments: StatelessAttachmentInput[];
  existingOcrResult?: OcrResult | null;
}

export interface StatelessGradingOutput {
  status: 'awaiting_confirmation' | 'needs_teacher_review' | 'error';
  progressStep: number;
  progressMessage: string;
  ocrResult: OcrResult;
  aiResult: GradingResult | null;
  aiScores: {
    reading: number | null;
    paragraph: number | null;
    essay: number | null;
    total: number | null;
  };
  errorMessage: string | null;
  queuedForRetry?: boolean;
  retryReason?: string | null;
}

function extractConciseErrorDetail(raw: string): string {
  const sanitized = raw.replace(/AIza[A-Za-z0-9_\-]+/g, '[KEY]').replace(/\s+/g, ' ').trim();
  const msgMatch = sanitized.match(/"message"\s*:\s*"([^"]{8,180})"/i);
  const candidate = msgMatch ? msgMatch[1] : sanitized;
  return candidate.length > 150 ? `${candidate.slice(0, 147)}...` : candidate;
}

function classifyAiCongestionError(err: unknown): { isTransient: boolean; isAuthOrKeyError: boolean; friendlyReason: string } {
  const raw = err instanceof Error ? err.message : String(err || '');
  const detail = extractConciseErrorDetail(raw);
  if (/API_KEY_INVALID|PERMISSION_DENIED|Chưa cấu hình GEMINI_API_KEY|401|403/i.test(raw)) {
    return {
      isTransient: false,
      isAuthOrKeyError: true,
      friendlyReason: 'Lỗi khóa GEMINI_API_KEY trên máy chủ. Vui lòng kiểm tra cấu hình biến môi trường.',
    };
  }
  if (/503|UNAVAILABLE|high demand|overloaded|service unavailable/i.test(raw)) {
    return {
      isTransient: true,
      isAuthOrKeyError: false,
      friendlyReason: `AI miễn phí (${getActiveFreeModelLabel()}) đang quá tải tạm thời (503${detail ? `: ${detail}` : ''}). Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
    };
  }
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests/i.test(raw)) {
    if (/PerDay|RPD|GenerateRequestsPerDay|limit:\s*0|free_tier/i.test(raw)) {
      return {
        isTransient: true,
        isAuthOrKeyError: false,
        friendlyReason: `Key API miễn phí đã chạm giới hạn ngày/dự án (429: ${detail}). Nên bật thanh toán (Pay-as-you-go) hoặc thêm key dự phòng trên Vercel. Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
      };
    }
    if (/TokensPerMinute|TPM|InputTokensPerMinute|OutputTokensPerMinute/i.test(raw)) {
      return {
        isTransient: true,
        isAuthOrKeyError: false,
        friendlyReason: `Chạm giới hạn token/phút (TPM - 429: ${detail}). Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
      };
    }
    if (/RequestsPerMinute|RPM/i.test(raw)) {
      return {
        isTransient: true,
        isAuthOrKeyError: false,
        friendlyReason: `Chạm giới hạn lượt gọi/phút (RPM - 429: ${detail}). Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
      };
    }
    return {
      isTransient: true,
      isAuthOrKeyError: false,
      friendlyReason: `Chạm giới hạn lượt gọi AI tạm thời (429${detail ? `: ${detail}` : ''}). Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
    };
  }
  if (/DEADLINE_EXCEEDED|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed|network|500|502|504/i.test(raw)) {
    return {
      isTransient: true,
      isAuthOrKeyError: false,
      friendlyReason: 'Kết nối tới AI bị gián đoạn tạm thời. Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.',
    };
  }
  return {
    isTransient: true,
    isAuthOrKeyError: false,
    friendlyReason: `AI tạm thời chưa chấm được (${detail.slice(0, 140)}). Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
  };
}

function compactPromptText(text: string): string {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 100% Stateless single-pass multimodal OCR + AI Grading pipeline for Firebase Firestore + Vercel Serverless.
 * Auto-selects the latest available FREE-tier Gemini model (gemini-helium first) with ThinkingLevel.LOW to minimize token burn & latency
 * while preserving full rubric-guided grading accuracy, with server-side multi-key rotation on 429/503.
 */
export async function gradeSubmissionStateless(
  input: StatelessGradingInput
): Promise<StatelessGradingOutput> {
  const apiKeys = getGeminiApiKeys();
  const startKeyIndex = nextKeyCursor % apiKeys.length;
  nextKeyCursor = (nextKeyCursor + 1) % 1000000;
  const orderedKeys = [
    ...apiKeys.slice(startKeyIndex),
    ...apiKeys.slice(0, startKeyIndex),
  ];

  // 1. Locally extract any Word (.docx) text with zero AI calls, and organize multimodal attachments
  const storedFiles: StoredSubmissionFile[] = input.attachments.map((att) => ({
    id: att.id,
    question_id: att.questionId,
    file_name: att.originalName,
    mime_type: att.mimeType,
    page_order: att.pageOrder,
    buffer: att.buffer,
  }));

  const localWordByScope: Record<string, string[]> = {};
  const localWarnings: string[] = [];
  const multimodalParts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [];
  let hasVisualAttachments = false;

  const sortedFiles = [...storedFiles].sort((a, b) => a.page_order - b.page_order);
  for (const item of sortedFiles) {
    const scopeLabel =
      item.question_id === 'full_submission'
        ? 'TRỌN BÀI (tự tách vào đúng 6 câu)'
        : QUESTION_DEFINITIONS.find((d) => d.id === item.question_id)?.label || item.question_id;

    if (isWordFile(item)) {
      try {
        const text = await extractTextFromWordFile(item);
        if (text) {
          if (!localWordByScope[item.question_id]) localWordByScope[item.question_id] = [];
          localWordByScope[item.question_id].push(text);
        } else {
          localWarnings.push(`${scopeLabel}: tệp Word đính kèm không có văn bản.`);
        }
      } catch (err) {
        localWarnings.push(
          `${scopeLabel}: ${err instanceof Error ? err.message : 'không đọc được tệp Word.'}`
        );
      }
    } else if (isPdfFile(item)) {
      const buf = readSubmissionFileBuffer(item);
      hasVisualAttachments = true;
      multimodalParts.push({
        text: `--- TỆP PDF BÀI LÀM [${item.question_id} | ${scopeLabel} | Trang ${item.page_order}] ---`,
      });
      multimodalParts.push({
        inlineData: {
          mimeType: 'application/pdf',
          data: buf.toString('base64'),
        },
      });
    } else {
      const buf = readSubmissionFileBuffer(item);
      hasVisualAttachments = true;
      multimodalParts.push({
        text: `--- ẢNH CHỤP BÀI LÀM [${item.question_id} | ${scopeLabel} | Trang ${item.page_order}] ---`,
      });
      multimodalParts.push({
        inlineData: {
          mimeType: item.mime_type || 'image/jpeg',
          data: buf.toString('base64'),
        },
      });
    }
  }

  // Build baseline local OcrResult (preserves typed answers + Word text + any existing OCR if regrading)
  const buildBaselineOcr = (): OcrResult => {
    if (input.existingOcrResult && !hasVisualAttachments) {
      return input.existingOcrResult;
    }
    const byQuestion = {} as Record<QuestionId, OcrQuestionResult>;
    for (const def of QUESTION_DEFINITIONS) {
      const typed = String(input.typedAnswers?.[def.id] || '').trim();
      const wordText = (localWordByScope[def.id] || []).join('\n\n').trim();
      const prevOcr = input.existingOcrResult?.byQuestion?.[def.id]?.ocrText?.trim() || '';
      const combinedParts = [wordText || prevOcr, typed].filter(Boolean);
      const combinedAnswer = combinedParts.join('\n\n');
      byQuestion[def.id] = {
        questionId: def.id,
        status: combinedAnswer ? 'ok' : 'empty',
        typedText: typed,
        ocrText: wordText || prevOcr,
        combinedAnswer,
        perPageTexts: wordText ? [wordText] : [],
        uncertainSegments: [],
        needsTeacherImageCheck: false,
      };
    }
    return {
      status: localWarnings.length > 0 ? 'warning' : 'ok',
      warnings: [...localWarnings],
      needsTeacherImageCheck: false,
      byQuestion,
    };
  };

  const baselineOcr = buildBaselineOcr();

  // Build unified single-pass prompt (OCR + 6-question grading in ONE call)
  const questionScoreSpec = QUESTION_DEFINITIONS.map((def) => {
    const maxScore = def.defaultMaxScore;
    return `- questionId: "${def.id}" | Tên: ${def.label} | Điểm tối đa: ${maxScore}`;
  }).join('\n');

  const fullWordBlock = compactPromptText((localWordByScope.full_submission || []).join('\n\n'));
  const studentTextBlock = QUESTION_DEFINITIONS.map((def) => {
    const base = baselineOcr.byQuestion[def.id];
    const text = compactPromptText(base?.combinedAnswer || '');
    return `### ${def.label} (${def.id})
${text ? text : hasVisualAttachments ? '(Xem ảnh/PDF đính kèm)' : '(Không trả lời)'}`;
  }).join('\n\n');

  const compactExamText = compactPromptText(input.examFullText);
  const rubricSection = input.rubricText.trim()
    ? compactPromptText(input.rubricText)
    : '(Chấm theo chuẩn Toán THCS và đúng biểu điểm đề thi.)';

  const singlePassPrompt = `HỌC SINH: ${input.studentName} | LỚP: ${input.className} | ĐỀ: ${input.examTitle} (${input.examId})
THANG ĐIỂM 6 CÂU:
${questionScoreSpec}

=== ĐỀ THI ===
${compactExamText}

=== HƯỚNG DẪN CHẤM ===
${rubricSection}

=== BÀI LÀM VĂN BẢN ===
${studentTextBlock}${fullWordBlock ? `\n\n=== TỆP WORD TRỌN BÀI ===\n${fullWordBlock}` : ''}

YÊU CẦU:
1. ${hasVisualAttachments ? 'Đọc trung thực bài làm từ ảnh/PDF (chuẩn hóa công thức toán sang LaTeX $...$ / $$...$$, giữ nguyên lỗi tính toán, đoạn mờ ghi [KHÔNG ĐỌC RÕ]) vào ocrByQuestion. Câu nào không có ảnh/PDF thì để ocrText = "".' : 'Không có ảnh/PDF: để ocrText = "" trong ocrByQuestion.'}
2. Chấm ĐỦ 6 câu ("reading_1", "reading_2", "reading_3", "reading_4", "writing_paragraph", "writing_essay") trong "questions", tách "criteria" (name, maxScore, score, evidence ngắn gọn, comment). Câu bỏ trống cho 0đ.
3. Nhận xét súc tích, tích cực, khích lệ (strengths, improvements, suggestion; biểu thức toán viết trong cặp $...$). Trả về JSON đúng lược đồ.`;

  const singlePassResponseSchema = {
    type: Type.OBJECT,
    properties: {
      ocr: {
        type: Type.OBJECT,
        properties: {
          status: { type: Type.STRING },
          warnings: { type: Type.ARRAY, items: { type: Type.STRING } },
          needsTeacherImageCheck: { type: Type.BOOLEAN },
        },
        required: ['status', 'warnings', 'needsTeacherImageCheck'],
      },
      ocrByQuestion: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            questionId: { type: Type.STRING },
            ocrText: { type: Type.STRING },
            uncertainSegments: { type: Type.ARRAY, items: { type: Type.STRING } },
            needsTeacherImageCheck: { type: Type.BOOLEAN },
          },
          required: ['questionId', 'ocrText', 'uncertainSegments', 'needsTeacherImageCheck'],
        },
      },
      questions: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            questionId: { type: Type.STRING },
            maxScore: { type: Type.NUMBER },
            score: { type: Type.NUMBER },
            criteria: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  maxScore: { type: Type.NUMBER },
                  score: { type: Type.NUMBER },
                  evidence: { type: Type.STRING },
                  comment: { type: Type.STRING },
                },
                required: ['name', 'maxScore', 'score', 'evidence', 'comment'],
              },
            },
            strengths: { type: Type.STRING },
            improvements: { type: Type.STRING },
            suggestion: { type: Type.STRING },
          },
          required: ['questionId', 'maxScore', 'score', 'criteria', 'strengths', 'improvements', 'suggestion'],
        },
      },
      summary: {
        type: Type.OBJECT,
        properties: {
          strengths: { type: Type.STRING },
          mistakes: { type: Type.STRING },
          studySuggestions: { type: Type.STRING },
          encouragement: { type: Type.STRING },
        },
        required: ['strengths', 'mistakes', 'studySuggestions', 'encouragement'],
      },
    },
    required: ['ocr', 'ocrByQuestion', 'questions', 'summary'],
  };

  let verifiedResult: GradingResult | null = null;
  let finalOcrResult: OcrResult = baselineOcr;
  let lastValidationReason = '';

  const TOTAL_BUDGET_MS = 42000;
  const startedAt = Date.now();

  const runWithDeadline = <T,>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`GEMINI_TIMEOUT: AI miễn phí (${getActiveFreeModelLabel()}) phản hồi quá thời gian cho phép.`));
      }, Math.max(5000, timeoutMs));
      promise.then(
        (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
    });

  for (let attempt = 1; attempt <= 2; attempt++) {
    const elapsedMs = Date.now() - startedAt;
    const remainingBudgetMs = TOTAL_BUDGET_MS - elapsedMs;
    if (attempt === 2 && remainingBudgetMs < 18000) {
      break;
    }

    const promptText =
      attempt === 1
        ? singlePassPrompt
        : `${singlePassPrompt}\n\nLƯU Ý SỬA LỖI CẤU TRÚC JSON LẦN TRƯỚC: ${lastValidationReason}. Hãy trả về đầy đủ đúng 6 questionId bắt buộc.`;

    const contentsPayload =
      multimodalParts.length > 0
        ? { parts: [...multimodalParts, { text: promptText }] }
        : promptText;

    let gradeRes: { text?: string } | undefined;
    let lastClassifiedError: ReturnType<typeof classifyAiCongestionError> | null = null;

    for (let kIdx = 0; kIdx < orderedKeys.length; kIdx++) {
      const iterRemainingMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (kIdx > 0 && iterRemainingMs < 10000) {
        break;
      }
      const aiClient = createAiClientForKey(orderedKeys[kIdx]);
      try {
        const callTimeoutMs = Math.min(36000, Math.max(10000, iterRemainingMs));
        const wrapped = await runWithDeadline(
          runWithFreeGeminiModel(
            aiClient,
            (model) =>
              aiClient.models.generateContent({
                model,
                contents: contentsPayload,
                config: {
                  systemInstruction: NGU_VAN_7_AI_GRADING_SYSTEM_PROMPT,
                  thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                  responseMimeType: 'application/json',
                  responseSchema: singlePassResponseSchema,
                },
              }),
            { maxCandidates: 2 }
          ),
          callTimeoutMs
        );
        gradeRes = wrapped.result;
        lastClassifiedError = null;
        break;
      } catch (err) {
        lastClassifiedError = classifyAiCongestionError(err);
        const hasMoreKeys = kIdx < orderedKeys.length - 1;
        // Rotate to the next server API key on 429/503 or even if one backup key is misconfigured
        if (hasMoreKeys && (lastClassifiedError.isTransient || lastClassifiedError.isAuthOrKeyError)) {
          continue;
        }
        break;
      }
    }

    if (lastClassifiedError || !gradeRes) {
      const classified = lastClassifiedError ?? {
        isTransient: true,
        isAuthOrKeyError: false,
        friendlyReason: `AI miễn phí (${getActiveFreeModelLabel()}) tạm thời chưa phản hồi. Bài đã lưu an toàn, hẹn tự động chấm lại sau 60 phút.`,
      };
      if (!classified.isTransient) {
        throw new Error(classified.friendlyReason);
      }
      return {
        status: 'needs_teacher_review',
        progressStep: 2,
        progressMessage: 'Bài đã lưu an toàn — AI đang tạm bận và hẹn tự động chấm lại sau 60 phút.',
        ocrResult: baselineOcr,
        aiResult: null,
        aiScores: { reading: null, paragraph: null, essay: null, total: null },
        errorMessage: classified.friendlyReason,
        queuedForRetry: true,
        retryReason: classified.friendlyReason,
      };
    }

    try {
      const parsedRaw = JSON.parse((gradeRes.text || '').trim());

      // Merge single-pass OCR extraction with baseline typed/Word text
      const mergedByQ = {} as Record<QuestionId, OcrQuestionResult>;
      const rawOcrArr: Array<{
        questionId?: string;
        ocrText?: string;
        uncertainSegments?: string[];
        needsTeacherImageCheck?: boolean;
      }> = Array.isArray(parsedRaw?.ocrByQuestion) ? parsedRaw.ocrByQuestion : [];
      const ocrWarnings: string[] = [...localWarnings];
      if (Array.isArray(parsedRaw?.ocr?.warnings)) {
        for (const w of parsedRaw.ocr.warnings) {
          if (typeof w === 'string' && w.trim()) ocrWarnings.push(w.trim());
        }
      }
      let anyNeedsCheck = Boolean(parsedRaw?.ocr?.needsTeacherImageCheck);

      for (const def of QUESTION_DEFINITIONS) {
        const baseQ = baselineOcr.byQuestion[def.id];
        const aiQ = rawOcrArr.find((x) => x.questionId === def.id);
        const aiOcrText = typeof aiQ?.ocrText === 'string' ? aiQ.ocrText.trim() : '';
        const typed = baseQ?.typedText || '';
        const mergedOcrText = aiOcrText || baseQ?.ocrText || '';
        const combined =
          mergedOcrText && typed && !mergedOcrText.includes(typed)
            ? `${mergedOcrText}\n\n[Phần học sinh gõ bổ sung]:\n${typed}`
            : mergedOcrText || typed;
        const uncertain = Array.isArray(aiQ?.uncertainSegments)
          ? aiQ.uncertainSegments.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : [];
        const qNeedsCheck =
          Boolean(aiQ?.needsTeacherImageCheck) ||
          uncertain.length > 0 ||
          mergedOcrText.includes('[KHÔNG ĐỌC RÕ]');
        if (qNeedsCheck) anyNeedsCheck = true;

        mergedByQ[def.id] = {
          questionId: def.id,
          status: !combined ? 'empty' : qNeedsCheck ? 'partial_unclear' : 'ok',
          typedText: typed,
          ocrText: mergedOcrText,
          combinedAnswer: combined,
          perPageTexts: mergedOcrText ? [mergedOcrText] : baseQ?.perPageTexts || [],
          uncertainSegments: uncertain,
          needsTeacherImageCheck: qNeedsCheck,
        };
      }

      const candidateOcr: OcrResult = {
        status: anyNeedsCheck || ocrWarnings.length > 0 ? 'warning' : 'ok',
        warnings: Array.from(new Set(ocrWarnings)).slice(0, 12),
        needsTeacherImageCheck: anyNeedsCheck,
        byQuestion: mergedByQ,
      };

      const check = verifyAndNormalizeGradingResult(parsedRaw, {
        className: input.className,
        studentName: input.studentName,
        examId: input.examId,
        examTitle: input.examTitle,
        examQuestions: input.examQuestions,
        ocrResult: candidateOcr,
      });
      if (check.valid && check.result) {
        finalOcrResult = candidateOcr;
        verifiedResult = check.result;
        break;
      }
      lastValidationReason = check.reason || 'Cấu trúc JSON chấm điểm chưa đủ 6 câu.';
    } catch (parseErr) {
      lastValidationReason =
        parseErr instanceof Error ? parseErr.message : 'Lỗi phân tích JSON từ AI.';
    }
  }

  if (!verifiedResult) {
    return {
      status: 'needs_teacher_review',
      progressStep: 5,
      progressMessage: 'BƯỚC 5: Đã chuyển giáo viên kiểm tra trực tiếp.',
      ocrResult: finalOcrResult,
      aiResult: null,
      aiScores: { reading: null, paragraph: null, essay: null, total: null },
      errorMessage: `AI chưa đủ căn cứ tạo bảng điểm chuẩn (${lastValidationReason}). Đã chuyển giáo viên kiểm tra.`,
      queuedForRetry: false,
      retryReason: null,
    };
  }

  const anyOcrHardFailed = Object.values(finalOcrResult.byQuestion).some((q) => q.status === 'failed');
  const finalStatus =
    anyOcrHardFailed || verifiedResult.ocr.needsTeacherImageCheck
      ? 'needs_teacher_review'
      : 'awaiting_confirmation';

  return {
    status: finalStatus,
    progressStep: 5,
    progressMessage: 'BƯỚC 5: Hoàn thành.',
    ocrResult: finalOcrResult,
    aiResult: verifiedResult,
    aiScores: {
      reading: verifiedResult.scores.reading,
      paragraph: verifiedResult.scores.paragraph,
      essay: verifiedResult.scores.essay,
      total: verifiedResult.scores.total,
    },
    errorMessage: null,
    queuedForRetry: false,
    retryReason: null,
  };
}
