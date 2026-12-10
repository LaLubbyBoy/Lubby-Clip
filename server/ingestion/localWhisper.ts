import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import * as wavefilePkg from 'wavefile';
import type { LocalWhisperModelId, WordTimestamp } from '../../src/types.ts';
import {
  CHECKPOINTS_DIR,
  HF_CACHE_DIR,
  RENDER_DIR,
  checkDiskSpaceAvailable,
  runSubprocessWithKill,
  withFfmpegSlot,
} from './security.ts';
import {
  PipelineStageError,
  recordCheckpointResume,
  recordWhisperDuration,
} from './diagnostics.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';
import {
  clearLoadedLocalModel,
  ensureRamForModel,
  readMemInfoAvailableMb,
  registerLoadedLocalModel,
  withWhisperSlot,
} from './resourceManager.ts';
import {
  normalizeMonotonicWords,
  type SpeechActivityRegion,
  type WordTranscriptionResult,
} from './captionSync.ts';

type WaveFileClass = typeof wavefilePkg.WaveFile;
const WaveFileCtor: WaveFileClass | undefined =
  (wavefilePkg as unknown as { WaveFile?: WaveFileClass; default?: { WaveFile?: WaveFileClass } }).WaveFile ||
  (wavefilePkg as unknown as { default?: { WaveFile?: WaveFileClass } }).default?.WaveFile;

interface AsrChunk {
  text: string;
  timestamp?: [number | null, number | null];
}

interface AsrOutput {
  text?: string;
  chunks?: AsrChunk[];
}

type AsrPipeline = ((
  audio: Float32Array,
  options?: Record<string, unknown>
) => Promise<AsrOutput>) & {
  dispose?: () => Promise<void>;
};

let activeWhisperModelId: LocalWhisperModelId | null = null;
let activeWhisperPipeline: AsrPipeline | null = null;
let loadingWhisperPromise: Promise<AsrPipeline> | null = null;

const LANGUAGE_MAP: Record<string, string> = {
  english: 'english',
  en: 'english',
  spanish: 'spanish',
  es: 'spanish',
  french: 'french',
  fr: 'french',
  german: 'german',
  de: 'german',
  portuguese: 'portuguese',
  pt: 'portuguese',
  italian: 'italian',
  it: 'italian',
  dutch: 'dutch',
  nl: 'dutch',
  russian: 'russian',
  ru: 'russian',
  japanese: 'japanese',
  ja: 'japanese',
  korean: 'korean',
  ko: 'korean',
  chinese: 'chinese',
  mandarin: 'chinese',
  zh: 'chinese',
  hindi: 'hindi',
  hi: 'hindi',
  arabic: 'arabic',
  ar: 'arabic',
  turkish: 'turkish',
  tr: 'turkish',
  polish: 'polish',
  pl: 'polish',
  indonesian: 'indonesian',
  id: 'indonesian',
  vietnamese: 'vietnamese',
  vi: 'vietnamese',
  thai: 'thai',
  th: 'thai',
};

