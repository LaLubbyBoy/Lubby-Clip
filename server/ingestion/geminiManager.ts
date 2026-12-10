import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { GeminiManagerStatus } from '../../src/types.ts';
import { AsyncSemaphore, GEMINI_CACHE_DIR } from './security.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';
import { recordGeminiTelemetry } from './diagnostics.ts';

export class GeminiUnavailableError extends Error {
  readonly code: 'disabled' | 'no_api_key' | 'daily_quota' | 'rate_limited' | 'high_demand';
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    code: 'disabled' | 'no_api_key' | 'daily_quota' | 'rate_limited' | 'high_demand',
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'GeminiUnavailableError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface GeminiRequestOptions {
  cacheKey?: string;
  sourceId?: string;
  contents: unknown;
  systemInstruction?: string;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  timeoutMs?: number;
  maxPromptChars?: number;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

interface GeminiCacheEntry {
  text: string;
  model: string;
  createdAt: number;
  estimatedInputTokens: number;
}

const REQUEST_SEMAPHORE = new AsyncSemaphore(1);
const memoryCache = new Map<string, GeminiCacheEntry>();
const modelCooldownUntil = new Map<string, number>();

let queuedCount = 0;
let totalRequestsMade = 0;
let cacheHits = 0;
let totalInputTokensEstimated = 0;
let globalPausedUntil: number | null = null;
let globalPauseReason: string | null = null;
let dailyQuotaExhausted = false;

export function getGeminiApiKey(): string {
  return (process.env.GEMINI_API_KEY || '').trim();
}

export function isGeminiEnabledAndConfigured(): boolean {
  const settings = getLocalProcessingSettingsSync();
  return Boolean(settings.enableOptionalGeminiAnalysis && getGeminiApiKey());
}

export function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new GeminiUnavailableError(
      'Optional Gemini analysis is unavailable because no GEMINI_API_KEY is configured.',
      'no_api_key'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function parseRetryAfterMs(errText: string): number | null {
  const secMatch =
    errText.match(/retry in\s+([\d.]+)s/i) ||
    errText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (!secMatch?.[1]) return null;
  const secs = Number(secMatch[1]);
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return Math.ceil(secs * 1000);
}

function isRateLimitError(errText: string): boolean {
  return (
    errText.includes('429') ||
    errText.includes('RESOURCE_EXHAUSTED') ||
    errText.includes('Quota exceeded') ||
    errText.toLowerCase().includes('rate limit')
  );
}

function isDailyQuotaError(errText: string): boolean {
  const lower = errText.toLowerCase();
  if (
    errText.includes('GenerateRequestsPerDay') ||
    errText.includes('RequestsPerDay') ||
    lower.includes('per day') ||
    lower.includes('daily quota') ||
    lower.includes('daily limit') ||
    (lower.includes('billing') && isRateLimitError(errText))
  ) {
    return true;
  }
  const retryMs = parseRetryAfterMs(errText);
  return Boolean(retryMs && retryMs >= 300_000 && isRateLimitError(errText));
}

function isHighDemandError(errText: string): boolean {
  const lower = errText.toLowerCase();
  return (
    errText.includes('503') ||
    errText.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('spikes in demand') ||
    lower.includes('overloaded')
  );
}

function estimateTokens(contents: unknown, systemInstruction?: string): number {
  let chars = systemInstruction ? systemInstruction.length : 0;
  if (typeof contents === 'string') {
    chars += contents.length;
  } else {
    try {
      chars += JSON.stringify(contents).length;
    } catch {
      chars += 2000;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function clampOversizedContents(contents: unknown, maxChars: number): unknown {
  if (typeof contents === 'string') {
    return contents.length > maxChars
      ? `${contents.slice(0, maxChars)}\n[Truncated to prevent oversized prompt]`
      : contents;
  }
  if (contents && typeof contents === 'object' && 'parts' in contents && Array.isArray((contents as { parts: unknown[] }).parts)) {
    const parts = (contents as { parts: Array<Record<string, unknown>> }).parts;
    return {
      parts: parts.map((p) => {
        if (typeof p.text === 'string' && p.text.length > maxChars) {
          return {
            ...p,
            text: `${p.text.slice(0, maxChars)}\n[Truncated to prevent oversized prompt]`,
          };
        }
        return p;
      }),
    };
  }
  return contents;
}

function buildCacheHash(opts: GeminiRequestOptions): string {
  const payload = opts.cacheKey
    ? { v: 1, key: opts.cacheKey, sourceId: opts.sourceId || '' }
    : {
        v: 1,
        sourceId: opts.sourceId || '',
        systemInstruction: opts.systemInstruction || '',
        responseMimeType: opts.responseMimeType || '',
        responseSchema: opts.responseSchema || null,
        contents: opts.contents,
      };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function readCachedResponse(hash: string): Promise<GeminiCacheEntry | null> {
  const mem = memoryCache.get(hash);
  if (mem) return mem;
  const filePath = path.resolve(GEMINI_CACHE_DIR, `${hash}.json`);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as GeminiCacheEntry;
    if (parsed && typeof parsed.text === 'string' && parsed.text.length > 0) {
      memoryCache.set(hash, parsed);
      return parsed;
    }
  } catch {
    // ignore corrupt cache file
  }
  return null;
}

async function writeCachedResponse(hash: string, entry: GeminiCacheEntry): Promise<void> {
  memoryCache.set(hash, entry);
  if (memoryCache.size > 200) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
  const filePath = path.resolve(GEMINI_CACHE_DIR, `${hash}.json`);
  const tmpPath = `${filePath}.tmp`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(entry), 'utf8');
    await fsp.rename(tmpPath, filePath);
  } catch {
    await fsp.unlink(tmpPath).catch(() => {});
  }
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error('Job was cancelled.');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Job was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function checkPausedState(): void {
  if (globalPausedUntil && Date.now() < globalPausedUntil) {
    const remainingSec = Math.max(1, Math.ceil((globalPausedUntil - Date.now()) / 1000));
    throw new GeminiUnavailableError(
      globalPauseReason ||
        `Gemini API paused for ${remainingSec}s due to quota or rate limit.`,
      dailyQuotaExhausted ? 'daily_quota' : 'rate_limited',
      globalPausedUntil - Date.now()
    );
  }
  if (globalPausedUntil && Date.now() >= globalPausedUntil) {
    globalPausedUntil = null;
    globalPauseReason = null;
    dailyQuotaExhausted = false;
  }
}

export function resetGeminiPauseState(): void {
  globalPausedUntil = null;
  globalPauseReason = null;
  dailyQuotaExhausted = false;
  modelCooldownUntil.clear();
}

export function getGeminiManagerStatus(): GeminiManagerStatus {
  if (globalPausedUntil && Date.now() >= globalPausedUntil) {
    globalPausedUntil = null;
    globalPauseReason = null;
    dailyQuotaExhausted = false;
  }
  const settings = getLocalProcessingSettingsSync();
  return {
    apiKeyConfigured: Boolean(getGeminiApiKey()),
    enabled: Boolean(settings.enableOptionalGeminiAnalysis),
    activeRequests: REQUEST_SEMAPHORE.getActiveCount(),
    queuedRequests: queuedCount,
    maxConcurrent: REQUEST_SEMAPHORE.getMaxConcurrent(),
    totalRequestsMade,
    cacheHits,
    totalInputTokensEstimated,
    pausedUntil: globalPausedUntil,
    pauseReason: globalPauseReason,
    isDailyQuotaExhausted: dailyQuotaExhausted,
  };
}

/**
 * Centralized Gemini Request Manager:
 * - Enforces optional-Gemini user toggle & API key presence
 * - Checks in-memory + disk response cache before queueing
 * - Serializes requests via FIFO semaphore
 * - Tracks input token consumption & truncates oversized prompts
 * - Respects retryDelay with exponential backoff on short 429/503 errors
 * - Immediately trips circuit breaker without retrying when daily quota is exhausted
 */
export async function executeGeminiRequest(
  opts: GeminiRequestOptions
): Promise<{ text: string; cached: boolean; model: string; estimatedInputTokens: number }> {
  if (opts.signal?.aborted) {
    throw new Error('Job was cancelled.');
  }

  const settings = getLocalProcessingSettingsSync();
  if (!settings.enableOptionalGeminiAnalysis) {
    recordGeminiTelemetry({ status: 'disabled' });
    throw new GeminiUnavailableError(
      'Optional Gemini AI analysis is disabled in Local Processing Settings.',
      'disabled'
    );
  }

  const boundedContents = clampOversizedContents(
    opts.contents,
    opts.maxPromptChars ?? 48_000
  );
  const cacheHash = buildCacheHash({ ...opts, contents: boundedContents });

  if (!opts.bypassCache) {
    const cached = await readCachedResponse(cacheHash);
    if (cached) {
      cacheHits++;
      recordGeminiTelemetry({
        cacheHits: 1,
        estimatedTokens: cached.estimatedInputTokens,
        status: 'ok',
      });
      return {
        text: cached.text,
        cached: true,
        model: cached.model,
        estimatedInputTokens: cached.estimatedInputTokens,
      };
    }
  }

  if (!getGeminiApiKey()) {
    recordGeminiTelemetry({ status: 'disabled' });
    throw new GeminiUnavailableError(
      'No GEMINI_API_KEY configured; optional Gemini analysis skipped.',
      'no_api_key'
    );
  }

  try {
    checkPausedState();
  } catch (pauseErr) {
    recordGeminiTelemetry({
      status: dailyQuotaExhausted ? 'quota_exhausted' : 'paused',
    });
    throw pauseErr;
  }

  const estimatedInputTokens = estimateTokens(boundedContents, opts.systemInstruction);
  queuedCount++;
  const release = await REQUEST_SEMAPHORE.acquire(opts.signal).finally(() => {
    queuedCount = Math.max(0, queuedCount - 1);
  });

  try {
    // Re-check cache & pause after waiting in queue (deduplicates concurrent identical work)
    if (!opts.bypassCache) {
      const cachedAfterWait = await readCachedResponse(cacheHash);
      if (cachedAfterWait) {
        cacheHits++;
        recordGeminiTelemetry({
          cacheHits: 1,
          estimatedTokens: cachedAfterWait.estimatedInputTokens,
          status: 'ok',
        });
        return {
          text: cachedAfterWait.text,
          cached: true,
          model: cachedAfterWait.model,
          estimatedInputTokens: cachedAfterWait.estimatedInputTokens,
        };
      }
    }
    try {
      checkPausedState();
    } catch (pauseErr) {
      recordGeminiTelemetry({
        status: dailyQuotaExhausted ? 'quota_exhausted' : 'paused',
      });
      throw pauseErr;
    }

    const ai = createGeminiClient();
    const timeoutMs = opts.timeoutMs ?? 25_000;
    // Bounded fallback: 1 primary + at most 1 distinct fallback model (never retry saturated models)
    const attempts: Array<{ model: string; thinkingLevel: ThinkingLevel; backoffMs: number }> = [
      { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, backoffMs: 0 },
      { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, backoffMs: 400 },
    ];

    let lastErr: unknown = null;

    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      if ((modelCooldownUntil.get(attempt.model) || 0) > Date.now()) {
        continue;
      }
      if (i > 0 && attempt.backoffMs > 0) {
        await sleepWithSignal(attempt.backoffMs, opts.signal);
      }

      const config: Record<string, unknown> = {
        thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
      };
      if (opts.systemInstruction) config.systemInstruction = opts.systemInstruction;
      if (opts.responseMimeType) config.responseMimeType = opts.responseMimeType;
      if (opts.responseSchema) config.responseSchema = opts.responseSchema;

      totalRequestsMade++;
      totalInputTokensEstimated += estimatedInputTokens;
      recordGeminiTelemetry({ requests: 1, estimatedTokens: estimatedInputTokens });

      try {
        const response = await Promise.race([
          ai.models.generateContent({
            model: attempt.model,
            contents: boundedContents as Parameters<typeof ai.models.generateContent>[0]['contents'],
            config: config as Parameters<typeof ai.models.generateContent>[0]['config'],
          }),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('Gemini request timed out.')), timeoutMs)
          ),
        ]);

        const text = (response.text || '').trim();
        if (!text) {
          throw new Error('Gemini returned an empty response.');
        }

        await writeCachedResponse(cacheHash, {
          text,
          model: attempt.model,
          createdAt: Date.now(),
          estimatedInputTokens,
        });
        recordGeminiTelemetry({ status: 'ok' });

        return {
          text,
          cached: false,
          model: attempt.model,
          estimatedInputTokens,
        };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err || '');

        if (isDailyQuotaError(msg)) {
          dailyQuotaExhausted = true;
          const retryMs = parseRetryAfterMs(msg) ?? 6 * 60 * 60 * 1000;
          globalPausedUntil = Date.now() + Math.max(5 * 60 * 1000, retryMs);
          globalPauseReason =
            'Gemini API daily quota reached. Gemini requests paused; local processing continues.';
          recordGeminiTelemetry({ status: 'quota_exhausted' });
          throw new GeminiUnavailableError(
            globalPauseReason,
            'daily_quota',
            globalPausedUntil - Date.now()
          );
        }

        if (isRateLimitError(msg)) {
          const retryMs = Math.min(120_000, Math.max(10_000, parseRetryAfterMs(msg) ?? 30_000));
          modelCooldownUntil.set(attempt.model, Date.now() + retryMs);
          if (retryMs > 18_000) {
            globalPausedUntil = Date.now() + retryMs;
            globalPauseReason = `Gemini API rate-limited; requests paused for ${Math.ceil(retryMs / 1000)}s.`;
            recordGeminiTelemetry({ status: 'paused' });
            throw new GeminiUnavailableError(globalPauseReason, 'rate_limited', retryMs);
          }
          continue;
        }

        if (isHighDemandError(msg)) {
          // Fast-fail high demand: cool down saturated model for 45s immediately
          modelCooldownUntil.set(attempt.model, Date.now() + 45_000);
          continue;
        }

        if (msg.includes('404') || msg.includes('NOT_FOUND')) {
          modelCooldownUntil.set(attempt.model, Date.now() + 30 * 60 * 1000);
          continue;
        }

        if (msg.toLowerCase().includes('timed out')) {
          continue;
        }

        throw err;
      }
    }

    const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr || 'Gemini unavailable.');
    if (isHighDemandError(lastMsg) || !lastErr) {
      globalPausedUntil = Date.now() + 30_000;
      globalPauseReason =
        'Gemini models temporarily busy (high demand); paused 30s — continuing locally.';
      recordGeminiTelemetry({ status: 'high_demand' });
      throw new GeminiUnavailableError(globalPauseReason, 'high_demand', 30_000);
    }
    throw lastErr instanceof Error ? lastErr : new Error(lastMsg);
  } finally {
    release();
  }
}

export async function clearSourceGeminiCache(sourceId: string): Promise<void> {
  for (const [k, _v] of memoryCache.entries()) {
    if (k.includes(sourceId)) memoryCache.delete(k);
  }
}
