import type { TeacherExam } from '../types.ts';

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeXmlText(raw: string): string {
  return escapeXml(raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''));
}

export interface ExportedWordImage {
  bytes: Uint8Array;
  ext: 'png' | 'jpeg';
  widthPx: number;
  heightPx: number;
  alt?: string;
}

export interface ExportExamOmmlOptions {
  /** Original visual PDF of exam + answer key (from IndexedDB or Drive). Its pages are embedded in Appendix III so all geometry diagrams/figures/tables are preserved. */
  visualPdfBlob?: Blob | null;
  /** Optional explicit images to embed by 1-based index when text contains [HÌNH ẢNH MINH HỌA #N]. */
  extraImages?: ExportedWordImage[];
  /** Cap appendix pages from visual PDF to keep exported .docx fast and compact. Default 20. */
  maxPdfPages?: number;
}

export interface ExportExamOmmlResult {
  blob: Blob;
  fileName: string;
  inlineImageCount: number;
  appendixPageCount: number;
}

const LATEX_SYMBOLS: Record<string, string> = {
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  pm: '±',
  mp: '∓',
  times: '×',
  div: '÷',
  cdot: '⋅',
  ast: '∗',
  star: '⋆',
  approx: '≈',
  equiv: '≡',
  propto: '∝',
  infty: '∞',
  circ: '°',
  degree: '°',
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  supset: '⊃',
  subseteq: '⊆',
  supseteq: '⊇',
  subsetneq: '⊊',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  neg: '¬',
  land: '∧',
  lor: '∨',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  implies: '⇒',
  iff: '⇔',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  mapsto: '↦',
  perp: '⊥',
  parallel: '∥',
  triangle: '△',
  bigtriangleup: '△',
  angle: '∠',
  measuredangle: '∡',
  cong: '≅',
  sim: '∼',
  simeq: '≃',
  pi: 'π',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  theta: 'θ',
  vartheta: 'ϑ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  phi: 'ϕ',
  varphi: 'φ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Sigma: 'Σ',
  Pi: 'Π',
  Phi: 'Φ',
  Omega: 'Ω',
  sum: '∑',
  prod: '∏',
  int: '∫',
  dots: '…',
  ldots: '…',
  cdots: '⋯',
  vdots: '⋮',
  ddots: '⋱',
  therefore: '∴',
  because: '∵',
  prime: '′',
  mid: '∣',
  nmid: '∤',
  quad: ' ',
  qquad: '  ',
  ',': ' ',
  ';': ' ',
  ':': ' ',
  '!': '',
  ' ': ' ',
  '{': '{',
  '}': '}',
  '%': '%',
  '&': '&',
  _: '_',
  '$': '$',
  '|': '∥',
};

const MATH_FUNCTIONS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'log',
  'ln',
  'lg',
  'lim',
  'max',
  'min',
  'sup',
  'inf',
  'det',
  'gcd',
  'lcm',
  'mod',
]);

function ommlRun(text: string, normal = false): string {
  if (!text) return '';
  const rPr = normal ? '<m:rPr><m:nor/></m:rPr>' : '';
  return `<m:r>${rPr}<m:t xml:space="preserve">${escapeXmlText(text)}</m:t></m:r>`;
}

function ommlFuncName(name: string): string {
  return `<m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>${escapeXmlText(name)}</m:t></m:r>`;
}

function normalizeUnicodeShortcuts(input: string): string {
  return input
    .replace(/\u2212/g, '-')
    .replace(/\{\s*,\s*\}/g, ',')
    .replace(/\^\{\s*\\circ\s*\}|\^\\circ(?![a-zA-Z])/g, '°')
    .replace(/\\degree\b/g, '°');
}

class LatexToOmmlParser {
  private readonly src: string;
  private pos = 0;

  constructor(latex: string) {
    this.src = normalizeUnicodeShortcuts(latex.trim());
  }

  public parse(): string {
    const out = this.parseSequence(null);
    return out || ommlRun('');
  }

