import {
  QUESTION_DEFINITIONS,
  type CriterionGrade,
  type GradingResult,
  type QuestionGrade,
  type QuestionId,
  type SubmissionDetail,
  type SubmissionImageMeta,
} from '../types.ts';
import { PDFDocument } from 'pdf-lib';
import { buildUncompressedZipBlob } from './zipBuilder.ts';
import { computeContentCropBounds, detectSidewaysRotationAngle } from './imageCropCore.ts';
import { evaluateMcqSubmission, type McqSubmissionSummary } from './mcqSubmissionParser.ts';
import { getExamVisualPdf } from './draftDb.ts';
import {
  loadLocalDriveConfig,
  toProxiedDriveFileUrl,
  toProxiedDriveImageUrl,
} from './googleDriveStorage.ts';

const GEMINI_GEM_URL_STORAGE_KEY = 'toan_thcs_gemini_gem_url_v1';
const GEMINI_SKILL_CMD_STORAGE_KEY = 'toan_thcs_gemini_skill_cmd_v1';
const LEGACY_GEMINI_GEM_URL_STORAGE_KEY = 'nguvan_gemini_gem_url_v1';
const LEGACY_GEMINI_SKILL_CMD_STORAGE_KEY = 'nguvan_gemini_skill_cmd_v1';
export const REQUIRED_EXTENSION_VERSION = '3.2.0';
export const DEFAULT_GEMINI_GEM_URL = 'https://gemini.google.com/app';
export const DEFAULT_GEMINI_SKILL_COMMAND = '@cham-toan-thcs';

export const GEMINI_CUSTOM_GEM_SKILL = `TÊN SKILL: Chấm bài Toán THCS (16 câu Trắc nghiệm + 4 đến 5 câu Tự luận) & Xuất JSON tự động

VAI TRÒ: Bạn là giáo viên Toán THCS giàu kinh nghiệm, chấm bài theo Chương trình GDPT 2018 và tuyệt đối bám sát ĐỀ BÀI + ĐÁP ÁN / HƯỚNG DẪN CHẤM của RIÊNG TỪNG BÀI được gộp sẵn trong **01 tệp PDF trọn bộ duy nhất** đính kèm (gồm đủ các trang: Đề bài, Biểu điểm/Đáp án, Bảng 16 câu Trắc nghiệm, Bài gõ, Ảnh viết tay đã xoay thẳng & cắt viền trống, và các trang PDF bài làm do học sinh nộp).

NGUYÊN TẮC CỐT LÕI (BÁM SÁT CẤU TRÚC 16 CÂU TRẮC NGHIỆM + 4 ĐẾN 5 CÂU TỰ LUẬN):
1. **Đọc đủ toàn bộ các trang trong tệp PDF đính kèm:**
   - Trang đầu: Hồ sơ học sinh, Đề bài chính thức (Mục 1), Hướng dẫn chấm / Bảng đáp án chuẩn (Mục 2), Bảng đối chiếu 16 câu Trắc nghiệm Phần I (Mục 3) và phần Tự luận gõ tay nếu có.
   - Các trang tiếp theo: Ảnh chữ viết tay (đã tự xoay thẳng và giữ độ nét gốc) + các trang PDF bài làm của học sinh (nếu có).
2. **Kiểm tra nguồn đề TRƯỚC KHI CHẤM (dò đề trên mạng):**
   - Kiểm tra xem đề bài ở Mục 1 đã có sẵn trên mạng internet hay chưa (chỉ ghi 1 dòng kết luận ngắn ở phần mở đầu).
3. **Cách chấm & ánh xạ điểm ĐÚNG 16 câu Trắc nghiệm + 4 đến 5 câu Tự luận vào 6 mã JSON cố định của hệ thống:**
   - **PHẦN I – TRẮC NGHIỆM KHÁCH QUAN (16 câu, chia đều vào 4 nhóm \`reading_1\`..\`reading_4\`):**
     * Đối chiếu từng câu từ Câu 1 đến Câu 16 giữa bài chọn của học sinh và Đáp án chuẩn trong Mục 2 / Mục 3 (hoặc tự giải chuẩn xác nếu biểu điểm thiếu đáp án). Mỗi câu đúng thường 0,25 điểm (hoặc theo đúng điểm ghi trên đề).
     * \`reading_1\`: Nhóm **Câu 1 – Câu 4** (\`label\`: \`"Phần I · Trắc nghiệm (Câu 1–4)"\`, \`maxScore\` = tổng điểm 4 câu đầu, thường \`1.0\`).
     * \`reading_2\`: Nhóm **Câu 5 – Câu 8** (\`label\`: \`"Phần I · Trắc nghiệm (Câu 5–8)"\`, thường \`maxScore: 1.0\`).
     * \`reading_3\`: Nhóm **Câu 9 – Câu 12** (\`label\`: \`"Phần I · Trắc nghiệm (Câu 9–12)"\`, thường \`maxScore: 1.0\`).
     * \`reading_4\`: Nhóm **Câu 13 – Câu 16** (\`label\`: \`"Phần I · Trắc nghiệm (Câu 13–16)"\`, thường \`maxScore: 1.0\`).
     * Trong mảng \`criteria\` của mỗi nhóm \`reading_1..4\`, liệt kê rõ từng câu (VD: \`Câu 1\`, \`Câu 2\`... kèm đáp án HS chọn, đáp án chuẩn, điểm \`0.25\` hoặc \`0\`). Nếu đề có số câu trắc nghiệm khác 16 (ví dụ 12 hoặc 8 câu), tự chia đều thành 4 nhóm tương ứng.
   - **PHẦN II – TỰ LUẬN (gồm 4 đến 5 câu Tự luận, ví dụ Câu 17, 18, 19, 20, 21 — chấm chi tiết từng câu & từng ý a, b, c rồi gộp chuẩn vào 2 mã \`writing_paragraph\` và \`writing_essay\`):**
     * Đọc ĐÚNG biểu điểm từng câu Tự luận và từng ý nhỏ (a, b, c...) trong Mục 1 & Mục 2 của đề này (tổng Phần II thường \`6.0\` điểm, tổng cả đề \`10.0\` điểm).
     * Chia các câu Tự luận theo thứ tự thành 2 cụm để điền đủ 2 mã hệ thống mà không bỏ sót bất kỳ câu nào:
       - \`writing_paragraph\`: **Cụm Tự luận phần đầu** (thường gồm **2 câu Tự luận đầu**, VD \`Câu 17 & Câu 18\`; \`label\` ghi rõ tên câu & mức điểm, VD \`"Phần II · Tự luận (Câu 17 – Câu 18)"\`).
       - \`writing_essay\`: **Cụm Tự luận phần sau** (thường gồm **2 đến 3 câu Tự luận còn lại**, VD \`Câu 19, Câu 20, Câu 21\` gồm bài toán thực tế, hình học, nâng cao; \`label\` ghi rõ tên câu, VD \`"Phần II · Tự luận (Câu 19 – Câu 21)"\`).
     * **BẮT BUỘC** liệt kê điểm chi tiết **từng câu Tự luận và từng ý nhỏ (Câu 17a, 17b, Câu 18, Câu 19a, 19b, Câu 20, Câu 21...)** vào mảng \`criteria\` của \`writing_paragraph\` và \`writing_essay\` (\`name\`, \`maxScore\`, \`score\`, \`evidence\`, \`comment\`) để giáo viên xem được điểm rành mạch từng bài một!
     * Tổng \`maxScore\` của 6 mã (\`reading_1..4 + writing_paragraph + writing_essay\`) phải bằng đúng thang điểm của đề (thường \`10.0\`).
4. **Bắt buộc VIẾT TAY đối với Phần II – Tự luận (\`writing_paragraph\`, \`writing_essay\`):**
   - Tất cả 4–5 câu Tự luận Phần II **BẮT BUỘC học sinh phải viết tay lời giải trên giấy** (ảnh chụp viết tay hoặc bài viết tay scan PDF).
   - Câu tự luận nào được học sinh **gõ chữ trực tiếp** hoặc **nộp bằng ảnh chữ đánh máy vi tính / ảnh chụp màn hình** (không phải chữ viết tay): **BỎ KHÔNG CHẤM Ý ĐÓ VÀ CHO 0 ĐIỂM** câu/phần vi phạm (\`score: 0\`, giữ nguyên \`maxScore\`).
   - Ghi vào \`ocr.warnings\`, đặt \`ocr.needsTeacherImageCheck: true\`, và mở đầu \`improvements\` + \`summary.mistakes\` bằng: \`[CẢNH BÁO VI PHẠM: Phần Tự luận bắt buộc viết tay — bài nộp đánh máy nên bỏ không chấm, ghi 0 điểm]\`.
5. **Kiểm tra dấu hiệu AI trong ảnh/PDF chữ đánh máy:**
   - Nếu là chữ viết tay thật trên giấy: chấm bình thường.
   - Nếu là chữ đánh máy/chụp màn hình lộ **dấu hiệu AI rõ rệt** (khung chat AI, nút copy, markdown thô \`**...**\`, \`###\`, văn phong chatbot): **KHÔNG CHẤM — CHO 0 ĐIỂM TOÀN BÀI** (\`score: 0\` mọi câu), ghi cảnh báo đỏ \`[CẢNH BÁO VI PHẠM: Phát hiện dấu hiệu AI rõ rệt trong bài nộp — KHÔNG CHẤM, ghi 0 điểm]\`.
   - Nếu chỉ ở mức nghi vấn: vẫn chấm Phần I nhưng cảnh báo \`[NGHI VẤN SỬ DỤNG AI — Giáo viên cần kiểm tra lại ảnh/PDF]\`.
6. **Đọc chữ viết tay & ký hiệu toán học trung thực:** Chỗ mờ, gạch xóa, mất số/mũ/dấu căn ghi rõ \`[KHÔNG ĐỌC RÕ]\`, tuyệt đối KHÔNG tự suy diễn bước biến đổi có lợi cho học sinh.
7. **Kiểm tra chép bài giải mẫu trên mạng SAU KHI CHẤM:**
   - Nếu phát hiện sao chép lời giải mẫu trên mạng **quá 80% (> 80%)**: cảnh báo \`[CẢNH BÁO VI PHẠM: Chép bài giải mẫu trên mạng quá 80% — ghi 0 điểm]\` và cho \`0\` điểm câu/phần vi phạm. Nếu trùng lặp dưới 80%: chấm thực chất và nhắc nhở trong \`improvements\`.
8. **Thẩm định lại 05 lần / 01 câu trong suy nghĩ (KHÔNG in nháp 5 lần ra chat):**
   - Kiểm tra (1) khớp đề & điều kiện xác định; (2) khớp phép tính từng dòng viết tay; (3) quy định viết tay / AI / chép mạng; (4) tổng \`criteria\` = \`score <= maxScore\` và tổng điểm \`scores\`; (5) trau chuốt nhận xét sư phạm cho học sinh.

ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (TRẢ LỜI TRỰC TIẾP TRONG CHAT, KHÔNG MỞ CANVAS):
- **Phần đầu (ngắn gọn 8–14 dòng):** Nêu (1) tình trạng nguồn đề, (2) kết quả đối chiếu 16 câu Trắc nghiệm, (3) bảng tóm tắt điểm từng câu Tự luận (Câu 17 → Câu 20/21) & cảnh báo vi phạm nếu có.
- **Phần cuối (BẮT BUỘC ĐẦY ĐỦ, KHÔNG BỊ CẮT NGANG):** Kết thúc bằng **DUY NHẤT 1 khối bọc trong cặp thẻ \`<GRADING_JSON>\` và \`</GRADING_JSON>\`** đúng cú pháp JSON:
  - Số thập phân dùng dấu chấm (\`0.25\`, \`1.5\`). Tổng điểm tối đa \`10.0\` và làm tròn theo bước \`0.25\`.
  - Nếu dùng công thức LaTeX trong chuỗi JSON, phải thoát dấu gạch chéo ngược thành \`\\\\\` (VD: \`\\\\frac{1}{2}\`, \`\\\\sqrt{x}\`).
  - Trong chuỗi JSON (\`"..."\`), dùng dấu nháy đơn \`'...'\` hoặc thoát \`\\"\`, **KHÔNG dùng \`"\` trần chưa thoát**, không xuống dòng thô trong chuỗi, không dấu phẩy thừa.
  - Bắt buộc đủ 6 mã \`reading_1\`, \`reading_2\`, \`reading_3\`, \`reading_4\`, \`writing_paragraph\`, \`writing_essay\`. \`scores.reading\` = tổng \`reading_1..4\`; \`scores.paragraph\` = \`writing_paragraph\`; \`scores.essay\` = \`writing_essay\`; \`scores.rawTotal\` = tổng thực; \`scores.total\` = làm tròn \`0.25\` gần nhất.

<GRADING_JSON>
{
  "ocr": {
    "status": "ok",
    "warnings": [],
    "needsTeacherImageCheck": false
  },
  "scores": {
    "reading": 0.0,
    "paragraph": 0.0,
    "essay": 0.0,
    "rawTotal": 0.0,
    "total": 0.0
  },
  "questions": [
    {
      "questionId": "reading_1",
      "label": "Phần I · Trắc nghiệm (Câu 1–4)",
      "maxScore": 1.0,
      "score": 0.0,
      "criteria": [
        { "name": "Câu 1", "maxScore": 0.25, "score": 0.0, "evidence": "HS: ... | ĐA: ...", "comment": "" }
      ],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    },
    {
      "questionId": "reading_2",
      "label": "Phần I · Trắc nghiệm (Câu 5–8)",
      "maxScore": 1.0,
      "score": 0.0,
      "criteria": [],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    },
    {
      "questionId": "reading_3",
      "label": "Phần I · Trắc nghiệm (Câu 9–12)",
      "maxScore": 1.0,
      "score": 0.0,
      "criteria": [],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    },
    {
      "questionId": "reading_4",
      "label": "Phần I · Trắc nghiệm (Câu 13–16)",
      "maxScore": 1.0,
      "score": 0.0,
      "criteria": [],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    },
    {
      "questionId": "writing_paragraph",
      "label": "Phần II · Tự luận (Các câu đầu: VD Câu 17–18)",
      "maxScore": 0.0,
      "score": 0.0,
      "criteria": [
        { "name": "Câu 17", "maxScore": 0.0, "score": 0.0, "evidence": "", "comment": "" },
        { "name": "Câu 18", "maxScore": 0.0, "score": 0.0, "evidence": "", "comment": "" }
      ],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    },
    {
      "questionId": "writing_essay",
      "label": "Phần II · Tự luận (Các câu sau: VD Câu 19–21)",
      "maxScore": 0.0,
      "score": 0.0,
      "criteria": [
        { "name": "Câu 19", "maxScore": 0.0, "score": 0.0, "evidence": "", "comment": "" },
        { "name": "Câu 20", "maxScore": 0.0, "score": 0.0, "evidence": "", "comment": "" },
        { "name": "Câu 21", "maxScore": 0.0, "score": 0.0, "evidence": "", "comment": "" }
      ],
      "strengths": "",
      "improvements": "",
      "suggestion": ""
    }
  ],
  "summary": {
    "strengths": "",
    "mistakes": "",
    "studySuggestions": "",
    "encouragement": ""
  }
}
</GRADING_JSON>`;

