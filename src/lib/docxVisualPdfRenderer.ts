import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { PDFDocument } from 'pdf-lib';
import { ommlNodeToLatex, type OrderedXmlNode } from './ommlCore.ts';

interface TextRun {
  kind: 'text' | 'math' | 'image' | 'tab' | 'break';
  text?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  color?: string;
  fontSizePt?: number;
  imageIndex?: number;
}

interface ParagraphBlock {
  kind: 'paragraph';
  runs: TextRun[];
  align: 'left' | 'center' | 'right' | 'justify';
  isHeading: boolean;
  indentPx: number;
  spaceAfterPx: number;
}

interface TableCellData {
  blocks: DocBlock[];
  colSpan: number;
  vMergeContinue: boolean;
  shadedHex?: string;
}

interface TableRowData {
  cells: TableCellData[];
  isHeaderHint: boolean;
}

interface TableBlock {
  kind: 'table';
  colWidthsRatio: number[];
  rows: TableRowData[];
  showBorders: boolean;
}

interface PageBreakBlock {
  kind: 'pageBreak';
}

type DocBlock = ParagraphBlock | TableBlock | PageBreakBlock;

interface RasterAsset {
  index: number;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

interface LoadedBitmap {
  index: number;
  fileName: string;
  img: HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}

export interface StructuredDocxPdfResult {
  pdfBlob: Blob;
  pageCount: number;
  tableCount: number;
  imageCount: number;
  mathCount: number;
  extractedTextLength: number;
  oleObjectCount: number;
  shapeCount: number;
  isDetailedText: boolean;
  plainTextSummary: string;
}

const orderedParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
});

function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@') return key;
  }
  return null;
}

function getChildren(node: OrderedXmlNode, tag: string): OrderedXmlNode[] {
  const val = node[tag];
  return Array.isArray(val) ? (val as OrderedXmlNode[]) : [];
}

function getAttr(node: OrderedXmlNode, key: string): string | undefined {
  return node[':@']?.[key];
}

function findFirstChild(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode | null {
  for (const n of nodes) {
    if (getTagName(n) === tag) return n;
  }
  return null;
}

function findAllChildren(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode[] {
  const out: OrderedXmlNode[] = [];
  for (const n of nodes) {
    if (getTagName(n) === tag) out.push(n);
  }
  return out;
}

function guessMimeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'image/png';
}

function normalizeHexColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return undefined;
  const upper = clean.toUpperCase();
  if (upper === 'AUTO' || upper === '000000') return undefined;
  return `#${upper}`;
}

function toSuperscriptUnicode(s: string): string {
  const map: Record<string, string> = {
    '0': '⁰',
    '1': '¹',
    '2': '²',
    '3': '³',
    '4': '⁴',
    '5': '⁵',
    '6': '⁶',
    '7': '⁷',
    '8': '⁸',
    '9': '⁹',
    '+': '⁺',
    '-': '⁻',
    '=': '⁼',
    '(': '⁽',
    ')': '⁾',
    n: 'ⁿ',
    i: 'ⁱ',
  };
  let out = '';
  for (const ch of s) {
    if (!map[ch]) return `^(${s})`;
    out += map[ch];
  }
  return out;
}

function toSubscriptUnicode(s: string): string {
  const map: Record<string, string> = {
    '0': '₀',
    '1': '₁',
    '2': '₂',
    '3': '₃',
    '4': '₄',
    '5': '₅',
    '6': '₆',
    '7': '₇',
    '8': '₈',
    '9': '₉',
    '+': '₊',
    '-': '₋',
    '=': '₌',
    '(': '₍',
    ')': '₎',
    a: 'ₐ',
    e: 'ₑ',
    i: 'ᵢ',
    j: 'ⱼ',
    n: 'ₙ',
    x: 'ₓ',
  };
  let out = '';
  for (const ch of s) {
    if (!map[ch]) return `_${s}`;
    out += map[ch];
  }
  return out;
}

function replaceBracedMacro(
  input: string,
  macro: string,
  formatter: (args: string[]) => string,
  argCount: number
): string {
  let result = '';
  let i = 0;
  while (i < input.length) {
    const idx = input.indexOf(macro, i);
    if (idx === -1) {
      result += input.slice(i);
      break;
    }
    const nextChar = input[idx + macro.length] || '';
    if (/[a-zA-Z]/.test(nextChar)) {
      result += input.slice(i, idx + macro.length);
      i = idx + macro.length;
      continue;
    }
    result += input.slice(i, idx);
    let cursor = idx + macro.length;
    const args: string[] = [];
    let ok = true;
    for (let a = 0; a < argCount; a++) {
      while (cursor < input.length && /\s/.test(input[cursor])) cursor++;
      if (input[cursor] !== '{') {
        ok = false;
        break;
      }
      let depth = 0;
      const start = cursor + 1;
      while (cursor < input.length) {
        if (input[cursor] === '{') depth++;
        else if (input[cursor] === '}') {
          depth--;
          if (depth === 0) break;
        }
        cursor++;
      }
      if (depth !== 0) {
        ok = false;
        break;
      }
      args.push(input.slice(start, cursor));
      cursor++;
    }
    if (ok && args.length === argCount) {
      result += formatter(args);
      i = cursor;
    } else {
      result += macro;
      i = idx + macro.length;
    }
  }
  return result;
}

/**
 * Converts LaTeX math strings produced from OMML into crisp readable Unicode math text
 * suitable for high-DPI A4 canvas rendering (both Gemini Vision and human review).
 */