  private peek(): string {
    return this.pos < this.src.length ? this.src[this.pos] : '';
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos])) {
      this.pos += 1;
    }
  }

  private matchStr(s: string): boolean {
    if (this.src.startsWith(s, this.pos)) {
      this.pos += s.length;
      return true;
    }
    return false;
  }

  private readCommandName(): string {
    if (this.peek() !== '\\') return '';
    this.pos += 1;
    if (this.pos >= this.src.length) return '';
    const first = this.src[this.pos];
    if (!/[a-zA-Z]/.test(first)) {
      this.pos += 1;
      return first;
    }
    const start = this.pos;
    while (this.pos < this.src.length && /[a-zA-Z]/.test(this.src[this.pos])) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private readRawBalanced(open: string, close: string): string {
    this.skipSpaces();
    if (this.peek() !== open) return '';
    this.pos += 1;
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos];
      if (ch === '\\') {
        this.pos += 2;
        continue;
      }
      if (ch === open) depth += 1;
      else if (ch === close) depth -= 1;
      if (depth > 0) this.pos += 1;
    }
    const content = this.src.slice(start, this.pos);
    if (this.peek() === close) this.pos += 1;
    return content;
  }

  private parseGroupOrAtom(): string {
    this.skipSpaces();
    if (this.pos >= this.src.length) return '';
    const ch = this.peek();
    if (ch === '{') {
      this.pos += 1;
      return this.parseSequence('}');
    }
    if (ch === '\\') {
      return this.parseCommand();
    }
    this.pos += 1;
    return ommlRun(ch);
  }

  private readDelimiterChar(): string {
    this.skipSpaces();
    if (this.pos >= this.src.length) return '';
    const ch = this.peek();
    if (ch === '.') {
      this.pos += 1;
      return '';
    }
    if (ch === '\\') {
      const save = this.pos;
      const cmd = this.readCommandName();
      if (cmd === '{' || cmd === '}') return cmd;
      if (cmd === '|' || cmd === 'Vert') return '‖';
      if (cmd === 'langle') return '⟨';
      if (cmd === 'rangle') return '⟩';
      if (cmd === 'lfloor') return '⌊';
      if (cmd === 'rfloor') return '⌋';
      if (cmd === 'lceil') return '⌈';
      if (cmd === 'rceil') return '⌉';
      if (cmd === 'lbrace') return '{';
      if (cmd === 'rbrace') return '}';
      this.pos = save;
      return '';
    }
    this.pos += 1;
    return ch;
  }

  private parseMatrixLike(envName: string): string {
    const endMarker = `\\end{${envName}}`;
    const endIdx = this.src.indexOf(endMarker, this.pos);
    const body = endIdx >= 0 ? this.src.slice(this.pos, endIdx) : this.src.slice(this.pos);
    this.pos = endIdx >= 0 ? endIdx + endMarker.length : this.src.length;

    const rows = body
      .split(/\\\\(?:\s*\[[^\]]*\])?/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);

    if (envName === 'cases') {
      const eqLines = rows.map((row) => {
        const cleaned = row.replace(/\s*&\s*/g, ' ');
        return `<m:e>${latexFragmentToOmml(cleaned)}</m:e>`;
      });
      return `<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr><m:e><m:eqArr>${eqLines.join('')}</m:eqArr></m:e></m:d>`;
    }

    if (envName === 'aligned' || envName === 'align' || envName === 'align*') {
      const eqLines = rows.map((row) => {
        const cleaned = row.replace(/\s*&\s*/g, '');
        return `<m:e>${latexFragmentToOmml(cleaned)}</m:e>`;
      });
      return `<m:eqArr>${eqLines.join('')}</m:eqArr>`;
    }

    const begChr =
      envName === 'pmatrix'
        ? '('
        : envName === 'bmatrix'
          ? '['
          : envName === 'Bmatrix'
            ? '{'
            : envName === 'vmatrix'
              ? '|'
              : envName === 'Vmatrix'
                ? '‖'
                : '';
    const endChr =
      envName === 'pmatrix'
        ? ')'
        : envName === 'bmatrix'
          ? ']'
          : envName === 'Bmatrix'
            ? '}'
            : envName === 'vmatrix'
              ? '|'
              : envName === 'Vmatrix'
                ? '‖'
                : '';

    const mrXml = rows
      .map((row) => {
        const cells = row
          .split('&')
          .map((cell) => `<m:e>${latexFragmentToOmml(cell.trim())}</m:e>`);
        return `<m:mr>${cells.join('')}</m:mr>`;
      })
      .join('');
    const matrixXml = `<m:m>${mrXml}</m:m>`;
    if (begChr || endChr) {
      return `<m:d><m:dPr><m:begChr m:val="${escapeXml(begChr)}"/><m:endChr m:val="${escapeXml(endChr)}"/></m:dPr><m:e>${matrixXml}</m:e></m:d>`;
    }
    return matrixXml;
  }

  private parseCommand(): string {
    const cmd = this.readCommandName();
    if (!cmd) return '';

    if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
      const num = this.parseGroupOrAtom();
      const den = this.parseGroupOrAtom();
      return `<m:f><m:num>${num || ommlRun('')}</m:num><m:den>${den || ommlRun('')}</m:den></m:f>`;
    }

    if (cmd === 'sqrt') {
      this.skipSpaces();
      let deg = '';
      if (this.peek() === '[') {
        const rawDeg = this.readRawBalanced('[', ']');
        deg = latexFragmentToOmml(rawDeg);
      }
      const base = this.parseGroupOrAtom();
      if (deg) {
        return `<m:rad><m:radPr><m:degHide m:val="0"/></m:radPr><m:deg>${deg}</m:deg><m:e>${base}</m:e></m:rad>`;
      }
      return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${base}</m:e></m:rad>`;
    }

    if (
      cmd === 'text' ||
      cmd === 'textrm' ||
      cmd === 'textup' ||
      cmd === 'mbox' ||
      cmd === 'mathrm' ||
      cmd === 'operatorname'
    ) {
      const raw = this.readRawBalanced('{', '}');
      if (!raw) return this.parseGroupOrAtom();
      return ommlRun(raw, cmd !== 'mathrm' && cmd !== 'operatorname');
    }

    if (cmd === 'overline' || cmd === 'bar') {
      const base = this.parseGroupOrAtom();
      return `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${base}</m:e></m:bar>`;
    }

    if (cmd === 'underline') {
      const base = this.parseGroupOrAtom();
      return `<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr><m:e>${base}</m:e></m:bar>`;
    }

    if (cmd === 'widehat' || cmd === 'hat') {
      const base = this.parseGroupOrAtom();
      return `<m:acc><m:accPr><m:chr m:val="̂"/></m:accPr><m:e>${base}</m:e></m:acc>`;
    }

    if (cmd === 'vec' || cmd === 'overrightarrow') {
      const base = this.parseGroupOrAtom();
      return `<m:acc><m:accPr><m:chr m:val="⃗"/></m:accPr><m:e>${base}</m:e></m:acc>`;
    }

    if (cmd === 'widetilde' || cmd === 'tilde') {
      const base = this.parseGroupOrAtom();
      return `<m:acc><m:accPr><m:chr m:val="̃"/></m:accPr><m:e>${base}</m:e></m:acc>`;
    }

    if (cmd === 'left') {
      const begChr = this.readDelimiterChar();
      const inner = this.parseSequence('__RIGHT__');
      const endChr = this.readDelimiterChar();
      return `<m:d><m:dPr><m:begChr m:val="${escapeXml(begChr)}"/><m:endChr m:val="${escapeXml(endChr)}"/></m:dPr><m:e>${inner}</m:e></m:d>`;
    }

    if (cmd === 'right') {
      return '';
    }

    if (cmd === 'begin') {
      const envName = this.readRawBalanced('{', '}').trim();
      if (envName) {
        return this.parseMatrixLike(envName);
      }
      return '';
    }

    if (
      cmd === 'displaystyle' ||
      cmd === 'textstyle' ||
      cmd === 'scriptstyle' ||
      cmd === 'limits' ||
      cmd === 'nolimits'
    ) {
      return '';
    }

    if (
      cmd === 'mathbf' ||
      cmd === 'mathit' ||
      cmd === 'mathbb' ||
      cmd === 'mathcal' ||
      cmd === 'boldsymbol'
    ) {
      return this.parseGroupOrAtom();
    }

    if (MATH_FUNCTIONS.has(cmd)) {
      return ommlFuncName(cmd);
    }

    if (Object.prototype.hasOwnProperty.call(LATEX_SYMBOLS, cmd)) {
      const sym = LATEX_SYMBOLS[cmd];
      return sym ? ommlRun(sym, cmd === 'quad' || cmd === 'qquad') : '';
    }

    if (cmd === '\\') {
      return ommlRun(' ');
    }

    return ommlRun(cmd);
  }

  private parseSequence(stopToken: string | null): string {
    let result = '';
    while (this.pos < this.src.length) {
      if (stopToken === '}' && this.peek() === '}') {
        this.pos += 1;
        break;
      }
      if (stopToken === '__RIGHT__') {
        const save = this.pos;
        this.skipSpaces();
        if (this.matchStr('\\right') && !/[a-zA-Z]/.test(this.peek())) {
          break;
        }
        this.pos = save;
      }
      if (this.peek() === '}') {
        if (!stopToken) {
          this.pos += 1;
          continue;
        }
        break;
      }

      let base = '';
      const ch = this.peek();
      if (/\s/.test(ch)) {
        this.skipSpaces();
        continue;
      } else if (ch === '{') {
        this.pos += 1;
        base = this.parseSequence('}');
      } else if (ch === '\\') {
        base = this.parseCommand();
      } else if (ch === '^' || ch === '_') {
        base = ommlRun('');
      } else {
        const start = this.pos;
        while (this.pos < this.src.length) {
          const c = this.src[this.pos];
          if (c === '^' || c === '_' || c === '{' || c === '}' || c === '\\' || /\s/.test(c)) {
            break;
          }
          const next = this.src[this.pos + 1];
          if ((next === '^' || next === '_') && this.pos > start) {
            break;
          }
          this.pos += 1;
          if (next === '^' || next === '_') {
            break;
          }
        }
        base = ommlRun(this.src.slice(start, this.pos));
      }

      let sub = '';
      let sup = '';
      for (let i = 0; i < 2; i += 1) {
        const save = this.pos;
        this.skipSpaces();
        if (this.peek() === '_') {
          this.pos += 1;
          sub = this.parseGroupOrAtom();
        } else if (this.peek() === '^') {
          this.pos += 1;
          sup = this.parseGroupOrAtom();
        } else {
          this.pos = save;
          break;
        }
      }

      if (sub && sup) {
        result += `<m:sSubSup><m:e>${base}</m:e><m:sub>${sub}</m:sub><m:sup>${sup}</m:sup></m:sSubSup>`;
      } else if (sup) {
        result += `<m:sSup><m:e>${base}</m:e><m:sup>${sup}</m:sup></m:sSup>`;
      } else if (sub) {
        result += `<m:sSub><m:e>${base}</m:e><m:sub>${sub}</m:sub></m:sSub>`;
      } else {
        result += base;
      }
    }
    return result;
  }
}

export function latexFragmentToOmml(latex: string): string {
  return new LatexToOmmlParser(latex).parse();
}

export function latexToOMathXml(latex: string, displayBlock = false): string {
  const inner = latexFragmentToOmml(latex);
  const oMath = `<m:oMath>${inner}</m:oMath>`;
  return displayBlock ? `<m:oMathPara>${oMath}</m:oMathPara>` : oMath;
}

/* =========================== OOXML Image Registry =========================== */

interface MediaEntry {
  rId: string;
  zipPath: string; // e.g. word/media/image1.png
  relTarget: string; // e.g. media/image1.png
  ext: 'png' | 'jpeg';
  bytes: Uint8Array;
  widthEmu: number;
  heightEmu: number;
  docPrId: number;
  name: string;
}

const EMU_PER_PX = 9525; // 96 DPI: 1 inch = 914400 EMU = 96 px
const MAX_INLINE_IMG_WIDTH_EMU = Math.round(15.6 * 360000); // ~15.6 cm (fits A4 with 2 cm margins)
const MAX_APPENDIX_IMG_WIDTH_EMU = Math.round(16.6 * 360000); // ~16.6 cm
const MAX_APPENDIX_IMG_HEIGHT_EMU = Math.round(23.5 * 360000); // fits A4 height with caption

class WordMediaRegistry {
  public readonly entries: MediaEntry[] = [];
  private nextId = 1;

  public register(img: ExportedWordImage, opts?: { maxWidthEmu?: number; maxHeightEmu?: number; prefix?: string }): MediaEntry {
    const id = this.nextId;
    this.nextId += 1;
    const ext = img.ext === 'png' ? 'png' : 'jpeg';
    const fileExt = ext === 'png' ? 'png' : 'jpg';
    const fileName = `${opts?.prefix || 'image'}_${id}.${fileExt}`;

    const rawW = Math.max(1, img.widthPx || 800) * EMU_PER_PX;
    const rawH = Math.max(1, img.heightPx || 600) * EMU_PER_PX;
    const maxW = opts?.maxWidthEmu ?? MAX_INLINE_IMG_WIDTH_EMU;
    const maxH = opts?.maxHeightEmu ?? MAX_APPENDIX_IMG_HEIGHT_EMU;
    const scale = Math.min(1, maxW / rawW, maxH / rawH);
    const widthEmu = Math.max(EMU_PER_PX * 24, Math.round(rawW * scale));
    const heightEmu = Math.max(EMU_PER_PX * 24, Math.round(rawH * scale));

    const entry: MediaEntry = {
      rId: `rIdImg${id}`,
      zipPath: `word/media/${fileName}`,
      relTarget: `media/${fileName}`,
      ext,
      bytes: img.bytes,
      widthEmu,
      heightEmu,
      docPrId: 100 + id,
      name: img.alt || fileName,
    };
    this.entries.push(entry);
    return entry;
  }

  public hasExtension(ext: 'png' | 'jpeg'): boolean {
    return this.entries.some((e) => e.ext === ext);
  }
}

function buildDrawingParagraphXml(entry: MediaEntry, caption?: string): string {
  const safeName = escapeXml(entry.name || 'Hinh minh hoa');
  const drawXml = `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="80" w:after="${caption ? 30 : 100}"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${entry.widthEmu}" cy="${entry.heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${entry.docPrId}" name="${safeName}" descr="${safeName}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${entry.docPrId}" name="${safeName}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${entry.rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${entry.widthEmu}" cy="${entry.heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  if (!caption) return drawXml;
  return `${drawXml}\n    ${buildParagraphXml(caption, {
    italic: true,
    sizeHalfPt: 20,
    color: '475569',
    align: 'center',
    spaceBefore: 0,
    spaceAfter: 110,
  })}`;
}

function readPngDimensions(bytes: Uint8Array): { w: number; h: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = view.getUint32(16, false);
  const h = view.getUint32(20, false);
  return w > 0 && h > 0 ? { w, h } : null;
}

function readJpegDimensions(bytes: Uint8Array): { w: number; h: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (len < 2 || i + 2 + len > bytes.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      const h = (bytes[i + 5] << 8) | bytes[i + 6];
      const w = (bytes[i + 7] << 8) | bytes[i + 8];
      return w > 0 && h > 0 ? { w, h } : null;
    }
    i += 2 + len;
  }
  return null;
}

async function decodeImageSourceToWordImage(
  src: string,
  alt?: string
): Promise<ExportedWordImage | null> {
  const cleanSrc = src.trim();
  if (!cleanSrc) return null;
  try {
    let bytes: Uint8Array;
    let mime = '';

    if (cleanSrc.startsWith('data:image/')) {
      const match = cleanSrc.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
      if (!match) return null;
      mime = match[1].toLowerCase();
      const b64 = match[2].replace(/\s+/g, '');
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else if (/^https?:\/\//i.test(cleanSrc) || cleanSrc.startsWith('/')) {
      if (typeof fetch !== 'function') return null;
      const resp = await fetch(cleanSrc);
      if (!resp.ok) return null;
      mime = (resp.headers.get('content-type') || '').toLowerCase();
      bytes = new Uint8Array(await resp.arrayBuffer());
    } else {
      return null;
    }

    if (bytes.length === 0) return null;
    const isPng = mime.includes('png') || (bytes[0] === 0x89 && bytes[1] === 0x50);
    const isJpeg = mime.includes('jpeg') || mime.includes('jpg') || (bytes[0] === 0xff && bytes[1] === 0xd8);

    if (isPng) {
      const dims = readPngDimensions(bytes) || { w: 800, h: 600 };
      return { bytes, ext: 'png', widthPx: dims.w, heightPx: dims.h, alt };
    }
    if (isJpeg) {
      const dims = readJpegDimensions(bytes) || { w: 800, h: 600 };
      return { bytes, ext: 'jpeg', widthPx: dims.w, heightPx: dims.h, alt };
    }

    // Convert WebP / GIF / SVG in browser to PNG so Microsoft Word opens it natively.
    if (typeof document !== 'undefined' && typeof Image !== 'undefined') {
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime || 'image/webp' });
      const url = URL.createObjectURL(blob);
      try {
        const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Image decode failed'));
          el.src = url;
        });
        const w = Math.max(1, imgEl.naturalWidth || 800);
        const h = Math.max(1, imgEl.naturalHeight || 600);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(imgEl, 0, 0, w, h);
        const pngBlob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob((out) => resolve(out), 'image/png')
        );
        canvas.width = 0;
        canvas.height = 0;
        if (!pngBlob) return null;
        return {
          bytes: new Uint8Array(await pngBlob.arrayBuffer()),
          ext: 'png',
          widthPx: w,
          heightPx: h,
          alt,
        };
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function renderVisualPdfPagesToImages(
  pdfBlob: Blob,
  maxPages = 20
): Promise<ExportedWordImage[]> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return [];
  if (!pdfBlob || pdfBlob.size === 0) return [];
  try {
    const [pdfjsLib, workerMod] = await Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]);
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc && workerMod?.default) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerMod.default;
    }

    const bytes = new Uint8Array(await pdfBlob.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({ data: bytes });
    const pdfDoc = await loadingTask.promise;
    const totalPages = Math.min(pdfDoc.numPages, Math.max(1, maxPages));
    const out: ExportedWordImage[] = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
      const page = await pdfDoc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const targetWidth = 1400;
      const scale = Math.min(2.2, Math.max(1, targetWidth / Math.max(1, baseVp.width)));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      const jpegBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.8)
      );
      const w = canvas.width;
      const h = canvas.height;
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();

      if (jpegBlob && jpegBlob.size > 0) {
        out.push({
          bytes: new Uint8Array(await jpegBlob.arrayBuffer()),
          ext: 'jpeg',
          widthPx: w,
          heightPx: h,
          alt: `Trang ${pageNum} – Ban goc de & dap an`,
        });
      }
    }

    await loadingTask.destroy();
    return out;
  } catch {
    return [];
  }
}

