import type { PublicExam, QuestionId } from '../types.ts';
import { QUESTION_DEFINITIONS } from '../types.ts';

export interface ParsedExamQuestionBlock {
  id: QuestionId;
  section: 'reading' | 'writing';
  displayLabel: string;
  scoreLabel: string;
  bodyText: string;
  rawText: string;
}

export interface ParsedMcqQuestion {
  number: number;
  label: string;
  promptText: string;
  options: {
    A: string;
    B: string;
    C: string;
    D: string;
  };
  figureRef?: string;
}

export interface ParsedEssaySubItem {
  key: string; // e.g. '17a', '17b', '21'
  groupLabel: string; // e.g. 'Câu 17'
  groupScoreLabel?: string; // e.g. '1,25 điểm'
  displayLabel: string; // e.g. 'Câu 17a' or 'Câu 21'
  subLabel?: string; // e.g. 'a)' or 'b)'
  scoreLabel: string;
  stemText?: string;
  bodyText: string;
  slotId: 'writing_paragraph' | 'writing_essay';
  figureRef?: string;
}

export interface ParsedExamStructure {
  parsedCleanly: boolean;
  isMathMcqMode: boolean;
  schoolLine: string;
  examHeading: string;
  subjectMeta: string;
  readingSectionTitle: string;
  readingIntro: string;
  isPoem: boolean;
  passageBlocks: string[][];
  citationLine: string;
  footnoteLines: string[];
  readingQuestions: ParsedExamQuestionBlock[];
  mcQuestions: ParsedMcqQuestion[];
  writingSectionTitle: string;
  writingQuestions: ParsedExamQuestionBlock[];
  essaySubItems: ParsedEssaySubItem[];
  extraLines: string[];
}

const READING_HEADER_RE =
  /^(?:PHẦN\s+)?(?:I|1|A)\s*[\.\:\-–/]\s*(?:PHẦN\s+)?(?:TRẮC\s*NGHIỆM|CÂU\s+TRẮC\s*NGHIỆM|CƠ\s*BẢN|ĐỌC\s*HIỂU)/i;
const WRITING_HEADER_RE =
  /^(?:PHẦN\s+)?(?:II|III|2|3|B)\s*[\.\:\-–/]\s*(?:PHẦN\s+)?(?:TỰ\s*LUẬN|TẬP\s*LÀM\s*VĂN|VIẾT)/i;
const QUESTION_LINE_RE =
  /^((?:Câu|Bài)\s+\d+)\s*(?:\(([^)]*điểm[^)]*)\))?\s*[\:\.\-–]?\s*(.*)$/i;
const ANY_QUESTION_START_RE = /^(?:Câu|Bài)\s+(\d{1,2})\b(?:\s*\([^)]*\))?\s*[\:\.\-–]?/i;
const FOOTER_END_RE = /^[-–—\s]*HẾT[-–—\s]*$/i;

/**
 * Turns snake_case uploaded filenames (e.g. "De_Kiem_Tra_Cuoi_HKI_Toan_9_De_So_2")
 * into readable headings while keeping normal titles verbatim.
 */
export function formatReadableExamTitle(rawTitle: string): string {
  const s = (rawTitle || '').trim();
  if (!s) return 'Đề luyện tập Toán';
  if (!/\s/.test(s) && (s.match(/_/g) || []).length >= 2) {
    return s
      .replace(/\.docx$/i, '')
      .replace(/_/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return s;
}

/**
 * Masks $...$ and $$...$$ spans so we never misidentify "A." or "**" or "|" inside math formulas.
 */
const EXAM_MEDIA_OR_MATH_RE_SRC =
  '(?:!?\\[[^\\]]*\\]\\(\\s*(?:\\/api\\/storage\\/gdrive-image\\?[^\\s)]+|https?:\\/\\/[^\\s)]+|data:image\\/[^\\s)]+)\\s*\\)|<img\\b[^>]*>|\\/api\\/storage\\/gdrive-image\\?[^\\s)<>"\']+|https?:\\/\\/lh3\\.googleusercontent\\.com\\/d\\/[^\\s)<>"\']+|\\$\\$[\\s\\S]*?\\$\\$|\\$(?:\\\\.|[^$\\n])+\\$)';

function maskLatexForOptionSearch(text: string): string {
  return text.replace(new RegExp(EXAM_MEDIA_OR_MATH_RE_SRC, 'gi'), (m) => '#'.repeat(m.length));
}

/**
 * Strips stray markdown bold/header decorators (**text**, __text__, ### ) outside LaTeX math spans.
 */
export function cleanProseOutsideMath(input: string): string {
  if (!input) return '';
  const segmentRegex = new RegExp(`(${EXAM_MEDIA_OR_MATH_RE_SRC})`, 'gi');
  const parts = input.split(segmentRegex);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      let s = part;
      s = s.replace(/\*\*([^*]+?)\*\*/g, '$1');
      s = s.replace(/__([^_]+?)__/g, '$1');
      s = s.replace(/^\s*#{1,4}\s+/gm, '');
      s = s.replace(/[ \t]{2,}/g, ' ');
      return s;
    })
    .join('')
    .trim();
}

function hasMcqOptionMarker(text: string): boolean {
  const masked = maskLatexForOptionSearch(text);
  return /(?:^|\s)A\s*[.)]/.test(masked) && /(?:^|\s)B\s*[.)]/.test(masked);
}