export function latexToReadableMath(rawLatex: string): string {
  let s = String(rawLatex || '').trim();
  if (!s) return '';

  // Remove outer delimiters if any
  s = s.replace(/^\$+|\$+$/g, '').trim();

  // Recursively unwrap fractions/roots/accents/text
  for (let pass = 0; pass < 4; pass++) {
    s = replaceBracedMacro(
      s,
      '\\frac',
      ([num, den]) => {
        const n = num.trim();
        const d = den.trim();
        const nFmt = /[\s+\-]/.test(n) && n.length > 2 ? `(${n})` : n;
        const dFmt = /[\s+\-]/.test(d) && d.length > 2 ? `(${d})` : d;
        return `${nFmt}/${dFmt}`;
      },
      2
    );
    s = replaceBracedMacro(
      s,
      '\\dfrac',
      ([num, den]) => {
        const n = num.trim();
        const d = den.trim();
        const nFmt = /[\s+\-]/.test(n) && n.length > 2 ? `(${n})` : n;
        const dFmt = /[\s+\-]/.test(d) && d.length > 2 ? `(${d})` : d;
        return `${nFmt}/${dFmt}`;
      },
      2
    );
    s = replaceBracedMacro(s, '\\sqrt', ([arg]) => `√(${arg.trim()})`, 1);
    s = replaceBracedMacro(s, '\\widehat', ([arg]) => `∠${arg.trim()}`, 1);
    s = replaceBracedMacro(s, '\\hat', ([arg]) => `∠${arg.trim()}`, 1);
    s = replaceBracedMacro(s, '\\overline', ([arg]) => `${arg.trim()}`, 1);
    s = replaceBracedMacro(s, '\\vec', ([arg]) => `${arg.trim()}→`, 1);
    s = replaceBracedMacro(s, '\\text', ([arg]) => arg, 1);
    s = replaceBracedMacro(s, '\\mathrm', ([arg]) => arg, 1);
    s = replaceBracedMacro(s, '\\mathbf', ([arg]) => arg, 1);
  }

  // Handle nth-root \sqrt[n]{x}
  s = s.replace(/\\sqrt\[([^\]]+)\]\{([^}]+)\}/g, (_, n, x) => `${n}√(${x})`);

  // Remove \left \right wrappers and sizing commands
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*/g, '');
  s = s.replace(/\\,/g, ' ').replace(/\\;/g, ' ').replace(/\\quad/g, '  ').replace(/\\!/g, '');

  // Degrees
  s = s.replace(/\^\{\s*\\circ\s*\}/g, '°').replace(/\^\\circ/g, '°');

  // Common LaTeX symbols -> clean Unicode
  const replacements: Array<[RegExp, string]> = [
    [/\\Leftrightarrow\b/g, '⇔'],
    [/\\Rightarrow\b/g, '⇒'],
    [/\\Leftarrow\b/g, '⇐'],
    [/\\leftrightarrow\b/g, '↔'],
    [/\\rightarrow\b|\\to\b/g, '→'],
    [/\\leftarrow\b/g, '←'],
    [/\\mapsto\b/g, '↦'],
    [/\\leq\b|\\le\b/g, '≤'],
    [/\\geq\b|\\ge\b/g, '≥'],
    [/\\neq\b|\\ne\b/g, '≠'],
    [/\\approx\b/g, '≈'],
    [/\\equiv\b/g, '≡'],
    [/\\propto\b/g, '∝'],
    [/\\pm\b/g, '±'],
    [/\\mp\b/g, '∓'],
    [/\\times\b/g, '×'],
    [/\\cdot\b/g, '·'],
    [/\\div\b/g, '÷'],
    [/\\infty\b/g, '∞'],
    [/\\in\b/g, '∈'],
    [/\\notin\b/g, '∉'],
    [/\\subseteq\b/g, '⊆'],
    [/\\supseteq\b/g, '⊇'],
    [/\\subset\b/g, '⊂'],
    [/\\supset\b/g, '⊃'],
    [/\\cup\b/g, '∪'],
    [/\\cap\b/g, '∩'],
    [/\\emptyset\b|\\varnothing\b/g, '∅'],
    [/\\forall\b/g, '∀'],
    [/\\exists\b/g, '∃'],
    [/\\perp\b/g, '⊥'],
    [/\\parallel\b/g, '∥'],
    [/\\triangle\b/g, '△'],
    [/\\measuredangle\b/g, '∠'],
    [/\\angle\b/g, '∠'],
    [/\\cong\b/g, '≅'],
    [/\\sim\b/g, '∼'],
    [/\\circ\b/g, '°'],
    [/\\dots\b|\\ldots\b/g, '…'],
    [/\\cdots\b/g, '⋯'],
    [/\\vdots\b/g, '⋮'],
    [/\\alpha\b/g, 'α'],
    [/\\beta\b/g, 'β'],
    [/\\gamma\b/g, 'γ'],
    [/\\delta\b/g, 'δ'],
    [/\\Delta\b/g, 'Δ'],
    [/\\varepsilon\b|\\epsilon\b/g, 'ε'],
    [/\\theta\b/g, 'θ'],
    [/\\lambda\b/g, 'λ'],
    [/\\mu\b/g, 'μ'],
    [/\\pi\b/g, 'π'],
    [/\\rho\b/g, 'ρ'],
    [/\\sigma\b/g, 'σ'],
    [/\\Sigma\b/g, 'Σ'],
    [/\\varphi\b|\\phi\b/g, 'φ'],
    [/\\omega\b/g, 'ω'],
    [/\\Omega\b/g, 'Ω'],
    [/\\sum\b/g, '∑'],
    [/\\prod\b/g, '∏'],
    [/\\int\b/g, '∫'],
    [/\\begin\{cases\}/g, '{ '],
    [/\\end\{cases\}/g, ' }'],
    [/\\\\/g, '; '],
    [/\\\{/g, '{'],
    [/\\\}/g, '}'],
  ];
  for (const [regex, glyph] of replacements) {
    s = s.replace(regex, glyph);
  }

  // Convert simple superscripts & subscripts to crisp Unicode
  s = s.replace(/\^\{([0-9+\-=()ni]+)\}/g, (_, g) => toSuperscriptUnicode(g));
  s = s.replace(/\^([0-9ni])/g, (_, g) => toSuperscriptUnicode(g));
  s = s.replace(/_\{([0-9+\-=()aeijnx]+)\}/g, (_, g) => toSubscriptUnicode(g));
  s = s.replace(/_([0-9aeijnx])/g, (_, g) => toSubscriptUnicode(g));

  // Cleanup stray curly braces around single tokens
  s = s.replace(/\{([^{}\s]{1,12})\}/g, '$1');
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