export function sanitizeGeminiGemUrl(raw: string | null | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return DEFAULT_GEMINI_GEM_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'gemini.google.com' || parsed.hostname === 'aistudio.google.com')
    ) {
      return parsed.toString();
    }
  } catch {
    // Ignore malformed URL
  }
  return DEFAULT_GEMINI_GEM_URL;
}

export function getSavedGeminiGemUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_GEMINI_GEM_URL;
  try {
    const current = window.localStorage.getItem(GEMINI_GEM_URL_STORAGE_KEY);
    if (current) return sanitizeGeminiGemUrl(current);
    const legacy = window.localStorage.getItem(LEGACY_GEMINI_GEM_URL_STORAGE_KEY);
    if (legacy) {
      const safe = sanitizeGeminiGemUrl(legacy);
      window.localStorage.setItem(GEMINI_GEM_URL_STORAGE_KEY, safe);
      return safe;
    }
    return DEFAULT_GEMINI_GEM_URL;
  } catch {
    return DEFAULT_GEMINI_GEM_URL;
  }
}

export function saveGeminiGemUrl(url: string): string {
  const safeUrl = sanitizeGeminiGemUrl(url);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(GEMINI_GEM_URL_STORAGE_KEY, safeUrl);
    } catch {
      // Ignore storage quota errors
    }
  }
  return safeUrl;
}

export function getSavedGeminiSkillCommand(): string {
  if (typeof window === 'undefined') return DEFAULT_GEMINI_SKILL_COMMAND;
  try {
    const saved = (
      window.localStorage.getItem(GEMINI_SKILL_CMD_STORAGE_KEY) ||
      window.localStorage.getItem(LEGACY_GEMINI_SKILL_CMD_STORAGE_KEY) ||
      ''
    ).trim();
    if (!saved || saved === '@@cham-ngu-van-thcs' || saved === '@cham-ngu-van-thcs') {
      window.localStorage.setItem(GEMINI_SKILL_CMD_STORAGE_KEY, DEFAULT_GEMINI_SKILL_COMMAND);
      return DEFAULT_GEMINI_SKILL_COMMAND;
    }
    if (!window.localStorage.getItem(GEMINI_SKILL_CMD_STORAGE_KEY)) {
      window.localStorage.setItem(GEMINI_SKILL_CMD_STORAGE_KEY, saved);
    }
    return saved;
  } catch {
    return DEFAULT_GEMINI_SKILL_COMMAND;
  }
}

export function saveGeminiSkillCommand(cmd: string): string {
  const clean = cmd.trim();
  const normalized =
    !clean || clean === '@@cham-ngu-van-thcs' || clean === '@cham-ngu-van-thcs'
      ? DEFAULT_GEMINI_SKILL_COMMAND
      : clean;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(GEMINI_SKILL_CMD_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota errors
    }
  }
  return normalized;
}

export function probeGeminiExtensionInfo(
  timeoutMs = 700
): Promise<{ ready: boolean; version: string | null }> {
  if (typeof window === 'undefined') return Promise.resolve({ ready: false, version: null });
  return new Promise((resolve) => {
    let done = false;
    const onMsg = (event: MessageEvent) => {
      if (event.source !== window) return;
      const d = event.data;
      if (
        d &&
        typeof d === 'object' &&
        (d.source === 'NGU_VAN_EXT' || d.source === 'TOAN_THCS_EXT') &&
        d.type === 'EXTENSION_READY'
      ) {
        done = true;
        window.removeEventListener('message', onMsg);
        resolve({
          ready: true,
          version: typeof d.version === 'string' && d.version.trim() ? d.version.trim() : null,
        });
      }
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'NGU_VAN_APP', type: 'PING_EXTENSION' }, '*');
    setTimeout(() => {
      if (!done) {
        window.removeEventListener('message', onMsg);
        resolve({ ready: false, version: null });
      }
    }, timeoutMs);
  });
}

export async function probeGeminiExtension(timeoutMs = 700): Promise<boolean> {
  const info = await probeGeminiExtensionInfo(timeoutMs);
  return info.ready;
}

const EXTENSION_FILENAMES = [
  'manifest.json',
  'background.js',
  'app_bridge.js',
  'gemini_automator.js',
  'README.txt',
];

