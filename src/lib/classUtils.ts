import type { ClassInfo } from '../types.ts';

export function inferGradeLevelFromClassName(name: string, fallback = 7): number {
  const match = String(name || '')
    .trim()
    .replace(/^l[ớo]p\s+/i, '')
    .match(/^([6-9])/);
  return match ? Number(match[1]) : fallback;
}

export function normalizeClassCode(raw: string): string {
  return raw
    .trim()
    .replace(/^l[ớo]p\s+/i, '')
    .replace(/[/\\.]+/g, '-')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function getNextSelectedClassAfterChange(
  classes: ReadonlyArray<Pick<ClassInfo, 'name'>>,
  currentSelected: string,
  preferred?: string | null
): string {
  if (classes.length === 0) return '';
  if (preferred && classes.some((c) => c.name === preferred)) {
    return preferred;
  }
  if (currentSelected && classes.some((c) => c.name === currentSelected)) {
    return currentSelected;
  }
  return classes[0].name;
}