/**
 * Normalizes raw Word/PDF table-extracted exam text so 2-column layouts ("Câu 1 ... | Câu 2 ..."),
 * piped option rows ("A. 1 | B. 2 | C. 3 | D. 4"), and stray markdown markers split cleanly.
 */
function preprocessRawExamLines(rawText: string): string[] {
  const cleanedLines = (rawText || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => cleanProseOutsideMath(l.trim()));

  const out: string[] = [];

  for (let i = 0; i < cleanedLines.length; i++) {
    let line = cleanedLines[i];
    if (!line) {
      out.push('');
      continue;
    }

    // Handle 2-column piped rows containing distinct questions ("Câu 1... | Câu 2...")
    if (line.includes('|')) {
      const masked = maskLatexForOptionSearch(line);
      const splitPoints: number[] = [];
      const colQuestionRe = /\s*\|\s*(?=(?:Câu|Bài)\s+\d{1,2}\b|(?:PHẦN\s+)?(?:I|II|III)\b)/gi;
      let match: RegExpExecArray | null;
      while ((match = colQuestionRe.exec(masked)) !== null) {
        if (match.index > 0) {
          splitPoints.push(match.index);
        }
      }

      if (splitPoints.length > 0) {
        const cols: string[] = [];
        let prev = 0;
        for (const pt of splitPoints) {
          const piece = line.slice(prev, pt).replace(/^\s*\|\s*|\s*\|\s*$/g, '').trim();
          if (piece) cols.push(piece);
          const pipeEnd = line.indexOf('|', pt);
          prev = pipeEnd !== -1 ? pipeEnd + 1 : pt;
        }
        const tail = line.slice(prev).replace(/^\s*\|\s*|\s*\|\s*$/g, '').trim();
        if (tail) cols.push(tail);

        // If 2 stems were placed side-by-side without options yet and the following lines are option lines
        // (either col1 options on row +1 and col2 options on row +2, or interleaved "opt1 | opt2"),
        // attach each column's options to its own question cleanly.
        if (
          cols.length === 2 &&
          !hasMcqOptionMarker(cols[0]) &&
          !hasMcqOptionMarker(cols[1]) &&
          i + 1 < cleanedLines.length &&
          /^(?:\*\*)?A\s*[.)]/i.test(cleanedLines[i + 1])
        ) {
          const col1Lines: string[] = [cols[0]];
          const col2Lines: string[] = [cols[1]];
          const optBlock1 = cleanedLines[i + 1].replace(/\s*\|\s*/g, '   ').trim();
          col1Lines.push(optBlock1);
          i += 1;

          // Check if subsequent option lines belong to col2 (next line starts with A.)
          if (i + 1 < cleanedLines.length && /^(?:\*\*)?A\s*[.)]/i.test(cleanedLines[i + 1])) {
            col2Lines.push(cleanedLines[i + 1].replace(/\s*\|\s*/g, '   ').trim());
            i += 1;
          }
          out.push(...col1Lines, ...col2Lines);
          continue;
        }

        // If two complete questions or sections sit side-by-side in separate cells, normalize pipes inside each
        for (const col of cols) {
          const normCol = /\|\s*[A-D]\s*[.)]/i.test(maskLatexForOptionSearch(col))
            ? col.replace(/\s*\|\s*/g, '   ').trim()
            : col;
          if (normCol) out.push(normCol);
        }
        continue;
      }

      // If line contains piped MCQ options ("A. x=1 | B. x=2 | C. x=3 | D. x=4"), normalize pipes to spaces
      if (/\|\s*[A-D]\s*[.)]/i.test(masked)) {
        line = line
          .replace(/\s*\|\s*/g, '   ')
          .replace(/[ \t]{2,}/g, '  ')
          .trim();
      }
    }

    // Remove stray leading/trailing table pipes on non-tabular lines
    if (line.startsWith('|')) line = line.slice(1).trim();
    if (line.endsWith('|')) line = line.slice(0, -1).trim();

    if (line) out.push(line);
  }

  return out;
}

