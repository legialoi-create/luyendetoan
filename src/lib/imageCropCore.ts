export interface ContentCropBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  wasCropped: boolean;
}

/**
 * Computes a tight bounding box around handwritten / drawn content on a page photo,
 * trimming ONLY empty paper margins / blank background without downscaling resolution.
 *
 * Designed to tolerate uneven lighting/shadows and uniform blank notebook ruled lines
 * while reliably preserving faint pencil/pen strokes with generous safety padding.
 */
export function computeContentCropBounds(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): ContentCropBounds {
  const fullResult: ContentCropBounds = {
    x: 0,
    y: 0,
    width,
    height,
    wasCropped: false,
  };

  if (width < 120 || height < 120 || rgba.length < width * height * 4) {
    return fullResult;
  }

  // 1. Estimate local paper brightness on a coarse grid (~32x32 cells) using 75th-percentile luma
  //    so shadowed edges of notebook paper don't look like ink.
  const gridCols = Math.max(8, Math.min(36, Math.round(width / 48)));
  const gridRows = Math.max(8, Math.min(36, Math.round(height / 48)));
  const cellW = width / gridCols;
  const cellH = height / gridRows;
  const cellBg = new Float32Array(gridCols * gridRows);

  const lumaAt = (px: number, py: number): number => {
    const idx = (py * width + px) * 4;
    return 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
  };

  for (let gr = 0; gr < gridRows; gr++) {
    const y0 = Math.floor(gr * cellH);
    const y1 = Math.min(height - 1, Math.floor((gr + 1) * cellH) - 1);
    for (let gc = 0; gc < gridCols; gc++) {
      const x0 = Math.floor(gc * cellW);
      const x1 = Math.min(width - 1, Math.floor((gc + 1) * cellW) - 1);
      const samples: number[] = [];
      for (let sy = 0; sy < 5; sy++) {
        const py = Math.min(height - 1, y0 + Math.round(((y1 - y0) * (sy + 0.5)) / 5));
        for (let sx = 0; sx < 5; sx++) {
          const px = Math.min(width - 1, x0 + Math.round(((x1 - x0) * (sx + 0.5)) / 5));
          samples.push(lumaAt(px, py));
        }
      }
      samples.sort((a, b) => a - b);
      // 80th percentile approximates clean paper luminance inside the cell
      cellBg[gr * gridCols + gc] = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.8))];
    }
  }

  // Smooth local paper brightness with 3x3 max/average blend so dense handwriting blocks inherit paper tone
  const smoothBg = new Float32Array(gridCols * gridRows);
  for (let gr = 0; gr < gridRows; gr++) {
    for (let gc = 0; gc < gridCols; gc++) {
      let maxVal = 0;
      let sumVal = 0;
      let count = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = gr + dr;
          const nc = gc + dc;
          if (nr >= 0 && nr < gridRows && nc >= 0 && nc < gridCols) {
            const v = cellBg[nr * gridCols + nc];
            if (v > maxVal) maxVal = v;
            sumVal += v;
            count++;
          }
        }
      }
      smoothBg[gr * gridCols + gc] = 0.65 * maxVal + 0.35 * (sumVal / Math.max(1, count));
    }
  }

  // 2. Scan pixels (stride 2 on high-res photos > 1.2MP for fast <20ms execution)
  const stride = width * height > 1_200_000 ? 2 : 1;
  const edgeGap = Math.max(2, Math.round(Math.min(width, height) / 360));
  const rowCounts = new Int32Array(height);
  const colCounts = new Int32Array(width);

  for (let y = edgeGap; y < height - edgeGap; y += stride) {
    const gr = Math.min(gridRows - 1, Math.floor(y / cellH));
    for (let x = edgeGap; x < width - edgeGap; x += stride) {
      const gc = Math.min(gridCols - 1, Math.floor(x / cellW));
      const bg = smoothBg[gr * gridCols + gc];

      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const darkness = bg - luma;

      if (darkness < 14) continue;

      const lRight = lumaAt(x + edgeGap, y);
      const lLeft = lumaAt(x - edgeGap, y);
      const hContrast = Math.max(Math.abs(lRight - luma), Math.abs(lLeft - luma));

      // Strong ink darkness, colored pen ink (blue/red), or sharp horizontal stroke contrast
      // (uniform horizontal notebook ruled lines have hContrast ~ 0 and darkness < 38, so they're ignored)
      const isPenChroma = (b - r >= 22 || r - g >= 26) && darkness >= 16;
      const isStroke = hContrast >= 18 && darkness >= 15;
      const isDeepInk = darkness >= 48;

      if (isStroke || isDeepInk || isPenChroma) {
        rowCounts[y] += stride;
        colCounts[x] += stride;
      }
    }
  }

  // 3. Band-sum rows and columns to suppress single-pixel noise & thin isolated margin lines
  const bandRadius = Math.max(3, Math.round(Math.min(width, height) / 220));
  const minRowScore = Math.max(8, Math.round(width * 0.004));
  const minColScore = Math.max(8, Math.round(height * 0.004));

  let top = -1;
  let bottom = -1;
  let left = -1;
  let right = -1;

  for (let y = 0; y < height; y++) {
    let bandSum = 0;
    const yStart = Math.max(0, y - bandRadius);
    const yEnd = Math.min(height - 1, y + bandRadius);
    for (let k = yStart; k <= yEnd; k++) bandSum += rowCounts[k];
    if (bandSum >= minRowScore) {
      if (top === -1) top = y;
      bottom = y;
    }
  }

  for (let x = 0; x < width; x++) {
    let bandSum = 0;
    const xStart = Math.max(0, x - bandRadius);
    const xEnd = Math.min(width - 1, x + bandRadius);
    for (let k = xStart; k <= xEnd; k++) bandSum += colCounts[k];
    if (bandSum >= minColScore) {
      if (left === -1) left = x;
      right = x;
    }
  }

  if (top === -1 || bottom === -1 || left === -1 || right === -1) {
    return fullResult;
  }

  // 4. Add generous safety padding so edge strokes / exponents / subscripts are never clipped
  const padX = Math.max(28, Math.round(width * 0.035));
  const padY = Math.max(28, Math.round(height * 0.035));

  const cropX = Math.max(0, left - padX);
  const cropY = Math.max(0, top - padY);
  const cropRight = Math.min(width, right + padX + 1);
  const cropBottom = Math.min(height, bottom + padY + 1);
  const cropW = cropRight - cropX;
  const cropH = cropBottom - cropY;

  if (cropW < 80 || cropH < 60) {
    return fullResult;
  }

  // If virtually the whole image already contains content, keep original unmodified
  if (cropW >= width * 0.94 && cropH >= height * 0.94) {
    return fullResult;
  }

  return {
    x: cropX,
    y: cropY,
    width: cropW,
    height: cropH,
    wasCropped: true,
  };
}

