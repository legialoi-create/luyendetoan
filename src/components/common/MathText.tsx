import { useMemo } from 'react';
import katex from 'katex';
import { normalizePlainMathToLatex, tokenizeMathText } from '../../lib/mathRenderer.ts';

interface MathTextProps {
  text: string;
  className?: string;
  autoNormalize?: boolean;
}

function renderKatexHtml(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    return latex;
  }
}

/**
 * Renders Vietnamese prose mixed with inline ($...$) and display ($$...$$) LaTeX
 * math formulas using KaTeX (XSS-safe with trust: false).
 */
export function MathText({ text, className = '', autoNormalize = true }: MathTextProps) {
  const segments = useMemo(() => {
    const normalized = autoNormalize ? normalizePlainMathToLatex(text || '') : text || '';
    return tokenizeMathText(normalized);
  }, [text, autoNormalize]);

  if (!text) return null;

  return (
    <span className={`math-text-root ${className}`}>
      {segments.map((seg, idx) => {
        if (seg.type === 'text') {
          return (
            <span key={idx} className="whitespace-pre-wrap">
              {seg.content}
            </span>
          );
        }

        const html = renderKatexHtml(seg.content, seg.type === 'display');
        if (seg.type === 'display') {
          return (
            <span
              key={idx}
              className="block my-2 overflow-x-auto overflow-y-hidden text-center"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }

        return (
          <span
            key={idx}
            className="inline mx-0.5"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </span>
  );
}
