import type { QuestionId } from '../types.ts';
import { parseExamStructure } from './examFormatter.ts';

export type McqChoice = 'A' | 'B' | 'C' | 'D';

export interface McqSubmissionItem {
  number: number;
  chosen: McqChoice | null;
  correct: McqChoice | null;
  isCorrect: boolean | null;
}

export interface McqBucketSummary {
  questionId: 'reading_1' | 'reading_2' | 'reading_3' | 'reading_4';
  rangeLabel: string;
  questionNumbers: number[];
  answeredCount: number;
  correctCount: number;
  suggestedScore: number | null;
}

export interface McqSubmissionSummary {
  isMcqSubmission: boolean;
  totalQuestions: number;
  answeredCount: number;
  gradedCount: number;
  correctCount: number;
  hasAnswerKey: boolean;
  totalSuggestedScore: number | null;
  totalMaxScore: number;
  answersByNumber: Record<number, McqChoice>;
  answerKey: Record<number, McqChoice>;
  items: McqSubmissionItem[];
  buckets: McqBucketSummary[];
  mcqOnlySlotIds: Set<QuestionId>;
}

const READING_BUCKET_IDS = ['reading_1', 'reading_2', 'reading_3', 'reading_4'] as const;

function stripLatexSegments(text: string): string {
  return text.replace(/\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\n])+\$/g, ' ');
}

function isMcqPackedString(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s) return false;
  if (/^\s*\[Trắc\s+nghiệm\]/i.test(s)) return true;
  const pairs = s.match(/Câu\s*\d{1,2}\s*[:\-]\s*[A-D]\b/gi) || [];
  if (pairs.length >= 2) return true;
  // Single compact MCQ entry like "Câu 1: B"
  if (pairs.length === 1 && s.length <= 24) return true;
  return false;
}

/**
 * Extracts student MCQ picks packed in typedAnswers.reading_1..reading_4.
 */
export function parseMcqTypedAnswers(typedAnswers?: Partial<Record<QuestionId, string>> | null): {
  isMcqSubmission: boolean;
  answersByNumber: Record<number, McqChoice>;
  mcqOnlySlotIds: Set<QuestionId>;
} {
  const answersByNumber: Record<number, McqChoice> = {};
  const mcqOnlySlotIds = new Set<QuestionId>();

  if (!typedAnswers) {
    return { isMcqSubmission: false, answersByNumber, mcqOnlySlotIds };
  }

  let detectedMcqBucket = false;
  for (const qId of READING_BUCKET_IDS) {
    const raw = (typedAnswers[qId] || '').trim();
    if (!raw) continue;
    if (!isMcqPackedString(raw)) continue;

    detectedMcqBucket = true;
    mcqOnlySlotIds.add(qId);

    const pairRegex = /Câu\s*(\d{1,2})\s*[:\-]\s*([A-D])\b/gi;
    let m: RegExpExecArray | null;
    while ((m = pairRegex.exec(raw)) !== null) {
      const qNum = parseInt(m[1], 10);
      const letter = m[2].toUpperCase() as McqChoice;
      if (qNum >= 1 && qNum <= 50) {
        answersByNumber[qNum] = letter;
      }
    }
  }

  return {
    isMcqSubmission: detectedMcqBucket || Object.keys(answersByNumber).length > 0,
    answersByNumber,
    mcqOnlySlotIds,
  };
}

/**
 * Extracts official MCQ answer key (Câu 1..N -> A/B/C/D) from teacher rubricText.
 * Supports numbered lists ("1. C", "Câu 1: B", "1-A 2-C") and Word tables ("Câu | 1 | 2 ... / Đáp án | C | B ...").
 */