export function resolveWhisperLanguageCode(preferredLanguage?: string): string | undefined {
  if (!preferredLanguage) return undefined;
  const clean = preferredLanguage.trim().toLowerCase();
  if (!clean || clean.startsWith('auto') || clean === 'detect') return undefined;
  const firstToken = clean.split(/[\s(/,-]+/)[0];
  return LANGUAGE_MAP[clean] || LANGUAGE_MAP[firstToken] || undefined;
}

async function getWhisperPipeline(modelId: LocalWhisperModelId): Promise<AsrPipeline> {
  // Guard RAM: if user picked whisper-small on low free RAM, fall back safely to whisper-base/tiny
  let targetModel = modelId;
  const { availableRamMb } = readMemInfoAvailableMb();
  if (targetModel === 'Xenova/whisper-small' && availableRamMb < 1100) {
    console.warn(
      `[LocalWhisper] Available RAM (${availableRamMb}MB) is too low for whisper-small; falling back to Xenova/whisper-base.`
    );
    targetModel = 'Xenova/whisper-base';
  }
  if (targetModel === 'Xenova/whisper-base' && availableRamMb < 500) {
    console.warn(
      `[LocalWhisper] Available RAM (${availableRamMb}MB) is tight; falling back to Xenova/whisper-tiny.`
    );
    targetModel = 'Xenova/whisper-tiny';
  }

  await ensureRamForModel('whisper', 1500);

  if (activeWhisperPipeline && activeWhisperModelId === targetModel) {
    return activeWhisperPipeline;
  }

  if (loadingWhisperPromise) {
    return loadingWhisperPromise;
  }

  loadingWhisperPromise = (async () => {
    if (activeWhisperPipeline && activeWhisperModelId !== targetModel) {
      try {
        await activeWhisperPipeline.dispose?.();
      } catch {
        // ignore dispose errors
      }
      activeWhisperPipeline = null;
      activeWhisperModelId = null;
      clearLoadedLocalModel('whisper');
    }

    const transformers = await import('@huggingface/transformers');
    transformers.env.cacheDir = HF_CACHE_DIR;
    transformers.env.allowLocalModels = true;

    const loaded = (await transformers.pipeline(
      'automatic-speech-recognition',
      targetModel,
      {
        dtype: 'q8',
      }
    )) as unknown as AsrPipeline;

    activeWhisperPipeline = loaded;
    activeWhisperModelId = targetModel;
    registerLoadedLocalModel('whisper', targetModel, async () => {
      try {
        await activeWhisperPipeline?.dispose?.();
      } catch {
        // ignore
      }
      activeWhisperPipeline = null;
      activeWhisperModelId = null;
    });
    return loaded;
  })().finally(() => {
    loadingWhisperPromise = null;
  });

  return loadingWhisperPromise;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function isHallucinatedWhisperText(rawText: string): boolean {
  const clean = rawText.trim();
  if (!clean) return true;
  // Standard Whisper non-speech tags
  if (
    /^[[(]?(?:blank[_\s]?audio|silence|music|applause|laughter|cheering|noise|no[_\s]?speech|inaudible)[\])]?$/i.test(
      clean
    )
  ) {
    return true;
  }
  // Pure punctuation or symbols
  if (!/[a-zA-Z0-9\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(clean)) {
    return true;
  }
  // Elongated tonal hallucinations like "Mmmmmmmmmm" or "Aaaaaaaa"
  const letters = clean.replace(/[^a-zA-Z]/g, '').toLowerCase();
  if (letters.length >= 6 && /^(.)\1{5,}$/.test(letters)) {
    return true;
  }
  return false;
}

function filterConsecutiveTokenLoops(words: WordTimestamp[]): WordTimestamp[] {
  if (words.length < 6) return words;
  const out: WordTimestamp[] = [];
  let repeatCount = 0;
  let lastNorm = '';
  for (const w of words) {
    const norm = w.word.toLowerCase().replace(/[^a-z0-9']/g, '');
    if (norm && norm === lastNorm) {
      repeatCount++;
    } else {
      repeatCount = 1;
      lastNorm = norm;
    }
    if (repeatCount <= 3) {
      out.push(w);
    }
  }
  return out;
}

/**
 * Extracts 16kHz mono PCM audio from [startSec, startSec + durationSec] via FFmpeg
 * and decodes it to a normalized Float32Array for local Whisper inference.
 */
export async function extractMono16kFloatAudio(
  sourcePath: string,
  startSec: number,
  durationSec: number,
  audioStreamIndex = 0,
  signal?: AbortSignal
): Promise<Float32Array> {
  if (signal?.aborted) throw new Error('Job was cancelled.');
  const safeDur = Math.max(0.5, durationSec);
  const preSeek = Math.max(0, startSec - 3);
  const innerSeek = Math.max(0, startSec - preSeek);
  const endTrim = innerSeek + safeDur;
  const wavPath = path.resolve(RENDER_DIR, `lwav_${crypto.randomUUID().slice(0, 10)}.wav`);

  const baseArgs = [
    '-y',
    ...(preSeek > 0 ? ['-ss', preSeek.toFixed(3)] : []),
    '-i',
    sourcePath,
    '-map',
    `0:a:${audioStreamIndex}`,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
  ];

  await checkDiskSpaceAvailable(RENDER_DIR, 256, 'transcribing_content');

  try {
    try {
      await withFfmpegSlot(
        'probe',
        () =>
          runSubprocessWithKill(
            'ffmpeg',
            [
              ...baseArgs,
              '-af',
              `atrim=start=${innerSeek.toFixed(3)}:end=${endTrim.toFixed(3)},asetpts=PTS-${innerSeek.toFixed(3)}/TB,aresample=first_pts=0,highpass=f=70,afftdn=nf=-22`,
              '-t',
              safeDur.toFixed(3),
              wavPath,
            ],
            { timeoutMs: Math.min(180000, Math.max(30000, Math.round(safeDur * 800))), signal }
          ),
        signal
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      await withFfmpegSlot(
        'probe',
        () =>
          runSubprocessWithKill(
            'ffmpeg',
            [
              ...baseArgs,
              '-af',
              `atrim=start=${innerSeek.toFixed(3)}:end=${endTrim.toFixed(3)},asetpts=PTS-${innerSeek.toFixed(3)}/TB,aresample=first_pts=0`,
              '-t',
              safeDur.toFixed(3),
              wavPath,
            ],
            { timeoutMs: Math.min(180000, Math.max(30000, Math.round(safeDur * 800))), signal }
          ),
        signal
      );
    }

    const buf = await fsp.readFile(wavPath);
    if (buf.length < 44) return new Float32Array(0);
    if (!WaveFileCtor) {
      throw new PipelineStageError({
        stage: 'transcribing_content',
        code: 'WAVEFILE_MODULE_UNAVAILABLE',
        message: 'Local WAV audio decoder module failed to initialize.',
        temporary: false,
        retryable: false,
      });
    }
    const wav = new WaveFileCtor(buf);
    wav.toBitDepth('32f');
    const samplesRaw = wav.getSamples(false, Float32Array);
    if (Array.isArray(samplesRaw)) {
      return (samplesRaw[0] as Float32Array) || new Float32Array(0);
    }
    return samplesRaw as unknown as Float32Array;
  } finally {
    await fsp.unlink(wavPath).catch(() => {});
  }
}

function alignChunksToWordTimestamps(
  asrResult: AsrOutput,
  segmentDurationSec: number,
  speechRegions: SpeechActivityRegion[]
): WordTimestamp[] {
  const chunks = Array.isArray(asrResult.chunks) ? asrResult.chunks : [];
  const rawWords: WordTimestamp[] = [];

  if (chunks.length === 0 && asrResult.text && !isHallucinatedWhisperText(asrResult.text)) {
    // Forced character-length alignment fallback if model returns full text without chunks
    const tokens = asrResult.text.trim().split(/\s+/).filter(Boolean);
    const activeStart = speechRegions[0]?.startSec ?? 0;
    const activeEnd =
      speechRegions.length > 0
        ? Math.min(segmentDurationSec, speechRegions[speechRegions.length - 1].endSec)
        : segmentDurationSec;
    const span = Math.max(0.5, activeEnd - activeStart);
    const totalChars = tokens.reduce((sum, t) => sum + Math.max(1, t.length), 0);
    let cursor = activeStart;
    tokens.forEach((tok, i) => {
      const frac = Math.max(1, tok.length) / Math.max(1, totalChars);
      const wDur = i === tokens.length - 1 ? Math.max(0.06, activeEnd - cursor) : Math.max(0.06, span * frac);
      rawWords.push({
        word: tok,
        startSec: Number(clamp(cursor, 0, segmentDurationSec - 0.05).toFixed(2)),
        endSec: Number(clamp(cursor + wDur, cursor + 0.05, segmentDurationSec).toFixed(2)),
        confidence: 'high',
      });
      cursor += wDur;
    });
    return filterConsecutiveTokenLoops(rawWords);
  }

  let runningTimeCursor = 0;

  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    const txt = (ch.text || '').replace(/\s+/g, ' ').trim();
    if (!txt || isHallucinatedWhisperText(txt)) continue;

    const rawStart = Array.isArray(ch.timestamp) ? Number(ch.timestamp[0]) : NaN;
    const rawEnd = Array.isArray(ch.timestamp) ? Number(ch.timestamp[1]) : NaN;

    let cStart = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : runningTimeCursor;
    cStart = clamp(cStart, 0, Math.max(0.05, segmentDurationSec - 0.06));

    let cEnd: number;
    if (Number.isFinite(rawEnd) && rawEnd > cStart + 0.03) {
      cEnd = rawEnd;
    } else {
      const nextChunkStart =
        i + 1 < chunks.length && Array.isArray(chunks[i + 1]?.timestamp)
          ? Number(chunks[i + 1].timestamp?.[0])
          : NaN;
      const estimatedDur = Math.max(0.14, Math.min(1.6, txt.length * 0.065));
      cEnd =
        Number.isFinite(nextChunkStart) && nextChunkStart > cStart + 0.05
          ? Math.min(nextChunkStart, cStart + estimatedDur)
          : cStart + estimatedDur;
    }
    cEnd = clamp(cEnd, cStart + 0.05, segmentDurationSec);
    runningTimeCursor = Math.max(runningTimeCursor, cEnd);

    // Acoustic speech-region gating when detected speech regions exist:
    // Drop spurious tokens emitted completely inside >1.2s silence gaps
    if (speechRegions.length > 0) {
      const nearSpeech = speechRegions.some(
        (r) => cEnd >= r.startSec - 0.55 && cStart <= r.endSec + 0.55
      );
      if (!nearSpeech) {
        continue;
      }
    }

    const subTokens = txt.split(' ').filter((tok) => tok && !isHallucinatedWhisperText(tok));
    if (subTokens.length === 0) continue;

    if (subTokens.length === 1) {
      rawWords.push({
        word: subTokens[0],
        startSec: Number(cStart.toFixed(2)),
        endSec: Number(cEnd.toFixed(2)),
        confidence: 'high',
      });
    } else {
      const totalChars = subTokens.reduce((sum, t) => sum + Math.max(1, t.length), 0);
      const span = Math.max(0.06 * subTokens.length, cEnd - cStart);
      let cursor = cStart;
      for (let ti = 0; ti < subTokens.length; ti++) {
        const tok = subTokens[ti];
        const frac = Math.max(1, tok.length) / Math.max(1, totalChars);
        const wDur =
          ti === subTokens.length - 1
            ? Math.max(0.05, cEnd - cursor)
            : Math.max(0.05, span * frac);
        const s = Number(clamp(cursor, 0, segmentDurationSec - 0.05).toFixed(2));
        const e = Number(clamp(s + wDur, s + 0.05, segmentDurationSec).toFixed(2));
        rawWords.push({
          word: tok,
          startSec: s,
          endSec: e,
          confidence: 'high',
        });
        cursor = e;
      }
    }
  }

  return filterConsecutiveTokenLoops(rawWords);
}

function getTranscriptCheckpointPath(
  sourceId: string,
  modelId: LocalWhisperModelId,
  langKey: string,
  startSec: number,
  durationSec: number
): string {
  const safeSrc = sourceId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const sig = crypto
    .createHash('sha1')
    .update(`${safeSrc}|${modelId}|${langKey}|${startSec.toFixed(2)}|${durationSec.toFixed(2)}`)
    .digest('hex')
    .slice(0, 12);
  return path.resolve(CHECKPOINTS_DIR, `transcript_${safeSrc}_${sig}.json`);
}

/**
 * Fully local Whisper transcription with word-level timestamps & disk resume cache.
 * Never makes any Gemini API requests.
 */
export async function transcribeAudioLocallyWithWhisper(params: {
  sourceId?: string;
  sourcePath: string;
  startSec: number;
  durationSec: number;
  audioStreamIndex: number;
  preferredLanguage?: string;
  speechRegions: SpeechActivityRegion[];
  signal?: AbortSignal;
}): Promise<WordTranscriptionResult & { modelUsed: LocalWhisperModelId | 'disabled' }> {
  if (params.signal?.aborted) {
    throw new Error('Job was cancelled.');
  }

  const settings = getLocalProcessingSettingsSync();
  if (!settings.enableLocalTranscription) {
    return {
      language: params.preferredLanguage || 'Auto',
      hasSpeech: false,
      words: [],
      uncertaintyCount: 0,
      transcriptText: '',
      modelUsed: 'disabled',
    };
  }

  const safeDur = Math.max(0.5, params.durationSec);
  const langCode = resolveWhisperLanguageCode(params.preferredLanguage);
  const langLabel = langCode || params.preferredLanguage || 'Auto';

  if (params.sourceId) {
    const ckPath = getTranscriptCheckpointPath(
      params.sourceId,
      settings.whisperModel,
      langCode || 'auto',
      params.startSec,
      safeDur
    );
    try {
      if (fs.existsSync(ckPath)) {
        const raw = await fsp.readFile(ckPath, 'utf8');
        const cached = JSON.parse(raw) as WordTranscriptionResult & {
          modelUsed: LocalWhisperModelId;
        };
        if (cached && Array.isArray(cached.words)) {
          recordCheckpointResume(`whisper_${params.startSec.toFixed(0)}s`);
          return cached;
        }
      }
    } catch {
      // ignore invalid cache and run Whisper cleanly
    }
  }

  // If FFmpeg acoustic activity check confirmed zero audible audio in the window, skip inference safely
  const activeAudioSec = params.speechRegions.reduce(
    (sum, r) => sum + Math.max(0, r.endSec - r.startSec),
    0
  );
  if (params.speechRegions.length === 0 || activeAudioSec < 0.2) {
    return {
      language: langLabel,
      hasSpeech: false,
      words: [],
      uncertaintyCount: 0,
      transcriptText: '',
      modelUsed: settings.whisperModel,
    };
  }

  const floatAudio = await extractMono16kFloatAudio(
    params.sourcePath,
    params.startSec,
    safeDur,
    params.audioStreamIndex,
    params.signal
  );

  if (floatAudio.length < 1600) {
    return {
      language: langLabel,
      hasSpeech: false,
      words: [],
      uncertaintyCount: 0,
      transcriptText: '',
      modelUsed: settings.whisperModel,
    };
  }

  const rawWords = await withWhisperSlot(async () => {
    if (params.signal?.aborted) throw new Error('Job was cancelled.');
    const t0 = Date.now();
    try {
      const pipe = await getWhisperPipeline(settings.whisperModel);
      const asrOpts: Record<string, unknown> = {
        return_timestamps: 'word',
        chunk_length_s: 30,
        stride_length_s: 5,
      };
      if (langCode) {
        asrOpts.language = langCode;
        asrOpts.task = 'transcribe';
      }
      const res = await pipe(floatAudio, asrOpts);
      return alignChunksToWordTimestamps(res, safeDur, params.speechRegions);
    } finally {
      recordWhisperDuration(Date.now() - t0);
    }
  }, params.signal);

  const normalizedWords = normalizeMonotonicWords(rawWords, safeDur);
  const uncertaintyCount = normalizedWords.filter((w) => w.confidence === 'uncertain').length;
  const transcriptText = normalizedWords.map((w) => w.word).join(' ').trim();

  const finalResult: WordTranscriptionResult & { modelUsed: LocalWhisperModelId } = {
    language: langLabel,
    hasSpeech: normalizedWords.length > 0,
    words: normalizedWords,
    uncertaintyCount,
    transcriptText,
    modelUsed: activeWhisperModelId || settings.whisperModel,
  };

  if (params.sourceId) {
    const ckPath = getTranscriptCheckpointPath(
      params.sourceId,
      settings.whisperModel,
      langCode || 'auto',
      params.startSec,
      safeDur
    );
    const tmpPath = `${ckPath}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(finalResult), 'utf8').catch(() => {});
    await fsp.rename(tmpPath, ckPath).catch(() => {});
  }

  return finalResult;
}

export interface CoveredTranscriptWindow {
  startSec: number;
  endSec: number;
}

function mergeContinuousSpeechWindows(
  speechRegions: SpeechActivityRegion[],
  maxChunkDurSec = 120,
  padSec = 1.0
): Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }> {
  const merged: Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }> = [];
  for (const r of speechRegions) {
    const s = Math.max(0, r.startSec - padSec);
    const e = Math.max(s + 0.5, r.endSec + padSec);
    const prev = merged[merged.length - 1];
    if (prev && s - prev.endSec <= 4.0 && e - prev.startSec <= maxChunkDurSec) {
      prev.endSec = Math.max(prev.endSec, e);
      prev.localRegions.push(r);
    } else {
      merged.push({ startSec: s, endSec: e, localRegions: [r] });
    }
  }
  return merged;
}

function selectOverviewChunksForLongAudio(
  windows: Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }>,
  totalDurationSec: number,
  maxWindows = 5,
  windowDurSec = 30
): Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }> {
  if (windows.length === 0) return [];
  const totalSpan = Math.max(1, totalDurationSec);
  const picked: Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }> = [];

  for (let slot = 0; slot < maxWindows; slot++) {
    const targetFrac = maxWindows === 1 ? 0.5 : (slot + 0.5) / maxWindows;
    const targetCenter = targetFrac * totalSpan;
    const candidate = windows.reduce((best, cur) => {
      const curCenter = (cur.startSec + cur.endSec) / 2;
      const bestCenter = (best.startSec + best.endSec) / 2;
      return Math.abs(curCenter - targetCenter) < Math.abs(bestCenter - targetCenter) ? cur : best;
    }, windows[0]);

    const cStart = Math.max(candidate.startSec, Math.min(candidate.endSec - windowDurSec, targetCenter - windowDurSec / 2));
    const startSec = Number(clamp(cStart, candidate.startSec, Math.max(candidate.startSec, candidate.endSec - 4)).toFixed(2));
    const endSec = Number(Math.min(candidate.endSec, startSec + windowDurSec).toFixed(2));
    if (endSec - startSec < 3) continue;

    if (picked.some((p) => Math.min(p.endSec, endSec) - Math.max(p.startSec, startSec) > 4)) {
      continue;
    }

    const clippedRegs = candidate.localRegions
      .map((lr) => ({
        startSec: Math.max(startSec, lr.startSec),
        endSec: Math.min(endSec, lr.endSec),
      }))
      .filter((lr) => lr.endSec > lr.startSec + 0.2);

    if (clippedRegs.length > 0) {
      picked.push({ startSec, endSec, localRegions: clippedRegs });
    }
  }

  return picked.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Memory-safe & CPU-bounded source-wide Whisper transcription:
 * - For short/medium spoken audio (<= 240s active speech), transcribes all 120s spoken chunks (`fullSourceCovered: true`).
 * - For long 5m-60m+ videos (> 240s active speech), samples up to 5 evenly distributed 30s spoken overview
 *   windows (`fullSourceCovered: false`) and lets clip selection trigger full local Whisper only on chosen clips.
 */
export async function transcribeSourceAudioChunked(params: {
  sourceId?: string;
  sourcePath: string;
  totalDurationSec: number;
  audioStreamIndex: number;
  preferredLanguage?: string;
  speechRegions: SpeechActivityRegion[];
  signal?: AbortSignal;
  onChunkProgress?: (chunkIndex: number, totalChunks: number, pctCompleted: number) => void;
}): Promise<
  WordTranscriptionResult & {
    modelUsed: LocalWhisperModelId | 'disabled';
    chunkCount: number;
    fullSourceCovered: boolean;
    coveredWindows: CoveredTranscriptWindow[];
  }
> {
  if (params.signal?.aborted) throw new Error('Job was cancelled.');
  const settings = getLocalProcessingSettingsSync();
  if (!settings.enableLocalTranscription) {
    return {
      language: params.preferredLanguage || 'Auto',
      hasSpeech: false,
      words: [],
      uncertaintyCount: 0,
      transcriptText: '',
      modelUsed: 'disabled',
      chunkCount: 0,
      fullSourceCovered: true,
      coveredWindows: [],
    };
  }

  const activeSpeechSec = params.speechRegions.reduce(
    (sum, r) => sum + Math.max(0, r.endSec - r.startSec),
    0
  );
  if (params.speechRegions.length === 0 || activeSpeechSec < 0.2) {
    return {
      language: resolveWhisperLanguageCode(params.preferredLanguage) || params.preferredLanguage || 'Auto',
      hasSpeech: false,
      words: [],
      uncertaintyCount: 0,
      transcriptText: '',
      modelUsed: settings.whisperModel,
      chunkCount: 0,
      fullSourceCovered: true,
      coveredWindows: [],
    };
  }

  const langCode = resolveWhisperLanguageCode(params.preferredLanguage) || 'auto';
  const safeDur = Math.max(1, params.totalDurationSec);
  const ckPath = params.sourceId
    ? path.resolve(
        CHECKPOINTS_DIR,
        `transcript_chunked_${params.sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')}_${crypto
          .createHash('sha1')
          .update(`${settings.whisperModel}|${langCode}|${safeDur.toFixed(1)}|${params.speechRegions.length}`)
          .digest('hex')
          .slice(0, 10)}.json`
      )
    : null;

  if (ckPath && fs.existsSync(ckPath)) {
    try {
      const raw = await fsp.readFile(ckPath, 'utf8');
      const cached = JSON.parse(raw) as WordTranscriptionResult & {
        modelUsed: LocalWhisperModelId | 'disabled';
        chunkCount: number;
        fullSourceCovered?: boolean;
        coveredWindows?: CoveredTranscriptWindow[];
      };
      if (cached && Array.isArray(cached.words)) {
        recordCheckpointResume('whisper_source_chunked');
        return {
          ...cached,
          fullSourceCovered: cached.fullSourceCovered ?? true,
          coveredWindows: cached.coveredWindows ?? [{ startSec: 0, endSec: safeDur }],
        };
      }
    } catch {
      // ignore invalid checkpoint
    }
  }

  const baseWindows = mergeContinuousSpeechWindows(params.speechRegions, 120, 1.0);
  // Split any individual window > 120s cleanly into 120s segments
  const splitWindows: Array<{ startSec: number; endSec: number; localRegions: SpeechActivityRegion[] }> = [];
  for (const w of baseWindows) {
    if (w.endSec - w.startSec <= 125) {
      splitWindows.push(w);
    } else {
      for (let cursor = w.startSec; cursor < w.endSec - 0.5; cursor += 120) {
        const end = Math.min(w.endSec, cursor + 120);
        const regs = w.localRegions
          .map((r) => ({ startSec: Math.max(cursor, r.startSec), endSec: Math.min(end, r.endSec) }))
          .filter((r) => r.endSec > r.startSec + 0.1);
        if (regs.length > 0) {
          splitWindows.push({ startSec: cursor, endSec: end, localRegions: regs });
        }
      }
    }
  }

  const fullSourceCovered = activeSpeechSec <= 240;
  const targetWindows = fullSourceCovered
    ? splitWindows
    : selectOverviewChunksForLongAudio(splitWindows, safeDur, 5, 30);

  const allWords: WordTimestamp[] = [];
  const coveredWindows: CoveredTranscriptWindow[] = [];
  let modelUsed: LocalWhisperModelId | 'disabled' = settings.whisperModel;
  let detectedLang = langCode === 'auto' ? 'Auto' : langCode;

  for (let i = 0; i < targetWindows.length; i++) {
    if (params.signal?.aborted) throw new Error('Job was cancelled.');
    const win = targetWindows[i];
    const winDur = Math.max(0.5, win.endSec - win.startSec);
    const localRegions: SpeechActivityRegion[] = win.localRegions.map((r) => ({
      startSec: Number(Math.max(0, r.startSec - win.startSec).toFixed(2)),
      endSec: Number(Math.min(winDur, r.endSec - win.startSec).toFixed(2)),
    }));

    const chunkRes = await transcribeAudioLocallyWithWhisper({
      sourceId: params.sourceId ? `${params.sourceId}_ck${i}` : undefined,
      sourcePath: params.sourcePath,
      startSec: win.startSec,
      durationSec: winDur,
      audioStreamIndex: params.audioStreamIndex,
      preferredLanguage: params.preferredLanguage,
      speechRegions: localRegions,
      signal: params.signal,
    });

    if (chunkRes.modelUsed !== 'disabled') modelUsed = chunkRes.modelUsed;
    if (chunkRes.language) detectedLang = chunkRes.language;
    coveredWindows.push({
      startSec: Number(win.startSec.toFixed(2)),
      endSec: Number(win.endSec.toFixed(2)),
    });

    for (const w of chunkRes.words) {
      allWords.push({
        ...w,
        startSec: Number((win.startSec + w.startSec).toFixed(2)),
        endSec: Number(Math.min(safeDur, win.startSec + w.endSec).toFixed(2)),
      });
    }

    params.onChunkProgress?.(
      i + 1,
      targetWindows.length,
      Math.round(((i + 1) / Math.max(1, targetWindows.length)) * 100)
    );
  }

  const normalized = normalizeMonotonicWords(allWords, safeDur);
  const result = {
    language: detectedLang,
    hasSpeech: normalized.length > 0,
    words: normalized,
    uncertaintyCount: normalized.filter((w) => w.confidence === 'uncertain').length,
    transcriptText: normalized.map((w) => w.word).join(' ').trim(),
    modelUsed,
    chunkCount: targetWindows.length,
    fullSourceCovered,
    coveredWindows,
  };

  if (ckPath) {
    const tmpPath = `${ckPath}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(result), 'utf8').catch(() => {});
    await fsp.rename(tmpPath, ckPath).catch(() => {});
  }

  return result;
}

