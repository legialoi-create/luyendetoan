export type MathSegment =
  | { type: 'text'; content: string }
  | { type: 'inline'; content: string }
  | { type: 'display'; content: string };

/**
 * Splits text containing LaTeX math delimiters ($$...$$ display and $...$ inline)
 * into ordered segments for KaTeX rendering without mangling Vietnamese prose,
 * decimal scores (e.g. 8,5 điểm), dates (e.g. 15/12/2026), or escaped \$.
 */
export function tokenizeMathText(input: string): MathSegment[] {
  if (!input) return [];

  const segments: MathSegment[] = [];
  let textBuf = '';
  let i = 0;
  const n = input.length;

  const flushText = () => {
    if (textBuf.length > 0) {
      segments.push({ type: 'text', content: textBuf });
      textBuf = '';
    }
  };

  while (i < n) {
    const ch = input[i];

    // Preserve escaped \$ as literal $
    if (ch === '\\' && i + 1 < n && input[i + 1] === '$') {
      textBuf += '$';
      i += 2;
      continue;
    }

    if (ch === '$') {
      const isDisplay = i + 1 < n && input[i + 1] === '$';
      if (isDisplay) {
        const closeIdx = findClosingDelimiter(input, i + 2, '$$', true);
        if (closeIdx !== -1) {
          const inner = input.slice(i + 2, closeIdx).trim();
          if (inner.length > 0) {
            flushText();
            segments.push({ type: 'display', content: inner });
            i = closeIdx + 2;
            continue;
          }
        }
      } else {
        const closeIdx = findClosingDelimiter(input, i + 1, '$', false);
        if (closeIdx !== -1) {
          const inner = input.slice(i + 1, closeIdx);
          // Avoid false positives on two distant currency amounts on separate sentences
          const trimmed = inner.trim();
          if (trimmed.length > 0 && !/^\s*$/.test(inner)) {
            flushText();
            segments.push({ type: 'inline', content: trimmed });
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    textBuf += ch;
    i += 1;
  }

  flushText();
  return segments;
}

function findClosingDelimiter(
  str: string,
  startIdx: number,
  delim: '$' | '$$',
  allowNewline: boolean
): number {
  let i = startIdx;
  const n = str.length;
  while (i < n) {
    const ch = str[i];
    if (!allowNewline && (ch === '\n' || ch === '\r')) {
      return -1;
    }
    if (ch === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }
    if (delim === '$$') {
      if (ch === '$' && i + 1 < n && str[i + 1] === '$') {
        return i;
      }
    } else if (ch === '$') {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Normalizes stray Unicode math symbols or unwrapped LaTeX fragments outside existing
 * $...$ / $$...$$ blocks so manually typed or legacy imported math renders cleanly.
 */
export function normalizePlainMathToLatex(input: string): string {
  if (!input) return '';
  const tokens = tokenizeMathText(input);
  return tokens
    .map((seg) => {
      if (seg.type === 'inline') return `$${seg.content}$`;
      if (seg.type === 'display') return `$$${seg.content}$$`;

      let s = seg.content;
      // Wrap standalone LaTeX commands accidentally left outside $...$ (e.g., \frac{1}{2}, \widehat{ABC}, \sqrt{x})
      s = s.replace(
        /(\\(?:frac|sqrt|widehat|overrightarrow|overline|triangle|angle|perp|parallel|le|ge|ne|approx|pm|times|div|cdot|infty|pi)\b(?:\s*(?:\[[^\]]*\]|\{[^{}]*\}))*)/g,
        (match) => `$${match.trim()}$`
      );
      // Clear Unicode math symbols outside delimiters
      s = s.replace(/√\(([^()\n]+)\)/g, (_, inner: string) => `$\\sqrt{${inner.trim()}}$`);
      s = s.replace(/√([A-Za-z0-9]+)/g, (_, inner: string) => `$\\sqrt{${inner}}$`);
      s = s.replace(/△\s*([A-Z]{3})/g, '$\\triangle $1$');
      s = s.replace(/∠\s*([A-Z]{3})/g, '$\\widehat{$1}$');
      return s;
    })
    .join('');
}
