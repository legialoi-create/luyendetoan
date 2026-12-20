import type { GoogleGenAI } from '@google/genai';

/**
 * Ordered list of recommended FREE-tier Gemini text/multimodal models.
 * Latest flagship free model first (`gemini-helium`), never includes paid-only
 * or deprecated/retiring models.
 */
export const DEFAULT_FREE_GEMINI_MODELS = [
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
] as const;

const PAID_OR_DISALLOWED_PATTERN =
  /(^|[-_])(carbon|neon|argon|pro|image|imagen|banana|omni|veo|genie|lyria|tts|transcribe|live|embedding|decision|deep-research|1\.5|2\.0)([-_]|$)/i;

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

let cachedModels: string[] = [...DEFAULT_FREE_GEMINI_MODELS];
let cachedAtMs = 0;
let activeFreeModel: string = DEFAULT_FREE_GEMINI_MODELS[0];

export function getActiveFreeModelLabel(): string {
  return activeFreeModel;
}

function isAllowedFreeTextModel(modelId: string): boolean {
  const clean = modelId.replace(/^models\//, '').trim();
  if (!clean || !clean.startsWith('gemini-')) return false;
  return !PAID_OR_DISALLOWED_PATTERN.test(clean);
}

/**
 * Checks whether an upstream Gemini error warrants falling back to the next
 * free-tier model candidate (404 not found, 429 quota/rate limit, 503 overload).
 */
export function isModelFallbackableError(err: unknown): boolean {
  const raw = err as { status?: number; code?: number; message?: string } | null;
  const status = Number(raw?.status ?? raw?.code ?? 0);
  if (status === 404 || status === 429 || status === 503) return true;
  const msg = String(err instanceof Error ? err.message : raw?.message || err || '');
  return /\b(404|429|503)\b|NOT_FOUND|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|not supported|model.*not found/i.test(
    msg
  );
}

async function discoverLatestFreeModels(ai: GoogleGenAI): Promise<string[]> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const listPromise = (async () => {
      const modelsApi = ai.models as unknown as {
        list?: (opts?: { config?: { abortSignal?: AbortSignal } }) => Promise<AsyncIterable<{ name?: string; supportedActions?: string[] }>>;
      };
      if (typeof modelsApi?.list !== 'function') return [];
      const pager = await modelsApi.list(
        controller ? { config: { abortSignal: controller.signal } } : undefined
      );
      const discovered: string[] = [];
      for await (const item of pager) {
        const rawName = String(item?.name || '').replace(/^models\//, '').trim();
        if (!isAllowedFreeTextModel(rawName)) continue;
        // Skip models that do not support text generation when actions metadata is present
        if (
          Array.isArray(item?.supportedActions) &&
          item.supportedActions.length > 0 &&
          !item.supportedActions.some((a) => /generateContent|interaction/i.test(a))
        ) {
          continue;
        }
        discovered.push(rawName);
      }
      return discovered;
    })();

    const timeoutPromise = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => {
        controller?.abort();
        resolve([]);
      }, 3000);
    });

    const available = await Promise.race([listPromise, timeoutPromise]);
    if (available.length === 0) return [...DEFAULT_FREE_GEMINI_MODELS];

    const availableSet = new Set(available);
    // Always prioritize our vetted newest free-tier models first if listed as available.
    const ranked: string[] = [];
    for (const preferred of DEFAULT_FREE_GEMINI_MODELS) {
      if (availableSet.has(preferred)) ranked.push(preferred);
    }
    // Keep remaining vetted defaults at the end in case the list endpoint omits an alias.
    for (const preferred of DEFAULT_FREE_GEMINI_MODELS) {
      if (!ranked.includes(preferred)) ranked.push(preferred);
    }
    return ranked;
  } catch {
    return [...DEFAULT_FREE_GEMINI_MODELS];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getFreeGeminiModelCandidates(ai?: GoogleGenAI): Promise<string[]> {
  const envOverride = (process.env.GEMINI_FREE_MODEL || '').replace(/^models\//, '').trim();
  const baseList: string[] = [];

  if (envOverride && isAllowedFreeTextModel(envOverride)) {
    baseList.push(envOverride);
  }

  const now = Date.now();
  if (ai && now - cachedAtMs > CACHE_TTL_MS) {
    cachedModels = await discoverLatestFreeModels(ai);
    cachedAtMs = now;
    if (cachedModels[0]) activeFreeModel = cachedModels[0];
  }

  for (const m of cachedModels) {
    if (!baseList.includes(m)) baseList.push(m);
  }
  return baseList.length > 0 ? baseList : [...DEFAULT_FREE_GEMINI_MODELS];
}

/**
 * Executes a Gemini request against the latest available FREE-tier model
 * (defaulting to `gemini-helium`) and automatically falls back down the free-tier
 * candidate list (`gemini-helium` -> `gemini-3.5-flash-lite` -> `gemini-4-hydrogen`)
 * when a model returns 404, 429, or 503.
 */
export async function runWithFreeGeminiModel<T>(
  ai: GoogleGenAI,
  fn: (model: string) => Promise<T>,
  options?: { maxCandidates?: number }
): Promise<{ result: T; model: string }> {
  const candidates = await getFreeGeminiModelCandidates(ai);
  const maxTry = Math.max(1, options?.maxCandidates ?? candidates.length);
  const list = candidates.slice(0, maxTry);

  let lastErr: unknown;
  for (let i = 0; i < list.length; i += 1) {
    const model = list[i];
    try {
      const result = await fn(model);
      activeFreeModel = model;
      return { result, model };
    } catch (err) {
      lastErr = err;
      const canTryNext = i < list.length - 1 && isModelFallbackableError(err);
      if (canTryNext) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error('Không tìm thấy mô hình AI miễn phí khả dụng.');
}
