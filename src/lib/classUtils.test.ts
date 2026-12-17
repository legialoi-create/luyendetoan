import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getNextSelectedClassAfterChange,
  inferGradeLevelFromClassName,
  normalizeClassCode,
} from './classUtils.ts';

test('normalizeClassCode formats Vietnamese class names into valid Firestore IDs', () => {
  assert.equal(normalizeClassCode('7A5'), '7A5');
  assert.equal(normalizeClassCode('  Lớp 6a1  '), '6A1');
  assert.equal(normalizeClassCode('lop 9b2'), '9B2');
  assert.equal(normalizeClassCode('8/1'), '8-1');
  assert.equal(normalizeClassCode('7.5'), '7-5');
  assert.equal(normalizeClassCode('Lớp 6/2 '), '6-2');
  assert.equal(normalizeClassCode('a'), 'A');
});

test('inferGradeLevelFromClassName detects grades 6-9 accurately', () => {
  assert.equal(inferGradeLevelFromClassName('6A1'), 6);
  assert.equal(inferGradeLevelFromClassName('Lớp 7A5'), 7);
  assert.equal(inferGradeLevelFromClassName('8-2'), 8);
  assert.equal(inferGradeLevelFromClassName('9C'), 9);
  assert.equal(inferGradeLevelFromClassName('Chuyên Toán', 7), 7);
});

test('getNextSelectedClassAfterChange handles adding, deleting, and clearing all classes', () => {
  assert.equal(
    getNextSelectedClassAfterChange([{ name: '7A5' }, { name: '8A1' }], '7A5', '8A1'),
    '8A1'
  );
  assert.equal(
    getNextSelectedClassAfterChange([{ name: '7A5' }, { name: '8A1' }], '8A1'),
    '8A1'
  );
  // Selected class was deleted -> falls back to first remaining class
  assert.equal(
    getNextSelectedClassAfterChange([{ name: '8A1' }], '7A5'),
    '8A1'
  );
  // All classes deleted -> clears selection instead of keeping stale '7A5'
  assert.equal(getNextSelectedClassAfterChange([], '7A5'), '');
});
