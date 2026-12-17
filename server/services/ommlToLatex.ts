import {
  extractTextWithOmmlFromDocxBytes,
  normalizePlainMathOutsideDelimiters,
  ommlNodeToLatex,
  type OrderedXmlNode,
} from '../../src/lib/ommlCore.js';

export {
  extractTextWithOmmlFromDocxBytes,
  normalizePlainMathOutsideDelimiters,
  ommlNodeToLatex,
  type OrderedXmlNode,
};

/**
 * Node Buffer convenience wrapper around extractTextWithOmmlFromDocxBytes.
 */
export async function extractTextWithOmmlFromDocxBuffer(buffer: Buffer): Promise<{
  text: string;
  ommlCount: number;
  usedXmlParser: boolean;
}> {
  return extractTextWithOmmlFromDocxBytes(buffer);
}