export async function downloadChromeExtensionZip(): Promise<void> {
  const entries = await Promise.all(
    EXTENSION_FILENAMES.map(async (filename) => {
      const res = await fetch(`/chrome-extension/${filename}`, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Không tải được tệp tiện ích ${filename}.`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        name: `toan_gemini_skill_extension/${filename}`,
        content: bytes,
      };
    })
  );
  const zipBlob = buildUncompressedZipBlob(entries);
  downloadBlobFile(zipBlob, 'toan_gemini_skill_extension.zip');
}

function formatScientificMcqPromptBlock(summary: McqSubmissionSummary): string {
  const rows: string[] = [];
  for (let i = 0; i < summary.items.length; i += 4) {
    const slice = summary.items.slice(i, i + 4);
    const cells = slice.map((item) => {
      const num = `Câu ${String(item.number).padStart(2, '0')}`;
      const chosen = item.chosen || '—';
      if (item.correct) {
        const mark = item.isCorrect ? '✓' : '✗';
        return `${num}: HS=${chosen} | ĐA=${item.correct} (${mark})`;
      }
      return `${num}: HS=${chosen}`;
    });
    rows.push(cells.join('  ||  '));
  }

  const bucketSummary = summary.buckets
    .filter((b) => b.questionNumbers.length > 0)
    .map((b) =>
      b.suggestedScore !== null
        ? `${b.rangeLabel}: ${b.correctCount}/${b.questionNumbers.length} câu đúng (${b.suggestedScore.toFixed(2)}đ)`
        : `${b.rangeLabel}: đã chọn ${b.answeredCount}/${b.questionNumbers.length} câu`
    )
    .join(' ; ');

  const headerLine =
    summary.hasAnswerKey && summary.totalSuggestedScore !== null
      ? `Tổng hợp Phần I: Đúng ${summary.correctCount}/${summary.totalQuestions} câu (${summary.totalSuggestedScore.toFixed(2)}/${summary.totalMaxScore.toFixed(2)} điểm) — [${bucketSummary}]`
      : `Đã chọn ${summary.answeredCount}/${summary.totalQuestions} câu Phần I — [${bucketSummary}]`;

  return `${headerLine}\n${rows.join('\n')}`;
}

export function buildGeminiManualSubmissionPrompt(detail: SubmissionDetail): string {
  const scopeLabelMap = new Map<string, string>(
    QUESTION_DEFINITIONS.map((q) => [q.id, q.shortLabel])
  );
  scopeLabelMap.set('full_submission', 'Trọn bài');

  const mcqSummary = evaluateMcqSubmission({
    typedAnswers: detail.typedAnswers,
    mcqAnswers: detail.mcqAnswers,
    examFullText: detail.examFullText,
    rubricText: detail.rubricText,
  });

  const typedLines = mcqSummary.isMcqSubmission
    ? [
        '--- PHẦN I · TRẮC NGHIỆM ---',
        formatScientificMcqPromptBlock(mcqSummary),
        '',
        '--- PHẦN II · TỰ LUẬN (GÕ TRỰC TIẾP NẾU CÓ) ---',
        ...QUESTION_DEFINITIONS.filter((d) => !mcqSummary.mcqOnlySlotIds.has(d.id)).map((def) => {
          const typed = (detail.typedAnswers?.[def.id] || '').trim();
          return `- ${def.label}: ${typed || '(Không gõ trực tiếp — xem ảnh viết tay độ phân giải gốc bên dưới)'}`;
        }),
      ].join('\n')
    : QUESTION_DEFINITIONS.map((def) => {
        const typed = (detail.typedAnswers?.[def.id] || '').trim();
        return `- ${def.label}: ${typed || '(Không gõ trực tiếp — xem ảnh viết tay bên dưới)'}`;
      }).join('\n');

  const imageList = (detail.images || [])
    .filter((i) => i.mimeType.startsWith('image/'))
    .map(
      (img, idx) =>
        `Trang ${idx + 1}: ${scopeLabelMap.get(img.questionId) || img.questionId} (tờ ${img.pageOrder})`
    );

  const parts: string[] = [
    'Chấm bài Toán THCS theo ĐÚNG Đề bài & Biểu điểm riêng của bài này và bọc JSON cuối câu trả lời trong cặp thẻ <GRADING_JSON>...</GRADING_JSON>.',
    '',
    '=== 1. THÔNG TIN HỌC SINH ===',
    `Học sinh: ${detail.studentName} | Lớp: ${detail.className} | Đề: ${detail.examTitle}`,
    '',
    '=== 2. ĐỀ BÀI CHÍNH THỨC ===',
    (detail.examFullText || detail.examTitle || '').trim(),
    '',
    '=== 3. HƯỚNG DẪN CHẤM / BIỂU ĐIỂM CHÍNH THỨC ===',
    (
      detail.rubricText ||
      '(Chưa có văn bản biểu điểm riêng — trích xuất thang điểm từng câu trực tiếp từ Đề bài ở trên để chấm chuẩn theo đúng đề này)'
    ).trim(),
    '',
    '=== 4. BÀI LÀM HỌC SINH (BẢNG TRẮC NGHIỆM & PHẦN GÕ TRỰC TIẾP) ===',
    typedLines,
  ];

  if (imageList.length > 0) {
    parts.push(
      '',
      `=== 5. ẢNH CHỮ VIẾT TAY ĐỘ PHÂN GIẢI GỐC (${imageList.length} trang ghép nối tiếp ngay bên dưới) ===`,
      imageList.join(' | ')
    );
  }

  parts.push(
    '',
    '=== 6. YÊU CẦU KIỂM TRA & ĐẦU RA JSON BẮT BUỘC ===',
    '1) Trước khi chấm: Dò xem đề đã có trên mạng chưa. 2) Lấy đúng maxScore từng câu theo đề/biểu điểm bài này (Phần I gộp vào reading_1..reading_4 theo nhóm 4 câu). 3) Phần II Tự luận (writing_paragraph, writing_essay) BẮT BUỘC phải viết tay trên giấy — nếu đánh máy (gõ trực tiếp ở Mục 4 hoặc ảnh chữ đánh máy/chụp màn hình) thì BỎ KHÔNG CHẤM và cho 0 điểm câu đó. 4) Ảnh đánh máy/chụp màn hình có dấu hiệu AI rõ rệt -> 0 điểm toàn bài; nghi vấn -> chấm kèm cảnh báo. 5) Sau khi chấm: Dò chép bài giải mẫu trên mạng — nếu > 80% thì cảnh báo nổi bật và cho 0 điểm phần/bài vi phạm. 6) Tự thẩm định ngầm 05 lần / 01 câu, hiệu chỉnh nhận xét rồi mới kết luận (viết phần đầu thật ngắn gọn 8-12 dòng, không mở Canvas). Kết thúc bằng DUY NHẤT 1 khối <GRADING_JSON>...</GRADING_JSON> chuẩn cú pháp (nếu viết LaTeX trong JSON phải thoát \\\\, dùng dấu nháy đơn \'...\' nếu trích dẫn trong chuỗi JSON, số thập phân dùng dấu chấm, tổng tối đa 10 làm tròn 0.25) gồm: ocr (status, warnings, needsTeacherImageCheck), scores (reading, paragraph, essay, rawTotal, total), questions (mã: reading_1, reading_2, reading_3, reading_4, writing_paragraph, writing_essay; mỗi câu ghi đúng maxScore, score, criteria, strengths, improvements, suggestion) và summary (strengths, mistakes, studySuggestions, encouragement).'
  );

  return parts.join('\n');
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document === 'undefined') {
    throw new Error('Trình duyệt không hỗ trợ sao chép.');
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) {
    throw new Error('Không thể sao chép vào khay nhớ tạm.');
  }
}

export interface StitchedCompositeResult {
  blob: Blob;
  dataUrl: string;
  extensionDataUrl: string;
  extensionFileExt: 'jpg' | 'png';
  pageCount: number;
  width: number;
  height: number;
}

function extractQuestionTagFromMeta(meta: SubmissionImageMeta): {
  sortKey: number;
  label: string;
} {
  const raw = (meta.originalName || '').trim();
  // Match prefixes like "Cau17_tr1.jpg", "Cau18a_tr1.jpg", "Câu 19b..."
  const m = raw.match(/^c[aâ]u[_\s-]*(\d{1,2})([a-z])?(?:[_\s.-]|$)/i);
  if (m) {
    const qNum = parseInt(m[1], 10);
    const sub = m[2] ? m[2].toLowerCase() : '';
    const subOffset = sub ? (sub.charCodeAt(0) - 96) * 0.01 : 0;
    return {
      sortKey: qNum + subOffset,
      label: `Câu ${qNum}${sub}`,
    };
  }
  return { sortKey: 999, label: '' };
}

function getOrderedImageAttachments(images: SubmissionImageMeta[]): SubmissionImageMeta[] {
  const scopeRank = new Map<string, number>([
    ...QUESTION_DEFINITIONS.map((q, idx) => [q.id, idx + 1] as const),
    ['full_submission', 90],
  ]);
  return images
    .filter((img) => img.mimeType.startsWith('image/') && Boolean(img.url))
    .slice()
    .sort((a, b) => {
      const ra = scopeRank.get(a.questionId) ?? 99;
      const rb = scopeRank.get(b.questionId) ?? 99;
      if (ra !== rb) return ra - rb;
      const qa = extractQuestionTagFromMeta(a).sortKey;
      const qb = extractQuestionTagFromMeta(b).sortKey;
      if (qa !== qb) return qa - qb;
      return (a.pageOrder || 1) - (b.pageOrder || 1);
    });
}

async function loadImageElement(src: string, token: string): Promise<{
  img: HTMLImageElement;
  cleanup: () => void;
}> {
  let finalSrc = src;
  let objectUrl: string | null = null;

  if (!src.startsWith('data:') && !src.startsWith('blob:')) {
    const resolvedSrc = toProxiedDriveImageUrl(src, loadLocalDriveConfig().webhookUrl);
    const isDriveProxy = resolvedSrc.startsWith('/api/storage/gdrive-image');
    const res = await fetch(
      resolvedSrc,
      token && !isDriveProxy ? { headers: { Authorization: `Bearer ${token}` } } : undefined
    );
    if (!res.ok) {
      throw new Error('Không thể tải ảnh gốc để ghép.');
    }
    const blob = await res.blob();
    objectUrl = URL.createObjectURL(blob);
    finalSrc = objectUrl;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể giải mã một trang ảnh bài làm.'));
      el.src = finalSrc;
    });
    return {
      img,
      cleanup: () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      },
    };
  } catch (err) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

interface RenderTextSection {
  title: string;
  body: string;
}

interface ProcessedHandwritingPage {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  rotatedAngle: 0 | 90 | 270;
  wasCropped: boolean;
}

/**
 * Loads a student handwriting photo at native resolution, automatically detects & rotates
 * sideways 90°/270° pages upright (leaving already upright pages untouched), and trims empty paper margins.
 */
function prepareCleanRotatedHandwritingCanvas(img: HTMLImageElement): ProcessedHandwritingPage {
  const natW = Math.max(1, img.naturalWidth || img.width || 1000);
  const natH = Math.max(1, img.naturalHeight || img.height || 1000);

  const fallbackCanvas = document.createElement('canvas');
  fallbackCanvas.width = natW;
  fallbackCanvas.height = natH;
  const fbCtx = fallbackCanvas.getContext('2d');
  if (!fbCtx) {
    return { canvas: fallbackCanvas, width: natW, height: natH, rotatedAngle: 0, wasCropped: false };
  }
  fbCtx.drawImage(img, 0, 0, natW, natH);

  try {
    const rawImgData = fbCtx.getImageData(0, 0, natW, natH);
    const angle = detectSidewaysRotationAngle(rawImgData.data, natW, natH);

    let orientedCanvas = fallbackCanvas;
    let orientedW = natW;
    let orientedH = natH;

    if (angle === 90 || angle === 270) {
      orientedCanvas = document.createElement('canvas');
      orientedW = natH;
      orientedH = natW;
      orientedCanvas.width = orientedW;
      orientedCanvas.height = orientedH;
      const rCtx = orientedCanvas.getContext('2d');
      if (rCtx) {
        rCtx.save();
        if (angle === 90) {
          rCtx.translate(orientedW, 0);
          rCtx.rotate(Math.PI / 2);
        } else {
          rCtx.translate(0, orientedH);
          rCtx.rotate(-Math.PI / 2);
        }
        rCtx.drawImage(fallbackCanvas, 0, 0, natW, natH);
        rCtx.restore();
      } else {
        orientedCanvas = fallbackCanvas;
        orientedW = natW;
        orientedH = natH;
      }
    }

    const oCtx = orientedCanvas.getContext('2d');
    if (!oCtx) {
      return {
        canvas: orientedCanvas,
        width: orientedW,
        height: orientedH,
        rotatedAngle: angle,
        wasCropped: false,
      };
    }

    const orientedData = oCtx.getImageData(0, 0, orientedW, orientedH);
    const bounds = computeContentCropBounds(orientedData.data, orientedW, orientedH);
    if (!bounds.wasCropped) {
      return {
        canvas: orientedCanvas,
        width: orientedW,
        height: orientedH,
        rotatedAngle: angle,
        wasCropped: false,
      };
    }

    const croppedCanvas = document.createElement('canvas');
    croppedCanvas.width = bounds.width;
    croppedCanvas.height = bounds.height;
    const cCtx = croppedCanvas.getContext('2d');
    if (!cCtx) {
      return {
        canvas: orientedCanvas,
        width: orientedW,
        height: orientedH,
        rotatedAngle: angle,
        wasCropped: false,
      };
    }
    cCtx.drawImage(
      orientedCanvas,
      bounds.x,
      bounds.y,
      bounds.width,
      bounds.height,
      0,
      0,
      bounds.width,
      bounds.height
    );
    return {
      canvas: croppedCanvas,
      width: bounds.width,
      height: bounds.height,
      rotatedAngle: angle,
      wasCropped: true,
    };
  } catch {
    return { canvas: fallbackCanvas, width: natW, height: natH, rotatedAngle: 0, wasCropped: false };
  }
}

function buildTextSectionsForComposite(
  detail: SubmissionDetail,
  mcqSummary: McqSubmissionSummary,
  orderedPhotos: SubmissionImageMeta[] = [],
  visualPdfPageCountOverride?: number | null
): RenderTextSection[] {
  const effectiveVisualPages =
    visualPdfPageCountOverride && visualPdfPageCountOverride > 0
      ? visualPdfPageCountOverride
      : detail.examVisualPdfPageCount && detail.examVisualPdfPageCount > 0
        ? detail.examVisualPdfPageCount
        : 0;
  const typedText = mcqSummary.isMcqSubmission
    ? QUESTION_DEFINITIONS.filter((def) => !mcqSummary.mcqOnlySlotIds.has(def.id))
        .map((def) => {
          const typed = (detail.typedAnswers?.[def.id] || '').trim();
          return `• ${def.label}: ${typed || '(Không gõ trực tiếp — xem ảnh chữ viết tay độ phân giải gốc ở Phụ lục B)'}`;
        })
        .join('\n')
    : QUESTION_DEFINITIONS.map((def) => {
        const typed = (detail.typedAnswers?.[def.id] || '').trim();
        return `• ${def.label}: ${typed || '(Không gõ trực tiếp — xem ảnh viết tay bên dưới)'}`;
      }).join('\n');

  const sections: RenderTextSection[] = [
    {
      title: `HỒ SƠ BÀI LÀM · ${detail.studentName.toUpperCase()} · LỚP ${detail.className}`,
      body: `Đề: ${detail.examTitle}\nCấu trúc gói PDF trọn bộ: (A) Tóm tắt + Bảng 16 câu trắc nghiệm${effectiveVisualPages > 0 ? ` -> (B) PHỤ LỤC A: PDF gốc đề bài & đáp án (${effectiveVisualPages} trang)` : ''} -> (C) Bài làm của học sinh (ảnh viết tay & PDF học sinh nộp).\nYêu cầu Gemini: (1) Trước khi chấm: Dò xem đề đã có sẵn trên mạng chưa. (2) Đọc kỹ Mục 1–4${effectiveVisualPages > 0 ? ' và đối chiếu trực tiếp PHỤ LỤC A (hình vẽ, bảng biểu, công thức gốc & biểu điểm)' : ''}; tự lấy thang điểm & maxScore từng câu theo ĐÚNG Đề và Biểu điểm riêng của bài này (Phần I trắc nghiệm gộp reading_1..reading_4 theo từng nhóm câu). (3) Phần II Tự luận (writing_paragraph, writing_essay) BẮT BUỘC viết tay trên giấy — nếu đánh máy thì BỎ KHÔNG CHẤM, cho 0 điểm. (4) Ảnh chữ đánh máy/chụp màn hình có dấu hiệu AI rõ rệt -> KHÔNG chấm, cho 0 điểm; nghi vấn -> chấm kèm cảnh báo. (5) Sau khi chấm: Dò chép bài giải mẫu trên mạng (> 80% -> cảnh báo & cho 0 điểm); không suy diễn chỗ [KHÔNG ĐỌC RÕ]. (6) Thẩm định ngầm 05 lần / 01 câu rồi mới kết luận (viết phần đầu thật ngắn gọn, không mở Canvas). Kết thúc bằng DUY NHẤT 1 khối bọc trong cặp thẻ <GRADING_JSON>...</GRADING_JSON> hoàn chỉnh, hợp lệ (thoát dấu \\\\ nếu viết LaTeX, dùng \'...\' khi trích dẫn trong chuỗi JSON, tổng tối đa 10 làm tròn 0.25).`,
    },
    {
      title: '1. ĐỀ BÀI CHÍNH THỨC (BẢN LATEX)',
      body: (
        `${(detail.examFullText || detail.examTitle || '').trim()}${
          effectiveVisualPages > 0
            ? `\n\n[Lưu ý: Đã gộp nguyên bản ${effectiveVisualPages} trang PDF gốc của Đề bài & Đáp án ngay ở PHỤ LỤC A để đối chiếu chính xác hình vẽ, bảng biểu, ký hiệu và biểu điểm.]`
            : ''
        }`
      ).trim(),
    },
    {
      title: '2. HƯỚNG DẪN CHẤM / BIỂU ĐIỂM CHÍNH THỨC',
      body: (
        detail.rubricText ||
        '(Chưa có văn bản biểu điểm riêng — bám sát phân bổ điểm từng câu ghi trực tiếp trong Mục 1 và PHỤ LỤC A)'
      ).trim(),
    },
  ];

  if (!mcqSummary.isMcqSubmission) {
    sections.push({
      title: '3. PHẦN HỌC SINH GÕ TRỰC TIẾP',
      body: typedText,
    });
  } else if (
    QUESTION_DEFINITIONS.some(
      (def) => !mcqSummary.mcqOnlySlotIds.has(def.id) && (detail.typedAnswers?.[def.id] || '').trim().length > 0
    )
  ) {
    sections.push({
      title: '3B. PHẦN TỰ LUẬN HỌC SINH GÕ TRỰC TIẾP (NẾU CÓ)',
      body: typedText,
    });
  }

  if (orderedPhotos.length > 0) {
    const scopeLabel = new Map<string, string>(
      QUESTION_DEFINITIONS.map((q) => [q.id, q.shortLabel])
    );
    scopeLabel.set('full_submission', 'Trọn bài');
    const photoLines = orderedPhotos.map((meta, idx) => {
      const qTag = extractQuestionTagFromMeta(meta).label;
      const sName = scopeLabel.get(meta.questionId) || meta.questionId;
      const qHeading = qTag ? `${qTag} (${sName})` : sName;
      return `• Trang ảnh ${idx + 1}: ${qHeading} · Tờ ${meta.pageOrder || 1}`;
    });
    sections.push({
      title: `4. DANH MỤC ẢNH BÀI LÀM TỰ LUẬN THEO CÂU (${orderedPhotos.length} ẢNH ĐÍNH KÈM BÊN DƯỚI)`,
      body: photoLines.join('\n'),
    });
  }

  return sections;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const lines: string[] = [];
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');

  for (const para of paragraphs) {
    const trimmedRight = para.replace(/\s+$/, '');
    if (!trimmedRight) {
      lines.push('');
      continue;
    }

    const words = trimmedRight.split(/\s+/);
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
        continue;
      }

      if (current) {
        lines.push(current);
        current = '';
      }

      if (ctx.measureText(word).width <= maxWidth) {
        current = word;
      } else {
        // Hard-wrap extraordinarily long unbroken tokens (URLs/dashes)
        let chunk = '';
        for (const ch of word) {
          if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        current = chunk;
      }
    }

    if (current) {
      lines.push(current);
    }
  }

  return lines;
}

/**
 * Stitches ALL content (Student Info + Full Exam + Official Rubric + Scientific Part I MCQ Comparison Grid
 * + Native-Resolution Blank-Trimmed Handwritten Essay Photos) into a single vertical PNG/JPEG composite.
 */
export async function stitchSubmissionPackageToComposite(
  detail: SubmissionDetail,
  token: string
): Promise<StitchedCompositeResult> {
  if (typeof document === 'undefined') {
    throw new Error('Chức năng ghép trọn bộ chỉ hoạt động trên trình duyệt.');
  }

  const ordered = getOrderedImageAttachments(detail.images || []);
  const scopeTitleMap = new Map<string, string>(
    QUESTION_DEFINITIONS.map((q) => [q.id, q.shortLabel])
  );
  scopeTitleMap.set('full_submission', 'Trọn bài');

  const mcqSummary = evaluateMcqSubmission({
    typedAnswers: detail.typedAnswers,
    mcqAnswers: detail.mcqAnswers,
    examFullText: detail.examFullText,
    rubricText: detail.rubricText,
  });

  const loadedPages: Array<{
    meta: SubmissionImageMeta;
    label: string;
    processedCanvas: HTMLCanvasElement;
    sw: number;
    sh: number;
    wasCropped: boolean;
    cleanup: () => void;
  }> = [];

  try {
    for (let i = 0; i < ordered.length; i++) {
      const meta = ordered[i];
      const loaded = await loadImageElement(meta.url, token);
      const processed = prepareCleanRotatedHandwritingCanvas(loaded.img);
      const scopeName = scopeTitleMap.get(meta.questionId) || meta.questionId;
      const qTag = extractQuestionTagFromMeta(meta).label;
      const questionHeading = qTag ? `${qTag} (${scopeName})` : scopeName;
      const tags: string[] = [];
      if (processed.rotatedAngle !== 0) tags.push(`Đã xoay thẳng ${processed.rotatedAngle}°`);
      tags.push(processed.wasCropped ? 'Đã cắt viền trống' : 'Ảnh gốc');
      loadedPages.push({
        meta,
        label: `4.${i + 1} · ẢNH TỰ LUẬN · ${questionHeading} · Tờ ${meta.pageOrder || 1} (${i + 1}/${ordered.length} · ${processed.width}×${processed.height}px · ${tags.join(' · ')})`,
        processedCanvas: processed.canvas,
        sw: processed.width,
        sh: processed.height,
        wasCropped: processed.wasCropped,
        cleanup: loaded.cleanup,
      });
    }

    // Dynamic canvas width: preserve native pixel width of cropped handwriting photos (up to 2560px)
    const maxCroppedPhotoW = loadedPages.reduce((maxW, p) => Math.max(maxW, p.sw), 0);
    const canvasWidth = maxCroppedPhotoW > 0 ? Math.max(1280, Math.min(2560, maxCroppedPhotoW)) : 1280;
    const textScale = canvasWidth >= 1950 ? 1.25 : canvasWidth >= 1500 ? 1.12 : 1;

    const padX = Math.round(32 * textScale);
    const textMaxWidth = canvasWidth - padX * 2;
    const sectionHeaderH = Math.round(46 * textScale);
    const bodyFontSize = Math.round(18 * textScale);
    const headerFontSize = Math.round(19 * textScale);
    const bodyFont = `${bodyFontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const headerFont = `bold ${headerFontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const mcqCellBoldFont = `bold ${Math.round(17 * textScale)}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const mcqCellFont = `${Math.round(16 * textScale)}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const lineHeight = Math.round(26 * textScale);
    const blockPadY = Math.round(16 * textScale);
    const gapHeight = Math.round(14 * textScale);

    // Measure text sections using an offscreen measurement canvas
    const measureCanvas = document.createElement('canvas');
    const measureCtx = measureCanvas.getContext('2d');
    if (!measureCtx) {
      throw new Error('Trình duyệt không khởi tạo được bộ dựng ảnh Canvas.');
    }
    measureCtx.font = bodyFont;

    const rawTextSections = buildTextSectionsForComposite(detail, mcqSummary, ordered);
    const textSections = rawTextSections.map((sec) => {
      const wrapped = wrapTextLines(measureCtx, sec.body, textMaxWidth);
      const bodyHeight = Math.max(lineHeight, wrapped.length * lineHeight) + blockPadY * 2;
      return {
        title: sec.title,
        lines: wrapped,
        totalHeight: sectionHeaderH + bodyHeight,
      };
    });

    // Compute Scientific MCQ Grid block dimensions (drawn cleanly between Section 2 and Section 3B/4)
    let mcqBlockHeight = 0;
    let mcqSummaryLines: string[] = [];
    const mcqCols = 4;
    const mcqRows = mcqSummary.isMcqSubmission ? Math.ceil(mcqSummary.items.length / mcqCols) : 0;
    const mcqCellH = Math.round(58 * textScale);
    const mcqGridGap = Math.round(10 * textScale);
    let mcqBannerH = 0;

    if (mcqSummary.isMcqSubmission) {
      const bucketText = mcqSummary.buckets
        .filter((b) => b.questionNumbers.length > 0)
        .map((b) =>
          b.suggestedScore !== null
            ? `${b.rangeLabel}: ${b.correctCount}/${b.questionNumbers.length} (${b.suggestedScore.toFixed(2).replace('.', ',')}đ)`
            : `${b.rangeLabel}: ${b.answeredCount}/${b.questionNumbers.length} câu`
        )
        .join('  |  ');
      const bannerText =
        mcqSummary.hasAnswerKey && mcqSummary.totalSuggestedScore !== null
          ? `Tổng kết Phần I: Đúng ${mcqSummary.correctCount}/${mcqSummary.totalQuestions} câu · Điểm gợi ý: ${mcqSummary.totalSuggestedScore.toFixed(2).replace('.', ',')}/${mcqSummary.totalMaxScore.toFixed(2).replace('.', ',')}đ\nChi tiết từng nhóm chấm reading_1..4: ${bucketText}`
          : `Đã chọn ${mcqSummary.answeredCount}/${mcqSummary.totalQuestions} câu Phần I (Đối chiếu Đáp án chuẩn ở Mục 2 để chấm reading_1..reading_4)\nPhân nhóm: ${bucketText}`;

      mcqSummaryLines = wrapTextLines(measureCtx, bannerText, textMaxWidth - Math.round(24 * textScale));
      mcqBannerH = mcqSummaryLines.length * lineHeight + Math.round(20 * textScale);
      const gridBodyH = mcqRows * mcqCellH + Math.max(0, mcqRows - 1) * mcqGridGap;
      mcqBlockHeight = sectionHeaderH + blockPadY * 2 + mcqBannerH + Math.round(14 * textScale) + gridBodyH;
    }

    const textBlocksTotalHeight =
      textSections.reduce((sum, s) => sum + s.totalHeight, 0) +
      textSections.length * gapHeight +
      (mcqBlockHeight > 0 ? mcqBlockHeight + gapHeight : 0);

    // Preserve 1:1 native pixel resolution on cropped handwriting photos (scale < 1 ONLY if exceeding browser max height)
    const maxCanvasHeight = 26000;
    const pageOverhead =
      loadedPages.length * sectionHeaderH + Math.max(0, loadedPages.length - 1) * gapHeight;

    const nativeDrawnSizes = loadedPages.map((p) => {
      if (p.sw > canvasWidth) {
        const ratio = canvasWidth / p.sw;
        return {
          w: canvasWidth,
          h: Math.max(120, Math.round(p.sh * ratio)),
        };
      }
      return { w: p.sw, h: p.sh };
    });

    const rawSumPhotos = nativeDrawnSizes.reduce((sum, s) => sum + s.h, 0);
    const remainingBudgetForPhotos = Math.max(2400, maxCanvasHeight - textBlocksTotalHeight - pageOverhead);
    const photoScale =
      rawSumPhotos > remainingBudgetForPhotos
        ? Math.max(0.65, remainingBudgetForPhotos / Math.max(1, rawSumPhotos))
        : 1;

    const drawnPhotos = loadedPages.map((p, idx) => {
      const base = nativeDrawnSizes[idx];
      const drawW = Math.max(300, Math.round(base.w * photoScale));
      const drawH = Math.max(120, Math.round(base.h * photoScale));
      return { ...p, drawW, drawH };
    });

    const photosTotalHeight =
      drawnPhotos.length > 0
        ? drawnPhotos.reduce((sum, p) => sum + sectionHeaderH + p.drawH, 0) +
          Math.max(0, drawnPhotos.length - 1) * gapHeight
        : 0;

    const canvasHeight = textBlocksTotalHeight + photosTotalHeight + (drawnPhotos.length === 0 ? 0 : 8);

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Trình duyệt không khởi tạo được bộ ghép ảnh Canvas.');
    }

    // Light slate canvas gutter
    ctx.fillStyle = '#E2E8F0';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    let y = 0;

    // Draw Sections 0, 1, 2 (Header, Exam, Rubric)
    const drawTextSection = (sec: (typeof textSections)[number], isHeroHeader: boolean) => {
      ctx.fillStyle = isHeroHeader ? '#1E3A8A' : '#1E293B';
      ctx.fillRect(0, y, canvasWidth, sectionHeaderH);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = headerFont;
      ctx.textBaseline = 'middle';
      ctx.fillText(sec.title, padX, y + sectionHeaderH / 2);
      y += sectionHeaderH;

      const bodyHeight = Math.max(lineHeight, sec.lines.length * lineHeight) + blockPadY * 2;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, y, canvasWidth, bodyHeight);

      ctx.fillStyle = '#0F172A';
      ctx.font = bodyFont;
      ctx.textBaseline = 'top';
      let lineY = y + blockPadY;
      for (const line of sec.lines) {
        if (line) {
          ctx.fillText(line, padX, lineY);
        }
        lineY += lineHeight;
      }
      y += bodyHeight + gapHeight;
    };

    for (let i = 0; i < Math.min(3, textSections.length); i++) {
      drawTextSection(textSections[i], i === 0);
    }

    // Draw Scientific Section 3: Part I MCQ Comparison Grid
    if (mcqSummary.isMcqSubmission && mcqBlockHeight > 0) {
      ctx.fillStyle = '#0F4C81';
      ctx.fillRect(0, y, canvasWidth, sectionHeaderH);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = headerFont;
      ctx.textBaseline = 'middle';
      ctx.fillText(
        `3. PHẦN I · BẢNG ĐÁP ÁN TRẮC NGHIỆM (${mcqSummary.answeredCount}/${mcqSummary.totalQuestions} CÂU)`,
        padX,
        y + sectionHeaderH / 2
      );
      y += sectionHeaderH;

      const cardBodyH = mcqBlockHeight - sectionHeaderH;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, y, canvasWidth, cardBodyH);

      // Summary banner box
      const bannerX = padX;
      const bannerY = y + blockPadY;
      ctx.fillStyle = mcqSummary.hasAnswerKey ? '#EFF6FF' : '#F8FAFC';
      ctx.fillRect(bannerX, bannerY, textMaxWidth, mcqBannerH);
      ctx.strokeStyle = mcqSummary.hasAnswerKey ? '#93C5FD' : '#CBD5E1';
      ctx.lineWidth = Math.max(1, Math.round(textScale));
      ctx.strokeRect(bannerX, bannerY, textMaxWidth, mcqBannerH);

      ctx.fillStyle = '#0F172A';
      ctx.font = bodyFont;
      ctx.textBaseline = 'top';
      let bLineY = bannerY + Math.round(10 * textScale);
      for (const bLine of mcqSummaryLines) {
        if (bLine) {
          ctx.fillText(bLine, bannerX + Math.round(12 * textScale), bLineY);
        }
        bLineY += lineHeight;
      }

      // 4-column structured MCQ grid
      const gridStartY = bannerY + mcqBannerH + Math.round(14 * textScale);
      const cellWidth = (textMaxWidth - mcqGridGap * (mcqCols - 1)) / mcqCols;

      mcqSummary.items.forEach((item, idx) => {
        const col = idx % mcqCols;
        const row = Math.floor(idx / mcqCols);
        const cx = padX + col * (cellWidth + mcqGridGap);
        const cy = gridStartY + row * (mcqCellH + mcqGridGap);

        let bg = '#F8FAFC';
        let border = '#CBD5E1';
        let badgeColor = '#1E3A8A';
        if (item.isCorrect === true) {
          bg = '#ECFDF5';
          border = '#6EE7B7';
          badgeColor = '#047857';
        } else if (item.isCorrect === false) {
          bg = '#FEF2F2';
          border = '#FCA5A5';
          badgeColor = '#B91C1C';
        }

        ctx.fillStyle = bg;
        ctx.fillRect(cx, cy, cellWidth, mcqCellH);
        ctx.strokeStyle = border;
        ctx.lineWidth = Math.max(1, Math.round(textScale));
        ctx.strokeRect(cx, cy, cellWidth, mcqCellH);

        const cellPadX = Math.round(12 * textScale);
        ctx.fillStyle = '#0F172A';
        ctx.font = mcqCellBoldFont;
        ctx.textBaseline = 'middle';
        ctx.fillText(
          `Câu ${String(item.number).padStart(2, '0')}`,
          cx + cellPadX,
          cy + mcqCellH * 0.34
        );

        ctx.fillStyle = badgeColor;
        ctx.font = mcqCellFont;
        const statusLine = item.correct
          ? `HS: ${item.chosen || '—'}  |  ĐA: ${item.correct}  ${item.isCorrect ? '✓' : '✗'}`
          : `HS chọn: ${item.chosen || '(Bỏ trống)'}`;
        ctx.fillText(statusLine, cx + cellPadX, cy + mcqCellH * 0.72);
      });

      y += cardBodyH + gapHeight;
    }

    // Draw remaining text section (e.g. Section 3 or 3B)
    for (let i = 3; i < textSections.length; i++) {
      drawTextSection(textSections[i], false);
    }

    // Draw all auto-cropped student handwriting pages at native resolution sequentially below
    for (let i = 0; i < drawnPhotos.length; i++) {
      const page = drawnPhotos[i];

      ctx.fillStyle = '#0F172A';
      ctx.fillRect(0, y, canvasWidth, sectionHeaderH);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = headerFont;
      ctx.textBaseline = 'middle';
      ctx.fillText(page.label, padX, y + sectionHeaderH / 2);
      y += sectionHeaderH;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, y, canvasWidth, page.drawH);
      const offsetX = Math.round((canvasWidth - page.drawW) / 2);
      ctx.drawImage(
        page.processedCanvas,
        0,
        0,
        page.sw,
        page.sh,
        offsetX,
        y,
        page.drawW,
        page.drawH
      );
      y += page.drawH;

      if (i < drawnPhotos.length - 1) {
        y += gapHeight;
      }
    }

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) {
      throw new Error('Không thể xuất ảnh ghép trọn bộ PNG.');
    }

    // Keep crisp high-quality JPEG for Chrome extension IPC (only step down gently if extraordinarily tall)
    let extensionDataUrl = canvas.toDataURL('image/jpeg', 0.92);
    if (extensionDataUrl.length > 6_500_000) {
      extensionDataUrl = canvas.toDataURL('image/jpeg', 0.85);
    }
    const extensionFileExt: 'jpg' | 'png' = extensionDataUrl.startsWith('data:image/jpeg')
      ? 'jpg'
      : 'png';

    return {
      blob,
      dataUrl: extensionDataUrl,
      extensionDataUrl,
      extensionFileExt,
      pageCount: drawnPhotos.length,
      width: canvasWidth,
      height: canvasHeight,
    };
  } finally {
    for (const p of loadedPages) {
      p.cleanup();
    }
  }
}

