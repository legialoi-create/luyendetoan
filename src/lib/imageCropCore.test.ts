import test from 'node:test';
import assert from 'node:assert/strict';
import { computeContentCropBounds, detectSidewaysRotationAngle } from './imageCropCore.ts';

function createBlankPageRgba(width: number, height: number, bg = 246): Uint8ClampedArray {
  const arr = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const off = i * 4;
    arr[off] = bg;
    arr[off + 1] = bg;
    arr[off + 2] = bg;
    arr[off + 3] = 255;
  }
  return arr;
}

function drawRect(
  rgba: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number
) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const off = (y * width + x) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
    }
  }
}

test('computeContentCropBounds trims wide blank margins while keeping generous safety padding around strokes', () => {
  const W = 800;
  const H = 1000;
  const rgba = createBlankPageRgba(W, H, 248);

  // Add subtle horizontal ruled lines across the entire blank paper (contrast ~20)
  for (let y = 60; y < H; y += 40) {
    drawRect(rgba, W, 0, y, W, 1, 224, 226, 232);
  }

  // Draw simulated blue ink math handwriting strictly inside [220..580, 300..520]
  for (let row = 0; row < 5; row++) {
    const baseY = 310 + row * 45;
    for (let col = 0; col < 14; col++) {
      drawRect(rgba, W, 230 + col * 24, baseY, 12, 16, 20, 50, 155);
    }
  }

  const bounds = computeContentCropBounds(rgba, W, H);
  assert.equal(bounds.wasCropped, true);
  // Must completely encompass the handwriting region [230..566, 310..506]
  assert.ok(bounds.x <= 220, `expected crop.x (${bounds.x}) <= 220`);
  assert.ok(bounds.y <= 300, `expected crop.y (${bounds.y}) <= 300`);
  assert.ok(bounds.x + bounds.width >= 566, `expected right >= 566, got ${bounds.x + bounds.width}`);
  assert.ok(bounds.y + bounds.height >= 506, `expected bottom >= 506, got ${bounds.y + bounds.height}`);
  // Must have trimmed significant empty top/bottom/left/right margins
  assert.ok(bounds.x >= 100, `expected left margin trimmed, got crop.x=${bounds.x}`);
  assert.ok(bounds.y >= 150, `expected top margin trimmed, got crop.y=${bounds.y}`);
  assert.ok(bounds.height < 500, `expected blank bottom trimmed, got height=${bounds.height}`);
});

test('computeContentCropBounds leaves completely blank or already full pages uncropped', () => {
  const W = 600;
  const H = 800;
  const blank = createBlankPageRgba(W, H, 245);
  const resBlank = computeContentCropBounds(blank, W, H);
  assert.equal(resBlank.wasCropped, false);
  assert.equal(resBlank.width, W);
  assert.equal(resBlank.height, H);
});

test('detectSidewaysRotationAngle keeps upright horizontal text at 0 and rotates sideways 90-degree pages', () => {
  // 1. Upright portrait page with horizontal lines of writing
  const uprightW = 600;
  const uprightH = 800;
  const upright = createBlankPageRgba(uprightW, uprightH, 248);
  for (let line = 0; line < 8; line++) {
    const y = 90 + line * 64;
    for (let ch = 0; ch < 16; ch++) {
      drawRect(upright, uprightW, 70 + ch * 26, y, 12, 16, 20, 45, 140);
    }
  }
  assert.equal(detectSidewaysRotationAngle(upright, uprightW, uprightH), 0);

  // 2. Landscape photo shot sideways (vertical lines of writing concentrated on left side = top of page)
  const sideW = 800;
  const sideH = 600;
  const sideways = createBlankPageRgba(sideW, sideH, 248);
  for (let line = 0; line < 5; line++) {
    const x = 90 + line * 64;
    for (let ch = 0; ch < 16; ch++) {
      drawRect(sideways, sideW, x, 70 + ch * 26, 16, 12, 20, 45, 140);
    }
  }
  assert.equal(detectSidewaysRotationAngle(sideways, sideW, sideH), 90);
});