function parseBoolProp(nodes: OrderedXmlNode[], tag: string): boolean {
  const el = findFirstChild(nodes, tag);
  if (!el) return false;
  const val = getAttr(el, '@_w:val');
  if (!val) return true;
  const lower = val.toLowerCase();
  return lower !== '0' && lower !== 'false' && lower !== 'off' && lower !== 'none';
}

function extractImageRIds(node: OrderedXmlNode): string[] {
  const rIds: string[] = [];
  const visit = (cur: OrderedXmlNode) => {
    const tag = getTagName(cur);
    if (!tag) return;
    if (tag === 'a:blip') {
      const embed = getAttr(cur, '@_r:embed') || getAttr(cur, '@_r:link');
      if (embed) rIds.push(embed);
    } else if (tag === 'v:imagedata') {
      const rid = getAttr(cur, '@_r:id') || getAttr(cur, '@_o:relid');
      if (rid) rIds.push(rid);
    }
    for (const child of getChildren(cur, tag)) {
      visit(child);
    }
  };
  visit(node);
  return rIds;
}

function collectTextFromTxbx(
  txbxNodes: OrderedXmlNode[],
  ctx: ParseCtx
): TextRun[] {
  const runs: TextRun[] = [];
  for (const child of txbxNodes) {
    if (getTagName(child) === 'w:p') {
      const pBlock = parseParagraph(getChildren(child, 'w:p'), ctx);
      if (runs.length > 0 && pBlock.runs.length > 0) {
        runs.push({ kind: 'break' });
      }
      runs.push(...pBlock.runs);
    }
  }
  return runs;
}

interface ParseCtx {
  relsMap: Map<string, string>;
  assetByPath: Map<string, RasterAsset>;
  mathCount: number;
  oleObjectCount: number;
  shapeCount: number;
  plainTextChunks: string[];
}