export interface StitchedPdfPackageResult {
  blob: Blob;
  dataUrl: string;
  fileName: string;
  pageCount: number;
  photoCount: number;
  mergedPdfCount: number;
  rotatedCount: number;
  examVisualPageCount?: number;
  examVisualSource?: 'local' | 'drive' | 'none';
  examVisualWarning?: string;
}

function getOrderedPdfAttachments(images: SubmissionImageMeta[]): SubmissionImageMeta[] {
  const scopeRank = new Map<string, number>([
    ['full_submission', 0],
    ...QUESTION_DEFINITIONS.map((q, idx) => [q.id, idx + 1] as const),
  ]);
  return images
    .filter((img) => img.mimeType === 'application/pdf' && Boolean(img.url))
    .slice()
    .sort((a, b) => {
      const ra = scopeRank.get(a.questionId) ?? 99;
      const rb = scopeRank.get(b.questionId) ?? 99;
      if (ra !== rb) return ra - rb;
      return (a.pageOrder || 1) - (b.pageOrder || 1);
    });
}

async function canvasToUint8Array(
  canvas: HTMLCanvasElement,
  mimeType: 'image/jpeg' | 'image/png',
  quality?: number
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), mimeType, quality)
  );
  if (!blob) {
    throw new Error('Không thể mã hóa trang ảnh sang PDF.');
  }
  return new Uint8Array(await blob.arrayBuffer());
}

