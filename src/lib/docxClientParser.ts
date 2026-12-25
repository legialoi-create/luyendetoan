import type { ExamQuestion, QuestionId } from '../types.ts';
import { QUESTION_DEFINITIONS } from '../types.ts';
import { extractTextWithOmmlFromDocxBytes } from './ommlCore.ts';

export interface ClientParsedExamEntry {
  id: string;
  gradeLevel: number;
  examNumber: number;
  title: string;
  fullText: string;
  readingPassage: string;
  questions: ExamQuestion[];
  isValid: boolean;
  hasRubric: boolean;
  rubricText: string;
  encryptedRubric: string;
  sourceFilename: string;
  warnings: string[];
}

export interface ClientDocParseResponse {
  exams: ClientParsedExamEntry[];
  declaredExamCountInTitle: number | null;
  warnings: string[];
  wordFilename: string;
  analysisMode: 'ai' | 'fallback';
  aiSummary: string;
}

export function detectDeclaredExamCount(introText: string): number | null {
  const head = introText.slice(0, 1500);
  const patterns = [
    /(?:bộ|gồm|tuyển tập|tổng hợp)\s+(\d{1,2})\s+đề\b/i,
    /(\d{1,2})\s+đề\s+(?:ôn\s*luyện|ôn\s*tập|kiểm\s*tra|tham\s*khảo|minh\s*họa|thi)\b/i,
  ];
  for (const regex of patterns) {
    const match = head.match(regex);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n >= 1 && n <= 30) return n;
    }
  }
  return null;
}

/**
 * Extracts structured slots (4 Part I buckets + 2 Part II buckets) for Firestore storage
 * while supporting both classic 4+2 exams and modern multi-question Math exams (e.g. 16 MCQs + 5 Essays).
 */
export function extractQuestionsFromExamText(examText: string): {
  readingPassage: string;
  questions: ExamQuestion[];
} {
  const part2Regex =
    /^\s*(?:PHẦN\s*(?:II|2)|II\s*[.:]|B\s*[.:])[^\n]*(?:TỰ\s*LUẬN|VIẾT|LÀM\s*VĂN|TẠP\s*LÀM\s*VĂN|TẬP\s*LÀM\s*VĂN)/im;
  const part2Match = part2Regex.exec(examText);

  const part1Text = part2Match ? examText.slice(0, part2Match.index).trim() : examText;
  const part2Text = part2Match ? examText.slice(part2Match.index).trim() : '';

  const qRegex = /^\s*(?:Câu|Bài)\s*(\d{1,2})\s*(?:[.:)]|\s*\()/gim;
  const part1Matches: Array<{ num: number; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = qRegex.exec(part1Text)) !== null) {
    const num = parseInt(m[1], 10);
    if (num >= 1 && num <= 50 && !part1Matches.some((x) => x.num === num)) {
      part1Matches.push({ num, index: m.index });
    }
  }

  let readingPassage = part1Text;
  if (part1Matches.length > 0) {
    readingPassage = part1Text.slice(0, part1Matches[0].index).trim();
  }

  const part1Blocks: string[] = [];
  for (let i = 0; i < part1Matches.length; i++) {
    const curr = part1Matches[i];
    const nextIdx = i + 1 < part1Matches.length ? part1Matches[i + 1].index : part1Text.length;
    const block = part1Text.slice(curr.index, nextIdx).trim();
    if (block) part1Blocks.push(block);
  }

  const readingSlots: [string, string, number, number] extends never ? never : string[] = [
    '',
    '',
    '',
    '',
  ];
  if (part1Blocks.length <= 4) {
    for (let i = 0; i < part1Blocks.length && i < 4; i++) {
      readingSlots[i] = part1Blocks[i];
    }
  } else {
    // Distribute N > 4 questions sequentially across reading_1..reading_4 without losing any question
    const chunkSize = Math.ceil(part1Blocks.length / 4);
    for (let i = 0; i < 4; i++) {
      const slice = part1Blocks.slice(i * chunkSize, (i + 1) * chunkSize);
      readingSlots[i] = slice.join('\n\n');
    }
  }

  const part2QRegex = /^\s*(?:Câu|Bài)\s*(\d{1,2})\s*(?:[.:)]|\s*\()/gim;
  const part2Matches: Array<{ num: number; index: number }> = [];
  while ((m = part2QRegex.exec(part2Text)) !== null) {
    const num = parseInt(m[1], 10);
    if (num >= 1 && num <= 50 && !part2Matches.some((x) => x.num === num)) {
      part2Matches.push({ num, index: m.index });
    }
  }

  const part2Blocks: string[] = [];
  for (let i = 0; i < part2Matches.length; i++) {
    const curr = part2Matches[i];
    const nextIdx = i + 1 < part2Matches.length ? part2Matches[i + 1].index : part2Text.length;
    const block = part2Text.slice(curr.index, nextIdx).trim();
    if (block) part2Blocks.push(block);
  }

  let paragraphPrompt = '';
  let essayPrompt = '';
  if (part2Blocks.length >= 2) {
    const splitAt = Math.max(1, Math.floor(part2Blocks.length / 2));
    paragraphPrompt = part2Blocks.slice(0, splitAt).join('\n\n');
    essayPrompt = part2Blocks.slice(splitAt).join('\n\n');
  } else if (part2Blocks.length === 1) {
    essayPrompt = part2Blocks[0];
  } else if (part2Text.length > 0) {
    essayPrompt = part2Text;
  }

  const promptById: Record<QuestionId, string> = {
    reading_1: readingSlots[0] || '',
    reading_2: readingSlots[1] || '',
    reading_3: readingSlots[2] || '',
    reading_4: readingSlots[3] || '',
    writing_paragraph: paragraphPrompt,
    writing_essay: essayPrompt,
  };

  const questions: ExamQuestion[] = QUESTION_DEFINITIONS.map((def) => ({
    id: def.id,
    section: def.section,
    label: def.label,
    promptText: promptById[def.id],
    maxScore: def.defaultMaxScore,
  }));

  return { readingPassage, questions };
}

