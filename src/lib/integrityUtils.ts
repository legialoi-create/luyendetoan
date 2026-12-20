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
