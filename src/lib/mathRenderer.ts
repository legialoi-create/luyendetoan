export type MathSegment =
  | { type: 'text'; content: string }
  | { type: 'inline'; content: string }
  | { type: 'display'; content: string }
  | { type: 'image'; alt: string; url: string }
  | { type: 'imagePlaceholder'; index: string };

export function isSafeExamImageUrl(raw: string | null | undefined): boolean {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[A-Za-z0-9+/=]+$/i.test(s)) {
    return true;
  }
  if (s.startsWith('/') && !s.startsWith('//')) {
    return true;
  }
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const FIGURE_NOTE_START_RE =
  /^\[(?:Hình\s*(?:vẽ|minh\s*h[oọ]a)|Mô\s*tả\s*hình(?:\s*vẽ)?)\s*:/i;

/**
 * Removes AI-generated figure description annotations such as `[Hình vẽ: ...]`
 * from rendered display text while preserving real images, math formulas,
 * and nested brackets (e.g. `$[0; 1]$`) cleanly.
 */
export function stripFigureDescriptionNotes(input: string): string {
  if (!input || input.indexOf('[') === -1) return input || '';

  let out = '';
  let i = 0;
  const n = input.length;

  while (i < n) {
    // Preserve Markdown image tags verbatim (never strip inside alt/url)
    if (input[i] === '!') {
      const mdMatch = input.slice(i).match(/^!\s*\[[^\]]*\]\s*\(\s*[^\s)]+\s*\)/);
      if (mdMatch) {
        out += mdMatch[0];
        i += mdMatch[0].length;
        continue;
      }
    }

    // Preserve HTML img tags verbatim
    if (input[i] === '<' && /^<img\b/i.test(input.slice(i, i + 6))) {
      const closeIdx = input.indexOf('>', i);
      if (closeIdx !== -1) {
        out += input.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
    }

    if (input[i] === '[') {
      const probe = input.slice(i, i + 40);
      if (FIGURE_NOTE_START_RE.test(probe)) {
        const limit = Math.min(n, i + 2000);
        let depth = 1;
        let j = i + 1;
        while (j < limit && depth > 0) {
          if (input[j] === '\\' && j + 1 < limit) {
            j += 2;
            continue;
          }
          if (input[j] === '[') depth += 1;
          else if (input[j] === ']') depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const prevChar = out.length > 0 ? out[out.length - 1] : '';
          // Consume trailing horizontal spaces and a single newline if the note sat on its own line
          let k = j;
          while (k < n && (input[k] === ' ' || input[k] === '\t')) k += 1;
          const startedAtLine = prevChar === '' || prevChar === '\n' || prevChar === '\r';
          if (startedAtLine && k < n && (input[k] === '\n' || input[k] === '\r')) {
            if (input[k] === '\r' && input[k + 1] === '\n') k += 2;
            else k += 1;
          } else if (!startedAtLine && prevChar === ' ' && k < n && input[k] === ' ') {
            out = out.slice(0, -1);
          }
          i = k;
          continue;
        }
      }
    }

    out += input[i];
    i += 1;
  }

  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function isLikelyImageUrl(raw: string | null | undefined): boolean {
  const s = String(raw || '').trim();
  if (!isSafeExamImageUrl(s)) return false;
  if (/^data:image\//i.test(s)) return true;
  if (/^\/api\/storage\/gdrive-image\?/i.test(s)) return true;
  if (/^https?:\/\/lh3\.googleusercontent\.com\/d\//i.test(s)) return true;
  if (/^https?:\/\/drive\.google\.com\/(?:uc\?|file\/d\/)/i.test(s)) return true;
  if (/\.(?:png|jpe?g|webp|gif|bmp)(?:\?|$|#)/i.test(s)) return true;
  return false;
}

const IMAGE_OR_PLACEHOLDER_RE =
  /!\s*\[([^\]]*)\]\s*\(\s*([^\s)]+)\s*\)|<img\b[^>]*?\bsrc=(?:"([^"]+)"|'([^']+)')[^>]*>|\[([^\]]+)\]\s*\(\s*(\/api\/storage\/gdrive-image\?[^\s)]+|https?:\/\/lh3\.googleusercontent\.com\/d\/[^\s)]+|data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[A-Za-z0-9+/=]+|https?:\/\/[^\s)]+\.(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s)]*)?)\s*\)|(\/api\/storage\/gdrive-image\?[^\s)<>"']+|https?:\/\/lh3\.googleusercontent\.com\/d\/[^\s)<>"']+|https?:\/\/[^\s)<>"']+\.(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s)<>"']*)?)|\[HÌNH\s+ẢNH\s+MINH\s+HỌA\s*#\s*(\d+)\]/gi;

function extractImgAlt(tag: string): string {
  const m = tag.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
  return (m?.[1] ?? m?.[2] ?? '').trim();
}

function tokenizeMathOnly(input: string): MathSegment[] {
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

/**
 * Splits text containing Markdown/HTML exam images, bare Drive/image URLs,
 * [HÌNH ẢNH MINH HỌA #N] markers, and LaTeX math delimiters ($$...$$ and $...$)
 * into ordered segments so image URLs are never mangled by math tokenization.
 */
export function tokenizeMathText(input: string): MathSegment[] {
  if (!input) return [];

  const segments: MathSegment[] = [];
  IMAGE_OR_PLACEHOLDER_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = IMAGE_OR_PLACEHOLDER_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push(...tokenizeMathOnly(input.slice(lastIndex, match.index)));
    }

    const mdAlt = match[1];
    const mdUrl = match[2];
    const htmlUrl = match[3] || match[4];
    const linkAlt = match[5];
    const linkImgUrl = match[6];
    const bareImgUrl = match[7];
    const placeholderIdx = match[8];

    if (mdUrl !== undefined) {
      if (isSafeExamImageUrl(mdUrl)) {
        segments.push({
          type: 'image',
          alt: (mdAlt || '').trim() || 'Hình minh họa đề thi',
          url: mdUrl.trim(),
        });
      }
    } else if (htmlUrl !== undefined) {
      if (isSafeExamImageUrl(htmlUrl)) {
        segments.push({
          type: 'image',
          alt: extractImgAlt(match[0]) || 'Hình minh họa đề thi',
          url: htmlUrl.trim(),
        });
      }
    } else if (linkImgUrl !== undefined) {
      if (isLikelyImageUrl(linkImgUrl)) {
        segments.push({
          type: 'image',
          alt: (linkAlt || '').trim() || 'Hình minh họa đề thi',
          url: linkImgUrl.trim(),
        });
      }
    } else if (bareImgUrl !== undefined) {
      // Strip trailing punctuation like "." or "," accidentally stuck to a bare URL
      const cleanedUrl = bareImgUrl.replace(/[.,;:]+$/, '');
      const trailingPunct = bareImgUrl.slice(cleanedUrl.length);
      if (isLikelyImageUrl(cleanedUrl)) {
        segments.push({
          type: 'image',
          alt: 'Hình minh họa đề thi',
          url: cleanedUrl.trim(),
        });
        if (trailingPunct) {
          segments.push({ type: 'text', content: trailingPunct });
        }
      } else {
        segments.push({ type: 'text', content: bareImgUrl });
      }
    } else if (placeholderIdx !== undefined) {
      segments.push({ type: 'imagePlaceholder', index: placeholderIdx });
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    segments.push(...tokenizeMathOnly(input.slice(lastIndex)));
  }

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
 * $...$ / $$...$$ blocks and image tags so manually typed or legacy imported math renders cleanly.
 */
export function normalizePlainMathToLatex(input: string): string {
  if (!input) return '';
  const tokens = tokenizeMathText(input);
  return tokens
    .map((seg) => {
      if (seg.type === 'inline') return `$${seg.content}$`;
      if (seg.type === 'display') return `$$${seg.content}$$`;
      if (seg.type === 'image') return `![${seg.alt}](${seg.url})`;
      if (seg.type === 'imagePlaceholder') return `[HÌNH ẢNH MINH HỌA #${seg.index}]`;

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