export function splitExamsFromLinesDeterministic(
  lines: string[],
  gradeLevel: number,
  sourceFilename: string,
  baseWarnings: string[] = []
): ClientDocParseResponse {
  const warnings = [...baseWarnings];
  const fullJoined = lines.join('\n');
  const declared = detectDeclaredExamCount(fullJoined);

  const cleanHeaderLine = (raw: string) =>
    raw
      .replace(/^[\s#*•\-–—>]+/, '')
      .replace(/[\s*_]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();

  // Matches: "ĐỀ SỐ 01", "ĐỀ 1: ...", "ĐỀ 2 - Toán 9", "ĐỀ ÔN LUYỆN 03 (90 phút)", "ĐỀ KHẢO SÁT SỐ 4", etc.
  const examHeaderRegex =
    /^(?:ĐỀ(?:\s+(?:ÔN\s*LUYỆN|ÔN\s*TẬP|ÔN\s*THI|LUYỆN\s*THI|TỰ\s*LUYỆN|KIỂM\s*TRA|KHẢO\s*SÁT|THAM\s*KHẢO|MINH\s*HỌA|LUYỆN\s*TẬP|CUỐI\s*K[ÌI]|GIỮA\s*K[ÌI]|HỌC\s*K[ÌI]|CHÍNH\s*THỨC|MẪU|THI|TOÁN(?:\s*[6-9])?))*\s*(?:SỐ\s*)?0?(\d{1,2}))(?=\s*(?:[:.\-–—(/]|\b(?:TOÁN|THỜI\s*GIAN|NĂM\s*HỌC|LỚP|KHỐI|MÃ|PHẦN|MÔN|K[ÌI]|HK|GK|CK)\b|$))/i;

  // Matches compound titles ending with "Đề 2", e.g. "KIỂM TRA GIỮA HỌC KÌ I – ĐỀ 02"
  const trailingExamNumRegex =
    /(?:^|[\s\-–—:,(])ĐỀ(?:\s+(?:SỐ|ÔN\s*LUYỆN|LUYỆN\s*THI|TỰ\s*LUYỆN|THAM\s*KHẢO|MINH\s*HỌA))?\s*0?(\d{1,2})\b/i;

  // Matches letter-coded or exam-code headers: "ĐỀ A", "ĐỀ B", "MÃ ĐỀ 101", "MÃ ĐỀ 01"
  const examCodeHeaderRegex =
    /^(?:MÃ\s*ĐỀ\s*0?(\d{1,4})|ĐỀ\s+(?:SỐ\s*)?([A-H]))(?=\s*(?:[:.\-–—(/]|$))/i;

  const rubricHeaderRegex =
    /^(?:(?:PHẦN\s*[A-Z0-9]+\s*[:.\-–—]\s*)?(?:HƯỚNG\s*DẪN\s*(?:CHẤM|GIẢI)|ĐÁP\s*ÁN(?:\s*(?:VÀ|&|[-–—/])\s*(?:HƯỚNG\s*DẪN\s*(?:CHẤM|GIẢI)|BIỂU\s*ĐIỂM|LỜI\s*GIẢI))?|BIỂU\s*ĐIỂM(?:\s*CHẤM)?|LỜI\s*GIẢI\s*(?:CHI\s*TIẾT|THAM\s*KHẢO|CHUẨN)?))(?:\s+(?:CỦA\s+)?(?:ĐỀ(?:\s+(?:ÔN\s*LUYỆN|ÔN\s*TẬP|LUYỆN\s*THI|SỐ))?\s*0?(\d{1,2})))?/i;

  const isPartOneHeader = (cleaned: string): boolean =>
    /^(?:PHẦN\s*(?:I|1)\b|I\s*[.:]\s*(?:TRẮC\s*NGHIỆM|CÂU\s*HỎI|LÝ\s*THUYẾT)|A\s*[.:]\s*TRẮC\s*NGHIỆM)/i.test(
      cleaned
    );

  interface Marker {
    lineIndex: number;
    kind: 'exam' | 'rubric_section' | 'rubric_exam';
    examNumber: number | null;
    lineText: string;
  }

  const markers: Marker[] = [];
  let inGlobalRubricZone = false;
  let lastSeenCodeOrder = 0;
  const codeToExamNum = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const rawTrimmed = lines[i].trim();
    if (!rawTrimmed || rawTrimmed.length > 180) continue;
    const trimmed = cleanHeaderLine(rawTrimmed);
    if (!trimmed) continue;

    // Skip lines that look like questions referencing "đề 1" or regular prose sentences
    if (/^(?:Câu|Bài|Ý|Ví\s*dụ|Ghi\s*chú|Lưu\s*ý|Ta\s*có|Theo|Từ|Suy\s*ra|Vậy)\b/i.test(trimmed)) {
      continue;
    }

    const rMatch = rubricHeaderRegex.exec(trimmed);
    if (rMatch) {
      const explicitNum = rMatch[1] ? parseInt(rMatch[1], 10) : null;
      const trailingNumMatch = trimmed.match(/ĐỀ(?:\s+\S+){0,3}?\s*0?(\d{1,2})\b/i);
      const num = explicitNum ?? (trailingNumMatch ? parseInt(trailingNumMatch[1], 10) : null);
      if (num !== null) {
        markers.push({ lineIndex: i, kind: 'rubric_exam', examNumber: num, lineText: trimmed });
      } else {
        markers.push({ lineIndex: i, kind: 'rubric_section', examNumber: null, lineText: trimmed });
      }
      continue;
    }

    let matchedExamNum: number | null = null;
    const eMatch = examHeaderRegex.exec(trimmed);
    if (eMatch) {
      const n = parseInt(eMatch[1], 10);
      if (n >= 1 && n <= 50) matchedExamNum = n;
    } else if (/^KIỂM\s*TRA|^BÀI\s*KIỂM\s*TRA|^KHẢO\s*SÁT|^ÔN\s*TẬP|^TUYỂN\s*TẬP/i.test(trimmed)) {
      const tMatch = trailingExamNumRegex.exec(trimmed);
      if (tMatch) {
        const n = parseInt(tMatch[1], 10);
        if (n >= 1 && n <= 50) matchedExamNum = n;
      }
    } else {
      const cMatch = examCodeHeaderRegex.exec(trimmed);
      if (cMatch) {
        const key = (cMatch[1] ? `CODE_${cMatch[1]}` : `LET_${cMatch[2]}`).toUpperCase();
        if (!codeToExamNum.has(key)) {
          lastSeenCodeOrder += 1;
          codeToExamNum.set(key, lastSeenCodeOrder);
        }
        matchedExamNum = codeToExamNum.get(key) ?? null;
      }
    }

    if (matchedExamNum !== null) {
      // Guard against false positives like "Đề 10 điểm" or "Đề 90 phút"
      if (
        /^ĐỀ\s+\d+\s*(?:ĐIỂM|PHÚT|CÂU|TRANG|BÀI)\b/i.test(trimmed) ||
        /^ĐỀ\s+(?:BÀI|CƯƠNG|XUẤT|NGHỊ|TÀI)\b/i.test(trimmed)
      ) {
        continue;
      }
      const prevMarker = markers[markers.length - 1];
      const alreadySawExamNum = markers.some(
        (mk) => mk.kind === 'exam' && mk.examNumber === matchedExamNum
      );
      if (
        inGlobalRubricZone ||
        (prevMarker && prevMarker.kind === 'rubric_section' && alreadySawExamNum) ||
        alreadySawExamNum
      ) {
        inGlobalRubricZone = true;
        markers.push({
          lineIndex: i,
          kind: 'rubric_exam',
          examNumber: matchedExamNum,
          lineText: trimmed,
        });
      } else {
        markers.push({
          lineIndex: i,
          kind: 'exam',
          examNumber: matchedExamNum,
          lineText: trimmed,
        });
      }
    }
  }

  // Secondary detection: if fewer than 2 explicit "ĐỀ SỐ N" headers exist,
  // check for repeated "PHẦN I" headers (each signaling the start of a new exam!)
  const explicitExamMarkers = markers.filter((mk) => mk.kind === 'exam');
  if (explicitExamMarkers.length < 2) {
    const firstGlobalRubricIdx = markers.findIndex((mk) => mk.kind === 'rubric_section' || mk.kind === 'rubric_exam');
    const scanEnd = firstGlobalRubricIdx >= 0 ? markers[firstGlobalRubricIdx].lineIndex : lines.length;
    const partOneLines: number[] = [];
    for (let i = 0; i < scanEnd; i++) {
      const cleaned = cleanHeaderLine(lines[i].trim());
      if (!cleaned || cleaned.length > 140) continue;
      if (isPartOneHeader(cleaned)) {
        // Require meaningful gap from previous PHẦN I so table-of-contents isn't split
        if (partOneLines.length === 0 || i - partOneLines[partOneLines.length - 1] >= 12) {
          partOneLines.push(i);
        }
      }
    }
    if (partOneLines.length >= 2) {
      const syntheticMarkers: Marker[] = [];
      partOneLines.forEach((pIdx, idx) => {
        // Walk up up to 4 non-empty lines to include the exam title line if present
        let startIdx = pIdx;
        let titleLine = '';
        for (let k = pIdx - 1; k >= Math.max(0, pIdx - 4); k--) {
          const prevClean = cleanHeaderLine(lines[k].trim());
          if (!prevClean) continue;
          if (/^Câu\s*\d|^Bài\s*\d|^[A-D]\s*[.)]/i.test(prevClean)) break;
          if (idx > 0 && k <= partOneLines[idx - 1]) break;
          startIdx = k;
          titleLine = prevClean;
          if (/ĐỀ|KIỂM\s*TRA|KHẢO\s*SÁT|MÃ\s*ĐỀ|TOÁN/i.test(prevClean)) break;
        }
        syntheticMarkers.push({
          lineIndex: startIdx,
          kind: 'exam',
          examNumber: idx + 1,
          lineText: titleLine || `Đề ôn luyện số ${String(idx + 1).padStart(2, '0')}`,
        });
      });
      // Preserve any rubric markers that appear after the last synthetic exam start
      const preservedRubrics = markers.filter(
        (mk) =>
          (mk.kind === 'rubric_section' || mk.kind === 'rubric_exam') &&
          mk.lineIndex > syntheticMarkers[syntheticMarkers.length - 1].lineIndex
      );
      markers.length = 0;
      markers.push(...syntheticMarkers, ...preservedRubrics);
    }
  }

  const examTexts = new Map<number, { title: string; text: string }>();
  const rubricTexts = new Map<number, string>();

  const hasExplicitExamMarker = markers.some((mk) => mk.kind === 'exam');

  if (!hasExplicitExamMarker && fullJoined.trim().length >= 80) {
    // Support single-exam Word documents that don't have explicit "ĐỀ SỐ 01" header
    const firstRubric = markers.find(
      (mk) => mk.kind === 'rubric_section' || mk.kind === 'rubric_exam'
    );
    const examSlice = firstRubric ? lines.slice(0, firstRubric.lineIndex) : lines;
    const rubricSlice = firstRubric ? lines.slice(firstRubric.lineIndex) : [];
    const examText = examSlice.join('\n').trim();
    const rubricText = rubricSlice.join('\n').trim();

    if (/PHẦN\s*I|Câu\s*1\b|Bài\s*1\b/i.test(examText)) {
      const rawFileTitle = sourceFilename
        .replace(/\.(?:docx|pdf)$/i, '')
        .replace(/_/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      const titleCandidate =
        examSlice
          .map((l) => l.trim())
          .find((l) => /^ĐỀ\s+/i.test(l) || (/TOÁN/i.test(l) && l.length <= 120)) ||
        rawFileTitle ||
        `Đề luyện thi Toán ${gradeLevel} – Đề số 01`;

      const numMatch = titleCandidate.match(/(?:Đề\s*(?:số\s*)?)0?(\d{1,2})\b/i);
      const examNum = numMatch ? Math.max(1, Math.min(50, parseInt(numMatch[1], 10))) : 1;
      examTexts.set(examNum, { title: titleCandidate, text: examText });
      if (rubricText) {
        rubricTexts.set(examNum, rubricText);
      }
    }
  } else {
    for (let i = 0; i < markers.length; i++) {
      const curr = markers[i];
      const nextLineIndex = i + 1 < markers.length ? markers[i + 1].lineIndex : lines.length;
      const blockText = lines.slice(curr.lineIndex, nextLineIndex).join('\n').trim();

      if (curr.kind === 'exam' && curr.examNumber !== null) {
        const cleanTitle =
          curr.lineText.length >= 4
            ? curr.lineText
            : `Đề ôn luyện số ${String(curr.examNumber).padStart(2, '0')}`;
        if (!examTexts.has(curr.examNumber)) {
          examTexts.set(curr.examNumber, { title: cleanTitle, text: blockText });
        }
      } else if (curr.kind === 'rubric_exam' && curr.examNumber !== null) {
        const existing = rubricTexts.get(curr.examNumber);
        rubricTexts.set(curr.examNumber, existing ? `${existing}\n\n${blockText}` : blockText);
      } else if (curr.kind === 'rubric_section') {
        const nextMarker = markers[i + 1];
        if (nextMarker && nextMarker.kind === 'rubric_exam') {
          continue;
        }
        let targetExamNum: number | null = null;
        for (let j = i - 1; j >= 0; j--) {
          if (markers[j].kind === 'exam' && markers[j].examNumber !== null) {
            targetExamNum = markers[j].examNumber;
            break;
          }
        }
        if (targetExamNum !== null) {
          const existing = rubricTexts.get(targetExamNum);
          rubricTexts.set(targetExamNum, existing ? `${existing}\n\n${blockText}` : blockText);
        }
      }
    }
  }

  const sortedNumbers = Array.from(examTexts.keys()).sort((a, b) => a - b);
  const exams: ClientParsedExamEntry[] = sortedNumbers.map((num) => {
    const entry = examTexts.get(num)!;
    const rubric = (rubricTexts.get(num) || '').trim();
    const { readingPassage, questions } = extractQuestionsFromExamText(entry.text);
    const examWarnings: string[] = [];

    const hasRubric = rubric.length >= 20;
    if (!hasRubric) {
      examWarnings.push(`Đề ${num} chưa tìm thấy Hướng dẫn chấm tương ứng trong tệp Word.`);
    }
    const numStr = String(num).padStart(2, '0');
    const examId = gradeLevel === 7 ? `de-${numStr}` : `k${gradeLevel}-de-${numStr}`;

    return {
      id: examId,
      gradeLevel,
      examNumber: num,
      title: entry.title,
      fullText: entry.text,
      readingPassage,
      questions,
      isValid: entry.text.length >= 60,
      hasRubric,
      rubricText: rubric,
      encryptedRubric: '',
      sourceFilename,
      warnings: examWarnings,
    };
  });

  if (exams.length === 0) {
    warnings.push(
      'Không nhận diện được cấu trúc đề thi trong tệp Word. Vui lòng kiểm tra tiêu đề đề (VD: ĐỀ SỐ 01, PHẦN I, PHẦN II) hoặc nhập tay.'
    );
  }
  if (declared !== null && declared !== exams.length) {
    warnings.push(
      `Mâu thuẫn số lượng đề: Tiêu đề tài liệu ghi ${declared} đề nhưng hệ thống trích xuất được ${exams.length} đề.`
    );
  }

  return {
    exams,
    declaredExamCountInTitle: declared,
    warnings,
    wordFilename: sourceFilename,
    analysisMode: 'fallback',
    aiSummary: `Trình duyệt đã đọc trực tiếp công thức Word OMML sang LaTeX và trích xuất ${exams.length} đề cùng ${exams.filter((e) => e.hasRubric).length} hướng dẫn chấm.`,
  };
}

/**
 * Browser-native Word (.docx) exam parser using isomorphic OMML-to-LaTeX extraction.
 * Used transparently when static preview hosts return HTML instead of /api/ai/parse-exams JSON.
 */
export async function parseExamsFromDocxClient(
  file: Blob,
  filename: string,
  gradeLevel: number
): Promise<ClientDocParseResponse> {
  const bytes = await file.arrayBuffer();
  const ommlRes = await extractTextWithOmmlFromDocxBytes(bytes);
  if (!ommlRes.usedXmlParser || ommlRes.text.trim().length < 60) {
    throw new Error(
      'Không đọc được nội dung văn bản từ tệp Word (.docx). Hãy kiểm tra tệp có đúng định dạng .docx không.'
    );
  }

  const lines = ommlRes.text.split('\n');
  const res = splitExamsFromLinesDeterministic(lines, gradeLevel, filename || 'de-toan.docx');
  if (ommlRes.ommlCount > 0) {
    res.aiSummary = `Trình duyệt đã chuyển ${ommlRes.ommlCount} công thức Word Equation (OMML) sang LaTeX và trích xuất ${res.exams.length} đề (${res.exams.filter((e) => e.hasRubric).length} đáp án).`;
  }
  if (res.exams.length === 0) {
    throw new Error(
      res.warnings[0] || 'Không trích xuất được đề thi nào từ tệp Word đã chọn.'
    );
  }
  return res;
}
