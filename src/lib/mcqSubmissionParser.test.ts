import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateMcqSubmission,
  extractMcqAnswerKeyFromRubric,
  formatPostSubmissionQuestionLabel,
  parseMcqTypedAnswers,
} from './mcqSubmissionParser.ts';
import { formatReadableExamTitle, parseExamStructure } from './examFormatter.ts';

test('parseMcqTypedAnswers reconstructs individual MCQ picks across reading_1..reading_4', () => {
  const res = parseMcqTypedAnswers({
    reading_1: '[Trắc nghiệm] Câu 1: B · Câu 2: B · Câu 3: A · Câu 4: A',
    reading_2: '[Trắc nghiệm] Câu 5: A · Câu 6: A · Câu 7: B · Câu 8: C',
    reading_3: '[Trắc nghiệm] Câu 9: D · Câu 10: C · Câu 11: A · Câu 12: D',
    reading_4: '[Trắc nghiệm] Câu 13: C · Câu 14: B · Câu 15: A · Câu 16: D',
    writing_paragraph: '',
    writing_essay: '',
  });

  assert.equal(res.isMcqSubmission, true);
  assert.equal(res.mcqOnlySlotIds.size, 4);
  assert.equal(res.answersByNumber[1], 'B');
  assert.equal(res.answersByNumber[5], 'A');
  assert.equal(res.answersByNumber[8], 'C');
  assert.equal(res.answersByNumber[16], 'D');
});

test('extractMcqAnswerKeyFromRubric parses both numbered lists and Word table rows', () => {
  const rubricList = `
PHẦN I. TRẮC NGHIỆM (4,0 điểm):
1. C ($2 - 2(-1) = 4$)
2. B
3. A
4. D
PHẦN II. TỰ LUẬN:
Câu 17a: Biện luận phương trình bậc nhất A, B, C.
`;
  const key1 = extractMcqAnswerKeyFromRubric(rubricList);
  assert.deepEqual(key1, { 1: 'C', 2: 'B', 3: 'A', 4: 'D' });

  const rubricTable = `
PHẦN I. TRẮC NGHIỆM
Câu | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
Đáp án | C | B | A | D | C | B | A | D
PHẦN II. TỰ LUẬN
`;
  const key2 = extractMcqAnswerKeyFromRubric(rubricTable);
  assert.equal(key2[1], 'C');
  assert.equal(key2[5], 'C');
  assert.equal(key2[8], 'D');
});

test('evaluateMcqSubmission computes accurate range labels, answer comparison, and bucket scores', () => {
  const summary = evaluateMcqSubmission({
    typedAnswers: {
      reading_1: '[Trắc nghiệm] Câu 1: B · Câu 2: B · Câu 3: A · Câu 4: D',
      reading_2: '[Trắc nghiệm] Câu 5: C · Câu 6: A · Câu 7: B · Câu 8: C',
      reading_3: '',
      reading_4: '',
    },
    rubricText: `
PHẦN I. TRẮC NGHIỆM
1. C
2. B
3. A
4. D
5. C
6. B
7. A
8. D
9. B
10. C
11. A
12. D
13. C
14. B
15. A
16. D
PHẦN II. TỰ LUẬN
`,
  });

  assert.equal(summary.isMcqSubmission, true);
  assert.equal(summary.totalQuestions, 16);
  assert.equal(summary.answeredCount, 8);
  assert.equal(summary.correctCount, 4); // Q2=B, Q3=A, Q4=D, Q5=C
  assert.equal(summary.buckets[0].rangeLabel, 'Câu 1–4');
  assert.equal(summary.buckets[1].rangeLabel, 'Câu 5–8');
  assert.equal(summary.buckets[0].suggestedScore, 0.75);
  assert.equal(summary.buckets[1].suggestedScore, 0.25);

  assert.equal(
    formatPostSubmissionQuestionLabel('reading_2', 'Câu 2', summary),
    'Phần I · Trắc nghiệm (Câu 5–8)'
  );
  assert.equal(
    formatPostSubmissionQuestionLabel('reading_4', 'Câu 4', summary),
    'Phần I · Trắc nghiệm (Câu 13–16)'
  );
});

test('parseExamStructure handles 2-column Quang Tri layout tables, tight A.$x$ options, and snake_case titles', () => {
  const sampleTwoCol = `PHÒNG GD&ĐT TRIỆU PHONG | ĐỀ KIỂM TRA CUỐI HỌC KÌ I – TOÁN 9
Môn: Toán – Lớp 9 | Thời gian: 90 phút
**PHẦN I. TRẮC NGHIỆM KHÁCH QUAN**
Câu 1: Nghiệm của phương trình $x^2 - 4 = 0$ là: | Câu 2: Căn bậc hai số học của $9$ là:
A.$x = 2$ | B.$x = -2$ | C.$x = \\pm 2$ | D.$x = 4$
A. $-3$ | B. $3$ | C. $\\pm 3$ | D. $81$
**PHẦN II. TỰ LUẬN**
Câu 3 (2,0 điểm): Cho biểu thức $P = \\frac{\\sqrt{x}}{\\sqrt{x}-1}$. a) Tính $P$ khi $x = 4$. b) Rút gọn $P$.
`;

  const parsed = parseExamStructure({
    id: 'k9-de-02',
    gradeLevel: 9,
    examNumber: 2,
    title: 'De_Kiem_Tra_Cuoi_HKI_Toan_9_De_So_2_Bo_Cuc_2_Cot_QuangTri',
    fullText: sampleTwoCol,
    readingPassage: '',
    questions: [],
    isValid: true,
    hasRubric: false,
  });

  assert.equal(parsed.isMathMcqMode, true);
  assert.equal(parsed.parsedCleanly, true);
  assert.equal(parsed.mcQuestions.length, 2);
  assert.equal(parsed.mcQuestions[0].options.A, '$x = 2$');
  assert.equal(parsed.mcQuestions[0].options.C, '$x = \\pm 2$');
  assert.equal(parsed.mcQuestions[1].options.B, '$3$');
  assert.equal(parsed.essaySubItems.length, 2);
  assert.equal(parsed.essaySubItems[0].displayLabel, 'Câu 3a');
  assert.equal(parsed.essaySubItems[1].displayLabel, 'Câu 3b');
  assert.equal(
    formatReadableExamTitle('De_Kiem_Tra_Cuoi_HKI_Toan_9_De_So_2_Bo_Cuc_2_Cot_QuangTri'),
    'De Kiem Tra Cuoi HKI Toan 9 De So 2 Bo Cuc 2 Cot QuangTri'
  );
});