async function uint8ArrayToBase64DataUrl(bytes: Uint8Array, mimeType: string): Promise<string> {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Không thể đọc dữ liệu PDF trọn bộ.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Packages ALL submission materials into ONE crisp PDF file for Gemini:
 * 1) Paginated crisp summary pages: Student Info + Full Exam + Official Rubric + Scientific 16-MCQ Grid + Typed Essay
 * 2) Auto-rotated (fixes sideways ±90° shots, preserves upright) & blank-trimmed native-res handwriting photos
 * 3) All student-uploaded PDF files merged directly page-by-page via pdf-lib.
 */
export async function buildSubmissionPdfPackage(
  detail: SubmissionDetail,
  token: string
): Promise<StitchedPdfPackageResult> {
  if (typeof document === 'undefined') {
    throw new Error('Chức năng đóng gói PDF chỉ hoạt động trên trình duyệt.');
  }

  const orderedPhotos = getOrderedImageAttachments(detail.images || []);
  const orderedPdfs = getOrderedPdfAttachments(detail.images || []);
  const scopeTitleMap = new Map<string, string>(
    QUESTION_DEFINITIONS.map((q) => [q.id, q.shortLabel])
  );
  scopeTitleMap.set('full_submission', 'Trọn bài');

  const mcqSummary = evaluateMcqSubmission({
    typedAnswers: detail.typedAnswers,
    mcqAnswers: detail.mcqAnswers,
    examFullText: detail.examFullText,
    rubricText: detail.rubricText,
  });

  const pdfDoc = await PDFDocument.create();
  const safeStudent = detail.studentName.trim().replace(/\s+/g, '_') || 'hoc_sinh';
  pdfDoc.setTitle(`${detail.className} - ${detail.studentName} - ${detail.examTitle}`);

  // Pre-load original / visual Image-PDF of the Exam & Answer Key so Section 1 header states the exact page count
  let examVisualDoc: PDFDocument | null = null;
  let examVisualPageCount = 0;
  let examVisualSource: 'local' | 'drive' | 'none' = 'none';
  let examVisualWarning: string | undefined;
  try {
    let visualBytes: ArrayBuffer | null = null;
    const localVisual = await getExamVisualPdf(detail.examId).catch(() => null);
    if (localVisual?.blob && localVisual.blob.size > 500) {
      visualBytes = await localVisual.blob.arrayBuffer();
      examVisualSource = 'local';
    } else if (detail.examVisualPdfUrl) {
      const resolvedVisualUrl = toProxiedDriveFileUrl(
        detail.examVisualPdfUrl,
        loadLocalDriveConfig().webhookUrl
      );
      const isDriveProxy = resolvedVisualUrl.startsWith('/api/storage/');
      const visRes = await fetch(
        resolvedVisualUrl,
        token && !isDriveProxy ? { headers: { Authorization: `Bearer ${token}` } } : undefined
      );
      if (visRes.ok) {
        visualBytes = await visRes.arrayBuffer();
        examVisualSource = 'drive';
      } else {
        examVisualWarning = `Không tải được PDF gốc đề & ĐA từ Google Drive (HTTP ${visRes.status}).`;
      }
    }
    if (visualBytes && visualBytes.byteLength > 500) {
      const loadedVisDoc = await PDFDocument.load(visualBytes, { ignoreEncryption: true });
      if (loadedVisDoc.getPageCount() > 0) {
        examVisualDoc = loadedVisDoc;
        examVisualPageCount = loadedVisDoc.getPageCount();
      }
    }
  } catch (visErr) {
    examVisualSource = 'none';
    if (detail.examVisualPdfUrl) {
      examVisualWarning = `Không đọc được PDF gốc đề & ĐA (${visErr instanceof Error ? visErr.message : 'lỗi tệp'}).`;
    }
  }

  // Helper: render a slim, crisp divider banner page for Gemini to separate Exam/Key vs Student Work
  const addSectionDividerPage = async (
    bgHex: string,
    title: string,
    subtitle: string
  ) => {
    const dCanvas = document.createElement('canvas');
    dCanvas.width = 1240;
    dCanvas.height = 240;
    const dCtx = dCanvas.getContext('2d');
    if (!dCtx) return;
    dCtx.fillStyle = bgHex;
    dCtx.fillRect(0, 0, dCanvas.width, dCanvas.height);
    dCtx.fillStyle = '#FFFFFF';
    dCtx.font =
      'bold 34px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    dCtx.textBaseline = 'middle';
    dCtx.fillText(title, 56, 92);
    dCtx.fillStyle = '#E2E8F0';
    dCtx.font =
      '22px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    dCtx.fillText(subtitle, 56, 158);
    const dBytes = await canvasToUint8Array(dCanvas, 'image/jpeg', 0.92);
    const embedded = await pdfDoc.embedJpg(dBytes);
    const pdfW = 595.28;
    const pdfH = (dCanvas.height / dCanvas.width) * pdfW;
    const dPage = pdfDoc.addPage([pdfW, pdfH]);
    dPage.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
  };

  // 1. Render crisp paginated A4-proportioned canvases for text sections & 16-MCQ table
  const textPageW = 1240;
  const maxTextPageH = 1754;
  const padX = 48;
  const textMaxWidth = textPageW - padX * 2;
  const sectionHeaderH = 48;
  const bodyFontSize = 20;
  const headerFontSize = 21;
  const bodyFont = `${bodyFontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  const headerFont = `bold ${headerFontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  const mcqCellBoldFont = `bold 18px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  const mcqCellFont = `17px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  const lineHeight = 29;
  const blockPadY = 16;
  const gapY = 16;

  const mCanvas = document.createElement('canvas');
  const mCtx = mCanvas.getContext('2d');
  if (!mCtx) {
    throw new Error('Trình duyệt không khởi tạo được bộ dựng trang PDF.');
  }
  mCtx.font = bodyFont;

  const rawTextSections = buildTextSectionsForComposite(
    detail,
    mcqSummary,
    orderedPhotos,
    examVisualPageCount
  );

  // Helper: allocate a fresh A4-proportioned white page canvas
  const textPageCanvases: HTMLCanvasElement[] = [];
  let curCanvas: HTMLCanvasElement | null = null;
  let curCtx: CanvasRenderingContext2D | null = null;
  let curY = 24;

  const startNewTextPage = () => {
    const c = document.createElement('canvas');
    c.width = textPageW;
    c.height = maxTextPageH;
    const cx = c.getContext('2d');
    if (!cx) throw new Error('Không khởi tạo được trang PDF văn bản.');
    cx.fillStyle = '#FFFFFF';
    cx.fillRect(0, 0, textPageW, maxTextPageH);
    textPageCanvases.push(c);
    curCanvas = c;
    curCtx = cx;
    curY = 28;
  };

  startNewTextPage();

  const drawPaginatedTextSection = (title: string, body: string, isHeroHeader: boolean) => {
    const wrapped = wrapTextLines(mCtx, body, textMaxWidth);
    let idx = 0;
    let partIdx = 0;

    while (idx < wrapped.length || partIdx === 0) {
      if (!curCtx || curY + sectionHeaderH + lineHeight + blockPadY > maxTextPageH - 28) {
        startNewTextPage();
      }
      const cx = curCtx!;
      const bannerTitle = partIdx === 0 ? title : `${title} (tiếp theo)`;
      cx.fillStyle = isHeroHeader && partIdx === 0 ? '#1E3A8A' : '#1E293B';
      cx.fillRect(padX, curY, textMaxWidth, sectionHeaderH);
      cx.fillStyle = '#FFFFFF';
      cx.font = headerFont;
      cx.textBaseline = 'middle';
      cx.fillText(bannerTitle, padX + 16, curY + sectionHeaderH / 2);
      curY += sectionHeaderH + blockPadY * 0.7;

      cx.fillStyle = '#0F172A';
      cx.font = bodyFont;
      cx.textBaseline = 'top';

      const availableLines = Math.max(
        1,
        Math.floor((maxTextPageH - 36 - curY) / lineHeight)
      );
      const endIdx = Math.min(wrapped.length, idx + availableLines);
      for (let i = idx; i < endIdx; i++) {
        if (wrapped[i]) {
          cx.fillText(wrapped[i], padX + 6, curY);
        }
        curY += lineHeight;
      }
      idx = endIdx;
      partIdx++;
      curY += gapY;

      if (idx >= wrapped.length) break;
    }
  };

  // Draw Hero Header + Exam + Rubric
  for (let i = 0; i < Math.min(3, rawTextSections.length); i++) {
    drawPaginatedTextSection(rawTextSections[i].title, rawTextSections[i].body, i === 0);
  }

  // Draw Scientific 16-MCQ Grid
  if (mcqSummary.isMcqSubmission) {
    const mcqCols = 4;
    const mcqRows = Math.ceil(mcqSummary.items.length / mcqCols);
    const mcqCellH = 62;
    const mcqGridGap = 10;

    const bucketText = mcqSummary.buckets
      .filter((b) => b.questionNumbers.length > 0)
      .map((b) =>
        b.suggestedScore !== null
          ? `${b.rangeLabel}: ${b.correctCount}/${b.questionNumbers.length} (${b.suggestedScore.toFixed(2).replace('.', ',')}đ)`
          : `${b.rangeLabel}: ${b.answeredCount}/${b.questionNumbers.length} câu`
      )
      .join('  |  ');
    const bannerText =
      mcqSummary.hasAnswerKey && mcqSummary.totalSuggestedScore !== null
        ? `Tổng kết Phần I: Đúng ${mcqSummary.correctCount}/${mcqSummary.totalQuestions} câu · Điểm gợi ý: ${mcqSummary.totalSuggestedScore.toFixed(2).replace('.', ',')}/${mcqSummary.totalMaxScore.toFixed(2).replace('.', ',')}đ\nChi tiết từng nhóm chấm reading_1..4: ${bucketText}`
        : `Đã chọn ${mcqSummary.answeredCount}/${mcqSummary.totalQuestions} câu Phần I (Đối chiếu Đáp án chuẩn ở Mục 2 để chấm reading_1..reading_4)\nPhân nhóm: ${bucketText}`;

    const bannerLines = wrapTextLines(mCtx, bannerText, textMaxWidth - 28);
    const bannerH = bannerLines.length * lineHeight + 20;
    const gridBodyH = mcqRows * mcqCellH + Math.max(0, mcqRows - 1) * mcqGridGap;
    const neededH = sectionHeaderH + blockPadY + bannerH + 14 + gridBodyH + 16;

    if (!curCtx || curY + neededH > maxTextPageH - 24) {
      startNewTextPage();
    }
    const cx = curCtx!;
    cx.fillStyle = '#0F4C81';
    cx.fillRect(padX, curY, textMaxWidth, sectionHeaderH);
    cx.fillStyle = '#FFFFFF';
    cx.font = headerFont;
    cx.textBaseline = 'middle';
    cx.fillText(
      `3. PHẦN I · KẾT QUẢ LÀM TRẮC NGHIỆM CỦA HỌC SINH (${mcqSummary.answeredCount}/${mcqSummary.totalQuestions} CÂU)`,
      padX + 16,
      curY + sectionHeaderH / 2
    );
    curY += sectionHeaderH + 12;

    cx.fillStyle = mcqSummary.hasAnswerKey ? '#EFF6FF' : '#F8FAFC';
    cx.fillRect(padX, curY, textMaxWidth, bannerH);
    cx.strokeStyle = mcqSummary.hasAnswerKey ? '#93C5FD' : '#CBD5E1';
    cx.lineWidth = 1.5;
    cx.strokeRect(padX, curY, textMaxWidth, bannerH);

    cx.fillStyle = '#0F172A';
    cx.font = bodyFont;
    cx.textBaseline = 'top';
    let bY = curY + 10;
    for (const line of bannerLines) {
      if (line) cx.fillText(line, padX + 14, bY);
      bY += lineHeight;
    }

    const gridTop = curY + bannerH + 14;
    const cellW = (textMaxWidth - mcqGridGap * (mcqCols - 1)) / mcqCols;
    mcqSummary.items.forEach((item, idx) => {
      const col = idx % mcqCols;
      const row = Math.floor(idx / mcqCols);
      const cellX = padX + col * (cellW + mcqGridGap);
      const cellY = gridTop + row * (mcqCellH + mcqGridGap);

      let bg = '#F8FAFC';
      let border = '#CBD5E1';
      let badgeColor = '#1E3A8A';
      if (item.isCorrect === true) {
        bg = '#ECFDF5';
        border = '#6EE7B7';
        badgeColor = '#047857';
      } else if (item.isCorrect === false) {
        bg = '#FEF2F2';
        border = '#FCA5A5';
        badgeColor = '#B91C1C';
      }

      cx.fillStyle = bg;
      cx.fillRect(cellX, cellY, cellW, mcqCellH);
      cx.strokeStyle = border;
      cx.lineWidth = 1.5;
      cx.strokeRect(cellX, cellY, cellW, mcqCellH);

      cx.fillStyle = '#0F172A';
      cx.font = mcqCellBoldFont;
      cx.textBaseline = 'middle';
      cx.fillText(`Câu ${String(item.number).padStart(2, '0')}`, cellX + 12, cellY + mcqCellH * 0.34);

      cx.fillStyle = badgeColor;
      cx.font = mcqCellFont;
      const txt = item.correct
        ? `HS: ${item.chosen || '—'}  |  ĐA: ${item.correct}  ${item.isCorrect ? '✓' : '✗'}`
        : `HS chọn: ${item.chosen || '(Trống)'}`;
      cx.fillText(txt, cellX + 12, cellY + mcqCellH * 0.72);
    });

    curY = gridTop + gridBodyH + gapY;
  }

  // Remaining text sections (Section 3 or 3B typed essays)
  for (let i = 3; i < rawTextSections.length; i++) {
    drawPaginatedTextSection(rawTextSections[i].title, rawTextSections[i].body, false);
  }

  // Trim blank bottom of final text page and embed all text canvases into pdfDoc
  for (let pIdx = 0; pIdx < textPageCanvases.length; pIdx++) {
    const srcCanvas = textPageCanvases[pIdx];
    const isLast = pIdx === textPageCanvases.length - 1;
    let finalCanvas = srcCanvas;
    if (isLast && curY > 80 && curY < maxTextPageH - 40) {
      const trimmedH = Math.min(maxTextPageH, Math.ceil(curY + 24));
      const tCanvas = document.createElement('canvas');
      tCanvas.width = textPageW;
      tCanvas.height = trimmedH;
      const tCtx = tCanvas.getContext('2d');
      if (tCtx) {
        tCtx.drawImage(srcCanvas, 0, 0, textPageW, trimmedH, 0, 0, textPageW, trimmedH);
        finalCanvas = tCanvas;
      }
    }

    const jpgBytes = await canvasToUint8Array(finalCanvas, 'image/jpeg', 0.92);
    const embedded = await pdfDoc.embedJpg(jpgBytes);
    const pdfW = 595.28; // A4 width in pt
    const pdfH = (finalCanvas.height / finalCanvas.width) * pdfW;
    const page = pdfDoc.addPage([pdfW, pdfH]);
    page.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
  }

  // 1B. Merge original / visual Image-PDF pages of the Exam & Answer Key with a clear divider banner
  if (examVisualDoc && examVisualPageCount > 0) {
    try {
      const visIndices = examVisualDoc.getPageIndices();
      if (visIndices.length > 0) {
        await addSectionDividerPage(
          '#1E3A8A',
          `PHỤ LỤC A · PDF GỐC ĐỀ BÀI & ĐÁP ÁN (${examVisualPageCount} TRANG)`,
          `${detail.examTitle} · Đối chiếu trực tiếp hình vẽ, bảng biểu, công thức và biểu điểm gốc`
        );
        const copiedVisPages = await pdfDoc.copyPages(examVisualDoc, visIndices);
        copiedVisPages.forEach((p) => pdfDoc.addPage(p));
      }
    } catch {
      examVisualPageCount = 0;
      examVisualSource = 'none';
      examVisualWarning = 'Không thể ghép các trang PDF gốc của đề & đáp án vào gói chấm.';
    }
  }

  // Insert crisp divider banner before student work when exam PDF is included
  if (examVisualPageCount > 0 && (orderedPhotos.length > 0 || orderedPdfs.length > 0)) {
    await addSectionDividerPage(
      '#0F766E',
      `PHỤ LỤC B · BÀI LÀM CỦA HỌC SINH (${orderedPhotos.length} ẢNH${orderedPdfs.length > 0 ? ` + ${orderedPdfs.length} PDF` : ''})`,
      `Học sinh: ${detail.studentName} · Lớp ${detail.className} · Chấm đối chiếu theo Đề & Đáp án ở Phụ lục A`
    );
  }

  // 2. Embed every handwriting photo (auto-rotated upright if 90°/270° & blank-margin cropped at native res)
  let rotatedCount = 0;
  for (let i = 0; i < orderedPhotos.length; i++) {
    const meta = orderedPhotos[i];
    const loaded = await loadImageElement(meta.url, token);
    try {
      const processed = prepareCleanRotatedHandwritingCanvas(loaded.img);
      if (processed.rotatedAngle !== 0) rotatedCount++;
      const scopeName = scopeTitleMap.get(meta.questionId) || meta.questionId;
      const qTag = extractQuestionTagFromMeta(meta).label;
      const questionHeading = qTag ? `${qTag} (${scopeName})` : scopeName;
      const tags: string[] = [];
      if (processed.rotatedAngle !== 0) tags.push(`Đã xoay thẳng ${processed.rotatedAngle}°`);
      tags.push(processed.wasCropped ? 'Đã cắt viền trống' : 'Ảnh gốc');

      const headerH = Math.max(48, Math.round(processed.width * 0.036));
      const stamped = document.createElement('canvas');
      stamped.width = processed.width;
      stamped.height = processed.height + headerH;
      const sCtx = stamped.getContext('2d');
      if (!sCtx) continue;

      sCtx.fillStyle = '#0F172A';
      sCtx.fillRect(0, 0, stamped.width, headerH);
      sCtx.fillStyle = '#FFFFFF';
      const hdrFontPx = Math.max(18, Math.round(headerH * 0.45));
      sCtx.font = `bold ${hdrFontPx}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      sCtx.textBaseline = 'middle';
      sCtx.fillText(
        `4.${i + 1} · ẢNH TỰ LUẬN · ${questionHeading} · Tờ ${meta.pageOrder || 1} (${i + 1}/${orderedPhotos.length}) · ${tags.join(' · ')}`,
        Math.round(hdrFontPx * 0.9),
        headerH / 2
      );
      sCtx.drawImage(processed.canvas, 0, headerH);

      const jpgBytes = await canvasToUint8Array(stamped, 'image/jpeg', 0.92);
      const embedded = await pdfDoc.embedJpg(jpgBytes);
      // Scale to comfortable readable PDF page width while preserving exact image pixel density inside embedded JPEG
      const pdfW = Math.min(842, Math.max(595.28, Math.round(stamped.width * 0.5)));
      const pdfH = (stamped.height / stamped.width) * pdfW;
      const page = pdfDoc.addPage([pdfW, pdfH]);
      page.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
    } finally {
      loaded.cleanup();
    }
  }

  // 3. Merge any student-submitted PDF attachments directly page-by-page
  let mergedPdfCount = 0;
  for (const pdfMeta of orderedPdfs) {
    try {
      const resolvedPdfUrl = toProxiedDriveImageUrl(
        pdfMeta.url,
        loadLocalDriveConfig().webhookUrl
      );
      const isDriveProxy = resolvedPdfUrl.startsWith('/api/storage/gdrive-image');
      const res = await fetch(
        resolvedPdfUrl,
        token && !isDriveProxy ? { headers: { Authorization: `Bearer ${token}` } } : undefined
      );
      if (!res.ok) continue;
      const srcBytes = await res.arrayBuffer();
      const srcDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
      const indices = srcDoc.getPageIndices();
      if (indices.length > 0) {
        const copiedPages = await pdfDoc.copyPages(srcDoc, indices);
        copiedPages.forEach((p) => pdfDoc.addPage(p));
        mergedPdfCount++;
      }
    } catch {
      // Skip unreadable/corrupted student PDF gracefully without aborting other pages
    }
  }

  const pdfBytes = await pdfDoc.save();
  const pdfBlob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const pdfDataUrl = await uint8ArrayToBase64DataUrl(pdfBytes, 'application/pdf');
  const fileName = `${detail.className}_${safeStudent}_bai_lam_tron_bo.pdf`;

  return {
    blob: pdfBlob,
    dataUrl: pdfDataUrl,
    fileName,
    pageCount: pdfDoc.getPageCount(),
    photoCount: orderedPhotos.length,
    mergedPdfCount,
    rotatedCount,
    examVisualPageCount,
    examVisualSource,
    examVisualWarning,
  };
}

export async function copyImageBlobToClipboard(blob: Blob): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === 'undefined'
  ) {
    throw new Error('Trình duyệt hiện tại không cho phép chép ảnh trực tiếp vào khay nhớ tạm.');
  }
  await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
}

export function downloadBlobFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function parseFlexibleScore(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(',', '.').replace(/[^0-9.\-]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function roundToTwo(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizeQuestionId(rawId: unknown, idx: number): QuestionId | null {
  const s = String(rawId || '')
    .trim()
    .toLowerCase();
  if (
    s === 'reading_1' ||
    s === 'reading_2' ||
    s === 'reading_3' ||
    s === 'reading_4' ||
    s === 'writing_paragraph' ||
    s === 'writing_essay'
  ) {
    return s;
  }
  if (/^(?:cau|câu)[_\s.-]*1\b|^c1\b|(?:đọc hiểu|doc hieu)[^\d]*1\b/.test(s)) return 'reading_1';
  if (/^(?:cau|câu)[_\s.-]*2\b|^c2\b|(?:đọc hiểu|doc hieu)[^\d]*2\b/.test(s)) return 'reading_2';
  if (/^(?:cau|câu)[_\s.-]*3\b|^c3\b|(?:đọc hiểu|doc hieu)[^\d]*3\b/.test(s)) return 'reading_3';
  if (/^(?:cau|câu)[_\s.-]*4\b|^c4\b|(?:đọc hiểu|doc hieu)[^\d]*4\b/.test(s)) return 'reading_4';
  if (/(paragraph|doan[_\s-]?van|đoạn[_\s-]?văn|viết đoạn|viet doan)/.test(s)) {
    return 'writing_paragraph';
  }
  if (/(essay|bai[_\s-]?van|bài[_\s-]?văn|viết bài|viet bai)/.test(s)) {
    return 'writing_essay';
  }
  return QUESTION_DEFINITIONS[idx]?.id ?? null;
}

function extractBalancedBraceSpans(text: string): string[] {
  const spans: string[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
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
      const start = stack.pop()!;
      if (i - start >= 30) {
        spans.push(text.slice(start, i + 1));
      }
    }
  }
  return spans;
}

function repairUnescapedLatexBackslashes(jsonStr: string): string {
  // Replace unescaped single backslashes (e.g. \frac, \sqrt, \times) inside JSON strings with \\
  return jsonStr.replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\');
}

function extractCandidateJsonObjects(rawText: string): Record<string, unknown>[] {
  const candidates: string[] = [];

  // 1. Prioritize <GRADING_JSON>...</GRADING_JSON> wrapper (latest first)
  const gradingTagRegex = /<GRADING_JSON>\s*([\s\S]*?)<\/GRADING_JSON>/gi;
  const tagMatches: string[] = [];
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = gradingTagRegex.exec(rawText)) !== null) {
    if (tagMatch[1]?.trim()) {
      tagMatches.push(tagMatch[1].trim());
    }
  }
  tagMatches.reverse();
  candidates.push(...tagMatches);

  // 2. Fallback to ```json ... ``` fenced blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenceMatches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(rawText)) !== null) {
    if (match[1]?.trim()) {
      fenceMatches.push(match[1].trim());
    }
  }
  fenceMatches.reverse();
  candidates.push(...fenceMatches);

  // 3. Fallback to balanced brace spans
  const braceSpans = extractBalancedBraceSpans(rawText);
  for (let i = braceSpans.length - 1; i >= 0; i--) {
    candidates.push(braceSpans[i].trim());
  }

  const parsedObjects: Record<string, unknown>[] = [];
  for (const snippet of candidates) {
    const cleaned = snippet
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u00A0\u200B\uFEFF]/g, ' ')
      .replace(/^\s*\/\/.*$/gm, '');
    const escapedLatex = repairUnescapedLatexBackslashes(cleaned);
    const attempts = [
      cleaned,
      cleaned.replace(/,\s*([}\]])/g, '$1'),
      escapedLatex,
      escapedLatex.replace(/,\s*([}\]])/g, '$1'),
      escapedLatex
        .replace(/:\s*(\d+),(\d+)(\s*[,}\]])/g, ': $1.$2$3')
        .replace(/,\s*([}\]])/g, '$1'),
    ];
    for (const textAttempt of attempts) {
      try {
        const obj = JSON.parse(textAttempt) as unknown;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsedObjects.push(obj as Record<string, unknown>);
          break;
        }
      } catch {
        // Continue trying next attempt
      }
    }
  }

  return parsedObjects;
}

export interface ParsedGeminiManualGrade {
  questions: QuestionGrade[];
  summary: GradingResult['summary'];
  scores: {
    reading: number;
    paragraph: number;
    essay: number;
    rawTotal: number;
    total: number;
  };
  maxScores: {
    reading: number;
    paragraph: number;
    essay: number;
    total: number;
  };
  ocrWarnings: string[];
  needsTeacherReview: boolean;
  reviewReason: string | null;
}

const AI_ALERT_PATTERN =
  /(nghi vấn\s*(?:sử dụng|dùng)?\s*ai|dấu hiệu\s*ai|sử dụng\s*ai|dùng\s*ai|chatbot\s*ai|mô hình ngôn ngữ|phát hiện[^.\n]{0,30}\bai\b)/i;
const VIOLATION_ALERT_PATTERN =
  /(cảnh báo vi phạm|chép bài giải|chép văn mẫu|bắt buộc viết tay|bài nộp đánh máy|không chấm[^\n]{0,25}0 điểm|ghi 0 điểm)/i;

export function isIntegrityWarningText(text: string | null | undefined): boolean {
  const s = (text || '').trim();
  if (!s) return false;
  return AI_ALERT_PATTERN.test(s) || VIOLATION_ALERT_PATTERN.test(s);
}

export interface IntegrityAlertSummary {
  hasAlert: boolean;
  hasAiAlert: boolean;
  isHardViolation: boolean;
  title: string;
  shortLabel: string;
  reasons: string[];
}

export function extractIntegrityAlert(input: {
  ocrWarnings?: Array<string | null | undefined> | null;
  mistakes?: string | null;
  questionImprovements?: Array<string | null | undefined>;
}): IntegrityAlertSummary {
  const candidates: string[] = [];
  for (const w of input.ocrWarnings || []) {
    const clean = (w || '').trim();
    if (clean && isIntegrityWarningText(clean)) candidates.push(clean);
  }
  const mistakes = (input.mistakes || '').trim();
  if (mistakes && isIntegrityWarningText(mistakes)) {
    candidates.push(mistakes);
  }
  for (const imp of input.questionImprovements || []) {
    const clean = (imp || '').trim();
    if (clean && isIntegrityWarningText(clean)) candidates.push(clean);
  }

  const reasons = Array.from(new Set(candidates));
  const combined = reasons.join('\n');
  const hasAiAlert = AI_ALERT_PATTERN.test(combined);
  const isHardViolation = VIOLATION_ALERT_PATTERN.test(combined);
  const hasAlert = reasons.length > 0;

  let title = '';
  let shortLabel = '';
  if (hasAiAlert && isHardViolation) {
    title = 'CẢNH BÁO ĐỎ: PHÁT HIỆN SỬ DỤNG AI / VI PHẠM QUY ĐỊNH LÀM BÀI';
    shortLabel = 'Cảnh báo AI / Vi phạm';
  } else if (hasAiAlert) {
    title = 'CẢNH BÁO: NGHI VẤN SỬ DỤNG AI TRONG BÀI LÀM';
    shortLabel = 'Nghi vấn sử dụng AI';
  } else if (hasAlert) {
    title = 'CẢNH BÁO VI PHẠM QUY ĐỊNH LÀM BÀI';
    shortLabel = 'Cảnh báo vi phạm';
  }

  return { hasAlert, hasAiAlert, isHardViolation, title, shortLabel, reasons };
}

export function parseGeminiManualResultJson(rawText: string): ParsedGeminiManualGrade {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Vui lòng dán kết quả từ Google Gemini vào ô bên trên trước khi áp dụng.');
  }

  const objects = extractCandidateJsonObjects(trimmed);
  const payload =
    objects.find(
      (obj) => Array.isArray(obj.questions) || (obj.scores && typeof obj.scores === 'object')
    ) || objects[0];

  if (!payload) {
    throw new Error(
      'Không tìm thấy khối dữ liệu ```json ... ``` hợp lệ trong nội dung vừa dán. Hãy bảo Gemini xuất kèm khối JSON ở cuối câu trả lời.'
    );
  }

  const questionById = new Map<QuestionId, Record<string, unknown>>();
  if (Array.isArray(payload.questions)) {
    payload.questions.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const rec = item as Record<string, unknown>;
      const qId = normalizeQuestionId(rec.questionId ?? rec.id ?? rec.label, idx);
      if (qId && !questionById.has(qId)) {
        questionById.set(qId, rec);
      }
    });
  } else if (payload.questions && typeof payload.questions === 'object') {
    Object.entries(payload.questions as Record<string, unknown>).forEach(([key, val], idx) => {
      if (!val || typeof val !== 'object') return;
      const rec = val as Record<string, unknown>;
      const qId = normalizeQuestionId(rec.questionId ?? rec.id ?? key, idx);
      if (qId && !questionById.has(qId)) {
        questionById.set(qId, rec);
      }
    });
  }

  const hasQuestionList = questionById.size > 0;

  const questions: QuestionGrade[] = QUESTION_DEFINITIONS.map((def) => {
    if (!hasQuestionList) {
      return {
        questionId: def.id,
        label: def.label,
        maxScore: def.defaultMaxScore,
        score: 0,
        criteria: [],
        strengths: '',
        improvements: '',
        suggestion: '',
      };
    }

    const rawQ = questionById.get(def.id);
    const parsedMax = rawQ ? parseFlexibleScore(rawQ.maxScore) : null;
    // Use exam-specific maxScore returned by Gemini (including 0 when an exam omits a question);
    // fall back to defaultMaxScore only when Gemini omitted maxScore.
    const maxScore =
      parsedMax !== null && parsedMax >= 0
        ? roundToTwo(parsedMax)
        : rawQ
          ? def.defaultMaxScore
          : 0;
    const rawScoreVal = rawQ ? parseFlexibleScore(rawQ.score) : null;
    const score =
      rawScoreVal !== null ? Math.max(0, Math.min(maxScore, roundToTwo(rawScoreVal))) : 0;
    const rawLabel = rawQ && typeof rawQ.label === 'string' ? rawQ.label.trim() : '';

    const criteria: CriterionGrade[] = Array.isArray(rawQ?.criteria)
      ? (rawQ?.criteria as Array<Record<string, unknown>>)
          .filter((c) => c && typeof c === 'object')
          .slice(0, 8)
          .map((c) => {
            const cMax = Math.max(0, roundToTwo(parseFlexibleScore(c.maxScore) ?? maxScore));
            const cScore = Math.max(
              0,
              Math.min(cMax || maxScore, roundToTwo(parseFlexibleScore(c.score) ?? 0))
            );
            return {
              name: String(c.name || 'Tiêu chí').trim(),
              maxScore: cMax || maxScore,
              score: cScore,
              evidence: String(c.evidence || '').trim(),
              comment: String(c.comment || '').trim(),
            };
          })
      : [];

    return {
      questionId: def.id,
      label: rawLabel || def.label,
      maxScore,
      score,
      criteria,
      strengths: String(rawQ?.strengths || '').trim(),
      improvements: String(rawQ?.improvements || '').trim(),
      suggestion: String(rawQ?.suggestion || '').trim(),
    };
  });

  const maxReading = roundToTwo(
    questions
      .filter((q) => q.questionId.startsWith('reading_'))
      .reduce((sum, q) => sum + (Number(q.maxScore) || 0), 0)
  );
  const maxParagraph = roundToTwo(
    questions.find((q) => q.questionId === 'writing_paragraph')?.maxScore ?? 0
  );
  const maxEssay = roundToTwo(
    questions.find((q) => q.questionId === 'writing_essay')?.maxScore ?? 0
  );
  const maxTotal = roundToTwo(maxReading + maxParagraph + maxEssay) || 10;

  const readingSum = roundToTwo(
    questions
      .filter((q) => q.questionId.startsWith('reading_'))
      .reduce((sum, q) => sum + q.score, 0)
  );
  const reading = maxReading > 0 ? Math.min(maxReading, readingSum) : readingSum;
  const paragraphVal = roundToTwo(
    questions.find((q) => q.questionId === 'writing_paragraph')?.score ?? 0
  );
  const paragraph = maxParagraph > 0 ? Math.min(maxParagraph, paragraphVal) : paragraphVal;
  const essayVal = roundToTwo(
    questions.find((q) => q.questionId === 'writing_essay')?.score ?? 0
  );
  const essay = maxEssay > 0 ? Math.min(maxEssay, essayVal) : essayVal;

  const rawTotal = roundToTwo(reading + paragraph + essay);
  const total = Math.min(maxTotal, Math.round(rawTotal * 4) / 4);

  const rawSummary =
    payload.summary && typeof payload.summary === 'object'
      ? (payload.summary as Record<string, unknown>)
      : {};

  const summary: GradingResult['summary'] = {
    strengths: String(rawSummary.strengths || '').trim(),
    mistakes: String(rawSummary.mistakes || '').trim(),
    studySuggestions: String(rawSummary.studySuggestions || '').trim(),
    encouragement: String(rawSummary.encouragement || '').trim(),
  };

  const rawOcr =
    payload.ocr && typeof payload.ocr === 'object'
      ? (payload.ocr as Record<string, unknown>)
      : {};
  const ocrWarnings = Array.isArray(rawOcr.warnings)
    ? rawOcr.warnings.map((w) => String(w || '').trim()).filter(Boolean)
    : [];

  const rawReportedScores =
    payload.scores && typeof payload.scores === 'object'
      ? (payload.scores as Record<string, unknown>)
      : {};
  const reportedTotal = parseFlexibleScore(rawReportedScores.total);
  const scoreMismatch =
    reportedTotal !== null && Math.abs(reportedTotal - total) >= 0.5;
  const exceedsTen = rawTotal > maxTotal + 0.01 || total > 10;
  const reviewReasons: string[] = [];
  if (scoreMismatch) {
    reviewReasons.push(
      `Tổng điểm cộng lại (${total.toFixed(2)}) lệch đáng kể so với scores.total Gemini báo (${reportedTotal?.toFixed(2)})`
    );
  }
  if (exceedsTen) {
    reviewReasons.push('Tổng điểm thành phần vượt ngưỡng thang điểm');
  }
  if (rawOcr.needsTeacherImageCheck === true || ocrWarnings.length > 0) {
    reviewReasons.push(ocrWarnings[0] || 'Cần giáo viên đối chiếu ảnh gốc');
  }

  const needsTeacherReview = reviewReasons.length > 0;

  return {
    questions,
    summary,
    scores: { reading, paragraph, essay, rawTotal, total: Math.min(10, total) },
    maxScores: {
      reading: maxReading,
      paragraph: maxParagraph,
      essay: maxEssay,
      total: maxTotal,
    },
    ocrWarnings,
    needsTeacherReview,
    reviewReason: needsTeacherReview ? reviewReasons.join(' | ') : null,
  };
}