/* =========================== Text / Math / Paragraph Builders =========================== */

interface InlineSegment {
  type: 'text' | 'math' | 'displayMath';
  value: string;
}

const MATH_TOKEN_RE =
  /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;

const MARKDOWN_OR_HTML_IMAGE_RE =
  /!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)|<img\s+[^>]*?src=["']([^"']+)["'][^>]*?>/gi;

const PLACEHOLDER_IMAGE_RE = /^\[HÌNH\s+ẢNH\s+MINH\s+HỌA\s*#\s*(\d+)\]$/i;

function splitLineIntoSegments(line: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let lastIndex = 0;
  MATH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MATH_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: line.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      segments.push({ type: 'displayMath', value: match[1].trim() });
    } else if (match[2] !== undefined) {
      segments.push({ type: 'displayMath', value: match[2].trim() });
    } else if (match[3] !== undefined) {
      segments.push({ type: 'math', value: match[3].trim() });
    } else if (match[4] !== undefined) {
      segments.push({ type: 'math', value: match[4].trim() });
    }
    lastIndex = MATH_TOKEN_RE.lastIndex;
  }
  if (lastIndex < line.length) {
    segments.push({ type: 'text', value: line.slice(lastIndex) });
  }
  return segments;
}

function buildTextRunsWithBold(
  text: string,
  baseOpts: { bold?: boolean; italic?: boolean; sizeHalfPt?: number; color?: string }
): string {
  const { bold = false, italic = false, sizeHalfPt = 24, color = '1E293B' } = baseOpts;
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts
    .filter((p) => p.length > 0)
    .map((part) => {
      const isStrong = part.startsWith('**') && part.endsWith('**') && part.length > 4;
      const content = isStrong ? part.slice(2, -2) : part;
      const rPr = [
        '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>',
        bold || isStrong ? '<w:b/><w:bCs/>' : '',
        italic ? '<w:i/><w:iCs/>' : '',
        `<w:color w:val="${color}"/>`,
        `<w:sz w:val="${sizeHalfPt}"/><w:szCs w:val="${sizeHalfPt}"/>`,
      ].join('');
      return `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${escapeXmlText(content)}</w:t></w:r>`;
    })
    .join('');
}

