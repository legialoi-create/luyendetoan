import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';

/**
 * Ordered XML node produced by fast-xml-parser with { preserveOrder: true, ignoreAttributes: false }.
 */
export interface OrderedXmlNode {
  [tagOrText: string]: unknown;
  ':@'?: Record<string, string>;
}

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
});

const UNICODE_TO_LATEX_MAP: Record<string, string> = {
  '≤': '\\le ',
  '≥': '\\ge ',
  '≠': '\\ne ',
  '±': '\\pm ',
  '∓': '\\mp ',
  '×': '\\times ',
  '÷': '\\div ',
  '⋅': '\\cdot ',
  '·': '\\cdot ',
  '∙': '\\cdot ',
  '≈': '\\approx ',
  '≡': '\\equiv ',
  '∝': '\\propto ',
  '∞': '\\infty ',
  '°': '^\\circ ',
  '∈': '\\in ',
  '∉': '\\notin ',
  '⊂': '\\subset ',
  '⊃': '\\supset ',
  '⊆': '\\subseteq ',
  '⊇': '\\supseteq ',
  '∪': '\\cup ',
  '∩': '\\cap ',
  '∅': '\\emptyset ',
  '∀': '\\forall ',
  '∃': '\\exists ',
  '⇒': '\\Rightarrow ',
  '⇐': '\\Leftarrow ',
  '⇔': '\\Leftrightarrow ',
  '→': '\\to ',
  '←': '\\leftarrow ',
  '↔': '\\leftrightarrow ',
  '↦': '\\mapsto ',
  '⊥': '\\perp ',
  '∥': '\\parallel ',
  '△': '\\triangle ',
  '∆': '\\triangle ',
  '∠': '\\angle ',
  '∡': '\\measuredangle ',
  '≅': '\\cong ',
  '∼': '\\sim ',
  'π': '\\pi ',
  'α': '\\alpha ',
  'β': '\\beta ',
  'γ': '\\gamma ',
  'δ': '\\delta ',
  'ε': '\\varepsilon ',
  'θ': '\\theta ',
  'λ': '\\lambda ',
  'μ': '\\mu ',
  'ρ': '\\rho ',
  'σ': '\\sigma ',
  'φ': '\\varphi ',
  'ω': '\\omega ',
  'Ω': '\\Omega ',
  'Δ': '\\Delta ',
  'Σ': '\\Sigma ',
  'Π': '\\Pi ',
  '∑': '\\sum ',
  '∏': '\\prod ',
  '∫': '\\int ',
  '√': '\\sqrt ',
  '²': '^2',
  '³': '^3',
  '¹': '^1',
  '⁰': '^0',
  '−': '-',
  '–': '-',
  '—': '-',
  '…': '\\dots ',
  '⋯': '\\cdots ',
  '⋮': '\\vdots ',
  '′': "'",
  '″': "''",
};

const KNOWN_MATH_FUNCS = new Set([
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
  'mod',
  'exp',
  'arg',
  'deg',
  'dim',
]);

function getNodeTag(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') {
      return key;
    }
  }
  return null;
}

function getChildren(node: OrderedXmlNode, tag: string): OrderedXmlNode[] {
  const val = node[tag];
  return Array.isArray(val) ? (val as OrderedXmlNode[]) : [];
}

function getAttr(node: OrderedXmlNode, attrName: string): string | undefined {
  const attrs = node[':@'];
  if (!attrs) return undefined;
  return attrs[`@_${attrName}`];
}

