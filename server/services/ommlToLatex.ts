import {
  extractTextWithOmmlFromDocxBytes,
  normalizePlainMathOutsideDelimiters,
  ommlNodeToLatex,
  type DocxEmbeddedImage,
  type DocxExtractionResult,
  type OrderedXmlNode,
} from '../../src/lib/ommlCore.js';

export {
  extractTextWithOmmlFromDocxBytes,
  normalizePlainMathOutsideDelimiters,
  ommlNodeToLatex,
  type DocxEmbeddedImage,
  type DocxExtractionResult,
  type OrderedXmlNode,
};

/**
 * Node Buffer convenience wrapper around extractTextWithOmmlFromDocxBytes.
 */
export async function extractTextWithOmmlFromDocxBuffer(
  buffer: Buffer
): Promise<DocxExtractionResult> {
  return extractTextWithOmmlFromDocxBytes(buffer);
}