function buildParagraphXml(
  rawLine: string,
  opts: {
    bold?: boolean;
    italic?: boolean;
    sizeHalfPt?: number;
    color?: string;
    align?: 'left' | 'center' | 'both' | 'right';
    spaceBefore?: number;
    spaceAfter?: number;
    shadingFill?: string;
    borderBottomColor?: string;
    leftBorderColor?: string;
    keepNext?: boolean;
  } = {}
): string {
  const {
    bold = false,
    italic = false,
    sizeHalfPt = 24,
    color = '1E293B',
    align = 'left',
    spaceBefore = 0,
    spaceAfter = 90,
    shadingFill,
    borderBottomColor,
    leftBorderColor,
    keepNext = false,
  } = opts;

  const pBdr: string[] = [];
  if (borderBottomColor) {
    pBdr.push(`<w:bottom w:val="single" w:sz="8" w:space="4" w:color="${borderBottomColor}"/>`);
  }
  if (leftBorderColor) {
    pBdr.push(`<w:left w:val="single" w:sz="18" w:space="8" w:color="${leftBorderColor}"/>`);
  }

  const pPr = [
    align !== 'left' ? `<w:jc w:val="${align}"/>` : '',
    `<w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}" w:line="276" w:lineRule="auto"/>`,
    shadingFill ? `<w:shd w:val="clear" w:color="auto" w:fill="${shadingFill}"/>` : '',
    pBdr.length > 0 ? `<w:pBdr>${pBdr.join('')}</w:pBdr>` : '',
    keepNext ? '<w:keepNext/>' : '',
  ].join('');

  const trimmed = rawLine.trim();
  if (!trimmed) {
    return `<w:p><w:pPr>${pPr}</w:pPr></w:p>`;
  }

  const segments = splitLineIntoSegments(rawLine);
  const hasOnlyDisplayMath = segments.length === 1 && segments[0].type === 'displayMath';

  if (hasOnlyDisplayMath) {
    return `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="100"/></w:pPr>${latexToOMathXml(segments[0].value, true)}</w:p>`;
  }

  const runsXml = segments
    .map((seg) => {
      if (seg.type === 'text') {
        return buildTextRunsWithBold(seg.value, { bold, italic, sizeHalfPt, color });
      }
      return latexToOMathXml(seg.value, false);
    })
    .join('');

  return `<w:p><w:pPr>${pPr}</w:pPr>${runsXml}</w:p>`;
}

