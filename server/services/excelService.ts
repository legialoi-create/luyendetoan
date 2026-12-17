import * as XLSX from 'xlsx';
import type { ClassName, GradebookRow, SummaryGradebookRow } from '../../src/types.js';

export interface ParsedStudentRow {
  orderIndex: number;
  fullName: string;
  sourceRow: number;
}

export interface ExcelRosterParseResult {
  sheetName: string;
  detectedClassInSheet: ClassName | null;
  students: ParsedStudentRow[];
  warnings: string[];
}

function normalizeHeader(val: unknown): string {
  return String(val ?? '')
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function cleanNameCell(val: unknown): string {
  return String(val ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSummaryOrNonStudentText(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.length < 3) return true;
  if (/^\d+([.,]\d+)?$/.test(lower)) return true;

  const bannedPrefixes = [
    'họ và tên',
    'họ tên',
    'họ đệm',
    'họ chữ lót',
    'tổng cộng',
    'tổng số',
    'cộng',
    'sĩ số',
    'trung bình',
    'giáo viên',
    'hiệu trưởng',
    'ban giám hiệu',
    'người lập',
    'ghi chú',
    'danh sách',
    'sổ điểm',
    'trường thcs',
    'phòng gd',
    'sở gd',
    'năm học',
    'học kì',
    'học kỳ',
    'môn:',
    'lớp:',
    'ngày ',
    'ký tên',
    'xác nhận',
    'stt',
    'số thứ tự',
    'tỷ lệ',
    'tỉ lệ',
    'giỏi',
    'khá',
    'đạt',
    'chưa đạt',
  ];

  for (const prefix of bannedPrefixes) {
    if (lower === prefix || lower.startsWith(prefix + ' ') || lower.startsWith(prefix + ':')) {
      return true;
    }
  }

  // Must contain at least two words (Vietnamese full name has family + given name)
  const words = name.split(' ').filter(Boolean);
  if (words.length < 2) return true;

  // Must contain Vietnamese/Latin alphabetic letters
  if (!/[A-Za-zÀ-ỹà-ỹ]/.test(name)) return true;

  return false;
}

/**
 * Parse student roster from .xls or .xlsx gradebook file.
 * Strictly preserves original row order and exact Vietnamese diacritics.
 */
export function parseStudentExcel(
  buffer: Buffer,
  expectedClass: ClassName
): ExcelRosterParseResult {
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: false,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    bookVBA: false,
  });
  const warnings: string[] = [];

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    return {
      sheetName: '',
      detectedClassInSheet: null,
      students: [],
      warnings: ['Tệp Excel không có trang tính nào.'],
    };
  }

  let bestSheetName = workbook.SheetNames[0];
  let bestRows: unknown[][] = [];
  let bestHeaderRow = -1;
  let bestFullNameCol = -1;
  let bestLastNameCol = -1;
  let bestFirstNameCol = -1;
  let bestScore = -1;

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: false,
      defval: '',
    });

    const scanLimit = Math.min(rows.length, 30);
    for (let r = 0; r < scanLimit; r++) {
      const row = rows[r] || [];
      let fullCol = -1;
      let lastCol = -1;
      let firstCol = -1;

      for (let c = 0; c < row.length; c++) {
        const cell = normalizeHeader(row[c]);
        if (!cell) continue;
        if (
          cell === 'họ và tên' ||
          cell === 'họ tên' ||
          cell.includes('họ và tên') ||
          cell.includes('họ tên học sinh') ||
          cell === 'học sinh'
        ) {
          fullCol = c;
        } else if (
          cell === 'họ đệm' ||
          cell === 'họ và đệm' ||
          cell === 'họ và tên đệm' ||
          cell === 'họ chữ lót' ||
          cell === 'họ lót' ||
          cell === 'họ'
        ) {
          lastCol = c;
        } else if (cell === 'tên' || cell === 'tên học sinh') {
          firstCol = c;
        }
      }

      let score = 0;
      if (fullCol >= 0) score = 100;
      else if (lastCol >= 0 && firstCol >= 0) score = 95;
      else if (lastCol >= 0 && lastCol + 1 < row.length) {
        score = 80;
        firstCol = lastCol + 1;
      }

      // Bonus if sheet name mentions expected class
      if (sheetName.toUpperCase().includes(expectedClass)) {
        score += 10;
      }

      if (score > bestScore) {
        bestScore = score;
        bestSheetName = sheetName;
        bestRows = rows;
        bestHeaderRow = r;
        bestFullNameCol = fullCol;
        bestLastNameCol = lastCol;
        bestFirstNameCol = firstCol;
      }
    }
  }

  if (bestScore < 0 || bestHeaderRow < 0) {
    return {
      sheetName: bestSheetName,
      detectedClassInSheet: null,
      students: [],
      warnings: [
        `Không tự động tìm thấy cột "Họ và tên" (hoặc "Họ đệm" + "Tên") trong tệp Excel lớp ${expectedClass}.`,
      ],
    };
  }

  // Detect class mention in top 12 rows or sheet name (e.g. 7A1, 7A5, 7A6, 7B2...)
  let detectedClassInSheet: ClassName | null = null;
  const topText =
    bestSheetName +
    ' ' +
    bestRows
      .slice(0, Math.min(12, bestRows.length))
      .map((r) => (r || []).join(' '))
      .join(' ');
  const classMatches = Array.from(
    new Set((topText.match(/\b7[A-Za-z]\d{1,2}\b/g) || []).map((m) => m.toUpperCase()))
  );
  if (classMatches.length === 1) {
    detectedClassInSheet = classMatches[0];
  }

  if (detectedClassInSheet && detectedClassInSheet !== expectedClass.toUpperCase()) {
    warnings.push(
      `Cảnh báo nhầm lớp: Tệp tải lên cho lớp ${expectedClass} có nội dung ghi lớp ${detectedClassInSheet}. Vui lòng kiểm tra lại!`
    );
  }

  const students: ParsedStudentRow[] = [];
  let orderIndex = 0;
  let consecutiveBlanks = 0;

  for (let r = bestHeaderRow + 1; r < bestRows.length; r++) {
    const row = bestRows[r] || [];
    let fullName = '';

    if (bestFullNameCol >= 0) {
      const mainCell = cleanNameCell(row[bestFullNameCol]);
      // Sometimes vnEdu puts Họ đệm in "Họ và tên" merged header and Tên in next column!
      const nextHeader = normalizeHeader((bestRows[bestHeaderRow] || [])[bestFullNameCol + 1]);
      const nextCell = cleanNameCell(row[bestFullNameCol + 1]);
      if (
        mainCell &&
        nextCell &&
        (nextHeader === '' || nextHeader === 'tên') &&
        !/^\d/.test(nextCell) &&
        !/^(nam|nữ)$/i.test(nextCell) &&
        nextCell.split(' ').length === 1 &&
        /[A-Za-zÀ-ỹà-ỹ]/.test(nextCell)
      ) {
        fullName = `${mainCell} ${nextCell}`.replace(/\s+/g, ' ').trim();
      } else {
        fullName = mainCell;
      }
    } else if (bestLastNameCol >= 0 && bestFirstNameCol >= 0) {
      const lastPart = cleanNameCell(row[bestLastNameCol]);
      const firstPart = cleanNameCell(row[bestFirstNameCol]);
      fullName = `${lastPart} ${firstPart}`.replace(/\s+/g, ' ').trim();
    }

    if (!fullName) {
      consecutiveBlanks += 1;
      if (students.length > 0 && consecutiveBlanks >= 5) {
        break;
      }
      continue;
    }

    consecutiveBlanks = 0;

    if (isSummaryOrNonStudentText(fullName)) {
      continue;
    }

    orderIndex += 1;
    students.push({
      orderIndex,
      fullName,
      sourceRow: r + 1,
    });
  }

  if (students.length === 0) {
    warnings.push(`Không trích xuất được học sinh nào từ trang tính "${bestSheetName}".`);
  }

  return {
    sheetName: bestSheetName,
    detectedClassInSheet,
    students,
    warnings,
  };
}

function formatVietnameseExportDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export function buildSingleExamGradebookExcel(params: {
  className: ClassName;
  examTitle: string;
  examNumber: number;
  rows: GradebookRow[];
}): Buffer {
  const { className, examTitle, examNumber, rows } = params;
  const nowStr = formatVietnameseExportDate(new Date());
  const examColLabel = `Điểm Đề ${String(examNumber).padStart(2, '0')}`;

  const aoa: Array<Array<string | number | null>> = [
    ['TRƯỜNG THCS NAM CỬA VIỆT'],
    [`SỔ ĐIỂM LUYỆN TẬP NGỮ VĂN 7 – LỚP ${className}`],
    [`Đề ôn luyện: ${examTitle} | Năm học: 2026–2027`],
    [`Thời gian xuất báo cáo: ${nowStr}`],
    [],
    ['STT', 'Họ và tên', examColLabel, 'Trạng thái'],
  ];

  for (const row of rows) {
    // Only official confirmed scores go into the official score cell; unsubmitted/unconfirmed left BLANK
    const officialCell = row.officialScore !== null ? Number(row.officialScore.toFixed(2)) : null;
    aoa.push([row.stt, row.fullName, officialCell, row.displayStatus]);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 7 }, { wch: 32 }, { wch: 16 }, { wch: 18 }];

  // Apply 0.00 number format strictly to numeric score cells
  for (let i = 0; i < rows.length; i++) {
    const cellRef = XLSX.utils.encode_cell({ r: 6 + i, c: 2 });
    const cell = ws[cellRef];
    if (cell && typeof cell.v === 'number') {
      cell.z = '0.00';
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, `${className}_De${String(examNumber).padStart(2, '0')}`);
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

export function buildSummaryGradebookExcel(params: {
  className: ClassName;
  examIds: Array<{ id: string; examNumber: number }>;
  rows: SummaryGradebookRow[];
}): Buffer {
  const { className, examIds, rows } = params;
  const nowStr = formatVietnameseExportDate(new Date());

  const columns = examIds;

  const headerRow = [
    'STT',
    'Họ và tên',
    ...columns.map((c) => `Đề ${String(c.examNumber).padStart(2, '0')}`),
  ];

  const aoa: Array<Array<string | number | null>> = [
    ['TRƯỜNG THCS NAM CỬA VIỆT'],
    [`BẢNG TỔNG HỢP ĐIỂM ${columns.length} ĐỀ LUYỆN TẬP NGỮ VĂN 7 – LỚP ${className}`],
    ['Môn: Ngữ văn 7 | Năm học: 2026–2027 | Chỉ ghi nhận điểm chính thức giáo viên đã xác nhận'],
    [`Thời gian xuất báo cáo: ${nowStr}`],
    [],
    headerRow,
  ];

  for (const row of rows) {
    const scoreCells = columns.map((c) => {
      const val = row.scoresByExam[c.id];
      return val !== null && val !== undefined ? Number(val.toFixed(2)) : null;
    });
    aoa.push([row.stt, row.fullName, ...scoreCells]);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 7 }, { wch: 32 }, ...columns.map(() => ({ wch: 11 }))];

  for (let i = 0; i < rows.length; i++) {
    for (let c = 0; c < columns.length; c++) {
      const cellRef = XLSX.utils.encode_cell({ r: 6 + i, c: 2 + c });
      const cell = ws[cellRef];
      if (cell && typeof cell.v === 'number') {
        cell.z = '0.00';
      }
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, `TongHop_${className}`);
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}
