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
  // Remove control characters illegal in XML 1.0
  return escapeXml(raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''));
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
  const rPr = normal
    ? '<m:rPr><m:nor/></m:rPr>'
    : '';
  return `<m:r>${rPr}<m:t xml:space="preserve">${escapeXmlText(text)}</m:t></m:r>`;
}

function ommlFuncName(name: string): string {
  return `<m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>${escapeXmlText(name)}</m:t></m:r>`;
}

function normalizeUnicodeShortcuts(input: string): string {
  return input
    .replace(/\u2212/g, '-') // Unicode minus -> ASCII minus for clean parsing
    .replace(/\{\s*,\s*\}/g, ',') // Vietnamese decimal comma 6{,}5 -> 6,5
    .replace(/\^\{\s*\\circ\s*\}|\^\\circ(?![a-zA-Z])/g, '°') // Avoid double-superscript ^{^\circ}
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
      envName === 'pmatrix' ? '(' : envName === 'bmatrix' ? '[' : envName === 'Bmatrix' ? '{' : envName === 'vmatrix' ? '|' : envName === 'Vmatrix' ? '‖' : '';
    const endChr =
      envName === 'pmatrix' ? ')' : envName === 'bmatrix' ? ']' : envName === 'Bmatrix' ? '}' : envName === 'vmatrix' ? '|' : envName === 'Vmatrix' ? '‖' : '';

    const mrXml = rows
      .map((row) => {
        const cells = row.split('&').map((cell) => `<m:e>${latexFragmentToOmml(cell.trim())}</m:e>`);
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

    if (cmd === 'text' || cmd === 'textrm' || cmd === 'textup' || cmd === 'mbox' || cmd === 'mathrm' || cmd === 'operatorname') {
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
      // Consumed by caller via __RIGHT__ check
      return '';
    }

    if (cmd === 'begin') {
      const envName = this.readRawBalanced('{', '}').trim();
      if (envName) {
        return this.parseMatrixLike(envName);
      }
      return '';
    }

    if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'scriptstyle' || cmd === 'limits' || cmd === 'nolimits') {
      return '';
    }

    if (cmd === 'mathbf' || cmd === 'mathit' || cmd === 'mathbb' || cmd === 'mathcal' || cmd === 'boldsymbol') {
      const inner = this.parseGroupOrAtom();
      return inner;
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

    // Fallback: emit readable literal without corrupting Word XML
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
        if (result && !result.endsWith(' ')) {
          // Math spacing inside OMML is handled automatically except inside text
        }
        continue;
      } else if (ch === '{') {
        this.pos += 1;
        base = this.parseSequence('}');
      } else if (ch === '\\') {
        base = this.parseCommand();
      } else if (ch === '^' || ch === '_') {
        // Attach to empty base if stray script appears
        base = ommlRun('');
      } else {
        // Coalesce consecutive plain ASCII alphanumeric/punctuation runs excluding ^ _ { } \ space
        const start = this.pos;
        while (this.pos < this.src.length) {
          const c = this.src[this.pos];
          if (c === '^' || c === '_' || c === '{' || c === '}' || c === '\\' || /\s/.test(c)) {
            break;
          }
          // Stop before a single letter/digit if the next char is ^ or _ so scripts bind cleanly!
          const next = this.src[this.pos + 1];
          if ((next === '^' || next === '_') && this.pos > start) {
            break;
          }
          this.pos += 1;
          if (next === '^' || next === '_') {
            break;
          }
        }
        const chunk = this.src.slice(start, this.pos);
        base = ommlRun(chunk);
      }

      // Check for trailing subscripts / superscripts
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

interface InlineSegment {
  type: 'text' | 'math' | 'displayMath';
  value: string;
}

const MATH_TOKEN_RE =
  /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;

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
  const hasOnlyDisplayMath =
    segments.length === 1 && segments[0].type === 'displayMath';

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
    // Bold just the "Câu X (...):" prefix while preserving OMML equations in the rest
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
    return buildParagraphXml(t, { bold: true, sizeHalfPt: 24, color: '0F172A', spaceBefore: 100, spaceAfter: 70 });
  }

  if (/^[A-D]\.\s/.test(t)) {
    return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 55 });
  }

  if (/^[-•]\s/.test(t)) {
    return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 65 });
  }

  return buildParagraphXml(t, { sizeHalfPt: 24, color: '1E293B', spaceAfter: 80 });
}

function buildDocumentXml(exam: TeacherExam): string {
  const grade = exam.gradeLevel ?? 7;
  const code = `Đề ${String(exam.examNumber).padStart(2, '0')}`;
  const blocks: string[] = [];

  // Header title block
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

  // Compact AI-readable metadata summary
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

  // Exam body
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

  const examBody = (exam.fullText || '').replace(/\r\n/g, '\n').trim();
  if (examBody) {
    for (const line of examBody.split('\n')) {
      blocks.push(classifyAndRenderLine(line));
    }
  } else {
    blocks.push(buildParagraphXml('(Chưa có nội dung đề bài)', { italic: true, color: '64748B' }));
  }

  // Answer key / rubric on a clean new page for AI & teachers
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

  const rubricBody = (exam.rubricText || '').replace(/\r\n/g, '\n').trim();
  if (rubricBody) {
    for (const line of rubricBody.split('\n')) {
      blocks.push(classifyAndRenderLine(line));
    }
  } else {
    blocks.push(
      buildParagraphXml(
        '(Chưa có văn bản hướng dẫn chấm riêng — giáo viên bổ sung hoặc đối chiếu trực tiếp đề bài.)',
        { italic: true, color: '64748B' }
      )
    );
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${blocks.join('\n    ')}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
</Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOC_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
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
 * with all math formulas normalized as native OMML (<m:oMath>) Equation objects.
 */
export async function exportExamAsOmmlDocxBlob(exam: TeacherExam): Promise<Blob> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', CONTENT_TYPES_XML);
  zip.file('_rels/.rels', ROOT_RELS_XML);
  zip.file('word/document.xml', buildDocumentXml(exam));
  zip.file('word/styles.xml', STYLES_XML);
  zip.file('word/settings.xml', SETTINGS_XML);
  zip.file('word/_rels/document.xml.rels', DOC_RELS_XML);

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

export async function downloadExamAsOmmlDocx(exam: TeacherExam): Promise<string> {
  const blob = await exportExamAsOmmlDocxBlob(exam);
  const fileName = buildSafeOmmlDocxFileName(exam);
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  return fileName;
}