async function renderBodyLinesWithImages(
  bodyText: string,
  mediaRegistry: WordMediaRegistry,
  extraImages: ExportedWordImage[]
): Promise<{ blocks: string[]; inlineImageCount: number }> {
  const blocks: string[] = [];
  let inlineImageCount = 0;

  for (const rawLine of bodyText.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();

    // Check [HÌNH ẢNH MINH HỌA #N] placeholder emitted by Word OMML reader
    const placeholderMatch = trimmed.match(PLACEHOLDER_IMAGE_RE);
    if (placeholderMatch) {
      const idx = Number(placeholderMatch[1]);
      const matchedImg = extraImages[idx - 1];
      if (matchedImg) {
        const entry = mediaRegistry.register(matchedImg, { prefix: 'figure' });
        blocks.push(buildDrawingParagraphXml(entry, matchedImg.alt || `Hình minh họa #${idx}`));
        inlineImageCount += 1;
      } else {
        blocks.push(
          buildParagraphXml(
            `[Hình minh họa #${idx} — xem hình gốc đầy đủ ở Phụ lục III cuối tệp]`,
            { italic: true, sizeHalfPt: 21, color: '1D4ED8', align: 'center', spaceAfter: 80 }
          )
        );
      }
      continue;
    }

    // Check inline Markdown/HTML images inside this line
    MARKDOWN_OR_HTML_IMAGE_RE.lastIndex = 0;
    const imgMatches = Array.from(rawLine.matchAll(MARKDOWN_OR_HTML_IMAGE_RE));
    if (imgMatches.length > 0) {
      let cursor = 0;
      for (const m of imgMatches) {
        const mStart = m.index ?? 0;
        const beforeText = rawLine.slice(cursor, mStart).trim();
        if (beforeText) {
          blocks.push(classifyAndRenderLine(beforeText));
        }
        const alt = (m[1] || '').trim();
        const rawTarget = (m[2] || m[3] || '').trim().replace(/\s+"[^"]*"$/, '');
        const decoded = await decodeImageSourceToWordImage(rawTarget, alt || undefined);
        if (decoded) {
          const entry = mediaRegistry.register(decoded, { prefix: 'inline' });
          blocks.push(buildDrawingParagraphXml(entry, alt || undefined));
          inlineImageCount += 1;
        }
        cursor = mStart + m[0].length;
      }
      const afterText = rawLine.slice(cursor).trim();
      if (afterText) {
        blocks.push(classifyAndRenderLine(afterText));
      }
      continue;
    }

    blocks.push(classifyAndRenderLine(rawLine));
  }

  return { blocks, inlineImageCount };
}