function parseParagraph(pChildren: OrderedXmlNode[], ctx: ParseCtx): ParagraphBlock {
  const pPrNode = findFirstChild(pChildren, 'w:pPr');
  const pPr = pPrNode ? getChildren(pPrNode, 'w:pPr') : [];

  let align: ParagraphBlock['align'] = 'left';
  const jcNode = findFirstChild(pPr, 'w:jc');
  if (jcNode) {
    const v = (getAttr(jcNode, '@_w:val') || '').toLowerCase();
    if (v === 'center') align = 'center';
    else if (v === 'right' || v === 'end') align = 'right';
    else if (v === 'both' || v === 'distribute') align = 'justify';
  }

  let isHeading = false;
  const pStyleNode = findFirstChild(pPr, 'w:pStyle');
  if (pStyleNode) {
    const sv = (getAttr(pStyleNode, '@_w:val') || '').toLowerCase();
    if (/^heading\s*[1-4]|^title|^subtitle/.test(sv)) isHeading = true;
  }

  let indentPx = 0;
  const indNode = findFirstChild(pPr, 'w:ind');
  if (indNode) {
    const leftTwips = Number(getAttr(indNode, '@_w:left') || getAttr(indNode, '@_w:start') || 0);
    if (Number.isFinite(leftTwips) && leftTwips > 0) {
      indentPx = Math.min(120, Math.round(leftTwips / 15));
    }
  }

  let spaceAfterPx = 5;
  const spacingNode = findFirstChild(pPr, 'w:spacing');
  if (spacingNode) {
    const afterTwips = Number(getAttr(spacingNode, '@_w:after') || 0);
    if (Number.isFinite(afterTwips) && afterTwips > 0) {
      spaceAfterPx = Math.min(28, Math.max(4, Math.round(afterTwips / 18)));
    }
  }

  const runs: TextRun[] = [];

  const handleRunChildren = (rChildren: OrderedXmlNode[]) => {
    const rPrNode = findFirstChild(rChildren, 'w:rPr');
    const rPr = rPrNode ? getChildren(rPrNode, 'w:rPr') : [];
    const bold = parseBoolProp(rPr, 'w:b') || isHeading;
    const italic = parseBoolProp(rPr, 'w:i');
    const underline = parseBoolProp(rPr, 'w:u');
    const vertNode = findFirstChild(rPr, 'w:vertAlign');
    const vertVal = vertNode ? (getAttr(vertNode, '@_w:val') || '').toLowerCase() : '';
    const superscript = vertVal === 'superscript';
    const subscript = vertVal === 'subscript';
    const colorNode = findFirstChild(rPr, 'w:color');
    const color = colorNode ? normalizeHexColor(getAttr(colorNode, '@_w:val')) : undefined;
    const szNode = findFirstChild(rPr, 'w:sz');
    const szHalfPt = szNode ? Number(getAttr(szNode, '@_w:val') || 0) : 0;
    const fontSizePt =
      Number.isFinite(szHalfPt) && szHalfPt >= 12 && szHalfPt <= 72 ? szHalfPt / 2 : undefined;

    for (const item of rChildren) {
      const tName = getTagName(item);
      if (!tName) continue;
      if (tName === 'w:t') {
        const textVal = getChildren(item, 'w:t')
          .map((c) => (typeof c['#text'] === 'string' ? c['#text'] : ''))
          .join('');
        if (textVal) {
          runs.push({
            kind: 'text',
            text: textVal,
            bold,
            italic,
            underline,
            superscript,
            subscript,
            color,
            fontSizePt,
          });
          ctx.plainTextChunks.push(textVal);
        }
      } else if (tName === 'w:tab') {
        runs.push({ kind: 'tab', text: '   ' });
        ctx.plainTextChunks.push(' ');
      } else if (tName === 'w:br' || tName === 'w:cr') {
        runs.push({ kind: 'break' });
        ctx.plainTextChunks.push('\n');
      } else if (tName === 'w:drawing' || tName === 'w:pict') {
        const rIds = extractImageRIds(item);
        for (const rid of rIds) {
          const targetPath = ctx.relsMap.get(rid);
          const asset = targetPath ? ctx.assetByPath.get(targetPath) : undefined;
          if (asset) {
            runs.push({ kind: 'image', imageIndex: asset.index });
          }
        }
        // Check for inline shapes/textboxes
        const visitShapes = (node: OrderedXmlNode) => {
          const nTag = getTagName(node);
          if (!nTag) return;
          if (nTag === 'w:txbxContent') {
            ctx.shapeCount++;
            const boxRuns = collectTextFromTxbx(getChildren(node, nTag), ctx);
            if (boxRuns.length > 0) {
              runs.push({ kind: 'text', text: ' [', italic: true });
              runs.push(...boxRuns);
              runs.push({ kind: 'text', text: '] ', italic: true });
            }
            return;
          }
          if (nTag === 'w:object' || nTag === 'o:OLEObject') {
            ctx.oleObjectCount++;
          }
          for (const ch of getChildren(node, nTag)) {
            visitShapes(ch);
          }
        };
        visitShapes(item);
      } else if (tName === 'w:object') {
        ctx.oleObjectCount++;
        const rIds = extractImageRIds(item);
        for (const rid of rIds) {
          const targetPath = ctx.relsMap.get(rid);
          const asset = targetPath ? ctx.assetByPath.get(targetPath) : undefined;
          if (asset) {
            runs.push({ kind: 'image', imageIndex: asset.index });
          }
        }
      }
    }
  };

  const handleParagraphNode = (node: OrderedXmlNode) => {
    const tag = getTagName(node);
    if (!tag) return;
    if (tag === 'w:r') {
      handleRunChildren(getChildren(node, 'w:r'));
    } else if (tag === 'w:hyperlink' || tag === 'w:ins' || tag === 'w:sdtContent' || tag === 'w:smartTag') {
      for (const ch of getChildren(node, tag)) {
        handleParagraphNode(ch);
      }
    } else if (tag === 'm:oMath') {
      ctx.mathCount++;
      const latex = ommlNodeToLatex(node).trim();
      if (latex) {
        const readable = latexToReadableMath(latex);
        runs.push({
          kind: 'math',
          text: readable || latex,
          bold: isHeading,
          italic: false,
          color: '#0F172A',
        });
        ctx.plainTextChunks.push(` $${latex}$ `);
      }
    } else if (tag === 'm:oMathPara') {
      const innerMaths = findAllChildren(getChildren(node, 'm:oMathPara'), 'm:oMath');
      for (const im of innerMaths) {
        ctx.mathCount++;
        const latex = ommlNodeToLatex(im).trim();
        if (latex) {
          const readable = latexToReadableMath(latex);
          runs.push({
            kind: 'math',
            text: readable || latex,
            bold: isHeading,
            italic: false,
            color: '#0F172A',
          });
          ctx.plainTextChunks.push(` $$${latex}$$ `);
        }
      }
    } else if (tag === 'w:sdt') {
      const content = findFirstChild(getChildren(node, 'w:sdt'), 'w:sdtContent');
      if (content) {
        for (const ch of getChildren(content, 'w:sdtContent')) {
          handleParagraphNode(ch);
        }
      }
    }
  };

  for (const child of pChildren) {
    handleParagraphNode(child);
  }

  ctx.plainTextChunks.push('\n');

  // Auto-detect Vietnamese exam section headers (PHẦN I, Câu 1., HƯỚNG DẪN CHẤM...)
  const fullText = runs.map((r) => r.text || '').join('').trim();
  if (
    fullText &&
    /^(PHẦN\s+(I|II|III|IV|V|1|2|3|A|B)|HƯỚNG DẪN CHẤM|ĐÁP ÁN|BIỂU ĐIỂM|ĐỀ\s+(SỐ|ÔN|KIỂM TRA|THI))/i.test(
      fullText
    )
  ) {
    isHeading = true;
    for (const r of runs) {
      if (r.kind === 'text') r.bold = true;
    }
  }

  return {
    kind: 'paragraph',
    runs,
    align,
    isHeading,
    indentPx,
    spaceAfterPx,
  };
}

function paragraphHasExplicitPageBreak(pChildren: OrderedXmlNode[]): boolean {
  for (const child of pChildren) {
    if (getTagName(child) === 'w:r') {
      for (const rItem of getChildren(child, 'w:r')) {
        if (getTagName(rItem) === 'w:br' && getAttr(rItem, '@_w:type') === 'page') {
          return true;
        }
      }
    }
  }
  return false;
}