export function extractMcqAnswerKeyFromRubric(rubricText?: string | null): Record<number, McqChoice> {
  const result: Record<number, McqChoice> = {};
  const raw = (rubricText || '').trim();
  if (!raw) return result;

  // Limit search to Part I / before Part II Tự luận if present so geometry vertex letters aren't matched
  const part2Match = raw.match(
    /^\s*(?:PHẦN\s*(?:II|III|2|3)\s*[\.\:\-–/]|B\s*[\.\:\-–/])\s*(?:PHẦN\s*)?(?:TỰ\s*LUẬN|VIẾT)/im
  );
  const sectionText = part2Match && part2Match.index !== undefined ? raw.slice(0, part2Match.index) : raw;
  const cleaned = stripLatexSegments(sectionText).replace(/\*\*/g, '');

  const lines = cleaned.split(/\r?\n/);

  // Pass 1: Detect Word/Markdown table pairs: row of question numbers followed by row of A/B/C/D
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes('|') || !lines[i + 1].includes('|')) continue;
    const rowA = lines[i]
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    const rowB = lines[i + 1]
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);

    if (rowA.length < 2 || rowB.length < 2) continue;

    const numsA = rowA.map((c) => {
      const m = c.match(/^(?:Câu\s*)?(\d{1,2})\.?$/i);
      return m ? parseInt(m[1], 10) : null;
    });
    const choicesB = rowB.map((c) => {
      const m = c.match(/^([A-D])$/i);
      return m ? (m[1].toUpperCase() as McqChoice) : null;
    });

    const validNums = numsA.filter((n): n is number => n !== null && n >= 1 && n <= 40);
    const validChoices = choicesB.filter((c): c is McqChoice => c !== null);
    if (validNums.length >= 2 && validChoices.length >= 2) {
      // Align indices from first numeric column and first choice column
      const firstNumIdx = numsA.findIndex((n) => n !== null);
      const firstChoiceIdx = choicesB.findIndex((c) => c !== null);
      const offsetDiff = firstNumIdx - firstChoiceIdx;
      for (let idx = 0; idx < numsA.length; idx++) {
        const qNum = numsA[idx];
        const ch = choicesB[idx - offsetDiff];
        if (qNum !== null && qNum >= 1 && qNum <= 40 && ch) {
          result[qNum] = ch;
        }
      }
    }
  }

  // Pass 2: Line-based and compact pairs: "1. C (...)", "Câu 1: B", "1-A, 2-C", "1C 2B"
  const pairRegex = /(?:^|[\s,;|])(?:Câu\s*)?(\d{1,2})\s*(?:[.\-:)]+)\s*([A-D])(?=$|[\s,;|.(])/gim;
  let m: RegExpExecArray | null;
  while ((m = pairRegex.exec(cleaned)) !== null) {
    const qNum = parseInt(m[1], 10);
    const letter = m[2].toUpperCase() as McqChoice;
    if (qNum >= 1 && qNum <= 40 && !result[qNum]) {
      result[qNum] = letter;
    }
  }

  return result;
}