function classifyAndRenderLine(rawLine: string): string {
  const t = rawLine.trim();
  if (!t) return buildParagraphXml('', { spaceAfter: 60 });

  if (/^PHẦN\s+[IVX]+\b/i.test(t)) {
    return buildParagraphXml(t, {
      bold: true,
      sizeHalfPt: 25,
      color: '1E3A8A',
      spaceBefore: 160,
      spaceAfter: 90,
      borderBottomColor: 'BFDBFE',
      keepNext: true,
    });
  }

  if (/^(Câu|Bài)\s+\d+[\.\:\(]/i.test(t) || /^CÂU\s+\d+\b/i.test(t)) {
    const prefixMatch = t.match(/^((?:Câu|Bài|CÂU)\s+\d+(?:\s*\([^)]*\))?[\.\:]?)([\s\S]*)$/i);
    if (prefixMatch && prefixMatch[2].trim()) {
      const prefixRun = buildTextRunsWithBold(prefixMatch[1], {
        bold: true,
        sizeHalfPt: 24,
        color: '0F172A',
      });
      const restSegs = splitLineIntoSegments(prefixMatch[2]);
      const restXml = restSegs
        .map((seg) =>
          seg.type === 'text'
            ? buildTextRunsWithBold(seg.value, { sizeHalfPt: 24, color: '1E293B' })
            : latexToOMathXml(seg.value, false)
        )
        .join('');
      return `<w:p><w:pPr><w:spacing w:before="100" w:after="70" w:line="276" w:lineRule="auto"/></w:pPr>${prefixRun}${restXml}</w:p>`;
    }
    return buildParagraphXml(t, {
      bold: true,
      sizeHalfPt: 24,
      color: '0F172A',
      spaceBefore: 100,
      spaceAfter: 70,
    });
  }

  if (/^[A-D]\.\s/.test(t)) {
    return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 55 });
  }

  if (/^[-•]\s/.test(t)) {
    return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 65 });
  }

  return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 80 });
}