/**
 * Detects whether a handwritten paper page was photographed sideways (rotated ±90°)
 * by comparing horizontal vs vertical stroke-band periodicity and ruled-line direction.
 * Returns 0 if already upright (conservative to avoid false rotation),
 * 90 if rotated 90° counter-clockwise (needs +90° clockwise rotation to stand upright),
 * or 270 if rotated 90° clockwise (needs 270° clockwise / -90° rotation).
 */
export function detectSidewaysRotationAngle(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): 0 | 90 | 270 {
  if (width < 120 || height < 120 || rgba.length < width * height * 4) {
    return 0;
  }

  const stride = width * height > 900_000 ? 2 : 1;
  const edgeGap = Math.max(2, Math.round(Math.min(width, height) / 300));

  const rowStroke = new Float32Array(height);
  const colStroke = new Float32Array(width);
  let leftHalfInk = 0;
  let rightHalfInk = 0;
  let totalInkSamples = 0;

  // Estimate global bright paper level cheaply from sampled border/center points
  let bgSum = 0;
  let bgN = 0;
  for (let sy = 1; sy <= 9; sy++) {
    const py = Math.min(height - 1, Math.floor((height * sy) / 10));
    for (let sx = 1; sx <= 9; sx++) {
      const px = Math.min(width - 1, Math.floor((width * sx) / 10));
      const idx = (py * width + px) * 4;
      const l = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      bgSum += l;
      bgN++;
    }
  }
  const approxBg = bgN > 0 ? bgSum / bgN : 230;
  const lumaThreshold = Math.max(120, approxBg - 22);

  for (let y = edgeGap; y < height - edgeGap; y += stride) {
    for (let x = edgeGap; x < width - edgeGap; x += stride) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;

      const idxR = (y * width + (x + edgeGap)) * 4;
      const idxD = ((y + edgeGap) * width + x) * 4;
      const lR = 0.299 * rgba[idxR] + 0.587 * rgba[idxR + 1] + 0.114 * rgba[idxR + 2];
      const lD = 0.299 * rgba[idxD] + 0.587 * rgba[idxD + 1] + 0.114 * rgba[idxD + 2];

      const isInk = luma < lumaThreshold || b - r >= 22 || r - g >= 26;
      if (isInk) {
        rowStroke[y] += 1;
        colStroke[x] += 1;
        totalInkSamples++;
        if (x < width * 0.48) leftHalfInk++;
        else if (x > width * 0.52) rightHalfInk++;
      } else if (Math.abs(lR - luma) >= 18) {
        rowStroke[y] += 0.5;
      } else if (Math.abs(lD - luma) >= 18) {
        colStroke[x] += 0.5;
      }
    }
  }

  if (totalInkSamples < 60) {
    return 0;
  }

  // Smooth row and column projections over line-thickness window to measure line-band contrast
  const smoothStats = (arr: Float32Array, len: number): { cv: number } => {
    const win = Math.max(2, Math.round(len / 140));
    const vals: number[] = [];
    for (let i = win; i < len - win; i += Math.max(1, stride)) {
      let s = 0;
      for (let k = -win; k <= win; k++) s += arr[i + k];
      vals.push(s / (2 * win + 1));
    }
    if (vals.length === 0) return { cv: 0 };
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    if (mean <= 0.05) return { cv: 0 };
    let varSum = 0;
    for (const v of vals) {
      const d = v - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / vals.length);
    return { cv: std / mean };
  };

  const rowCv = smoothStats(rowStroke, height).cv;
  const colCv = smoothStats(colStroke, width).cv;

  const isLandscape = width > height * 1.12;
  const isStronglySideways = colCv > rowCv * 1.45 && colCv >= 0.45;
  const isLandscapeSideways = isLandscape && colCv > rowCv * 1.2 && colCv >= 0.35;

  if (!isStronglySideways && !isLandscapeSideways) {
    return 0;
  }

  // Choose +90° (left edge becomes top) vs 270° (right edge becomes top):
  // Student writing normally starts from top down, so top half tends to hold more ink than bottom half.
  if (rightHalfInk > leftHalfInk * 1.2) {
    return 270;
  }
  return 90;
}
