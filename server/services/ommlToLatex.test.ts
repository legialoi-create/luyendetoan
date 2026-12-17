import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import katex from 'katex';
import {
  extractTextWithOmmlFromDocxBuffer,
  normalizePlainMathOutsideDelimiters,
} from './ommlToLatex.ts';
import {
  normalizePlainMathToLatex,
  tokenizeMathText,
} from '../../src/lib/mathRenderer.ts';
import { parseExamStructure } from '../../src/lib/examFormatter.ts';
import { parseExamsFromDocxClient } from '../../src/lib/docxClientParser.ts';
import { TOAN_9_HKI_DE_02 } from '../../src/lib/sampleMathExams.ts';
import { verifyAndNormalizeGradingResult } from './geminiGrading.ts';

async function buildMockDocxBuffer(documentBodyXml: string, numberingXml?: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
            xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    ${documentBodyXml}
  </w:body>
</w:document>`
  );
  if (numberingXml) {
    zip.file('word/numbering.xml', numberingXml);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('extractTextWithOmmlFromDocxBuffer converts inline OMML fractions, radicals, and superscripts to LaTeX', async () => {
  const bodyXml = `
    <w:p>
      <w:r><w:t xml:space="preserve">Câu 1 (2,0 điểm): Giải phương trình </w:t></w:r>
      <m:oMath>
        <m:sSup>
          <m:e><m:r><m:t>x</m:t></m:r></m:e>
          <m:sup><m:r><m:t>2</m:t></m:r></m:sup>
        </m:sSup>
        <m:r><w:t>+</m:t></m:r>
        <m:f>
          <m:num><m:r><m:t>1</m:t></m:r></m:num>
          <m:den><m:r><m:t>2</m:t></m:r></m:den>
        </m:f>
        <m:r><w:t>=</m:t></m:r>
        <m:rad>
          <m:deg><m:r><m:t>3</m:t></m:r></m:deg>
          <m:e><m:r><m:t>x+1</m:t></m:r></m:e>
        </m:rad>
      </m:oMath>
      <w:r><w:t xml:space="preserve"> với </w:t></w:r>
      <m:oMath>
        <m:r><m:t>x≥-1</m:t></m:r>
      </m:oMath>
    </w:p>
  `;

  const buf = await buildMockDocxBuffer(bodyXml);
  const res = await extractTextWithOmmlFromDocxBuffer(buf);

  assert.equal(res.usedXmlParser, true);
  assert.equal(res.ommlCount, 2);
  assert.ok(res.text.includes('Câu 1 (2,0 điểm): Giải phương trình'));
  assert.ok(res.text.includes('$x^{2}+\\frac{1}{2}=\\sqrt[3]{x+1}$'));
  assert.ok(res.text.includes('$x\\ge -1$'));
});

test('extractTextWithOmmlFromDocxBuffer converts display oMathPara and systems of equations (cases)', async () => {
  const bodyXml = `
    <w:p>
      <w:r><w:t>Câu 2: Giải hệ phương trình sau:</w:t></w:r>
    </w:p>
    <w:p>
      <m:oMathPara>
        <m:oMath>
          <m:d>
            <m:dPr>
              <m:begChr m:val="{"/>
              <m:endChr m:val=""/>
            </m:dPr>
            <m:e>
              <m:eqArr>
                <m:e><m:r><m:t>2x+y=5</m:t></m:r></m:e>
                <m:e><m:r><m:t>x-y=1</m:t></m:r></m:e>
              </m:eqArr>
            </m:e>
          </m:d>
        </m:oMath>
      </m:oMathPara>
    </w:p>
  `;

  const buf = await buildMockDocxBuffer(bodyXml);
  const res = await extractTextWithOmmlFromDocxBuffer(buf);

  assert.ok(res.text.includes('$$\\begin{cases} 2x+y=5 \\\\ x-y=1 \\end{cases}$$'));
});

test('extractTextWithOmmlFromDocxBuffer converts geometry angles, overlines, functions, n-ary sums, and Word vertAlign', async () => {
  const bodyXml = `
    <w:p>
      <w:r><w:t xml:space="preserve">Cho </w:t></w:r>
      <m:oMath>
        <m:r><m:t>△ABC</m:t></m:r>
      </m:oMath>
      <w:r><w:t xml:space="preserve"> có góc </w:t></w:r>
      <m:oMath>
        <m:acc>
          <m:accPr><m:chr m:val="&#x0302;"/></m:accPr>
          <m:e><m:r><m:t>ABC</m:t></m:r></m:e>
        </m:acc>
        <m:r><w:t>=60°</w:t></m:r>
      </m:oMath>
      <w:r><w:t xml:space="preserve">, đoạn </w:t></w:r>
      <m:oMath>
        <m:bar>
          <m:barPr><m:pos m:val="top"/></m:barPr>
          <m:e><m:r><m:t>AB</m:t></m:r></m:e>
        </m:bar>
      </m:oMath>
      <w:r><w:t xml:space="preserve"> = 5 cm</w:t></w:r>
      <w:r>
        <w:rPr><w:vertAlign w:val="superscript"/></w:rPr>
        <w:t>2</w:t>
      </w:r>
      <w:r><w:t xml:space="preserve"> và </w:t></w:r>
      <m:oMath>
        <m:func>
          <m:fName><m:r><m:t>sin</m:t></m:r></m:fName>
          <m:e><m:r><m:t>α</m:t></m:r></m:e>
        </m:func>
        <m:r><w:t>+</m:t></m:r>
        <m:nary>
          <m:naryPr><m:chr m:val="∑"/></m:naryPr>
          <m:sub><m:r><m:t>i=1</m:t></m:r></m:sub>
          <m:sup><m:r><m:t>n</m:t></m:r></m:sup>
          <m:e><m:r><m:t>i</m:t></m:r></m:e>
        </m:nary>
      </m:oMath>
    </w:p>
  `;

  const buf = await buildMockDocxBuffer(bodyXml);
  const res = await extractTextWithOmmlFromDocxBuffer(buf);

  assert.ok(res.text.includes('$\\triangle ABC$'));
  assert.ok(res.text.includes('$\\widehat{ABC}=60^\\circ$'));
  assert.ok(res.text.includes('$\\overline{AB}$'));
  assert.ok(res.text.includes('cm$^{2}$'));
  assert.ok(res.text.includes('$\\sin \\alpha+\\sum_{i=1}^{n}{i}$'));
});

test('extractTextWithOmmlFromDocxBuffer handles standard <m:r><m:t> and matrices cleanly', async () => {
  const bodyXml = `
    <w:p>
      <w:r><w:t xml:space="preserve">Ma trận </w:t></w:r>
      <m:oMath>
        <m:r><m:t>A=</m:t></m:r>
        <m:d>
          <m:dPr><m:begChr m:val="("/><m:endChr m:val=")"/></m:dPr>
          <m:e>
            <m:m>
              <m:mr><m:e><m:r><m:t>1</m:t></m:r></m:e><m:e><m:r><m:t>2</m:t></m:r></m:e></m:mr>
              <m:mr><m:e><m:r><m:t>3</m:t></m:r></m:e><m:e><m:r><m:t>4</m:t></m:r></m:e></m:mr>
            </m:m>
          </m:e>
        </m:d>
      </m:oMath>
    </w:p>
  `;
  const buf = await buildMockDocxBuffer(bodyXml);
  const res = await extractTextWithOmmlFromDocxBuffer(buf);
  assert.equal(res.text, 'Ma trận $A=\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}$');
});

test('extractTextWithOmmlFromDocxBuffer preserves rubric tables with OMML formulas and avoids mc:AlternateContent duplication', async () => {
  const bodyXml = `
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Ý 1</w:t></w:r></w:p></w:tc>
        <w:tc>
          <w:p>
            <mc:AlternateContent>
              <mc:Choice Requires="wps">
                <m:oMath><m:f><m:num><m:r><m:t>3</m:t></m:r></m:num><m:den><m:r><m:t>4</m:t></m:r></m:den></m:f></m:oMath>
              </mc:Choice>
              <mc:Fallback>
                <w:r><w:t>3/4</w:t></w:r>
              </mc:Fallback>
            </mc:AlternateContent>
          </w:p>
        </w:tc>
        <w:tc><w:p><w:r><w:t>0,5 điểm</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  `;

  const buf = await buildMockDocxBuffer(bodyXml);
  const res = await extractTextWithOmmlFromDocxBuffer(buf);

  assert.equal(res.text, 'Ý 1 | $\\frac{3}{4}$ | 0,5 điểm');
});

test('normalizePlainMathOutsideDelimiters and tokenizeMathText preserve Vietnamese text, dates, scores, and escaped dollars', () => {
  const raw = 'Ngày 15/12/2026 đạt 8,5/10 điểm với công thức $\\frac{x}{2}$ và √(x+1) và x ≤ 5 và \\$50.';
  const normalized = normalizePlainMathOutsideDelimiters(raw);
  assert.ok(normalized.includes('15/12/2026'));
  assert.ok(normalized.includes('8,5/10'));
  assert.ok(normalized.includes('$\\frac{x}{2}$'));
  assert.ok(normalized.includes('$\\sqrt{x+1}$'));
  assert.ok(normalized.includes('x $\\le$ 5'));

  const tokens = tokenizeMathText('Giải $x^2 = 4$ ta có:\n$$x = \\pm 2$$\nGiá là \\$10.');
  assert.deepEqual(tokens, [
    { type: 'text', content: 'Giải ' },
    { type: 'inline', content: 'x^2 = 4' },
    { type: 'text', content: ' ta có:\n' },
    { type: 'display', content: 'x = \\pm 2' },
    { type: 'text', content: '\nGiá là $10.' },
  ]);

  const wrapped = normalizePlainMathToLatex('Tính \\frac{1}{2} + △ABC');
  assert.equal(wrapped, 'Tính $\\frac{1}{2}$ + $\\triangle ABC$');
});

test('KaTeX renders all OMML-converted LaTeX formulas cleanly without throwing', () => {
  const formulas = [
    'x^{2}+\\frac{1}{2}=\\sqrt[3]{x+1}',
    '\\begin{cases} 2x+y=5 \\\\ x-y=1 \\end{cases}',
    '\\widehat{ABC}=60^\\circ',
    '\\overline{AB}',
    '\\sin \\alpha+\\sum_{i=1}^{n}{i}',
    'A=\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}',
  ];
  for (const latex of formulas) {
    const html = katex.renderToString(latex, {
      displayMode: latex.includes('\\begin{'),
      throwOnError: true,
      strict: false,
      trust: false,
    });
    assert.ok(html.includes('katex'), `Expected KaTeX output for ${latex}`);
  }
});

test('parseExamStructure disables poem centering for Math exams containing LaTeX formulas', () => {
  const parsed = parseExamStructure({
    id: 'de-01',
    gradeLevel: 7,
    examNumber: 1,
    title: 'Đề kiểm tra giữa kỳ Toán 7',
    readingPassage: '',
    isValid: true,
    hasRubric: true,
    fullText: `TRƯỜNG THCS NAM CỬA VIỆT
ĐỀ KIỂM TRA TOÁN 7
Môn: Toán – THCS · Thời gian làm bài: 90 phút
PHẦN I. TRẮC NGHIỆM (4,0 điểm)
Cho biểu thức $A = \\frac{x+1}{x-2}$
với $x \\ne 2$.
Câu 1 (1,0 điểm): Tính $A$ khi $x = 3$.
Câu 2 (1,0 điểm): Rút gọn $B = \\sqrt{x^2 + 1}$.
Câu 3 (1,0 điểm): Giải $2x - 1 = 5$.
Câu 4 (1,0 điểm): Cho $\\triangle ABC$, $\\widehat{ABC} = 60^\\circ$.
PHẦN II. TỰ LUẬN (6,0 điểm)
Câu 1 (2,0 điểm): Giải hệ phương trình $$\\begin{cases} x + y = 3 \\\\ x - y = 1 \\end{cases}$$
Câu 2 (4,0 điểm): Chứng minh $\\overline{AB} \\perp \\overline{CD}$.`,
    questions: [],
  });

  assert.equal(parsed.isPoem, false);
  assert.equal(parsed.parsedCleanly, true);
  assert.equal(parsed.readingQuestions.length, 4);
  assert.equal(parsed.writingQuestions.length, 2);
});

test('parseExamsFromDocxClient parses single-exam Math Word doc with OMML equations and rubric without null errors', async () => {
  const bodyXml = `
    <w:p><w:r><w:t>ĐỀ KIỂM TRA HỌC KÌ I – TOÁN 9</w:t></w:r></w:p>
    <w:p><w:r><w:t>PHẦN I. TRẮC NGHIỆM (4,0 điểm)</w:t></w:r></w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Câu 1: Giá trị của </w:t></w:r>
      <m:oMath><m:rad><m:deg/><m:e><m:r><m:t>81</m:t></m:r></m:e></m:rad></m:oMath>
      <w:r><w:t xml:space="preserve"> là:</w:t></w:r>
    </w:p>
    <w:p><w:r><w:t>A. 9   B. -9   C. 81   D. 18</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 2: Nghiệm của phương trình 2x - 4 = 0 là:</w:t></w:r></w:p>
    <w:p><w:r><w:t>A. 1   B. 2   C. 3   D. 4</w:t></w:r></w:p>
    <w:p><w:r><w:t>PHẦN II. TỰ LUẬN (6,0 điểm)</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 3 (2,5 điểm): Giải hệ phương trình.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 4 (3,5 điểm): Cho đường tròn (O; 5 cm).</w:t></w:r></w:p>
    <w:p><w:r><w:t>HƯỚNG DẪN CHẤM</w:t></w:r></w:p>
    <w:p><w:r><w:t>1. A | 2. B | Câu 3: 2,5đ | Câu 4: 3,5đ</w:t></w:r></w:p>
  `;
  const buf = await buildMockDocxBuffer(bodyXml);
  const blob = new Blob([new Uint8Array(buf)], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  const result = await parseExamsFromDocxClient(blob, 'toan9_de2.docx', 9);
  assert.ok(result && Array.isArray(result.exams));
  assert.equal(result.exams.length, 1);
  assert.equal(result.exams[0].gradeLevel, 9);
  assert.equal(result.exams[0].hasRubric, true);
  assert.ok(result.exams[0].fullText.includes('$\\sqrt{81}$'));
  assert.ok(!result.exams[0].fullText.includes('HƯỚNG DẪN CHẤM'));
  assert.ok(result.exams[0].rubricText.includes('Câu 3: 2,5đ'));
});

test('parseExamStructure extracts all 16 MCQs, 9 essay sub-items, and SVG figure refs from TOAN_9_HKI_DE_02', () => {
  const parsed = parseExamStructure(TOAN_9_HKI_DE_02);
  assert.equal(parsed.parsedCleanly, true);
  assert.equal(parsed.isMathMcqMode, true);
  assert.equal(parsed.mcQuestions.length, 16);
  assert.equal(parsed.mcQuestions[6].figureRef, 'Hình 1');
  assert.equal(parsed.mcQuestions[7].figureRef, 'Hình 2');
  assert.equal(parsed.mcQuestions[13].figureRef, 'Hình 3');
  assert.equal(parsed.mcQuestions[14].figureRef, 'Hình 4');

  assert.equal(parsed.essaySubItems.length, 9);
  assert.deepEqual(
    parsed.essaySubItems.map((i) => i.key),
    ['17a', '17b', '18a', '18b', '19a', '19b', '20a', '20b', '21']
  );
  assert.equal(parsed.essaySubItems[4].figureRef, 'Hình 5');
  assert.equal(parsed.essaySubItems[5].figureRef, 'Hình 6');
  assert.equal(parsed.essaySubItems[8].figureRef, 'Hình 7');
  assert.ok(parsed.essaySubItems[6].stemText?.includes('OM = 13'));
});

test('verifyAndNormalizeGradingResult honors custom 2.5 and 3.5 maxScore on Part II buckets to sum to 10.0', () => {
  const rawAiResponse = {
    questions: [
      ...['reading_1', 'reading_2', 'reading_3', 'reading_4'].map((id) => ({
        questionId: id,
        criteria: [{ name: 'Đúng 4 câu trắc nghiệm', maxScore: 1, score: 1, explanation: 'Đúng hết' }],
        strengths: 'Làm đúng hoàn toàn.',
        improvements: 'Không có.',
        suggestions: 'Tiếp tục phát huy.',
      })),
      {
        questionId: 'writing_paragraph',
        criteria: [{ name: 'Câu 17 & 18', maxScore: 2.5, score: 2.5, explanation: 'Đúng đủ bước' }],
        strengths: 'Giải đúng hệ PT và rút gọn căn thức.',
        improvements: 'Không có.',
        suggestions: 'Giữ phong độ.',
      },
      {
        questionId: 'writing_essay',
        criteria: [{ name: 'Câu 19, 20 & 21', maxScore: 3.5, score: 3.5, explanation: 'Lập luận chặt chẽ' }],
        strengths: 'Tính toán hình học chính xác.',
        improvements: 'Không có.',
        suggestions: 'Tiếp tục phát huy.',
      },
    ],
    summary: {
      strengths: ['Nắm vững kiến thức đại số và hình học.'],
      mistakes: [],
      nextSteps: ['Luyện thêm đề nâng cao.'],
    },
  };

  const ocrByQ = Object.fromEntries(
    TOAN_9_HKI_DE_02.questions.map((q) => [
      q.id,
      {
        questionId: q.id,
        status: 'ok' as const,
        typedText: 'Bài làm',
        ocrText: '',
        combinedAnswer: 'Bài làm',
        perPageTexts: ['Bài làm'],
        uncertainSegments: [],
        needsTeacherImageCheck: false,
      },
    ])
  ) as Record<any, any>;

  const verified = verifyAndNormalizeGradingResult(rawAiResponse, {
    className: '9A1',
    studentName: 'Nguyễn Văn A',
    examId: TOAN_9_HKI_DE_02.id,
    examTitle: TOAN_9_HKI_DE_02.title,
    examQuestions: TOAN_9_HKI_DE_02.questions,
    ocrResult: {
      status: 'ok',
      needsTeacherImageCheck: false,
      warnings: [],
      byQuestion: ocrByQ,
    },
  });

  assert.equal(verified.valid, true);
  assert.ok(verified.result);
  assert.equal(verified.result.scores.reading, 4);
  assert.equal(verified.result.scores.paragraph, 2.5);
  assert.equal(verified.result.scores.essay, 3.5);
  assert.equal(verified.result.scores.total, 10);
});

test('parseExamsFromDocxClient marks a Word exam without a rubric section as isValid so teacher can confirm and activate', async () => {
  const bodyXml = `
    <w:p><w:r><w:t>ĐỀ ÔN TẬP GIỮA KÌ II – TOÁN 8</w:t></w:r></w:p>
    <w:p><w:r><w:t>PHẦN I. TRẮC NGHIỆM (3,0 điểm)</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 1: Biểu thức nào sau đây là phân thức đại số?</w:t></w:r></w:p>
    <w:p><w:r><w:t>A. x + 1   B. (x+1)/2   C. 1/(x-1)   D. Cả A, B, C</w:t></w:r></w:p>
    <w:p><w:r><w:t>PHẦN II. TỰ LUẬN (7,0 điểm)</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 2 (3,0 điểm): Rút gọn biểu thức đại số.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Câu 3 (4,0 điểm): Cho tam giác ABC vuông tại A, đường cao AH.</w:t></w:r></w:p>
  `;
  const buf = await buildMockDocxBuffer(bodyXml);
  const blob = new Blob([new Uint8Array(buf)], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  const result = await parseExamsFromDocxClient(blob, 'toan8_gk2.docx', 8);
  assert.equal(result.exams.length, 1);
  assert.equal(result.exams[0].gradeLevel, 8);
  assert.equal(result.exams[0].hasRubric, false);
  assert.equal(result.exams[0].isValid, true);
});