function findFirstChild(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode | undefined {
  for (const n of nodes) {
    if (getNodeTag(n) === tag) return n;
  }
  return undefined;
}

function findAllChildren(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode[] {
  return nodes.filter((n) => getNodeTag(n) === tag);
}

function getValAttr(nodes: OrderedXmlNode[], propTag: string): string | undefined {
  const child = findFirstChild(nodes, propTag);
  if (!child) return undefined;
  return getAttr(child, 'm:val') ?? getAttr(child, 'w:val') ?? getAttr(child, 'val');
}

function extractRawTextFromTextContainer(nodes: OrderedXmlNode[]): string {
  let out = '';
  for (const child of nodes) {
    if (typeof child['#text'] === 'string') {
      out += child['#text'];
    }
  }
  return out;
}

function mapMathTextChars(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (UNICODE_TO_LATEX_MAP[ch] !== undefined) {
      out += UNICODE_TO_LATEX_MAP[ch];
    } else if (ch === '%') {
      out += '\\%';
    } else if (ch === '#') {
      out += '\\#';
    } else if (ch === '&') {
      out += '\\&';
    } else if (ch === '{') {
      out += '\\{';
    } else if (ch === '}') {
      out += '\\}';
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeLatexTextArg(raw: string): string {
  return raw
    .replace(/\\/g, '\\textbackslash ')
    .replace(/([{}%#$&_^])/g, '\\$1');
}

function wrapBraces(latex: string): string {
  return latex.trim();
}

function mapDelimiter(chr: string | undefined, fallback: string): string {
  if (chr === undefined) return fallback;
  if (chr === '') return '.';
  if (chr === '{') return '\\{';
  if (chr === '}') return '\\}';
  if (chr === '‖' || chr === '||') return '\\|';
  if (chr === '⟨' || chr === '〈') return '\\langle';
  if (chr === '⟩' || chr === '〉') return '\\rangle';
  if (chr === '⌊') return '\\lfloor';
  if (chr === '⌋') return '\\rfloor';
  if (chr === '⌈') return '\\lceil';
  if (chr === '⌉') return '\\rceil';
  return chr;
}

function isPlainTextRunContent(raw: string): boolean {
  return /[\u00C0-\u1EF9]/.test(raw) || /\s[A-Za-zÀ-ỹ]/.test(raw);
}

/**
 * Convert a single OMML XML node (<m:oMath>, <m:oMathPara>, or child elements) into LaTeX.
 */
export function ommlNodeToLatex(node: OrderedXmlNode): string {
  const tag = getNodeTag(node);
  if (!tag) return '';
  const children = getChildren(node, tag);

  switch (tag) {
    case 'mc:AlternateContent': {
      const choice = findFirstChild(children, 'mc:Choice') || findFirstChild(children, 'mc:Fallback');
      return choice ? ommlChildrenToLatex(getChildren(choice, getNodeTag(choice)!)) : '';
    }

    case 'm:oMathPara': {
      const maths = findAllChildren(children, 'm:oMath');
      if (maths.length > 0) {
        const parts = maths.map((m) => ommlNodeToLatex(m).trim()).filter(Boolean);
        return parts.join(' \\\\ ');
      }
      return ommlChildrenToLatex(children);
    }

    case 'm:oMath':
    case 'm:e':
    case 'm:num':
    case 'm:den':
    case 'm:sub':
    case 'm:sup':
    case 'm:deg':
    case 'm:lim':
    case 'm:fName':
    case 'm:box':
    case 'm:phant':
    case 'm:borderBox':
      return ommlChildrenToLatex(children);

    case 'm:r': {
      const rPr = findFirstChild(children, 'm:rPr');
      const rPrChildren = rPr ? getChildren(rPr, 'm:rPr') : [];
      const sty = getValAttr(rPrChildren, 'm:sty');
      const tNodes = children.filter((c) => {
        const cTag = getNodeTag(c);
        return cTag === 'm:t' || cTag === 'w:t';
      });
      const rawText = tNodes
        .map((t) => extractRawTextFromTextContainer(getChildren(t, getNodeTag(t)!)))
        .join('');
      if (!rawText) return '';
      if (sty === 'p' && isPlainTextRunContent(rawText)) {
        return `\\text{${escapeLatexTextArg(rawText)}}`;
      }
      return mapMathTextChars(rawText);
    }

    case 'm:t': {
      const raw = extractRawTextFromTextContainer(children);
      return mapMathTextChars(raw);
    }

    case 'm:f': {
      const fPr = findFirstChild(children, 'm:fPr');
      const fType = fPr ? getValAttr(getChildren(fPr, 'm:fPr'), 'm:type') : 'bar';
      const numNode = findFirstChild(children, 'm:num');
      const denNode = findFirstChild(children, 'm:den');
      const num = numNode ? wrapBraces(ommlNodeToLatex(numNode)) : '';
      const den = denNode ? wrapBraces(ommlNodeToLatex(denNode)) : '';
      if (fType === 'noBar') {
        return `\\binom{${num}}{${den}}`;
      }
      if (fType === 'lin') {
        return `${num}/${den}`;
      }
      return `\\frac{${num}}{${den}}`;
    }

    case 'm:rad': {
      const radPr = findFirstChild(children, 'm:radPr');
      const degHide = radPr ? getValAttr(getChildren(radPr, 'm:radPr'), 'm:degHide') : undefined;
      const degNode = findFirstChild(children, 'm:deg');
      const eNode = findFirstChild(children, 'm:e');
      const deg = degNode ? wrapBraces(ommlNodeToLatex(degNode)) : '';
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      if (deg && degHide !== '1') {
        return `\\sqrt[${deg}]{${base}}`;
      }
      return `\\sqrt{${base}}`;
    }

    case 'm:sSup': {
      const eNode = findFirstChild(children, 'm:e');
      const supNode = findFirstChild(children, 'm:sup');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const sup = supNode ? wrapBraces(ommlNodeToLatex(supNode)) : '';
      return `${base || '{}'}^{${sup}}`;
    }

    case 'm:sSub': {
      const eNode = findFirstChild(children, 'm:e');
      const subNode = findFirstChild(children, 'm:sub');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const sub = subNode ? wrapBraces(ommlNodeToLatex(subNode)) : '';
      return `${base || '{}'}_{${sub}}`;
    }

    case 'm:sSubSup': {
      const eNode = findFirstChild(children, 'm:e');
      const subNode = findFirstChild(children, 'm:sub');
      const supNode = findFirstChild(children, 'm:sup');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const sub = subNode ? wrapBraces(ommlNodeToLatex(subNode)) : '';
      const sup = supNode ? wrapBraces(ommlNodeToLatex(supNode)) : '';
      return `${base || '{}'}_{${sub}}^{${sup}}`;
    }

    case 'm:sPre': {
      const eNode = findFirstChild(children, 'm:e');
      const subNode = findFirstChild(children, 'm:sub');
      const supNode = findFirstChild(children, 'm:sup');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const sub = subNode ? wrapBraces(ommlNodeToLatex(subNode)) : '';
      const sup = supNode ? wrapBraces(ommlNodeToLatex(supNode)) : '';
      const subPart = sub ? `_{${sub}}` : '';
      const supPart = sup ? `^{${sup}}` : '';
      return `{}${subPart}${supPart}${base}`;
    }

    case 'm:d': {
      const dPr = findFirstChild(children, 'm:dPr');
      const dPrChildren = dPr ? getChildren(dPr, 'm:dPr') : [];
      const rawBeg = getValAttr(dPrChildren, 'm:begChr');
      const rawEnd = getValAttr(dPrChildren, 'm:endChr');
      const rawSep = getValAttr(dPrChildren, 'm:sepChr');

      const eNodes = findAllChildren(children, 'm:e');
      const sep = rawSep !== undefined ? mapMathTextChars(rawSep) : '|';

      if (rawBeg === '{' && rawEnd === '' && eNodes.length === 1) {
        const eChildren = getChildren(eNodes[0], 'm:e');
        const eqArrNode = findFirstChild(eChildren, 'm:eqArr');
        if (eqArrNode) {
          const rows = findAllChildren(getChildren(eqArrNode, 'm:eqArr'), 'm:e')
            .map((r) => ommlNodeToLatex(r).trim())
            .filter(Boolean);
          if (rows.length > 0) {
            return `\\begin{cases} ${rows.join(' \\\\ ')} \\end{cases}`;
          }
        }
      }

      if (eNodes.length === 1) {
        const eChildren = getChildren(eNodes[0], 'm:e');
        const matrixNode = findFirstChild(eChildren, 'm:m');
        if (matrixNode && eChildren.filter((c) => getNodeTag(c) !== null).length === 1) {
          const rowsLatex = extractMatrixRowsLatex(matrixNode);
          if (rawBeg === '(' || rawBeg === undefined) {
            if (rawEnd === ')' || rawEnd === undefined) {
              return `\\begin{pmatrix} ${rowsLatex} \\end{pmatrix}`;
            }
          }
          if (rawBeg === '[' && rawEnd === ']') {
            return `\\begin{bmatrix} ${rowsLatex} \\end{bmatrix}`;
          }
          if (rawBeg === '|' && rawEnd === '|') {
            return `\\begin{vmatrix} ${rowsLatex} \\end{vmatrix}`;
          }
        }
      }

      const beg = mapDelimiter(rawBeg, '(');
      const end = mapDelimiter(rawEnd, ')');
      const inner = eNodes.map((e) => ommlNodeToLatex(e).trim()).join(` ${sep} `);
      if (beg === '.' && end === '.') {
        return inner;
      }
      return `\\left${beg} ${inner} \\right${end}`;
    }

    case 'm:eqArr': {
      const rows = findAllChildren(children, 'm:e')
        .map((e) => ommlNodeToLatex(e).trim())
        .filter(Boolean);
      if (rows.length === 0) return '';
      if (rows.length === 1) return rows[0];
      return `\\begin{aligned} ${rows.join(' \\\\ ')} \\end{aligned}`;
    }

    case 'm:m': {
      const rowsLatex = extractMatrixRowsLatex(node);
      return `\\begin{matrix} ${rowsLatex} \\end{matrix}`;
    }

    case 'm:nary': {
      const naryPr = findFirstChild(children, 'm:naryPr');
      const naryPrChildren = naryPr ? getChildren(naryPr, 'm:naryPr') : [];
      const chr = getValAttr(naryPrChildren, 'm:chr') || '∫';
      let op = '\\int';
      if (chr === '∑') op = '\\sum';
      else if (chr === '∏') op = '\\prod';
      else if (chr === '⋃' || chr === '∪') op = '\\bigcup';
      else if (chr === '⋂' || chr === '∩') op = '\\bigcap';
      else if (chr === '∬') op = '\\iint';
      else if (chr === '∭') op = '\\iiint';
      else if (chr === '∮') op = '\\oint';

      const subNode = findFirstChild(children, 'm:sub');
      const supNode = findFirstChild(children, 'm:sup');
      const eNode = findFirstChild(children, 'm:e');
      const sub = subNode ? wrapBraces(ommlNodeToLatex(subNode)) : '';
      const sup = supNode ? wrapBraces(ommlNodeToLatex(supNode)) : '';
      const body = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';

      const subPart = sub ? `_{${sub}}` : '';
      const supPart = sup ? `^{${sup}}` : '';
      return `${op}${subPart}${supPart}{${body}}`;
    }

    case 'm:acc': {
      const accPr = findFirstChild(children, 'm:accPr');
      const chr = accPr ? getValAttr(getChildren(accPr, 'm:accPr'), 'm:chr') : '\u0302';
      const eNode = findFirstChild(children, 'm:e');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const plainLen = base.replace(/\\[a-zA-Z]+|[{}^\s_]/g, '').length;

      if (chr === '\u20D7' || chr === '→') {
        return plainLen > 1 ? `\\overrightarrow{${base}}` : `\\vec{${base}}`;
      }
      if (chr === '\u0304' || chr === '¯') {
        return plainLen > 1 ? `\\overline{${base}}` : `\\bar{${base}}`;
      }
      if (chr === '\u0303' || chr === '~') {
        return plainLen > 1 ? `\\widetilde{${base}}` : `\\tilde{${base}}`;
      }
      if (chr === '\u0307') return `\\dot{${base}}`;
      if (chr === '\u0308') return `\\ddot{${base}}`;
      return plainLen > 1 ? `\\widehat{${base}}` : `\\hat{${base}}`;
    }

    case 'm:bar': {
      const barPr = findFirstChild(children, 'm:barPr');
      const pos = barPr ? getValAttr(getChildren(barPr, 'm:barPr'), 'm:pos') : 'top';
      const eNode = findFirstChild(children, 'm:e');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      return pos === 'bot' ? `\\underline{${base}}` : `\\overline{${base}}`;
    }

    case 'm:func': {
      const fNameNode = findFirstChild(children, 'm:fName');
      const eNode = findFirstChild(children, 'm:e');
      const rawName = fNameNode ? ommlNodeToLatex(fNameNode).trim() : '';
      const arg = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const cleanFn = rawName.replace(/\s+/g, '');
      if (cleanFn.startsWith('\\lim')) {
        return `${cleanFn} ${arg}`;
      }
      if (KNOWN_MATH_FUNCS.has(cleanFn)) {
        return `\\${cleanFn} ${arg}`;
      }
      return rawName ? `\\operatorname{${cleanFn}} ${arg}` : arg;
    }

    case 'm:limLow': {
      const eNode = findFirstChild(children, 'm:e');
      const limNode = findFirstChild(children, 'm:lim');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const lim = limNode ? wrapBraces(ommlNodeToLatex(limNode)) : '';
      if (base === 'lim' || base === '\\lim') {
        return `\\lim_{${lim}}`;
      }
      return `\\underset{${lim}}{${base}}`;
    }

    case 'm:limUpp': {
      const eNode = findFirstChild(children, 'm:e');
      const limNode = findFirstChild(children, 'm:lim');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      const lim = limNode ? wrapBraces(ommlNodeToLatex(limNode)) : '';
      return `\\overset{${lim}}{${base}}`;
    }

    case 'm:groupChr': {
      const gPr = findFirstChild(children, 'm:groupChrPr');
      const gPrChildren = gPr ? getChildren(gPr, 'm:groupChrPr') : [];
      const chr = getValAttr(gPrChildren, 'm:chr') || '⏟';
      const pos = getValAttr(gPrChildren, 'm:pos') || 'bot';
      const eNode = findFirstChild(children, 'm:e');
      const base = eNode ? wrapBraces(ommlNodeToLatex(eNode)) : '';
      if (pos === 'top' || chr === '⏞' || chr === '{') {
        return `\\overbrace{${base}}`;
      }
      return `\\underbrace{${base}}`;
    }

    default:
      return ommlChildrenToLatex(children);
  }
}

function extractMatrixRowsLatex(matrixNode: OrderedXmlNode): string {
  const mChildren = getChildren(matrixNode, 'm:m');
  const rows = findAllChildren(mChildren, 'm:mr');
  return rows
    .map((row) => {
      const cells = findAllChildren(getChildren(row, 'm:mr'), 'm:e');
      return cells.map((c) => ommlNodeToLatex(c).trim()).join(' & ');
    })
    .join(' \\\\ ');
}

function ommlChildrenToLatex(nodes: OrderedXmlNode[]): string {
  let out = '';
  for (const child of nodes) {
    const tag = getNodeTag(child);
    if (!tag || tag.endsWith('Pr')) continue;
    out += ommlNodeToLatex(child);
  }
  return out;
}

interface NumberingLevelSpec {
  numFmt: string;
  lvlText: string;
  start: number;
}

type NumberingMap = Map<string, Map<number, NumberingLevelSpec>>;

async function parseDocxNumbering(zip: JSZip): Promise<NumberingMap> {
  const map: NumberingMap = new Map();
  const numFile = zip.file('word/numbering.xml');
  if (!numFile) return map;

  try {
    const xmlStr = await numFile.async('string');
    const parsed = xmlParser.parse(xmlStr) as OrderedXmlNode[];
    const root = findFirstChild(parsed, 'w:numbering');
    if (!root) return map;
    const rootChildren = getChildren(root, 'w:numbering');

    const abstractMap = new Map<string, Map<number, NumberingLevelSpec>>();
    for (const abs of findAllChildren(rootChildren, 'w:abstractNum')) {
      const absId = getAttr(abs, 'w:abstractNumId');
      if (!absId) continue;
      const lvlMap = new Map<number, NumberingLevelSpec>();
      for (const lvl of findAllChildren(getChildren(abs, 'w:abstractNum'), 'w:lvl')) {
        const ilvlStr = getAttr(lvl, 'w:ilvl') || '0';
        const ilvl = parseInt(ilvlStr, 10) || 0;
        const lvlCh = getChildren(lvl, 'w:lvl');
        const numFmt = getValAttr(lvlCh, 'w:numFmt') || 'decimal';
        const lvlText = getValAttr(lvlCh, 'w:lvlText') || '%1.';
        const startStr = getValAttr(lvlCh, 'w:start') || '1';
        lvlMap.set(ilvl, {
          numFmt,
          lvlText,
          start: parseInt(startStr, 10) || 1,
        });
      }
      abstractMap.set(absId, lvlMap);
    }

    for (const num of findAllChildren(rootChildren, 'w:num')) {
      const numId = getAttr(num, 'w:numId');
      const absId = getValAttr(getChildren(num, 'w:num'), 'w:abstractNumId');
      if (numId && absId && abstractMap.has(absId)) {
        map.set(numId, abstractMap.get(absId)!);
      }
    }
  } catch {
    // Non-fatal: skip automatic numbering if malformed
  }
  return map;
}

function formatListCounter(value: number, numFmt: string): string {
  if (numFmt === 'lowerLetter') {
    const idx = ((value - 1) % 26) + 97;
    return String.fromCharCode(idx);
  }
  if (numFmt === 'upperLetter') {
    const idx = ((value - 1) % 26) + 65;
    return String.fromCharCode(idx);
  }
  if (numFmt === 'lowerRoman' || numFmt === 'upperRoman') {
    const table: Array<[number, string]> = [
      [1000, 'M'],
      [900, 'CM'],
      [500, 'D'],
      [400, 'CD'],
      [100, 'C'],
      [90, 'XC'],
      [50, 'L'],
      [40, 'XL'],
      [10, 'X'],
      [9, 'IX'],
      [5, 'V'],
      [4, 'IV'],
      [1, 'I'],
    ];
    let n = Math.max(1, value);
    let r = '';
    for (const [v, sym] of table) {
      while (n >= v) {
        r += sym;
        n -= v;
      }
    }
    return numFmt === 'lowerRoman' ? r.toLowerCase() : r;
  }
  return String(value);
}

interface ParagraphRenderContext {
  numberingMap: NumberingMap;
  counters: Map<string, Map<number, number>>;
}

export interface DocxEmbeddedImage {
  index: number;
  rId: string;
  targetPath: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface DocxExtractionResult {
  text: string;
  ommlCount: number;
  usedXmlParser: boolean;
  mediaCount: number;
  oleObjectCount: number;
  shapeCount: number;
  isDetailedText: boolean;
  embeddedImages: DocxEmbeddedImage[];
}

function inferImageMimeFromPath(targetPath: string): string | null {
  const lower = targetPath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return null;
}

async function parseDocumentRelsMap(zip: JSZip): Promise<Map<string, string>> {
  const relMap = new Map<string, string>();
  const relFile = zip.file('word/_rels/document.xml.rels');
  if (!relFile) return relMap;
  try {
    const relXml = await relFile.async('string');
    const parsed = xmlParser.parse(relXml) as OrderedXmlNode[];
    const root = findFirstChild(parsed, 'Relationships');
    if (!root) return relMap;
    for (const rel of findAllChildren(getChildren(root, 'Relationships'), 'Relationship')) {
      const id = getAttr(rel, 'Id');
      const target = getAttr(rel, 'Target');
      if (!id || !target) continue;
      const cleanTarget = target.replace(/^\/+/, '').replace(/^\.\//, '');
      const normalized = cleanTarget.startsWith('word/') ? cleanTarget : `word/${cleanTarget}`;
      relMap.set(id, normalized);
    }
  } catch {
    // Ignore malformed rels
  }
  return relMap;
}

function collectEmbeddedRelIdsAndTextboxes(
  node: OrderedXmlNode,
  outRelIds: string[],
  outTxbxContents: OrderedXmlNode[]
): void {
  const tag = getNodeTag(node);
  if (!tag) return;

  if (tag === 'w:txbxContent') {
    outTxbxContents.push(node);
    return;
  }

  if (tag === 'a:blip') {
    const embedId = getAttr(node, 'r:embed') || getAttr(node, 'r:link');
    if (embedId) outRelIds.push(embedId);
  } else if (tag === 'v:imagedata' || tag === 'a14:imgLayer') {
    const relId = getAttr(node, 'r:id') || getAttr(node, 'o:relid') || getAttr(node, 'r:embed');
    if (relId) outRelIds.push(relId);
  }

  for (const child of getChildren(node, tag)) {
    collectEmbeddedRelIdsAndTextboxes(child, outRelIds, outTxbxContents);
  }
}

interface ExtractNodeContext {
  paragraphCtx: ParagraphRenderContext;
  relMap: Map<string, string>;
  zip: JSZip;
  seenImagePaths: Set<string>;
  embeddedImages: DocxEmbeddedImage[];
  onInlineImagePlaceholder: (marker: string) => void;
}

function extractTextBoxNodesToLines(
  txbxNode: OrderedXmlNode,
  ctx: ParagraphRenderContext,
  extraCtx?: ExtractNodeContext
): string[] {
  const out: string[] = [];
  for (const child of getChildren(txbxNode, 'w:txbxContent')) {
    const tag = getNodeTag(child);
    if (tag === 'w:p') {
      const l = extractParagraphLine(child, ctx, extraCtx).trim();
      if (l) out.push(l);
    } else if (tag === 'w:tbl') {
      out.push(...extractTableLines(child, ctx, extraCtx));
    }
  }
  return out;
}

function extractTextFromWRun(
  runNode: OrderedXmlNode,
  extraCtx?: ExtractNodeContext
): {
  text: string;
  vertAlign?: string;
} {
  const children = getChildren(runNode, 'w:r');
  const rPr = findFirstChild(children, 'w:rPr');
  const vertAlign = rPr ? getValAttr(getChildren(rPr, 'w:rPr'), 'w:vertAlign') : undefined;

  let text = '';
  for (const child of children) {
    const tag = getNodeTag(child);
    if (!tag || tag === 'w:rPr') continue;
    if (tag === 'w:t' || tag === 'w:delText' || tag === 'w:instrText') {
      text += extractRawTextFromTextContainer(getChildren(child, tag));
    } else if (tag === 'w:tab') {
      text += ' ';
    } else if (tag === 'w:br' || tag === 'w:cr') {
      text += '\n';
    } else if (tag === 'w:noBreakHyphen') {
      text += '-';
    } else if (tag === 'w:sym') {
      const charHex = getAttr(child, 'w:char');
      if (charHex) {
        const code = parseInt(charHex, 16);
        if (Number.isFinite(code)) {
          text += String.fromCharCode(code);
        }
      }
    } else if (tag === 'w:drawing' || tag === 'w:pict' || tag === 'w:object') {
      if (extraCtx) {
        const relIds: string[] = [];
        const txbxNodes: OrderedXmlNode[] = [];
        collectEmbeddedRelIdsAndTextboxes(child, relIds, txbxNodes);
        for (const tb of txbxNodes) {
          const tbLines = extractTextBoxNodesToLines(tb, extraCtx.paragraphCtx, extraCtx);
          if (tbLines.length > 0) {
            text += `\n${tbLines.join('\n')}\n`;
          }
        }
        for (const rId of relIds) {
          const targetPath = extraCtx.relMap.get(rId);
          if (!targetPath) continue;
          const mime = inferImageMimeFromPath(targetPath);
          if (mime) {
            const marker = `__DOCX_IMG_REL__:${rId}__`;
            text += ` ${marker} `;
            extraCtx.onInlineImagePlaceholder(marker);
          }
        }
      }
    } else if (tag === 'mc:AlternateContent') {
      const altChildren = getChildren(child, 'mc:AlternateContent');
      const choice = findFirstChild(altChildren, 'mc:Choice');
      const fallback = findFirstChild(altChildren, 'mc:Fallback');
      let subText = choice
        ? extractTextFromNodes(getChildren(choice, 'mc:Choice'), extraCtx)
        : '';
      if (!subText.trim() && fallback) {
        subText = extractTextFromNodes(getChildren(fallback, 'mc:Fallback'), extraCtx);
      }
      text += subText;
    }
  }

  return { text, vertAlign };
}

function appendRunWithVertAlign(acc: string, runText: string, vertAlign?: string): string {
  if (!runText) return acc;
  if (vertAlign !== 'superscript' && vertAlign !== 'subscript') {
    return acc + runText;
  }

  const trimmed = runText.trim();
  if (!trimmed) return acc + runText;

  const op = vertAlign === 'superscript' ? '^' : '_';
  const safeContent = mapMathTextChars(trimmed);

  if (acc.endsWith('$') && !acc.endsWith('$$')) {
    const lastOpen = acc.lastIndexOf('$', acc.length - 2);
    if (lastOpen !== -1) {
      const inner = acc.slice(lastOpen + 1, -1);
      return `${acc.slice(0, lastOpen)}$${inner}${op}{${safeContent}}$`;
    }
  }

  const baseMatch = acc.match(/([A-Za-z0-9)])$/);
  const prevCharBefore = acc.length >= 2 ? acc[acc.length - 2] : '';
  const isPartOfLongWord = /[A-Za-zÀ-ỹ]/.test(prevCharBefore) && /[A-Za-z]/.test(baseMatch?.[1] || '');
  if (baseMatch && !isPartOfLongWord) {
    return `${acc.slice(0, -1)}$${baseMatch[1]}${op}{${safeContent}}$`;
  }

  return `${acc}$${op}{${safeContent}}$`;
}

function extractTextFromNodes(nodes: OrderedXmlNode[], extraCtx?: ExtractNodeContext): string {
  let out = '';
  for (const node of nodes) {
    const tag = getNodeTag(node);
    if (!tag || tag.endsWith('Pr')) continue;

    if (tag === 'w:r') {
      const { text, vertAlign } = extractTextFromWRun(node, extraCtx);
      out = appendRunWithVertAlign(out, text, vertAlign);
    } else if (tag === 'm:oMath') {
      const latex = ommlNodeToLatex(node).trim();
      if (latex) {
        out += `$${latex}$`;
      }
    } else if (tag === 'm:oMathPara') {
      const latex = ommlNodeToLatex(node).trim();
      if (latex) {
        out += `$$${latex}$$`;
      }
    } else if (tag === 'w:hyperlink' || tag === 'w:smartTag' || tag === 'w:ins' || tag === 'w:sdt' || tag === 'w:sdtContent') {
      out += extractTextFromNodes(getChildren(node, tag), extraCtx);
    } else if (tag === 'mc:AlternateContent') {
      const altChildren = getChildren(node, 'mc:AlternateContent');
      const choice = findFirstChild(altChildren, 'mc:Choice');
      const fallback = findFirstChild(altChildren, 'mc:Fallback');
      let subText = choice
        ? extractTextFromNodes(getChildren(choice, 'mc:Choice'), extraCtx)
        : '';
      if (!subText.trim() && fallback) {
        subText = extractTextFromNodes(getChildren(fallback, 'mc:Fallback'), extraCtx);
      }
      out += subText;
    }
  }
  return out;
}

function getParagraphListPrefix(pNode: OrderedXmlNode, ctx: ParagraphRenderContext): string {
  const children = getChildren(pNode, 'w:p');
  const pPr = findFirstChild(children, 'w:pPr');
  if (!pPr) return '';
  const numPr = findFirstChild(getChildren(pPr, 'w:pPr'), 'w:numPr');
  if (!numPr) return '';
  const numPrCh = getChildren(numPr, 'w:numPr');
  const numId = getValAttr(numPrCh, 'w:numId');
  const ilvlStr = getValAttr(numPrCh, 'w:ilvl') || '0';
  const ilvl = parseInt(ilvlStr, 10) || 0;
  if (!numId || numId === '0') return '';

  const spec = ctx.numberingMap.get(numId)?.get(ilvl);
  if (!spec) return '';
  if (spec.numFmt === 'bullet') return '- ';

  let levelCounters = ctx.counters.get(numId);
  if (!levelCounters) {
    levelCounters = new Map();
    ctx.counters.set(numId, levelCounters);
  }
  const current = levelCounters.has(ilvl) ? levelCounters.get(ilvl)! + 1 : spec.start;
  levelCounters.set(ilvl, current);
  for (const key of Array.from(levelCounters.keys())) {
    if (key > ilvl) levelCounters.delete(key);
  }

  let label = spec.lvlText || `%${ilvl + 1}.`;
  label = label.replace(/%(\d+)/g, (_, idxStr) => {
    const targetLevel = Math.max(0, parseInt(idxStr, 10) - 1);
    const val = levelCounters!.get(targetLevel) ?? spec.start;
    const fmt = ctx.numberingMap.get(numId)?.get(targetLevel)?.numFmt || spec.numFmt;
    return formatListCounter(val, fmt);
  });
  return `${label} `;
}

function extractParagraphLine(
  pNode: OrderedXmlNode,
  ctx: ParagraphRenderContext,
  extraCtx?: ExtractNodeContext
): string {
  const children = getChildren(pNode, 'w:p');
  const prefix = getParagraphListPrefix(pNode, ctx);

  const meaningfulChildren = children.filter((c) => {
    const t = getNodeTag(c);
    return t !== null && t !== 'w:pPr' && t !== 'w:bookmarkStart' && t !== 'w:bookmarkEnd';
  });

  if (meaningfulChildren.length === 1 && getNodeTag(meaningfulChildren[0]) === 'm:oMathPara') {
    const latex = ommlNodeToLatex(meaningfulChildren[0]).trim();
    return latex ? `${prefix}$$${latex}$$` : '';
  }

  const content = extractTextFromNodes(children, extraCtx);
  return `${prefix}${content}`.replace(/[ \t]+$/g, '');
}

function extractTableLines(
  tblNode: OrderedXmlNode,
  ctx: ParagraphRenderContext,
  extraCtx?: ExtractNodeContext
): string[] {
  const tblChildren = getChildren(tblNode, 'w:tbl');
  const rows = findAllChildren(tblChildren, 'w:tr');
  const lines: string[] = [];

  for (const row of rows) {
    const cells = findAllChildren(getChildren(row, 'w:tr'), 'w:tc');
    const cellStrings = cells.map((cell) => {
      const cellChildren = getChildren(cell, 'w:tc');
      const parts: string[] = [];
      for (const child of cellChildren) {
        const tag = getNodeTag(child);
        if (tag === 'w:p') {
          const line = extractParagraphLine(child, ctx, extraCtx).trim();
          if (line) parts.push(line);
        } else if (tag === 'w:tbl') {
          parts.push(...extractTableLines(child, ctx, extraCtx));
        }
      }
      return parts.join(' ').replace(/\s*\|\s*/g, ' ').trim();
    });
    if (cellStrings.some((s) => s.length > 0)) {
      lines.push(cellStrings.join(' | '));
    }
  }

  return lines;
}

/**
 * Lightly normalizes stray Unicode math symbols outside existing $...$ / $$...$$ segments
 * without altering Vietnamese words, scores (e.g. 8,5 điểm), or dates (e.g. 15/12/2026).
 */
export function normalizePlainMathOutsideDelimiters(text: string): string {
  const segmentRegex = /(\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\n])+\$)/g;
  const parts = text.split(segmentRegex);

  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) {
        return part;
      }
      let s = part;
      s = s.replace(/(\d+)\s*[°]\b/g, '$1$^\\circ$');
      s = s.replace(/√\(([^()\n]+)\)/g, (_, inner: string) => `$\\sqrt{${inner.trim()}}$`);
      s = s.replace(/√([A-Za-z0-9]+)/g, (_, inner: string) => `$\\sqrt{${inner}}$`);
      s = s.replace(/([A-Za-z0-9])\s*≤\s*([A-Za-z0-9\\])/g, '$1 $\\le$ $2');
      s = s.replace(/([A-Za-z0-9])\s*≥\s*([A-Za-z0-9\\])/g, '$1 $\\ge$ $2');
      s = s.replace(/([A-Za-z0-9])\s*≠\s*([A-Za-z0-9\\])/g, '$1 $\\ne$ $2');
      s = s.replace(/([A-Z]{2,4})\s*⊥\s*([A-Z]{2,4})/g, '$$$1 \\perp $2$$');
      s = s.replace(/([A-Z]{2,4})\s*∥\s*([A-Z]{2,4})/g, '$$$1 \\parallel $2$$');
      s = s.replace(/△\s*([A-Z]{3})/g, '$\\triangle $1$');
      s = s.replace(/∠\s*([A-Z]{3})/g, '$\\widehat{$1}$');
      return s;
    })
    .join('');
}

/**
 * Isomorphic (browser + Node) extractor: reads a Word (.docx) binary archive and converts
 * native Word Equations (OMML: <m:oMath>, <m:oMathPara>), textboxes, and super/subscripts into
 * standardized LaTeX ($...$ inline, $$...$$ display) while preserving tables, Vietnamese text,
 * and detecting/extracting embedded media/shapes/OLE equations.
 */
export async function extractTextWithOmmlFromDocxBytes(
  bytes: ArrayBuffer | Uint8Array
): Promise<DocxExtractionResult> {
  const zip = await JSZip.loadAsync(bytes);
  const docFile = zip.file('word/document.xml');
  if (!docFile) {
    return {
      text: '',
      ommlCount: 0,
      usedXmlParser: false,
      mediaCount: 0,
      oleObjectCount: 0,
      shapeCount: 0,
      isDetailedText: false,
      embeddedImages: [],
    };
  }

  const xmlContent = await docFile.async('string');
  const ommlCount = (xmlContent.match(/<m:oMath\b/g) || []).length;
  const oleObjectCount = (xmlContent.match(/<(?:w:object|o:OLEObject)\b/g) || []).length;
  const shapeCount = (xmlContent.match(/<(?:w:drawing|w:pict|v:shape)\b/g) || []).length;
  const mediaFiles = zip.file(/^word\/media\//i) || [];
  const mediaCount = mediaFiles.length;

  const parsed = xmlParser.parse(xmlContent) as OrderedXmlNode[];
  const docRoot = findFirstChild(parsed, 'w:document');
  if (!docRoot) {
    return {
      text: '',
      ommlCount,
      usedXmlParser: false,
      mediaCount,
      oleObjectCount,
      shapeCount,
      isDetailedText: false,
      embeddedImages: [],
    };
  }
  const body = findFirstChild(getChildren(docRoot, 'w:document'), 'w:body');
  if (!body) {
    return {
      text: '',
      ommlCount,
      usedXmlParser: false,
      mediaCount,
      oleObjectCount,
      shapeCount,
      isDetailedText: false,
      embeddedImages: [],
    };
  }

  const [numberingMap, relMap] = await Promise.all([
    parseDocxNumbering(zip),
    parseDocumentRelsMap(zip),
  ]);

  const ctx: ParagraphRenderContext = {
    numberingMap,
    counters: new Map(),
  };

  const inlineRelOrder: string[] = [];
  const embeddedImages: DocxEmbeddedImage[] = [];
  const seenImagePaths = new Set<string>();

  const extraCtx: ExtractNodeContext = {
    paragraphCtx: ctx,
    relMap,
    zip,
    seenImagePaths,
    embeddedImages,
    onInlineImagePlaceholder: (marker) => {
      inlineRelOrder.push(marker);
    },
  };

  const lines: string[] = [];
  const bodyChildren = getChildren(body, 'w:body');
  for (const child of bodyChildren) {
    const tag = getNodeTag(child);
    if (tag === 'w:p') {
      lines.push(extractParagraphLine(child, ctx, extraCtx));
    } else if (tag === 'w:tbl') {
      lines.push(...extractTableLines(child, ctx, extraCtx));
    } else if (tag === 'w:sdt') {
      const sdtContent = findFirstChild(getChildren(child, 'w:sdt'), 'w:sdtContent');
      if (sdtContent) {
        for (const inner of getChildren(sdtContent, 'w:sdtContent')) {
          const innerTag = getNodeTag(inner);
          if (innerTag === 'w:p') {
            lines.push(extractParagraphLine(inner, ctx, extraCtx));
          } else if (innerTag === 'w:tbl') {
            lines.push(...extractTableLines(inner, ctx, extraCtx));
          }
        }
      }
    }
  }

  // Materialize embedded raster images in document appearance order
  const relToIndex = new Map<string, number>();
  const pathToIndex = new Map<string, number>();
  for (const marker of inlineRelOrder) {
    const rId = marker.replace(/^__DOCX_IMG_REL__:|__$/g, '');
    if (relToIndex.has(rId)) continue;
    const targetPath = relMap.get(rId);
    if (!targetPath) continue;
    const existingIdx = pathToIndex.get(targetPath);
    if (existingIdx !== undefined) {
      relToIndex.set(rId, existingIdx);
      continue;
    }
    const mimeType = inferImageMimeFromPath(targetPath);
    if (!mimeType) continue;
    const zipEntry = zip.file(targetPath);
    if (!zipEntry) continue;
    try {
      const imgBytes = await zipEntry.async('uint8array');
      if (imgBytes.length > 0) {
        seenImagePaths.add(targetPath);
        const idx = embeddedImages.length + 1;
        relToIndex.set(rId, idx);
        pathToIndex.set(targetPath, idx);
        embeddedImages.push({
          index: idx,
          rId,
          targetPath,
          fileName: targetPath.split('/').pop() || `image_${idx}`,
          mimeType,
          bytes: imgBytes,
        });
      }
    } catch {
      // Skip unreadable embedded image
    }
  }

  // Append any unreferenced media files (e.g. headers/equations stored in word/media/)
  for (const entry of mediaFiles) {
    if (seenImagePaths.has(entry.name)) continue;
    const mimeType = inferImageMimeFromPath(entry.name);
    if (!mimeType) continue;
    try {
      const imgBytes = await entry.async('uint8array');
      if (imgBytes.length > 0) {
        seenImagePaths.add(entry.name);
        const idx = embeddedImages.length + 1;
        pathToIndex.set(entry.name, idx);
        embeddedImages.push({
          index: idx,
          rId: `media_${idx}`,
          targetPath: entry.name,
          fileName: entry.name.split('/').pop() || `image_${idx}`,
          mimeType,
          bytes: imgBytes,
        });
      }
    } catch {
      // Ignore
    }
  }

  const normalized: string[] = [];
  let emptyRun = 0;
  for (const rawLine of lines) {
    const hasTablePipe = rawLine.includes('|');
    const line = rawLine
      .replace(/__DOCX_IMG_REL__:(.+?)__/g, (_, rId: string) => {
        const imgIdx = relToIndex.get(rId);
        if (!imgIdx) return '';
        return hasTablePipe
          ? ` [HÌNH ẢNH MINH HỌA #${imgIdx}] `
          : `\n[HÌNH ẢNH MINH HỌA #${imgIdx}]\n`;
      })
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (line.trim() === '') {
      emptyRun += 1;
      if (emptyRun <= 1 && normalized.length > 0) {
        normalized.push('');
      }
    } else {
      emptyRun = 0;
      normalized.push(line);
    }
  }

  const joined = normalizePlainMathOutsideDelimiters(normalized.join('\n').trim());
  const isDetailedText =
    joined.trim().length >= 300 &&
    mediaCount === 0 &&
    oleObjectCount === 0 &&
    shapeCount === 0;

  return {
    text: joined,
    ommlCount,
    usedXmlParser: true,
    mediaCount,
    oleObjectCount,
    shapeCount,
    isDetailedText,
    embeddedImages,
  };
}