function splitQuestionHeader(rawBlock: string, fallbackLabel: string, fallbackScore: number): {
  displayLabel: string;
  scoreLabel: string;
  bodyText: string;
} {
  const lines = rawBlock.split('\n');
  const firstLine = (lines[0] || '').trim();
  const rest = lines.slice(1).join('\n').trim();
  const match = firstLine.match(QUESTION_LINE_RE);
  if (match) {
    const label = match[1].trim();
    const score = match[2] ? match[2].trim() : `${fallbackScore.toFixed(1).replace('.', ',')} điểm`;
    const firstBody = (match[3] || '').trim();
    const bodyText = [firstBody, rest].filter(Boolean).join('\n');
    return {
      displayLabel: label,
      scoreLabel: score,
      bodyText: bodyText || rawBlock.trim(),
    };
  }
  return {
    displayLabel: fallbackLabel,
    scoreLabel: `${fallbackScore.toFixed(1).replace('.', ',')} điểm`,
    bodyText: rawBlock.trim(),
  };
}

function groupPoemStanzas(lines: string[]): string[][] {
  const hasBlankSeparator = lines.some((l) => l.trim() === '');
  if (hasBlankSeparator) {
    const stanzas: string[][] = [];
    let current: string[] = [];
    for (const l of lines) {
      if (l.trim() === '') {
        if (current.length > 0) {
          stanzas.push(current);
          current = [];
        }
      } else {
        current.push(l.trim());
      }
    }
    if (current.length > 0) stanzas.push(current);
    if (stanzas.length === 1 && stanzas[0].length >= 8 && stanzas[0].length % 4 === 0) {
      const flat = stanzas[0];
      const chunked: string[][] = [];
      for (let i = 0; i < flat.length; i += 4) {
        chunked.push(flat.slice(i, i + 4));
      }
      return chunked;
    }
    return stanzas;
  }

  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length >= 8 && nonEmpty.length % 4 === 0) {
    const chunked: string[][] = [];
    for (let i = 0; i < nonEmpty.length; i += 4) {
      chunked.push(nonEmpty.slice(i, i + 4));
    }
    return chunked;
  }
  return nonEmpty.length > 0 ? [nonEmpty] : [];
}

function detectFigureRef(text: string): string | undefined {
  const m = text.match(/\b(Hình\s+\d{1,2})\b/i);
  return m ? `Hình ${m[1].replace(/\D+/g, '')}` : undefined;
}

function cleanOptionValue(raw: string): string {
  return raw
    .replace(/^[\s|]+|[\s|]+$/g, '')
    .replace(/\s*\|\s*/g, ' ')
    .trim();
}