function parseTable(tblChildren: OrderedXmlNode[], ctx: ParseCtx): TableBlock {
  const tblPrNode = findFirstChild(tblChildren, 'w:tblPr');
  const tblPr = tblPrNode ? getChildren(tblPrNode, 'w:tblPr') : [];
  const bordersNode = findFirstChild(tblPr, 'w:tblBorders');
  let showBorders = true;
  if (bordersNode) {
    const bChildren = getChildren(bordersNode, 'w:tblBorders');
    const allNone = ['w:top', 'w:left', 'w:bottom', 'w:right', 'w:insideH', 'w:insideV'].every(
      (side) => {
        const sNode = findFirstChild(bChildren, side);
        const val = sNode ? (getAttr(sNode, '@_w:val') || '').toLowerCase() : '';
        return val === 'none' || val === 'nil';
      }
    );
    if (allNone) showBorders = false;
  }

  const gridNode = findFirstChild(tblChildren, 'w:tblGrid');
  const gridCols = gridNode
    ? findAllChildren(getChildren(gridNode, 'w:tblGrid'), 'w:gridCol').map((gc) =>
        Math.max(100, Number(getAttr(gc, '@_w:w') || 1000))
      )
    : [];

  const rows: TableRowData[] = [];
  let maxLogicalCols = gridCols.length;

  const trNodes = findAllChildren(tblChildren, 'w:tr');
  for (let rIdx = 0; rIdx < trNodes.length; rIdx++) {
    const trChildren = getChildren(trNodes[rIdx], 'w:tr');
    const trPrNode = findFirstChild(trChildren, 'w:trPr');
    const isHeaderHint =
      rIdx === 0 || (trPrNode ? parseBoolProp(getChildren(trPrNode, 'w:trPr'), 'w:tblHeader') : false);

    const cells: TableCellData[] = [];
    let logicalColCount = 0;

    for (const tcNode of findAllChildren(trChildren, 'w:tc')) {
      const tcChildren = getChildren(tcNode, 'w:tc');
      const tcPrNode = findFirstChild(tcChildren, 'w:tcPr');
      const tcPr = tcPrNode ? getChildren(tcPrNode, 'w:tcPr') : [];

      const spanNode = findFirstChild(tcPr, 'w:gridSpan');
      const colSpan = Math.max(1, Math.min(20, Number(spanNode ? getAttr(spanNode, '@_w:val') : 1) || 1));

      const vMergeNode = findFirstChild(tcPr, 'w:vMerge');
      const vMergeVal = vMergeNode ? (getAttr(vMergeNode, '@_w:val') || '').toLowerCase() : null;
      const vMergeContinue = Boolean(vMergeNode && vMergeVal !== 'restart');

      const shdNode = findFirstChild(tcPr, 'w:shd');
      const shdFill = shdNode ? normalizeHexColor(getAttr(shdNode, '@_w:fill')) : undefined;

      const cellBlocks = parseBlockContainer(tcChildren, ctx);
      cells.push({
        blocks: cellBlocks,
        colSpan,
        vMergeContinue,
        shadedHex: shdFill,
      });
      logicalColCount += colSpan;
      ctx.plainTextChunks.push(' | ');
    }
    ctx.plainTextChunks.push('\n');
    if (logicalColCount > maxLogicalCols) maxLogicalCols = logicalColCount;
    rows.push({ cells, isHeaderHint });
  }

  let colWidthsRatio: number[];
  if (maxLogicalCols <= 0) {
    colWidthsRatio = [1];
  } else if (gridCols.length === maxLogicalCols) {
    const sum = gridCols.reduce((a, b) => a + b, 0) || 1;
    colWidthsRatio = gridCols.map((w) => w / sum);
  } else {
    colWidthsRatio = Array.from({ length: maxLogicalCols }, () => 1 / maxLogicalCols);
  }

  return {
    kind: 'table',
    colWidthsRatio,
    rows,
    showBorders,
  };
}

function parseBlockContainer(children: OrderedXmlNode[], ctx: ParseCtx): DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const child of children) {
    const tag = getTagName(child);
    if (!tag) continue;
    if (tag === 'w:p') {
      const pChildren = getChildren(child, 'w:p');
      if (paragraphHasExplicitPageBreak(pChildren)) {
        blocks.push({ kind: 'pageBreak' });
      }
      blocks.push(parseParagraph(pChildren, ctx));
    } else if (tag === 'w:tbl') {
      blocks.push(parseTable(getChildren(child, 'w:tbl'), ctx));
    } else if (tag === 'w:sdt') {
      const content = findFirstChild(getChildren(child, 'w:sdt'), 'w:sdtContent');
      if (content) {
        blocks.push(...parseBlockContainer(getChildren(content, 'w:sdtContent'), ctx));
      }
    }
  }
  return blocks;
}

async function loadRasterBitmaps(assets: RasterAsset[]): Promise<Map<number, LoadedBitmap>> {
  const out = new Map<number, LoadedBitmap>();
  for (const asset of assets) {
    if (!asset.bytes || asset.bytes.length === 0) continue;
    const blob = new Blob([new Uint8Array(asset.bytes).buffer], {
      type: asset.mimeType || 'image/png',
    });
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('img_decode_failed'));
        el.src = url;
      });
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0) {
        out.set(asset.index, {
          index: asset.index,
          fileName: asset.fileName,
          img,
          width: w,
          height: h,
          cleanup: () => URL.revokeObjectURL(url),
        });
      } else {
        URL.revokeObjectURL(url);
      }
    } catch {
      URL.revokeObjectURL(url);
    }
  }
  return out;
}

function buildFontString(run: TextRun, baseSizePx: number): string {
  const sizePx = run.fontSizePt
    ? Math.max(15, Math.min(34, Math.round(run.fontSizePt * 1.72)))
    : baseSizePx;
  const style = run.italic ? 'italic ' : '';
  const weight = run.bold ? 'bold ' : '';
  const family =
    run.kind === 'math'
      ? '"Cambria Math", "STIX Two Math", "Segoe UI Symbol", "DejaVu Sans", system-ui, sans-serif'
      : 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "DejaVu Sans", sans-serif';
  return `${style}${weight}${sizePx}px ${family}`;
}

interface LayoutLineItem {
  kind: 'token' | 'image';
  text?: string;
  font?: string;
  color?: string;
  underline?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  width: number;
  height: number;
  bitmap?: LoadedBitmap;
}

interface LayoutLine {
  items: LayoutLineItem[];
  height: number;
  width: number;
  align: ParagraphBlock['align'];
}