export function evaluateMcqSubmission(options: {
  typedAnswers?: Partial<Record<QuestionId, string>> | null;
  mcqAnswers?: Record<string, string> | null;
  examFullText?: string | null;
  rubricText?: string | null;
  readingBucketMaxScores?: Partial<Record<'reading_1' | 'reading_2' | 'reading_3' | 'reading_4', number>>;
}): McqSubmissionSummary {
  const parsedTyped = parseMcqTypedAnswers(options.typedAnswers);
  const answersByNumber: Record<number, McqChoice> = { ...parsedTyped.answersByNumber };
  const mcqOnlySlotIds = new Set<QuestionId>(parsedTyped.mcqOnlySlotIds);

  if (options.mcqAnswers && typeof options.mcqAnswers === 'object') {
    for (const [rawKey, rawVal] of Object.entries(options.mcqAnswers)) {
      const mNum = String(rawKey).match(/(\d{1,2})/);
      const mChoice = String(rawVal || '').trim().toUpperCase().match(/^([A-D])\b/);
      if (mNum && mChoice) {
        const qNum = parseInt(mNum[1], 10);
        if (qNum >= 1 && qNum <= 50 && !answersByNumber[qNum]) {
          answersByNumber[qNum] = mChoice[1] as McqChoice;
        }
      }
    }
  }

  const answerKey = extractMcqAnswerKeyFromRubric(options.rubricText);

  let examMcqCount = 0;
  if (options.examFullText) {
    const parsedExam = parseExamStructure({
      id: 'tmp',
      gradeLevel: 9,
      examNumber: 1,
      title: '',
      fullText: options.examFullText,
      readingPassage: '',
      questions: [],
      isValid: true,
      hasRubric: false,
    });
    examMcqCount = parsedExam.mcQuestions.length;
  }

  const maxAnsweredNum = Object.keys(answersByNumber).reduce(
    (max, k) => Math.max(max, Number(k) || 0),
    0
  );
  const maxKeyNum = Object.keys(answerKey).reduce((max, k) => Math.max(max, Number(k) || 0), 0);
  const isMcqSubmission =
    parsedTyped.isMcqSubmission || examMcqCount > 0 || maxAnsweredNum > 0;
  if (isMcqSubmission) {
    READING_BUCKET_IDS.forEach((bId) => {
      if (!(options.typedAnswers?.[bId] || '').trim() || parsedTyped.mcqOnlySlotIds.has(bId)) {
        mcqOnlySlotIds.add(bId);
      }
    });
  }

  let totalQuestions = Math.max(examMcqCount, maxKeyNum, maxAnsweredNum);
  if (isMcqSubmission && totalQuestions === 0) {
    totalQuestions = 16;
  } else if (isMcqSubmission && examMcqCount === 0 && maxKeyNum === 0 && maxAnsweredNum > 0) {
    // Round inferred exam length to standard Vietnamese Part I MCQ counts (12 or 16) when full text isn't fetched
    totalQuestions = maxAnsweredNum <= 12 ? 12 : Math.max(16, maxAnsweredNum);
  }

  const hasAnswerKey = Object.keys(answerKey).length > 0;
  const items: McqSubmissionItem[] = [];
  let answeredCount = 0;
  let gradedCount = 0;
  let correctCount = 0;

  for (let num = 1; num <= totalQuestions; num++) {
    const chosen = answersByNumber[num] || null;
    const correct = answerKey[num] || null;
    const isCorrect = chosen && correct ? chosen === correct : correct ? false : null;
    if (chosen) answeredCount++;
    if (correct) {
      gradedCount++;
      if (isCorrect) correctCount++;
    }
    items.push({ number: num, chosen, correct, isCorrect });
  }

  const chunkSize = totalQuestions > 0 ? Math.ceil(totalQuestions / 4) : 4;
  const buckets: McqBucketSummary[] = READING_BUCKET_IDS.map((bId, idx) => {
    const start = idx * chunkSize + 1;
    const end = Math.min(totalQuestions, (idx + 1) * chunkSize);
    const nums: number[] = [];
    for (let n = start; n <= end; n++) {
      nums.push(n);
    }
    const rangeLabel =
      nums.length === 0
        ? `Nhóm ${idx + 1}`
        : nums.length === 1
          ? `Câu ${nums[0]}`
          : `Câu ${nums[0]}–${nums[nums.length - 1]}`;
    const bAnswered = nums.filter((n) => Boolean(answersByNumber[n])).length;
    const bKeyCount = nums.filter((n) => Boolean(answerKey[n])).length;
    const bCorrect = nums.filter(
      (n) => Boolean(answersByNumber[n]) && Boolean(answerKey[n]) && answersByNumber[n] === answerKey[n]
    ).length;

    const customMax = options.readingBucketMaxScores?.[bId];
    const bucketMax = typeof customMax === 'number' && customMax > 0 ? customMax : 1.0;
    const suggestedScore =
      nums.length > 0 && bKeyCount === nums.length
        ? Math.round(((bCorrect / nums.length) * bucketMax) * 100) / 100
        : null;

    return {
      questionId: bId,
      rangeLabel,
      questionNumbers: nums,
      answeredCount: bAnswered,
      correctCount: bCorrect,
      suggestedScore,
    };
  });

  const totalMaxScore =
    Math.round(
      buckets.reduce((sum, b) => {
        if (b.questionNumbers.length === 0) return sum;
        const customMax = options.readingBucketMaxScores?.[b.questionId];
        return sum + (typeof customMax === 'number' && customMax > 0 ? customMax : 1.0);
      }, 0) * 100
    ) / 100;

  const hasAnyBucketScore = buckets.some((b) => b.suggestedScore !== null);
  const totalSuggestedScore = hasAnyBucketScore
    ? Math.round(buckets.reduce((sum, b) => sum + (b.suggestedScore ?? 0), 0) * 100) / 100
    : null;

  return {
    isMcqSubmission,
    totalQuestions,
    answeredCount,
    gradedCount,
    correctCount,
    hasAnswerKey,
    totalSuggestedScore,
    totalMaxScore,
    answersByNumber,
    answerKey,
    items,
    buckets,
    mcqOnlySlotIds,
  };
}

/**
 * Formats question labels in post-submission review & feedback tabs so Part I MCQ buckets
 * clearly say e.g. "Phần I · Trắc nghiệm (Câu 5–8)" instead of misleading "Câu 2".
 */
export function formatPostSubmissionQuestionLabel(
  questionId: QuestionId,
  rawLabel: string,
  summary: McqSubmissionSummary | null | undefined
): string {
  if (!summary?.isMcqSubmission || !questionId.startsWith('reading_')) {
    return rawLabel;
  }
  const bucket = summary.buckets.find((b) => b.questionId === questionId);
  if (!bucket || bucket.questionNumbers.length === 0) {
    return rawLabel;
  }
  // Preserve explicit multi-question range labels (e.g. "Trắc nghiệm Câu 5–8")
  if (/trắc\s+nghiệm/i.test(rawLabel) && /\d+\s*[–-]\s*\d+/.test(rawLabel)) {
    return rawLabel;
  }
  return `Phần I · Trắc nghiệm (${bucket.rangeLabel})`;
}