function parseSingleMcqBlock(blockText: string, qNum: number): ParsedMcqQuestion | null {
  const cleaned = cleanProseOutsideMath(blockText.replace(ANY_QUESTION_START_RE, '').trim());
  if (!cleaned) return null;

  const masked = maskLatexForOptionSearch(cleaned);
  // Match option labels A. / A) / B. / C. / D. occurring at line start, after whitespace, or after table pipe "|",
  // and tolerate A.$x$ (masked as A.#) as well as A. text.
  const optRegex = /(?:^|[\n\r|]|(?<=[\s|]))([A-D])\s*[.)](?:\s+|(?=[#(\\+0-9A-Za-zÀ-ỹ“"'\-]))/g;
  const markers: Array<{ letter: 'A' | 'B' | 'C' | 'D'; index: number; contentStart: number }> = [];

  let m: RegExpExecArray | null;
  while ((m = optRegex.exec(masked)) !== null) {
    const letter = m[1] as 'A' | 'B' | 'C' | 'D';
    const expectedNext = ['A', 'B', 'C', 'D'][markers.length];
    if (letter === expectedNext) {
      markers.push({
        letter,
        index: m.index,
        contentStart: m.index + m[0].length,
      });
      if (markers.length === 4) break;
    }
  }

  if (markers.length !== 4) {
    return null;
  }

  const promptText = cleaned
    .slice(0, markers[0].index)
    .replace(/[\s|]+$/g, '')
    .trim();
  const optA = cleanOptionValue(cleaned.slice(markers[0].contentStart, markers[1].index));
  const optB = cleanOptionValue(cleaned.slice(markers[1].contentStart, markers[2].index));
  const optC = cleanOptionValue(cleaned.slice(markers[2].contentStart, markers[3].index));
  const optD = cleanOptionValue(cleaned.slice(markers[3].contentStart));

  if (!promptText || !optA || !optB || !optC || !optD) {
    return null;
  }

  return {
    number: qNum,
    label: `Câu ${qNum}`,
    promptText,
    options: { A: optA, B: optB, C: optC, D: optD },
    figureRef: detectFigureRef(promptText),
  };
}

/**
 * Splits inline sub-items like "a) Tính x ... b) Tìm y ..." onto separate lines when written on 1 line.
 */
function expandInlineEssaySubItems(lines: string[]): string[] {
  const expanded: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const masked = maskLatexForOptionSearch(line);
    // Split before " a) ", " b) ", " c) ", " d) " when preceded by punctuation/colon, "|", or >= 2 spaces
    const splitPoints: number[] = [];
    const inlineSubRe = /(?:(?<=[.:;?!|])\s+|\s{2,}|\s*\|\s*)(?=[a-d]\)\s)/gi;
    let m: RegExpExecArray | null;
    while ((m = inlineSubRe.exec(masked)) !== null) {
      splitPoints.push(m.index);
    }
    if (splitPoints.length === 0) {
      expanded.push(line);
    } else {
      let prev = 0;
      for (const pt of splitPoints) {
        const piece = line.slice(prev, pt).replace(/[\s|]+$/g, '').trim();
        if (piece) expanded.push(piece);
        prev = pt;
        while (prev < line.length && /[\s|]/.test(line[prev])) prev++;
      }
      const tail = line.slice(prev).trim();
      if (tail) expanded.push(tail);
    }
  }
  return expanded;
}

function parseEssaySubItemsFromBuckets(
  part2Lines: string[],
  fallbackWritingQuestions: ParsedExamQuestionBlock[]
): ParsedEssaySubItem[] {
  const questionBlocks: Array<{ num: number; lines: string[] }> = [];
  let curNum = 0;
  let curLines: string[] = [];

  for (const line of part2Lines) {
    const qMatch = line.match(ANY_QUESTION_START_RE);
    if (qMatch) {
      if (curLines.length > 0) {
        questionBlocks.push({ num: curNum, lines: curLines });
      }
      curNum = parseInt(qMatch[1], 10);
      curLines = [line];
    } else {
      curLines.push(line);
    }
  }
  if (curLines.length > 0) {
    questionBlocks.push({ num: curNum || 1, lines: curLines });
  }

  if (questionBlocks.length === 0) {
    return fallbackWritingQuestions.map((q, idx) => ({
      key: idx === 0 ? 'TL1' : 'TL2',
      groupLabel: q.displayLabel,
      groupScoreLabel: q.scoreLabel,
      displayLabel: q.displayLabel,
      scoreLabel: q.scoreLabel,
      bodyText: q.bodyText,
      slotId: idx === 0 ? 'writing_paragraph' : 'writing_essay',
      figureRef: detectFigureRef(q.bodyText),
    }));
  }

  const rawItems: Array<Omit<ParsedEssaySubItem, 'slotId'>> = [];

  for (const block of questionBlocks) {
    const rawBlock = block.lines.join('\n').trim();
    const header = splitQuestionHeader(rawBlock, `Câu ${block.num}`, 1.0);
    const bodyLines = expandInlineEssaySubItems(header.bodyText.split('\n'));

    // Look for lettered sub-items at start of lines: a) ..., b) ..., c) ...
    const subIndices: Array<{ letter: string; idx: number; scoreLabel: string; lineRemainder: string }> = [];
    const stemLines: string[] = [];

    for (let i = 0; i < bodyLines.length; i++) {
      const l = bodyLines[i].trim();
      const subMatch = l.match(/^(?:\*\*)?([a-d])(?:\)\*\*|\))\s*(?:\(([^)]*điểm[^)]*)\))?\s*(.*)$/i);
      if (subMatch) {
        const letter = subMatch[1].toLowerCase();
        const subScore = subMatch[2] ? subMatch[2].trim() : '';
        subIndices.push({
          letter,
          idx: i,
          scoreLabel: subScore,
          lineRemainder: (subMatch[3] || '').trim(),
        });
      } else if (subIndices.length === 0) {
        stemLines.push(l);
      }
    }

    if (subIndices.length >= 2) {
      const stemText = stemLines.join('\n').trim();
      for (let s = 0; s < subIndices.length; s++) {
        const curr = subIndices[s];
        const nextIdx = s + 1 < subIndices.length ? subIndices[s + 1].idx : bodyLines.length;
        const extraBody = bodyLines
          .slice(curr.idx + 1, nextIdx)
          .map((x) => x.trim())
          .filter(Boolean);
        const subBody = [curr.lineRemainder, ...extraBody].filter(Boolean).join('\n').trim();
        const combinedForFig = `${stemText}\n${subBody}`;
        rawItems.push({
          key: `${block.num}${curr.letter}`,
          groupLabel: header.displayLabel,
          groupScoreLabel: header.scoreLabel,
          displayLabel: `${header.displayLabel}${curr.letter}`,
          subLabel: `${curr.letter})`,
          scoreLabel: curr.scoreLabel || header.scoreLabel,
          stemText: s === 0 && stemText ? stemText : undefined,
          bodyText: subBody,
          figureRef: detectFigureRef(subBody) || (s === 0 ? detectFigureRef(combinedForFig) : undefined),
        });
      }
    } else {
      rawItems.push({
        key: `${block.num}`,
        groupLabel: header.displayLabel,
        groupScoreLabel: header.scoreLabel,
        displayLabel: header.displayLabel,
        scoreLabel: header.scoreLabel,
        bodyText: header.bodyText,
        figureRef: detectFigureRef(header.bodyText),
      });
    }
  }

  const splitIndex = Math.max(1, Math.floor(rawItems.length / 2));
  return rawItems.map((item, idx) => ({
    ...item,
    slotId: rawItems.length >= 2 && idx < splitIndex ? 'writing_paragraph' : 'writing_essay',
  }));
}