function layoutParagraphLines(
  ctx: CanvasRenderingContext2D,
  para: ParagraphBlock,
  maxWidth: number,
  bitmaps: Map<number, LoadedBitmap>,
  baseSizePx: number,
  lineGapPx: number,
  maxImageHeight: number
): LayoutLine[] {
  const lines: LayoutLine[] = [];
  let curItems: LayoutLineItem[] = [];
  let curW = 0;
  let curH = Math.round(baseSizePx * 1.25);

  const flushLine = () => {
    lines.push({
      items: curItems,
      height: Math.max(Math.round(baseSizePx * 1.25), curH) + lineGapPx,
      width: curW,
      align: para.align,
    });
    curItems = [];
    curW = 0;
    curH = Math.round(baseSizePx * 1.25);
  };

  const pushTextToken = (tokenText: string, run: TextRun) => {
    const font = buildFontString(run, baseSizePx);
    ctx.font = font;
    const isSupSub = Boolean(run.superscript || run.subscript);
    const drawFont = isSupSub ? buildFontString({ ...run, fontSizePt: 9 }, Math.round(baseSizePx * 0.72)) : font;
    ctx.font = drawFont;
    const tokenW = ctx.measureText(tokenText).width;
    const tokenH = isSupSub ? Math.round(baseSizePx * 1.0) : Math.round(baseSizePx * 1.28);

    if (curItems.length > 0 && curW + tokenW > maxWidth && tokenText.trim().length > 0) {
      flushLine();
      if (/^\s+$/.test(tokenText)) return;
    }

    // Break very long single words cleanly
    if (tokenW > maxWidth && tokenText.length > 1) {
      let chunk = '';
      for (const ch of tokenText) {
        const w = ctx.measureText(chunk + ch).width;
        if (w > maxWidth && chunk) {
          const cw = ctx.measureText(chunk).width;
          curItems.push({
            kind: 'token',
            text: chunk,
            font: drawFont,
            color: run.color || '#0F172A',
            underline: run.underline,
            superscript: run.superscript,
            subscript: run.subscript,
            width: cw,
            height: tokenH,
          });
          curW += cw;
          curH = Math.max(curH, tokenH);
          flushLine();
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      if (chunk) {
        const cw = ctx.measureText(chunk).width;
        curItems.push({
          kind: 'token',
          text: chunk,
          font: drawFont,
          color: run.color || '#0F172A',
          underline: run.underline,
          superscript: run.superscript,
          subscript: run.subscript,
          width: cw,
          height: tokenH,
        });
        curW += cw;
        curH = Math.max(curH, tokenH);
      }
      return;
    }

    curItems.push({
      kind: 'token',
      text: tokenText,
      font: drawFont,
      color: run.color || '#0F172A',
      underline: run.underline,
      superscript: run.superscript,
      subscript: run.subscript,
      width: tokenW,
      height: tokenH,
    });
    curW += tokenW;
    curH = Math.max(curH, tokenH);
  };

  for (const run of para.runs) {
    if (run.kind === 'break') {
      flushLine();
      continue;
    }
    if (run.kind === 'image' && run.imageIndex !== undefined) {
      const bmp = bitmaps.get(run.imageIndex);
      if (!bmp) continue;
      if (curItems.length > 0) flushLine();
      const scale = Math.min(1.45, maxWidth / bmp.width, maxImageHeight / bmp.height);
      const drawW = Math.max(40, Math.round(bmp.width * scale));
      const drawH = Math.max(30, Math.round(bmp.height * scale));
      lines.push({
        items: [
          {
            kind: 'image',
            width: drawW,
            height: drawH + 10,
            bitmap: bmp,
          },
        ],
        height: drawH + 14,
        width: drawW,
        align: para.align === 'justify' ? 'left' : para.align,
      });
      continue;
    }
    const raw = run.kind === 'tab' ? '   ' : run.text || '';
    if (!raw) continue;
    // Split into word chunks preserving spaces so wrapping is natural
    const parts = raw.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      pushTextToken(part, run);
    }
  }

  if (curItems.length > 0 || lines.length === 0) {
    flushLine();
  }
  return lines;
}

function drawLayoutLine(
  ctx: CanvasRenderingContext2D,
  line: LayoutLine,
  x: number,
  y: number,
  boxWidth: number
) {
  let startX = x;
  if (line.align === 'center' && line.width < boxWidth) {
    startX = x + Math.round((boxWidth - line.width) / 2);
  } else if (line.align === 'right' && line.width < boxWidth) {
    startX = x + Math.round(boxWidth - line.width);
  }

  let cursorX = startX;
  for (const item of line.items) {
    if (item.kind === 'image' && item.bitmap) {
      const imgH = item.height - 10;
      ctx.drawImage(item.bitmap.img, cursorX, y + 4, item.width, imgH);
      cursorX += item.width;
    } else if (item.kind === 'token' && item.text) {
      ctx.font = item.font || '19px system-ui, sans-serif';
      ctx.fillStyle = item.color || '#0F172A';
      ctx.textBaseline = 'top';
      let drawY = y;
      if (item.superscript) drawY = y - 2;
      else if (item.subscript) drawY = y + 7;
      ctx.fillText(item.text, cursorX, drawY);
      if (item.underline && item.text.trim()) {
        ctx.strokeStyle = item.color || '#0F172A';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(cursorX, drawY + item.height - 3);
        ctx.lineTo(cursorX + item.width, drawY + item.height - 3);
        ctx.stroke();
      }
      cursorX += item.width;
    }
  }
}

async function canvasToJpegBytes(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (out) => {
        if (out) resolve(out);
        else reject(new Error('Không thể nén trang PDF từ tệp Word.'));
      },
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Renders a Word (.docx) exam & answer key into a high-clarity structured A4 PDF
 * preserving headings, bold/italic/underline, tables (answer keys & rubrics),
 * inline geometry diagrams/images, textboxes, and readable OMML math formulas.
 */
export async function renderDocxToStructuredPdf(
  file: File | Blob,
  filename: string
): Promise<StructuredDocxPdfResult> {
  if (typeof document === 'undefined') {
    throw new Error('Chỉ hỗ trợ chuyển đổi Word sang PDF trên trình duyệt.');
  }

  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);
  const docXmlFile = zip.file('word/document.xml');
  if (!docXmlFile) {
    throw new Error('Tệp Word (.docx) không hợp lệ (thiếu word/document.xml).');
  }

  // Build relationships map (rId -> word/media/...)
  const relsMap = new Map<string, string>();
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (relsFile) {
    const relsXml = await relsFile.async('text');
    const relsParsed = orderedParser.parse(relsXml) as OrderedXmlNode[];
    const root = findFirstChild(relsParsed, 'Relationships');
    if (root) {
      for (const rel of findAllChildren(getChildren(root, 'Relationships'), 'Relationship')) {
        const id = getAttr(rel, '@_Id');
        const target = getAttr(rel, '@_Target');
        if (!id || !target) continue;
        const normalized = target.replace(/^\/+/, '');
        const fullPath = normalized.startsWith('word/') ? normalized : `word/${normalized}`;
        relsMap.set(id, fullPath);
      }
    }
  }

  // Load raster media assets from word/media/
  const assetByPath = new Map<string, RasterAsset>();
  const mediaEntries = Object.keys(zip.files)
    .filter((k) => /^word\/media\/.+\.(png|jpe?g|webp|gif|bmp)$/i.test(k))
    .sort();
  let mediaIdx = 1;
  for (const mediaPath of mediaEntries) {
    const entry = zip.file(mediaPath);
    if (!entry) continue;
    const bytes = await entry.async('uint8array');
    if (bytes.length === 0) continue;
    const shortName = mediaPath.split('/').pop() || `media_${mediaIdx}.png`;
    assetByPath.set(mediaPath, {
      index: mediaIdx++,
      fileName: shortName,
      mimeType: guessMimeFromName(shortName),
      bytes,
    });
  }

  const docXml = await docXmlFile.async('text');
  const parsed = orderedParser.parse(docXml) as OrderedXmlNode[];
  const documentNode = findFirstChild(parsed, 'w:document');
  const bodyNode = documentNode ? findFirstChild(getChildren(documentNode, 'w:document'), 'w:body') : null;
  const bodyChildren = bodyNode ? getChildren(bodyNode, 'w:body') : [];

  const ctxState: ParseCtx = {
    relsMap,
    assetByPath,
    mathCount: 0,
    oleObjectCount: 0,
    shapeCount: 0,
    plainTextChunks: [],
  };

  const blocks = parseBlockContainer(bodyChildren, ctxState);
  const bitmaps = await loadRasterBitmaps(Array.from(assetByPath.values()));
  const drawnImageIndices = new Set<number>();

  // Mark every image index present in blocks so unreferenced assets can be appended if needed
  const collectUsedImages = (list: DocBlock[]) => {
    for (const blk of list) {
      if (blk.kind === 'paragraph') {
        for (const r of blk.runs) {
          if (r.kind === 'image' && r.imageIndex !== undefined) {
            drawnImageIndices.add(r.imageIndex);
          }
        }
      } else if (blk.kind === 'table') {
        for (const row of blk.rows) {
          for (const cell of row.cells) {
            collectUsedImages(cell.blocks);
          }
        }
      }
    }
  };
  collectUsedImages(blocks);

  const PAGE_W = 1240;
  const PAGE_H = 1754;
  const PAD_X = 52;
  const PAD_TOP = 50;
  const PAD_BOTTOM = 60;
  const CONTENT_W = PAGE_W - PAD_X * 2;
  const BASE_FONT_PX = 20;
  const TABLE_FONT_PX = 18;

  const pageCanvases: HTMLCanvasElement[] = [];
  let curCtx: CanvasRenderingContext2D | null = null;
  let curY = PAD_TOP;

  const startNewPage = (isFirst: boolean) => {
    const canvas = document.createElement('canvas');
    canvas.width = PAGE_W;
    canvas.height = PAGE_H;
    const cx = canvas.getContext('2d');
    if (!cx) {
      throw new Error('Trình duyệt không khởi tạo được khung dựng PDF.');
    }
    cx.fillStyle = '#FFFFFF';
    cx.fillRect(0, 0, PAGE_W, PAGE_H);

    if (isFirst) {
      cx.fillStyle = '#1E3A8A';
      cx.fillRect(PAD_X, PAD_TOP, CONTENT_W, 46);
      cx.fillStyle = '#FFFFFF';
      cx.font = 'bold 19px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      cx.textBaseline = 'middle';
      cx.fillText(
        `ĐỀ & ĐÁP ÁN GỐC (CHUYỂN TỪ WORD) · ${filename}`.slice(0, 96),
        PAD_X + 16,
        PAD_TOP + 23
      );
      curY = PAD_TOP + 64;
    } else {
      curY = PAD_TOP;
    }

    pageCanvases.push(canvas);
    curCtx = cx;
  };

  startNewPage(true);

  const renderParagraph = (para: ParagraphBlock) => {
    const availableW = Math.max(120, CONTENT_W - para.indentPx);
    const lines = layoutParagraphLines(
      curCtx!,
      para,
      availableW,
      bitmaps,
      para.isHeading ? 21 : BASE_FONT_PX,
      5,
      620
    );

    for (const line of lines) {
      if (!curCtx || curY + line.height > PAGE_H - PAD_BOTTOM) {
        startNewPage(false);
      }
      drawLayoutLine(curCtx!, line, PAD_X + para.indentPx, curY, availableW);
      curY += line.height;
    }
    curY += para.spaceAfterPx;
  };

  const renderTable = (table: TableBlock) => {
    const colCount = Math.max(1, table.colWidthsRatio.length);
    const colPixelWidths = table.colWidthsRatio.map((r) => Math.max(48, Math.floor(r * CONTENT_W)));
    const totalAssigned = colPixelWidths.reduce((a, b) => a + b, 0);
    if (totalAssigned !== CONTENT_W && colPixelWidths.length > 0) {
      colPixelWidths[colPixelWidths.length - 1] += CONTENT_W - totalAssigned;
    }

    const cellPadX = 10;
    const cellPadY = 8;

    for (const row of table.rows) {
      // Pre-layout every cell in this row to compute exact row height
      const preparedCells: Array<{
        xOffset: number;
        width: number;
        lines: LayoutLine[];
        shadedHex?: string;
        isHeaderHint: boolean;
      }> = [];

      let colCursor = 0;
      let xCursor = PAD_X;
      let rowHeight = 32;

      for (const cell of row.cells) {
        const span = Math.max(1, Math.min(cell.colSpan, colCount - colCursor));
        let cellW = 0;
        for (let s = 0; s < span; s++) {
          cellW += colPixelWidths[colCursor + s] || Math.floor(CONTENT_W / colCount);
        }
        const innerW = Math.max(30, cellW - cellPadX * 2);
        const cellLines: LayoutLine[] = [];

        if (!cell.vMergeContinue) {
          for (const blk of cell.blocks) {
            if (blk.kind === 'paragraph') {
              const pLines = layoutParagraphLines(
                curCtx!,
                row.isHeaderHint
                  ? {
                      ...blk,
                      runs: blk.runs.map((rr) => ({ ...rr, bold: true })),
                    }
                  : blk,
                innerW,
                bitmaps,
                TABLE_FONT_PX,
                4,
                320
              );
              cellLines.push(...pLines);
            }
          }
        }

        const contentH =
          cellLines.reduce((acc, l) => acc + l.height, 0) + cellPadY * 2;
        if (contentH > rowHeight) rowHeight = contentH;

        preparedCells.push({
          xOffset: xCursor,
          width: cellW,
          lines: cellLines,
          shadedHex: cell.shadedHex,
          isHeaderHint: row.isHeaderHint,
        });
        colCursor += span;
        xCursor += cellW;
      }

      if (curY + rowHeight > PAGE_H - PAD_BOTTOM && rowHeight < PAGE_H - PAD_TOP - PAD_BOTTOM) {
        startNewPage(false);
      }

      const cx = curCtx!;
      for (const pc of preparedCells) {
        if (pc.shadedHex) {
          cx.fillStyle = pc.shadedHex;
          cx.fillRect(pc.xOffset, curY, pc.width, rowHeight);
        } else if (pc.isHeaderHint && table.showBorders) {
          cx.fillStyle = '#EFF6FF';
          cx.fillRect(pc.xOffset, curY, pc.width, rowHeight);
        }

        let cy = curY + cellPadY;
        const innerW = Math.max(30, pc.width - cellPadX * 2);
        for (const ln of pc.lines) {
          if (cy + ln.height > PAGE_H - PAD_BOTTOM) {
            startNewPage(false);
            curY = PAD_TOP;
            cy = curY + cellPadY;
          }
          drawLayoutLine(curCtx!, ln, pc.xOffset + cellPadX, cy, innerW);
          cy += ln.height;
        }

        if (table.showBorders) {
          curCtx!.strokeStyle = '#94A3B8';
          curCtx!.lineWidth = 1.25;
          curCtx!.strokeRect(pc.xOffset, curY, pc.width, rowHeight);
        }
      }

      curY += rowHeight;
    }

    curY += 12;
  };

  let tableCount = 0;
  try {
    for (const blk of blocks) {
      if (blk.kind === 'pageBreak') {
        if (curY > PAD_TOP + 80) startNewPage(false);
      } else if (blk.kind === 'paragraph') {
        renderParagraph(blk);
      } else if (blk.kind === 'table') {
        tableCount++;
        renderTable(blk);
      }
    }

    // Append any unreferenced media images (e.g. shapes/headers) so nothing is lost
    for (const bmp of bitmaps.values()) {
      if (!drawnImageIndices.has(bmp.index)) {
        const scale = Math.min(1.45, CONTENT_W / bmp.width, 640 / bmp.height);
        const drawW = Math.max(60, Math.round(bmp.width * scale));
        const drawH = Math.max(40, Math.round(bmp.height * scale));
        if (curY + drawH + 40 > PAGE_H - PAD_BOTTOM) {
          startNewPage(false);
        }
        curCtx!.fillStyle = '#334155';
        curCtx!.font = 'bold 16px system-ui, sans-serif';
        curCtx!.fillText(`Hình đính kèm #${bmp.index} (${bmp.fileName})`, PAD_X, curY);
        curY += 22;
        curCtx!.drawImage(bmp.img, PAD_X, curY, drawW, drawH);
        curY += drawH + 18;
      }
    }

    // Stamp page footers and encode crisp PDF
    const totalPages = pageCanvases.length;
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(`De & Dap an goc - ${filename}`);
    const jpgQuality = totalPages > 12 ? 0.70 : 0.76;

    for (let i = 0; i < totalPages; i++) {
      const canvas = pageCanvases[i];
      const cx = canvas.getContext('2d');
      if (cx) {
        cx.fillStyle = '#64748B';
        cx.font = '15px system-ui, sans-serif';
        cx.textBaseline = 'bottom';
        const footerText = `Trang ${i + 1}/${totalPages}`;
        const fw = cx.measureText(footerText).width;
        cx.fillText(footerText, PAGE_W - PAD_X - fw, PAGE_H - 18);
      }
      const jpgBytes = await canvasToJpegBytes(canvas, jpgQuality);
      const embedded = await pdfDoc.embedJpg(jpgBytes);
      const pdfW = 595.28;
      const pdfH = (canvas.height / canvas.width) * pdfW;
      canvas.width = 0;
      canvas.height = 0;
      const page = pdfDoc.addPage([pdfW, pdfH]);
      page.drawImage(embedded, { x: 0, y: 0, width: pdfW, height: pdfH });
    }

    const pdfBytes = await pdfDoc.save();
    const pdfBlob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
    const plainTextSummary = ctxState.plainTextChunks.join('').trim();
    const extractedTextLength = plainTextSummary.length;
    const isDetailedText =
      extractedTextLength >= 500 &&
      ctxState.oleObjectCount === 0 &&
      assetByPath.size === 0 &&
      ctxState.shapeCount === 0;

    return {
      pdfBlob,
      pageCount: pdfDoc.getPageCount(),
      tableCount,
      imageCount: assetByPath.size,
      mathCount: ctxState.mathCount,
      extractedTextLength,
      oleObjectCount: ctxState.oleObjectCount,
      shapeCount: ctxState.shapeCount,
      isDetailedText,
      plainTextSummary,
    };
  } finally {
    for (const bmp of bitmaps.values()) {
      bmp.cleanup();
    }
  }
}