function buildContentTypesXml(mediaRegistry: WordMediaRegistry): string {
  const imageDefaults: string[] = [];
  if (mediaRegistry.hasExtension('png')) {
    imageDefaults.push('  <Default Extension="png" ContentType="image/png"/>');
  }
  if (mediaRegistry.hasExtension('jpeg')) {
    imageDefaults.push('  <Default Extension="jpg" ContentType="image/jpeg"/>');
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageDefaults.join('\n')}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
</Types>`;
}

function buildDocumentRelsXml(mediaRegistry: WordMediaRegistry): string {
  const imgRels = mediaRegistry.entries
    .map(
      (entry) =>
        `  <Relationship Id="${entry.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${entry.relTarget}"/>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
${imgRels}
</Relationships>`;
}

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
        <w:sz w:val="24"/>
        <w:szCs w:val="24"/>
        <w:lang w:val="vi-VN"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
</w:styles>`;

const SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <m:mathPr>
    <m:mathFont m:val="Cambria Math"/>
    <m:brkBin m:val="before"/>
    <m:brkBinSub m:val="--"/>
    <m:smallFrac m:val="0"/>
    <m:dispDef/>
    <m:lMargin m:val="0"/>
    <m:rMargin m:val="0"/>
    <m:defJc m:val="centerGroup"/>
    <m:wrapIndent m:val="1440"/>
    <m:intLim m:val="subSup"/>
    <m:naryLim m:val="undOvr"/>
  </m:mathPr>
</w:settings>`;

export function buildSafeOmmlDocxFileName(exam: TeacherExam): string {
  const grade = exam.gradeLevel ?? 7;
  const num = String(exam.examNumber).padStart(2, '0');
  const slug = (exam.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return `Toan${grade}_De${num}${slug ? `_${slug}` : ''}_Chuan_OMML_AI.docx`;
}

/**
 * Generates a real Microsoft Word (.docx) file mirroring the exam and answer key
 * with all math formulas normalized as native OMML (<m:oMath>) Equation objects
 * AND embedding all inline images + original visual PDF pages (geometry figures, graphs, tables).
 */
export async function exportExamAsOmmlDocx(
  exam: TeacherExam,
  options?: ExportExamOmmlOptions
): Promise<ExportExamOmmlResult> {
  const { default: JSZip } = await import('jszip');
  const mediaRegistry = new WordMediaRegistry();
  const extraImages = options?.extraImages || [];

  const grade = exam.gradeLevel ?? 7;
  const code = `Đề ${String(exam.examNumber).padStart(2, '0')}`;
  const blocks: string[] = [];

  blocks.push(
    buildParagraphXml(
      `ĐỀ LUYỆN THI TOÁN THCS · KHỐI ${grade} · ${code.toUpperCase()}`,
      {
        bold: true,
        sizeHalfPt: 28,
        color: '1E3A8A',
        align: 'center',
        spaceBefore: 0,
        spaceAfter: 60,
      }
    )
  );
  blocks.push(
    buildParagraphXml(exam.title || `Đề ôn luyện số ${exam.examNumber}`, {
      bold: true,
      sizeHalfPt: 26,
      color: '0F172A',
      align: 'center',
      spaceAfter: 120,
      borderBottomColor: '1D4ED8',
    })
  );

  blocks.push(
    buildParagraphXml(
      `[CẤU TRÚC CHUẨN OMML – AI ĐỌC HIỂU]  Khối: ${grade}  |  Mã đề: ${exam.id}  |  Thang điểm: 10,0 điểm  |  Quy định: Phần II Tự luận BẮT BUỘC viết tay trên giấy (đánh máy cho 0 điểm).`,
      {
        italic: true,
        sizeHalfPt: 20,
        color: '334155',
        spaceBefore: 80,
        spaceAfter: 140,
        shadingFill: 'EFF6FF',
        leftBorderColor: '2563EB',
      }
    )
  );

  // I. Exam content + inline images
  blocks.push(
    buildParagraphXml('I. NỘI DUNG ĐỀ BÀI CHÍNH THỨC', {
      bold: true,
      sizeHalfPt: 26,
      color: '1E3A8A',
      spaceBefore: 120,
      spaceAfter: 100,
      shadingFill: 'F1F5F9',
      leftBorderColor: '1E3A8A',
      keepNext: true,
    })
  );

  let inlineImageCount = 0;
  const examBody = (exam.fullText || '').trim();
  if (examBody) {
    const rendered = await renderBodyLinesWithImages(examBody, mediaRegistry, extraImages);
    blocks.push(...rendered.blocks);
    inlineImageCount += rendered.inlineImageCount;
  } else {
    blocks.push(buildParagraphXml('(Chưa có nội dung đề bài)', { italic: true, color: '64748B' }));
  }

  // II. Rubric / Answer Key + inline images
  blocks.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
  blocks.push(
    buildParagraphXml('II. ĐÁP ÁN VÀ HƯỚNG DẪN CHẤM (BIỂU ĐIỂM CHÍNH THỨC)', {
      bold: true,
      sizeHalfPt: 26,
      color: '065F46',
      spaceBefore: 0,
      spaceAfter: 100,
      shadingFill: 'ECFDF5',
      leftBorderColor: '059669',
      keepNext: true,
    })
  );

  const rubricBody = (exam.rubricText || '').trim();
  if (rubricBody) {
    const renderedRubric = await renderBodyLinesWithImages(rubricBody, mediaRegistry, extraImages);
    blocks.push(...renderedRubric.blocks);
    inlineImageCount += renderedRubric.inlineImageCount;
  } else {
    blocks.push(
      buildParagraphXml(
        '(Chưa có văn bản hướng dẫn chấm riêng — giáo viên bổ sung hoặc đối chiếu trực tiếp đề bài.)',
        { italic: true, color: '64748B' }
      )
    );
  }

  // III. Appendix: Original visual pages from attached PDF/Word (preserves geometry diagrams, graphs, tables)
  let appendixPageCount = 0;
  if (options?.visualPdfBlob && options.visualPdfBlob.size > 0) {
    const pageImages = await renderVisualPdfPagesToImages(
      options.visualPdfBlob,
      options.maxPdfPages ?? 20
    );
    if (pageImages.length > 0) {
      blocks.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
      blocks.push(
        buildParagraphXml(
          `III. PHỤ LỤC HÌNH ẢNH & BẢN GỐC ĐỀ THI – ĐÁP ÁN (${pageImages.length} trang)`,
          {
            bold: true,
            sizeHalfPt: 26,
            color: '1E3A8A',
            spaceBefore: 0,
            spaceAfter: 80,
            shadingFill: 'EFF6FF',
            leftBorderColor: '1D4ED8',
            keepNext: true,
          }
        )
      );
      blocks.push(
        buildParagraphXml(
          'Giữ nguyên toàn bộ hình vẽ hình học, bảng biểu, đồ thị và công thức gốc từ tệp đề/đáp án để Microsoft Word và AI đối chiếu chính xác tuyệt đối.',
          { italic: true, sizeHalfPt: 20, color: '475569', spaceAfter: 90 }
        )
      );
      pageImages.forEach((pg, idx) => {
        if (idx > 0) {
          blocks.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
        }
        const entry = mediaRegistry.register(pg, {
          maxWidthEmu: MAX_APPENDIX_IMG_WIDTH_EMU,
          maxHeightEmu: MAX_APPENDIX_IMG_HEIGHT_EMU,
          prefix: 'appendix_page',
        });
        blocks.push(
          buildDrawingParagraphXml(entry, `Trang gốc ${idx + 1}/${pageImages.length}`)
        );
        appendixPageCount += 1;
      });
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${blocks.join('\n    ')}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1020" w:right="1020" w:bottom="1020" w:left="1020" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', buildContentTypesXml(mediaRegistry));
  zip.file('_rels/.rels', ROOT_RELS_XML);
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', STYLES_XML);
  zip.file('word/settings.xml', SETTINGS_XML);
  zip.file('word/_rels/document.xml.rels', buildDocumentRelsXml(mediaRegistry));

  for (const media of mediaRegistry.entries) {
    zip.file(media.zipPath, media.bytes);
  }

  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  return {
    blob,
    fileName: buildSafeOmmlDocxFileName(exam),
    inlineImageCount,
    appendixPageCount,
  };
}

/** Convenience wrapper returning just the Blob (backward compatible). */
export async function exportExamAsOmmlDocxBlob(
  exam: TeacherExam,
  options?: ExportExamOmmlOptions
): Promise<Blob> {
  const res = await exportExamAsOmmlDocx(exam, options);
  return res.blob;
}

export async function downloadExamAsOmmlDocx(
  exam: TeacherExam,
  options?: ExportExamOmmlOptions
): Promise<ExportExamOmmlResult> {
  const res = await exportExamAsOmmlDocx(exam, options);
  const objUrl = URL.createObjectURL(res.blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = res.fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  return res;
}