/**
 * Parses an exam's verbatim fullText into clean display sections (masthead, passage/intro,
 * Part I MCQ or reading questions, Part II essay sub-parts) without altering mathematical content.
 */
export function parseExamStructure(exam: PublicExam): ParsedExamStructure {
  const rawLines = preprocessRawExamLines(exam.fullText || '');

  let readingIdx = -1;
  let writingIdx = -1;
  for (let i = 0; i < rawLines.length; i++) {
    const t = rawLines[i].trim();
    if (readingIdx === -1 && READING_HEADER_RE.test(t)) {
      readingIdx = i;
    } else if (writingIdx === -1 && WRITING_HEADER_RE.test(t)) {
      writingIdx = i;
    }
  }

  // Synthesize missing Part I / Part II boundaries when an uploaded exam omits explicit headers
  if (readingIdx === -1) {
    const searchLimit = writingIdx !== -1 ? writingIdx : rawLines.length;
    for (let i = 0; i < searchLimit; i++) {
      if (/^(?:Câu|Bài)\s*1\b/i.test(rawLines[i].trim())) {
        readingIdx = i;
        break;
      }
    }
  }

  const headerSourceSlice =
    readingIdx > 0 ? rawLines.slice(0, readingIdx) : rawLines.slice(0, Math.min(8, rawLines.length));
  const headerLines = headerSourceSlice
    .flatMap((l) => l.split('|').map((c) => c.trim()))
    .filter(Boolean);

  let schoolLine = 'Trường THCS Nam Cửa Việt';
  let examHeading = formatReadableExamTitle(exam.title);
  let subjectMeta = 'Môn: Toán – THCS · Thời gian làm bài: 90 phút';

  for (const h of headerLines) {
    if (/^(?:TRƯỜNG|SỞ\s+GD|UBND|PHÒNG\s+GD)/i.test(h)) {
      schoolLine = h;
    } else if (/^(?:ĐỀ\s+|KIỂM\s+TRA\s+(?:CUỐI|GIỮA|HỌC|ĐỊNH))/i.test(h) && !ANY_QUESTION_START_RE.test(h)) {
      examHeading = h;
    } else if (/^Môn\s*:/i.test(h) || /Thời gian/i.test(h)) {
      subjectMeta = h.replace(/\s*\|\s*/g, ' · ');
    }
  }

  // If writingIdx wasn't explicitly found, scan numbered questions after readingIdx to separate MCQs vs Essays
  let syntheticWritingLines: string[] | null = null;
  let effectiveReadingEndIdx = writingIdx;

  if (readingIdx !== -1 && (writingIdx === -1 || writingIdx <= readingIdx)) {
    const tailLines = rawLines.slice(READING_HEADER_RE.test(rawLines[readingIdx]?.trim() || '') ? readingIdx + 1 : readingIdx);
    const tempBuckets: Array<{ num: number; lines: string[]; startLineOffset: number }> = [];
    let curNum = 0;
    let curLines: string[] = [];
    let curStart = 0;

    for (let i = 0; i < tailLines.length; i++) {
      const t = tailLines[i].trim();
      if (!t || FOOTER_END_RE.test(t)) continue;
      const qM = t.match(/^(?:Câu|Bài)\s+(\d{1,2})\b/i);
      if (qM) {
        if (curLines.length > 0) {
          tempBuckets.push({ num: curNum, lines: curLines, startLineOffset: curStart });
        }
        curNum = parseInt(qM[1], 10);
        curLines = [t];
        curStart = i;
      } else if (curLines.length > 0) {
        curLines.push(t);
      }
    }
    if (curLines.length > 0) {
      tempBuckets.push({ num: curNum, lines: curLines, startLineOffset: curStart });
    }

    const firstNonMcqIdx = tempBuckets.findIndex((b) => parseSingleMcqBlock(b.lines.join('\n'), b.num) === null);
    if (firstNonMcqIdx >= 2) {
      const baseOffset = READING_HEADER_RE.test(rawLines[readingIdx]?.trim() || '') ? readingIdx + 1 : readingIdx;
      effectiveReadingEndIdx = baseOffset + tempBuckets[firstNonMcqIdx].startLineOffset;
      syntheticWritingLines = tempBuckets.slice(firstNonMcqIdx).flatMap((b) => b.lines);
    } else if (tempBuckets.filter((b) => parseSingleMcqBlock(b.lines.join('\n'), b.num) !== null).length >= 2) {
      effectiveReadingEndIdx = rawLines.length;
      syntheticWritingLines = [];
    }
  }

  if (readingIdx === -1 || (effectiveReadingEndIdx === -1 || effectiveReadingEndIdx < readingIdx)) {
    const fallbackReading: ParsedExamQuestionBlock[] = QUESTION_DEFINITIONS.filter(
      (d) => d.section === 'reading'
    ).map((d) => {
      const q = exam.questions.find((x) => x.id === d.id);
      return {
        id: d.id,
        section: 'reading',
        displayLabel: d.label,
        scoreLabel: `${(q?.maxScore ?? d.defaultMaxScore).toFixed(1).replace('.', ',')} điểm`,
        bodyText: cleanProseOutsideMath(q?.promptText || ''),
        rawText: q?.promptText || '',
      };
    });
    const fallbackWriting: ParsedExamQuestionBlock[] = QUESTION_DEFINITIONS.filter(
      (d) => d.section === 'writing'
    ).map((d) => {
      const q = exam.questions.find((x) => x.id === d.id);
      return {
        id: d.id,
        section: 'writing',
        displayLabel: d.label,
        scoreLabel: `${(q?.maxScore ?? d.defaultMaxScore).toFixed(1).replace('.', ',')} điểm`,
        bodyText: cleanProseOutsideMath(q?.promptText || ''),
        rawText: q?.promptText || '',
      };
    });

    return {
      parsedCleanly: false,
      isMathMcqMode: false,
      schoolLine,
      examHeading,
      subjectMeta,
      readingSectionTitle: 'PHẦN I. TRẮC NGHIỆM / CƠ BẢN (4,0 điểm)',
      readingIntro: '',
      isPoem: false,
      passageBlocks: [],
      citationLine: '',
      footnoteLines: [],
      readingQuestions: fallbackReading,
      mcQuestions: [],
      writingSectionTitle: 'PHẦN II. TỰ LUẬN (6,0 điểm)',
      writingQuestions: fallbackWriting,
      essaySubItems: [],
      extraLines: [],
    };
  }

  const hasExplicitReadingHeader = READING_HEADER_RE.test(rawLines[readingIdx]?.trim() || '');
  const readingSectionTitle = hasExplicitReadingHeader
    ? rawLines[readingIdx].trim()
    : 'PHẦN I. TRẮC NGHIỆM (4,0 điểm)';
  const hasExplicitWritingHeader = writingIdx !== -1 && writingIdx > readingIdx;
  const writingSectionTitle = hasExplicitWritingHeader
    ? rawLines[writingIdx].trim()
    : 'PHẦN II. TỰ LUẬN (6,0 điểm)';

  const part1StartIdx = hasExplicitReadingHeader ? readingIdx + 1 : readingIdx;
  const part1Lines = rawLines.slice(part1StartIdx, effectiveReadingEndIdx);
  let firstQ1Idx = -1;
  for (let i = 0; i < part1Lines.length; i++) {
    if (/^(?:Câu|Bài)\s*1\b/i.test(part1Lines[i].trim())) {
      firstQ1Idx = i;
      break;
    }
  }

  const passageAreaLines = firstQ1Idx !== -1 ? part1Lines.slice(0, firstQ1Idx) : part1Lines;
  const part1QuestionLines = firstQ1Idx !== -1 ? part1Lines.slice(firstQ1Idx) : [];

  let readingIntro = '';
  let citationLine = '';
  const footnoteLines: string[] = [];
  const bodyLines: string[] = [];

  for (let i = 0; i < passageAreaLines.length; i++) {
    const trimmed = passageAreaLines[i].trim();
    if (!trimmed) {
      if (bodyLines.length > 0 && footnoteLines.length === 0) {
        bodyLines.push('');
      }
      continue;
    }
    if (
      !readingIntro &&
      bodyLines.length === 0 &&
      /^(?:Đọc\s+(?:ngữ liệu|đoạn|văn bản|bài thơ)|Chọn\s+chữ\s+cái|Khoanh\s+tròn|Hãy\s+chọn|Mỗi\s+câu)/i.test(
        trimmed
      )
    ) {
      readingIntro = trimmed;
      continue;
    }
    if (/^Chú\s*thích\s*[:\.]/i.test(trimmed) || footnoteLines.length > 0) {
      footnoteLines.push(trimmed);
      continue;
    }
    if (/^\((?:Trích|Theo|Nguồn)\b/i.test(trimmed) && !citationLine) {
      citationLine = trimmed;
      continue;
    }
    bodyLines.push(trimmed);
  }

  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') {
    bodyLines.pop();
  }

  const nonEmptyBody = bodyLines.filter((l) => l.trim().length > 0);
  const avgLineLen =
    nonEmptyBody.length > 0
      ? nonEmptyBody.reduce((acc, l) => acc + l.length, 0) / nonEmptyBody.length
      : 0;
  const combinedBodyText = `${readingSectionTitle}\n${nonEmptyBody.join('\n')}`;
  const looksLikeMath =
    /\$|TRẮC\s*NGHIỆM|TỰ\s*LUẬN|\b(?:toán|phương\s*trình|tam\s*giác|biểu\s*thức|giá\s*trị)\b/i.test(
      combinedBodyText
    );
  const isPoem =
    !looksLikeMath &&
    (/\bThơ\b/i.test(readingIntro) ||
      (nonEmptyBody.length >= 6 && avgLineLen > 0 && avgLineLen < 42));

  const passageBlocks: string[][] = isPoem
    ? groupPoemStanzas(bodyLines)
    : nonEmptyBody.map((p) => [p]);

  // Split Part I questions individually (supports Câu 1..Câu 40)
  const rawPart1Buckets: Array<{ num: number; lines: string[] }> = [];
  let curP1Num = 0;
  let curP1Lines: string[] = [];

  for (const line of part1QuestionLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const qMatch = trimmed.match(/^(?:Câu|Bài)\s+(\d{1,2})\b/i);
    if (qMatch) {
      if (curP1Lines.length > 0) {
        rawPart1Buckets.push({ num: curP1Num, lines: curP1Lines });
      }
      curP1Num = parseInt(qMatch[1], 10);
      curP1Lines = [trimmed];
    } else if (curP1Lines.length > 0) {
      curP1Lines.push(trimmed);
    }
  }
  if (curP1Lines.length > 0) {
    rawPart1Buckets.push({ num: curP1Num, lines: curP1Lines });
  }

  // Try parsing Part I as multiple-choice questions
  const parsedMcqs: ParsedMcqQuestion[] = [];
  for (const bucket of rawPart1Buckets) {
    const mcq = parseSingleMcqBlock(bucket.lines.join('\n'), bucket.num);
    if (mcq) parsedMcqs.push(mcq);
  }
  const isMathMcqMode = parsedMcqs.length >= 2;

  // Map Part I questions cleanly into reading_1..reading_4 slots (either 1-to-1 or grouped chunks)
  const readingQuestionIds: QuestionId[] = ['reading_1', 'reading_2', 'reading_3', 'reading_4'];
  const groupedReadingText: string[] = ['', '', '', ''];
  if (rawPart1Buckets.length <= 4) {
    for (let i = 0; i < rawPart1Buckets.length && i < 4; i++) {
      groupedReadingText[i] = rawPart1Buckets[i].lines.join('\n');
    }
  } else {
    const chunkSize = Math.ceil(rawPart1Buckets.length / 4);
    for (let i = 0; i < 4; i++) {
      groupedReadingText[i] = rawPart1Buckets
        .slice(i * chunkSize, (i + 1) * chunkSize)
        .map((b) => b.lines.join('\n'))
        .join('\n\n');
    }
  }

  const readingQuestions: ParsedExamQuestionBlock[] = readingQuestionIds.map((qId, idx) => {
    const def = QUESTION_DEFINITIONS.find((d) => d.id === qId)!;
    const examQ = exam.questions.find((q) => q.id === qId);
    const raw = groupedReadingText[idx] || examQ?.promptText || '';
    const parsed = splitQuestionHeader(raw, def.label, examQ?.maxScore ?? def.defaultMaxScore);
    return {
      id: qId,
      section: 'reading',
      displayLabel: parsed.displayLabel,
      scoreLabel: parsed.scoreLabel,
      bodyText: parsed.bodyText,
      rawText: raw,
    };
  });

  // Group Part II questions
  const part2Lines =
    syntheticWritingLines !== null
      ? syntheticWritingLines
      : rawLines
          .slice(writingIdx + 1)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !FOOTER_END_RE.test(l));

  const rawPart2Buckets: string[][] = [];
  let curW: string[] = [];
  for (const line of part2Lines) {
    if (ANY_QUESTION_START_RE.test(line)) {
      if (curW.length > 0) rawPart2Buckets.push(curW);
      curW = [line];
    } else if (curW.length > 0) {
      curW.push(line);
    } else {
      curW = [line];
    }
  }
  if (curW.length > 0) rawPart2Buckets.push(curW);

  const groupedPart2Text: [string, string] = ['', ''];
  if (rawPart2Buckets.length >= 2) {
    const splitAt = Math.max(1, Math.floor(rawPart2Buckets.length / 2));
    groupedPart2Text[0] = rawPart2Buckets
      .slice(0, splitAt)
      .map((b) => b.join('\n'))
      .join('\n\n');
    groupedPart2Text[1] = rawPart2Buckets
      .slice(splitAt)
      .map((b) => b.join('\n'))
      .join('\n\n');
  } else if (rawPart2Buckets.length === 1) {
    groupedPart2Text[1] = rawPart2Buckets[0].join('\n');
  }

  const writingIds: QuestionId[] = ['writing_paragraph', 'writing_essay'];
  const writingQuestions: ParsedExamQuestionBlock[] = writingIds.map((qId, idx) => {
    const def = QUESTION_DEFINITIONS.find((d) => d.id === qId)!;
    const examQ = exam.questions.find((q) => q.id === qId);
    const raw = groupedPart2Text[idx] || examQ?.promptText || '';
    const parsed = splitQuestionHeader(
      raw,
      idx === 0 ? 'Phần II – Bài 1' : 'Phần II – Bài 2',
      examQ?.maxScore ?? def.defaultMaxScore
    );
    return {
      id: qId,
      section: 'writing',
      displayLabel: parsed.displayLabel,
      scoreLabel: parsed.scoreLabel,
      bodyText: parsed.bodyText,
      rawText: raw,
    };
  });

  const essaySubItems = parseEssaySubItemsFromBuckets(part2Lines, writingQuestions);

  const parsedCleanly = isMathMcqMode
    ? parsedMcqs.length > 0
    : readingQuestions.every((q) => q.bodyText.trim().length > 0) &&
      writingQuestions.every((q) => q.bodyText.trim().length > 0);

  return {
    parsedCleanly,
    isMathMcqMode,
    schoolLine,
    examHeading,
    subjectMeta,
    readingSectionTitle,
    readingIntro,
    isPoem,
    passageBlocks,
    citationLine,
    footnoteLines,
    readingQuestions,
    mcQuestions: parsedMcqs,
    writingSectionTitle,
    writingQuestions,
    essaySubItems,
    extraLines: [],
  };
}
