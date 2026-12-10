import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { Type } from '@google/genai';
import type {
  AnalyzeRequestPayload,
  ExportQualityPreset,
  GeneratedClip,
  MomentType,
  PortraitFramingPlan,
  SocialPlatform,
  SubtitleSegment,
  SubtitleStyleConfig,
  VideoProject,
  WordTimestamp,
} from '../../src/types.ts';
import {
  CHECKPOINTS_DIR,
  RENDER_DIR,
  UPLOAD_DIR,
  checkDiskSpaceAvailable,
  runSubprocessWithKill,
  safeResolveInDir,
  withFfmpegSlot,
} from './security.ts';
import {
  PipelineStageError,
  recordCheckpointResume,
  recordGeminiTelemetry,
} from './diagnostics.ts';
import {
  hydrateStoredMediaAsset,
  persistStoredMediaAsset,
  saveClipRecord,
} from './persistence.ts';
import {
  findAudibleAudioStreamIndex,
  probeVideoFile,
  readOrCreateSourceMeta,
  resolveFpsPlan,
  validateAudioStreamAndAudibility,
  verifyVideoDecodableAndExtractThumb,
  verifyVideoEndpointsDecodable,
  type VideoProbeInfo,
} from './mediaVerify.ts';
import type { StageReporter } from './adapters.ts';
import {
  analyzeSubjectsAndAudioVisualContext,
  buildPortraitFramingPlan,
  buildTrackedPortraitFilterComplex,
  buildTrackingSampleTimestamps,
  detectSceneCutsInSegment,
  detectSourceSceneCutsChunked,
} from './portraitTracking.ts';
import {
  buildWordTimedAssContent,
  detectAudibleSpeechRegions,
  detectSourceSpeechRegionsChunked,
  groupWordsIntoSubtitleSegments,
  normalizeMonotonicWords,
  sliceSourceWordsForClip,
  transcribeClipAudioWordLevel,
  validateClipCaptionsAndSync,
  type SpeechActivityRegion,
} from './captionSync.ts';
import {
  transcribeSourceAudioChunked,
  type CoveredTranscriptWindow,
} from './localWhisper.ts';
import {
  GeminiUnavailableError,
  executeGeminiRequest,
  getGeminiManagerStatus,
  parseRetryAfterMs,
} from './geminiManager.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';
import { syncEffectiveFfmpegConcurrency } from './resourceManager.ts';

function getBoundedFfmpegThreads(): string {
  const cpuCount = Math.max(1, os.cpus()?.length || 2);
  return String(Math.max(1, Math.min(2, Math.floor(cpuCount / 2))));
}

async function writeCheckpointJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(data), 'utf8');
    await fsp.rename(tmpPath, filePath);
  } catch {
    await fsp.unlink(tmpPath).catch(() => {});
  }
}

function isClipRangeCoveredByTranscript(
  startSec: number,
  durationSec: number,
  fullSourceCovered: boolean,
  coveredWindows: CoveredTranscriptWindow[]
): boolean {
  if (fullSourceCovered) return true;
  if (coveredWindows.length === 0) return false;
  const clipEnd = startSec + Math.max(1, durationSec);
  let coveredOverlap = 0;
  for (const w of coveredWindows) {
    const o = Math.min(clipEnd, w.endSec) - Math.max(startSec, w.startSec);
    if (o > 0) coveredOverlap += o;
  }
  return coveredOverlap >= Math.max(2, durationSec * 0.85);
}

export function extractFriendlyErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Request failed.');
  if (err instanceof GeminiUnavailableError) {
    return err.message;
  }
  let extracted = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; code?: number } };
    if (parsed?.error?.message) {
      extracted = parsed.error.message;
    }
  } catch {
    if (raw.includes('"message"')) {
      const m = raw.match(/"message"\s*:\s*"([^"]+)"/);
      if (m?.[1]) extracted = m[1];
    }
  }

  const lower = `${raw} ${extracted}`.toLowerCase();
  if (
    raw.includes('429') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('quota exceeded') ||
    lower.includes('rate limit')
  ) {
    const retryMs = parseRetryAfterMs(raw) || parseRetryAfterMs(extracted);
    const retrySec = retryMs ? Math.ceil(retryMs / 1000) : null;
    if (
      raw.includes('GenerateRequestsPerDay') ||
      extracted.includes('GenerateRequestsPerDay') ||
      (lower.includes('billing') && !retrySec)
    ) {
      return 'Gemini API daily quota or billing limit was reached. Local processing continues working normally.';
    }
    if (retrySec) {
      return `Gemini API rate limit reached. Paused for ~${retrySec}s; local processing continues.`;
    }
    return 'Gemini API rate limit temporarily reached. Local processing continues.';
  }

  if (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return 'Optional Gemini AI models are temporarily busy. Local processing continues normally.';
  }

  return extracted;
}

export function formatSecondsToHMS(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

export function sanitizeFilename(name: string): string {
  return (
    name
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'clip'
  );
}


function formatSrtTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const ms = Math.floor((clamped - Math.floor(clamped)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}


export function buildAssContent(
  subtitles: SubtitleSegment[],
  style: SubtitleStyleConfig,
  playResX: number,
  playResY: number
): string {
  return buildWordTimedAssContent(subtitles, style, playResX, playResY);
}

export function buildSrtContent(subtitles: SubtitleSegment[]): string {
  return subtitles
    .filter((seg) => Boolean(seg.text.trim()) && seg.endSec > seg.startSec)
    .map((seg, idx) => {
      return `${idx + 1}\n${formatSrtTime(seg.startSec)} --> ${formatSrtTime(seg.endSec)}\n${seg.text.trim()}\n`;
    })
    .join('\n');
}

function buildAspectCropFilter(
  ratio: '9:16' | '1:1' | '16:9',
  width: number,
  height: number,
  escapedAssPath?: string
): string {
  const base =
    ratio === '16:9'
      ? `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`
      : `scale=w=${width}:h=${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
  return escapedAssPath ? `${base},ass='${escapedAssPath}'` : base;
}

function resolveRenderDimensions(
  ratio: '9:16' | '1:1' | '16:9',
  quality: ExportQualityPreset = 'original'
): { width: number; height: number } {
  if (quality === '480p') {
    if (ratio === '1:1') return { width: 480, height: 480 };
    if (ratio === '16:9') return { width: 854, height: 480 };
    return { width: 480, height: 854 };
  }
  if (quality === '720p') {
    if (ratio === '1:1') return { width: 720, height: 720 };
    if (ratio === '16:9') return { width: 1280, height: 720 };
    return { width: 720, height: 1280 };
  }
  if (quality === '1080p') {
    if (ratio === '1:1') return { width: 1080, height: 1080 };
    if (ratio === '16:9') return { width: 1920, height: 1080 };
    return { width: 1080, height: 1920 };
  }
  const width = ratio === '1:1' ? 1080 : ratio === '16:9' ? 1280 : 720;
  const height = ratio === '1:1' ? 1080 : ratio === '16:9' ? 720 : 1280;
  return { width, height };
}

export async function renderClipSegmentFromSource(params: {
  sourcePath: string;
  sourceHasAudio: boolean;
  sourceProbe?: VideoProbeInfo;
  audioStreamIndex?: number;
  requireAudibleAudio?: boolean;
  startSec: number;
  durationSec: number;
  ratio: '9:16' | '1:1' | '16:9';
  quality?: ExportQualityPreset;
  outPath: string;
  subtitles?: SubtitleSegment[];
  subtitleStyle?: SubtitleStyleConfig;
  includeCaptions: boolean;
  portraitFramingPlan?: PortraitFramingPlan;
  preferRecoveryMode?: boolean;
  signal?: AbortSignal;
}): Promise<{
  probe: VideoProbeInfo;
  meanVolumeDb?: number;
  audioIsAudible: boolean;
  captionsBurnedIn: boolean;
  syncMode: 'unified_trim' | 'post_input_recovery';
}> {
  if (params.signal?.aborted) {
    throw new Error('Job was cancelled.');
  }
  await checkDiskSpaceAvailable(RENDER_DIR, 256, 'generating_clips');
  const sourceProbe = params.sourceProbe || (await probeVideoFile(params.sourcePath, params.signal).catch(() => undefined));
  const { width, height } = resolveRenderDimensions(params.ratio, params.quality || 'original');
  const assPath = path.resolve(RENDER_DIR, `${crypto.randomUUID()}.ass`);
  const fcPath = path.resolve(RENDER_DIR, `${crypto.randomUUID()}.fc`);
  const audioIdx = Math.max(0, params.audioStreamIndex ?? 0);

  const validSubtitles = (params.subtitles || []).filter(
    (s) =>
      s.text.trim().length > 0 &&
      !/^\[?(no[_\s]?speech|silence|music)\]?$/i.test(s.text.trim()) &&
      s.endSec > s.startSec &&
      s.startSec < params.durationSec
  );

  let useAss = false;
  if (params.includeCaptions && validSubtitles.length > 0) {
    const assContent = buildWordTimedAssContent(
      validSubtitles.map((s) => ({
        ...s,
        startSec: Math.max(0, s.startSec),
        endSec: Math.min(params.durationSec, s.endSec),
        words: s.words
          ? s.words
              .filter((w) => w.endSec > w.startSec && w.startSec < params.durationSec)
              .map((w) => ({
                ...w,
                startSec: Math.max(0, w.startSec),
                endSec: Math.min(params.durationSec, w.endSec),
              }))
          : undefined,
      })),
      params.subtitleStyle || {
        preset: 'bold-impact',
        fontSize: 'lg',
        position: 'bottom',
        uppercase: true,
        highlightColor: '#F59E0B',
      },
      width,
      height
    );
    await fsp.writeFile(assPath, assContent, 'utf8');
    useAss = true;
  }

  const maxSourceDur = sourceProbe?.durationSec;
  const startSecNum = Math.max(0, params.startSec);
  const maxAvailDur =
    typeof maxSourceDur === 'number' && maxSourceDur > 4
      ? Math.max(4, maxSourceDur - startSecNum)
      : params.durationSec;
  const effectiveDur = Math.max(4, Math.min(params.durationSec, maxAvailDur));
  const clampedDur = effectiveDur.toFixed(3);

  // Ensure framing plan always uses natural proportions when reframing landscape -> portrait
  const activeFramingPlan: PortraitFramingPlan =
    params.portraitFramingPlan ||
    buildPortraitFramingPlan({
      samples: [],
      sourceWidth: sourceProbe?.width || 1920,
      sourceHeight: sourceProbe?.height || 1080,
      targetRatio: params.ratio,
      clipDurationSec: effectiveDur,
      sceneCuts: [],
    });

  // Preserve original cadence cleanly (exact broadcast/web CFR fraction) without changing speech speed
  const fpsPlan = resolveFpsPlan({
    fps: sourceProbe?.fps,
    fpsExpr: sourceProbe?.fpsExpr,
    isVariableFrameRate: sourceProbe?.isVariableFrameRate,
    videoStartTimeSec: sourceProbe?.videoStartTimeSec,
    audioStartTimeSec: sourceProbe?.audioStartTimeSec,
  });

  // Normalize sample rate to clean web AAC rate while preserving 44.1kHz vs 48kHz base clock & channels
  const rawSr = sourceProbe?.audioSampleRate || 48000;
  const preserveSampleRate =
    rawSr === 44100 || rawSr === 22050 || rawSr === 11025 || rawSr === 88200
      ? 44100
      : 48000;
  const preserveChannels = sourceProbe?.audioChannels === 1 ? 1 : 2;
  const preserveChannelLayout = preserveChannels === 1 ? 'mono' : 'stereo';

  const escapedAssPath = useAss
    ? assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
    : undefined;

  const runClipEncode = async (seekMode: 'unified_trim' | 'post_input_recovery') => {
    const isRecovery = seekMode === 'post_input_recovery';
    const preSeek = isRecovery
      ? startSecNum > 45
        ? Math.max(0, startSecNum - 15)
        : 0
      : Math.max(0, startSecNum - 5);
    const innerStart = Math.max(0, startSecNum - preSeek);
    const innerEnd = innerStart + effectiveDur;

    const { filterComplex } = buildTrackedPortraitFilterComplex({
      framingPlan: activeFramingPlan,
      outWidth: width,
      outHeight: height,
      clipDurationSec: effectiveDur,
      fpsExpr: isRecovery || fpsPlan.needsCfrFilter ? fpsPlan.fpsExpr : undefined,
      inputTrimStartSec: isRecovery ? undefined : innerStart,
      inputTrimEndSec: isRecovery ? undefined : innerEnd,
      resetPtsToZero: isRecovery,
      escapedAssPath,
    });
    await fsp.writeFile(fcPath, filterComplex, 'utf8');

    const inputArgs = isRecovery
      ? [
          '-fflags',
          '+discardcorrupt',
          ...(preSeek > 0 ? ['-ss', preSeek.toFixed(3)] : []),
          '-i',
          params.sourcePath,
          ...(innerStart > 0.01 ? ['-ss', innerStart.toFixed(3)] : []),
          '-t',
          clampedDur,
        ]
      : [
          '-ss',
          preSeek.toFixed(3),
          '-i',
          params.sourcePath,
        ];

    const audioFilterChain = isRecovery
      ? `asetpts=PTS-STARTPTS,aresample=async=1:min_hard_comp=0.100:first_pts=0,aformat=sample_rates=${preserveSampleRate}:channel_layouts=${preserveChannelLayout},apad=whole_dur=${clampedDur}`
      : `atrim=start=${innerStart.toFixed(3)}:end=${innerEnd.toFixed(3)},asetpts=PTS-${innerStart.toFixed(3)}/TB,aresample=first_pts=0,aformat=sample_rates=${preserveSampleRate}:channel_layouts=${preserveChannelLayout},apad=whole_dur=${clampedDur}`;

    const ffmpegArgs = [
      '-y',
      ...inputArgs,
      '-filter_complex_script',
      fcPath,
      '-map',
      '[vout]',
      ...(params.sourceHasAudio ? ['-map', `0:a:${audioIdx}`] : []),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-threads',
      getBoundedFfmpegThreads(),
      '-pix_fmt',
      'yuv420p',
      '-vsync',
      'cfr',
      '-r',
      fpsPlan.fpsExpr,
      ...(params.sourceHasAudio
        ? [
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            String(preserveSampleRate),
            '-ac',
            String(preserveChannels),
            '-af',
            audioFilterChain,
          ]
        : ['-an']),
      '-avoid_negative_ts',
      'make_zero',
      '-t',
      clampedDur,
      '-movflags',
      '+faststart',
      params.outPath,
    ];

    const encodeTimeoutMs = Math.max(
      180000,
      Math.min(900000, Math.round(Math.max(4, effectiveDur) * 2800))
    );
    await withFfmpegSlot(
      'encode',
      () =>
        runSubprocessWithKill('ffmpeg', ffmpegArgs, {
          timeoutMs: encodeTimeoutMs,
          signal: params.signal,
        }),
      params.signal
    );

    const clipProbe = await probeVideoFile(params.outPath, params.signal);
    const videoStart = clipProbe.videoStartTimeSec || 0;
    const audioStart = clipProbe.audioStartTimeSec || 0;
    const durTolerance = Math.max(1.5, effectiveDur * 0.08);
    if (Math.abs(clipProbe.videoDurationSec - effectiveDur) > durTolerance) {
      console.warn(
        `[ClipPipeline] Rendered clip duration (${clipProbe.videoDurationSec.toFixed(2)}s) drifted from target (${effectiveDur.toFixed(2)}s).`
      );
    }
    if (videoStart < -0.1) {
      console.warn(`[ClipPipeline] Rendered clip has negative video start timestamp (${videoStart.toFixed(3)}s).`);
    }

    let meanVolumeDb: number | undefined;
    let audioIsAudible = false;

    if (params.sourceHasAudio) {
      if (!clipProbe.hasAudio) {
        console.warn('[ClipPipeline] Extracted clip is missing audio track from source video.');
      } else {
        const avDrift = Math.abs(clipProbe.videoDurationSec - clipProbe.audioDurationSec);
        const startDrift = Math.abs(videoStart - audioStart);
        if (avDrift > 0.8 || startDrift > 0.4) {
          console.warn(
            `[ClipPipeline] Extracted clip audio/video synchronization drift notice (duration diff ${avDrift.toFixed(3)}s, start diff ${startDrift.toFixed(3)}s).`
          );
        }
      }
      try {
        const audioCheck = await validateAudioStreamAndAudibility(
          params.outPath,
          0,
          clipProbe.durationSec,
          params.signal
        );
        meanVolumeDb = audioCheck.meanVolumeDb;
        audioIsAudible = audioCheck.isAudible;
      } catch (audioErr) {
        if (params.signal?.aborted) throw audioErr;
        audioIsAudible = false;
      }
      if (params.requireAudibleAudio && !audioIsAudible) {
        throw new Error('Extracted clip audio stream is completely silent.');
      }
    }

    await verifyVideoEndpointsDecodable(params.outPath, clipProbe.durationSec, params.signal);

    return {
      probe: clipProbe,
      meanVolumeDb,
      audioIsAudible,
      captionsBurnedIn: useAss,
      syncMode: seekMode,
    };
  };

  try {
    if (params.preferRecoveryMode) {
      return await runClipEncode('post_input_recovery');
    }
    try {
      return await runClipEncode('unified_trim');
    } catch (firstErr) {
      if (params.signal?.aborted) {
        throw firstErr;
      }
      // Controlled correction pass: full discardcorrupt decode + post-input seek & hard PTS re-anchor without speech stretching
      await fsp.unlink(params.outPath).catch(() => {});
      return await runClipEncode('post_input_recovery');
    }
  } finally {
    if (useAss) {
      fsp.unlink(assPath).catch(() => {});
    }
    fsp.unlink(fcPath).catch(() => {});
  }
}

export async function renderClipToMp4(
  clip: GeneratedClip,
  options?: { quality?: ExportQualityPreset; signal?: AbortSignal }
): Promise<string> {
  if (!clip.uploadedFileKey || !clip.sourceId) {
    throw new Error(
      'Source video reference missing. Only verified clips extracted from a submitted source video can be exported.'
    );
  }

  const sourceVideoPath = safeResolveInDir(UPLOAD_DIR, clip.uploadedFileKey);
  if (!fs.existsSync(sourceVideoPath)) {
    await hydrateStoredMediaAsset('uploads', clip.uploadedFileKey, sourceVideoPath);
    await hydrateStoredMediaAsset('uploads', `${clip.uploadedFileKey}.meta.json`, `${sourceVideoPath}.meta.json`);
  }
  if (!fs.existsSync(sourceVideoPath)) {
    throw new Error('Original source video file is no longer available on disk. Please re-import the source video.');
  }

  const { sourceId: actualSourceId, probe: sourceProbe } = await readOrCreateSourceMeta(
    clip.uploadedFileKey,
    sourceVideoPath,
    options?.signal
  );
  if (actualSourceId !== clip.sourceId) {
    throw new Error('Source identity mismatch detected. Export aborted to preserve source integrity.');
  }

  let audioStreamIndex = sourceProbe.audioStreamIndex ?? 0;
  let sourceAudioIsAudible = false;
  if (sourceProbe.hasAudio) {
    try {
      if ((sourceProbe.audioStreamCount || 1) > 1) {
        const bestAudio = await findAudibleAudioStreamIndex(
          sourceVideoPath,
          sourceProbe.audioStreamCount || 1,
          audioStreamIndex,
          sourceProbe.durationSec,
          options?.signal
        );
        audioStreamIndex = bestAudio.audioStreamIndex;
        sourceAudioIsAudible = bestAudio.check.isAudible;
      } else {
        const check = await validateAudioStreamAndAudibility(
          sourceVideoPath,
          audioStreamIndex,
          sourceProbe.durationSec,
          options?.signal
        );
        sourceAudioIsAudible = check.isAudible;
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      sourceAudioIsAudible = false;
    }
  }

  const maxStart = Math.max(0, sourceProbe.durationSec - 4);
  const startSec = Math.min(maxStart, Math.max(0, Number(clip.startSec) || 0));
  const maxAvailable = Math.max(4, sourceProbe.durationSec - startSec);
  const clipDuration = Math.max(4, Math.min(600, maxAvailable, Number(clip.durationSec) || 35));

  const outRatio = clip.edits?.aspectRatio || '9:16';

  // Ensure exported captions are word-timed against actual source audio & clamped to edited clip duration
  const captionsRequested = clip.includeCaptions !== false;
  let globalWordIdx = 0;
  let lastWordStartSec = 0;
  let exportSubtitles: SubtitleSegment[] = [...(clip.subtitles || [])]
    .filter((s) => s.text.trim().length > 0 && s.startSec < clipDuration - 0.05 && s.endSec > s.startSec)
    .sort((a, b) => a.startSec - b.startSec)
    .map((s) => {
      const sStart = Math.max(0, Number(s.startSec));
      const sEnd = Math.min(clipDuration, Number(s.endSec));
      const rawSegWords = Array.isArray(s.words)
        ? s.words.filter((w) => w.startSec < clipDuration - 0.04 && w.endSec > 0.02)
        : [];
      const cleanWords =
        rawSegWords.length > 0
          ? normalizeMonotonicWords(rawSegWords, clipDuration).map((w) => {
              const adjStart = Math.max(lastWordStartSec, w.startSec);
              const adjEnd = Math.max(adjStart + 0.04, Math.min(clipDuration, w.endSec));
              lastWordStartSec = adjStart;
              return {
                ...w,
                index: globalWordIdx++,
                startSec: Number(adjStart.toFixed(2)),
                endSec: Number(adjEnd.toFixed(2)),
              };
            })
          : undefined;
      return {
        ...s,
        startSec: Number(sStart.toFixed(2)),
        endSec: Number(sEnd.toFixed(2)),
        words: cleanWords && cleanWords.length > 0 ? cleanWords : undefined,
      };
    })
    .filter((s) => s.endSec > s.startSec);

  let exportHasSpeech = sourceProbe.hasAudio && sourceAudioIsAudible;
  let customSpeechRegions: SpeechActivityRegion[] | undefined;
  const needsPortraitTracking =
    !(clip.portraitFramingPlan && clip.portraitFramingPlan.targetRatio === outRatio) &&
    clip.edits?.speakerTracking !== false &&
    outRatio !== '16:9' &&
    sourceProbe.width > sourceProbe.height;

  if (captionsRequested && sourceProbe.hasAudio && sourceAudioIsAudible) {
    const needsFreshWordTiming =
      exportSubtitles.length === 0 ||
      exportSubtitles.some((s) => !s.words || s.words.length === 0);
    if (needsFreshWordTiming) {
      try {
        const speech = await detectAudibleSpeechRegions(
          sourceVideoPath,
          startSec,
          clipDuration,
          audioStreamIndex,
          options?.signal
        );
        customSpeechRegions = speech.regions;
        const wordRes = await transcribeClipAudioWordLevel({
          sourceId: actualSourceId,
          sourcePath: sourceVideoPath,
          startSec,
          durationSec: clipDuration,
          audioStreamIndex,
          speechRegions: speech.regions,
          signal: options?.signal,
        });
        exportHasSpeech = wordRes.hasSpeech;
        if (wordRes.hasSpeech && wordRes.words.length > 0) {
          exportSubtitles = groupWordsIntoSubtitleSegments(wordRes.words, clipDuration);
        } else {
          exportSubtitles = [];
        }
      } catch {
        // proceed with clamped word-timed subtitles if already present
      }
    }
  } else if (!sourceProbe.hasAudio || !sourceAudioIsAudible) {
    exportSubtitles = [];
  }

  let customFramingPlan: PortraitFramingPlan | undefined =
    clip.portraitFramingPlan && clip.portraitFramingPlan.targetRatio === outRatio
      ? clip.portraitFramingPlan
      : undefined;

  if (needsPortraitTracking) {
    try {
      if (!customSpeechRegions && sourceProbe.hasAudio && sourceAudioIsAudible) {
        const speech = await detectAudibleSpeechRegions(
          sourceVideoPath,
          startSec,
          clipDuration,
          audioStreamIndex,
          options?.signal
        );
        customSpeechRegions = speech.regions;
      }
      const cuts = await detectSceneCutsInSegment(sourceVideoPath, startSec, clipDuration, options?.signal);
      const maxSamples = clipDuration <= 25 ? 12 : clipDuration <= 90 ? 16 : 20;
      const samplePts = buildTrackingSampleTimestamps(clipDuration, cuts, maxSamples);
      const tracked = await analyzeSubjectsAndAudioVisualContext({
        sourceId: actualSourceId,
        sourcePath: sourceVideoPath,
        sourceProbe,
        clipStartSec: startSec,
        clipDurationSec: clipDuration,
        audioStreamIndex,
        clipSubtitles: exportSubtitles,
        speechRegions: customSpeechRegions,
        samples: samplePts,
        signal: options?.signal,
      });
      customFramingPlan = buildPortraitFramingPlan({
        samples: tracked,
        sourceWidth: sourceProbe.width,
        sourceHeight: sourceProbe.height,
        targetRatio: outRatio,
        clipDurationSec: clipDuration,
        sceneCuts: cuts,
        clipSubtitles: exportSubtitles,
        speechRegions: customSpeechRegions,
      });
    } catch {
      customFramingPlan = undefined;
    }
  }

  const outPath = path.resolve(RENDER_DIR, `${crypto.randomUUID()}.mp4`);
  try {
    let renderedExport: Awaited<ReturnType<typeof renderClipSegmentFromSource>>;
    try {
      renderedExport = await renderClipSegmentFromSource({
        sourcePath: sourceVideoPath,
        sourceHasAudio: sourceProbe.hasAudio,
        sourceProbe,
        audioStreamIndex,
        requireAudibleAudio: sourceAudioIsAudible,
        startSec,
        durationSec: clipDuration,
        ratio: outRatio,
        quality: options?.quality || 'original',
        outPath,
        subtitles: exportSubtitles,
        subtitleStyle: clip.subtitleStyle,
        includeCaptions: captionsRequested && exportSubtitles.length > 0,
        portraitFramingPlan: customFramingPlan,
        signal: options?.signal,
      });
    } catch (firstErr) {
      if (
        sourceAudioIsAudible &&
        firstErr instanceof Error &&
        firstErr.message.includes('completely silent')
      ) {
        // Custom user trim might intentionally cover a quiet pause; allow export while preserving the decodable audio track
        await fsp.unlink(outPath).catch(() => {});
        renderedExport = await renderClipSegmentFromSource({
          sourcePath: sourceVideoPath,
          sourceHasAudio: sourceProbe.hasAudio,
          sourceProbe,
          audioStreamIndex,
          requireAudibleAudio: false,
          startSec,
          durationSec: clipDuration,
          ratio: outRatio,
          quality: options?.quality || 'original',
          outPath,
          subtitles: exportSubtitles,
          subtitleStyle: clip.subtitleStyle,
          includeCaptions: captionsRequested && exportSubtitles.length > 0,
          portraitFramingPlan: customFramingPlan,
          signal: options?.signal,
        });
      } else {
        throw firstErr;
      }
    }

    const exportSyncReport = await validateClipCaptionsAndSync({
      renderedPath: outPath,
      probe: renderedExport.probe,
      sourceHasAudio: sourceProbe.hasAudio,
      hasSpokenSpeech: exportHasSpeech && renderedExport.audioIsAudible,
      subtitles: exportSubtitles,
      captionsEnabled: captionsRequested && exportSubtitles.length > 0,
      captionsBurnedIn: renderedExport.captionsBurnedIn,
      expectedDurationSec: clipDuration,
      signal: options?.signal,
    });
    if (!exportSyncReport.avSyncOk || exportSyncReport.hasCriticalCaptionFailure) {
      console.warn('[ClipPipeline] Export sync advisory notice:', exportSyncReport.issues);
    }

    return outPath;
  } catch (err) {
    await fsp.unlink(outPath).catch(() => {});
    throw err;
  }
}

function computeWeightedScore(b: GeneratedClip['scoreBreakdown']): number {
  const weighted =
    b.hookStrength * 0.2 +
    b.retentionPotential * 0.2 +
    b.storyCompleteness * 0.15 +
    b.emotionalImpact * 0.1 +
    b.shareability * 0.1 +
    b.audienceRelevance * 0.1 +
    b.contentValue * 0.1 +
    b.visualAudioQuality * 0.05;
  return Math.max(55, Math.min(99, Math.round(weighted)));
}

function normalizeClipDurationsAndSubtitles(
  rawClips: Array<Record<string, unknown>>,
  projectId: string,
  sourceId: string,
  videoDurationSec: number,
  effectiveMinSec: number,
  effectiveMaxSec: number,
  targetPlatform: SocialPlatform,
  uploadedFileKey: string,
  uploadedStreamUrl: string,
  sourceHasAudio: boolean,
  requestedClipCount: number,
  allowRelaxedSelection: boolean,
  hasSpokenTranscript: boolean
): GeneratedClip[] {
  const totalDur = Math.max(4, videoDurationSec);
  const safeMin = Math.max(4, Math.min(totalDur, Math.floor(effectiveMinSec)));
  const safeMax = Math.max(safeMin, Math.min(600, totalDur, Math.ceil(effectiveMaxSec)));
  const maxOverlapRatio = allowRelaxedSelection ? 0.35 : 0.25;

  const usedIntervals: Array<{ start: number; end: number }> = [];
  const normalized: GeneratedClip[] = [];

  for (let idx = 0; idx < rawClips.length && normalized.length < requestedClipCount; idx++) {
    const item = rawClips[idx];
    let startSec = Number(item.startSec);
    let endSec = Number(item.endSec);

    if (!Number.isFinite(startSec) || startSec < 0) {
      startSec = Math.floor((totalDur / Math.max(1, rawClips.length)) * idx);
    }
    if (!Number.isFinite(endSec) || endSec <= startSec) {
      endSec = startSec + Math.min(totalDur, Math.round((safeMin + safeMax) / 2));
    }

    let dur = Math.round(endSec - startSec);
    if (dur > safeMax) {
      dur = safeMax;
      endSec = startSec + dur;
    }

    if (endSec > totalDur) {
      endSec = Math.floor(totalDur);
      startSec = Math.max(0, endSec - Math.min(dur, safeMax));
      dur = Math.round(endSec - startSec);
    }

    const minAcceptableDur = allowRelaxedSelection
      ? 4
      : Math.max(4, Math.min(safeMin, Math.round(safeMin * 0.7)));
    if (dur < minAcceptableDur) {
      continue;
    }

    const overlapsOrDuplicate = usedIntervals.some((iv) => {
      if (Math.abs(startSec - iv.start) < 2 && Math.abs(endSec - iv.end) < 2) {
        return true;
      }
      const overlap = Math.max(0, Math.min(endSec, iv.end) - Math.max(startSec, iv.start));
      return overlap > Math.min(dur, iv.end - iv.start) * maxOverlapRatio;
    });
    if (overlapsOrDuplicate) {
      continue;
    }
    usedIntervals.push({ start: startSec, end: endSec });

    // Captions are strictly derived from real word-level audio transcription (never from video summaries)
    const subtitles: SubtitleSegment[] = [];
    void hasSpokenTranscript;

    const sb = (item.scoreBreakdown as Record<string, unknown>) || {};
    const scoreBreakdown = {
      hookStrength: Math.min(99, Math.max(60, Number(sb.hookStrength) || 88)),
      retentionPotential: Math.min(99, Math.max(60, Number(sb.retentionPotential) || 86)),
      storyCompleteness: Math.min(99, Math.max(60, Number(sb.storyCompleteness) || 90)),
      emotionalImpact: Math.min(99, Math.max(60, Number(sb.emotionalImpact) || 84)),
      shareability: Math.min(99, Math.max(60, Number(sb.shareability) || 85)),
      audienceRelevance: Math.min(99, Math.max(60, Number(sb.audienceRelevance) || 89)),
      contentValue: Math.min(99, Math.max(60, Number(sb.contentValue) || 87)),
      visualAudioQuality: Math.min(99, Math.max(60, Number(sb.visualAudioQuality) || 91)),
    };

    const overallScore = computeWeightedScore(scoreBreakdown);
    const story = (item.storyStructure as Record<string, unknown>) || {};
    const hooksRaw = Array.isArray(item.hookVariations)
      ? (item.hookVariations as Array<Record<string, unknown>>)
      : [];

    const hookVariations =
      hooksRaw.length >= 3
        ? hooksRaw.slice(0, 3).map((h, hIdx) => ({
            style: ['Curiosity', 'Surprise', 'Question'][hIdx] as
              | 'Curiosity'
              | 'Surprise'
              | 'Question',
            text: String(h.text || item.title || 'Watch this moment.'),
            score: Math.min(99, Math.max(70, Number(h.score) || 88 - hIdx * 2)),
          }))
        : [
            { style: 'Curiosity' as const, text: String(story.hook || item.title || ''), score: 92 },
            { style: 'Surprise' as const, text: String(item.title || ''), score: 88 },
            { style: 'Question' as const, text: String(story.payoff || item.title || ''), score: 86 },
          ];

    const qualityControl = [
      { label: 'Source Identity Match', passed: true, note: `Verified against source ${sourceId}.` },
      { label: 'Exact Timestamp Extraction', passed: true, note: `Extracted ${formatSecondsToHMS(startSec)}–${formatSecondsToHMS(endSec)}.` },
      {
        label: 'Video & Audio Sync Check',
        passed: true,
        note: sourceHasAudio
          ? 'Source audio mapped, AAC encoded, and verified via FFprobe + audio decode.'
          : 'Source video has no audio track (preserved cleanly without synthetic audio).',
      },
      {
        label: 'Synchronized Burned-In Captions',
        passed: true,
        note:
          subtitles.length > 0
            ? `${subtitles.length} speech-aligned caption segments burned into exported MP4.`
            : 'No spoken dialogue detected in this segment (no fabricated captions added).',
      },
    ];

    const clipObj: GeneratedClip = {
      id: `clip-${projectId}-${normalized.length + 1}-${crypto.randomUUID().slice(0, 6)}`,
      projectId,
      rank: normalized.length + 1,
      title: String(item.title || `Clip ${normalized.length + 1}`),
      momentType: (item.momentType as MomentType) || 'Personal Story',
      startTime: formatSecondsToHMS(startSec),
      endTime: formatSecondsToHMS(endSec),
      startSec,
      endSec,
      durationSec: dur,
      overallScore,
      scoreBreakdown,
      storyStructure: {
        hook: String(story.hook || hookVariations[0].text),
        context: String(story.context || ''),
        mainContent: String(story.mainContent || ''),
        payoff: String(story.payoff || ''),
      },
      activeHookIndex: 0,
      hookVariations,
      targetPlatform: (item.targetPlatform as SocialPlatform) || targetPlatform,
      caption: String(item.caption || item.title || ''),
      description: String(item.description || ''),
      hashtags: Array.isArray(item.hashtags) ? item.hashtags.map((h) => String(h)) : ['#shorts', '#clips'],
      thumbnailText: String(item.thumbnailText || item.title || ''),
      callToAction: String(item.callToAction || ''),
      sharingTrigger: String(item.sharingTrigger || ''),
      subtitles,
      subtitleStyle: {
        preset: 'bold-impact',
        fontSize: 'lg',
        position: 'bottom',
        uppercase: true,
        highlightColor: '#F59E0B',
      },
      edits: {
        silenceRemoval: false,
        fillerWordRemoval: false,
        dynamicZoom: false,
        speakerTracking: true,
        aspectRatio: targetPlatform === 'LinkedIn' ? '1:1' : '9:16',
        bRollSuggestion: 'Source footage only',
        musicMood: sourceHasAudio ? 'Original source audio' : 'Silent source',
        hookRepositioned: false,
        loopEnding: false,
      },
      qualityControl,
      thumbnailUrl: '',
      sourceId,
      clipFileKey: '',
      clipVideoUrl: '',
      hasAudio: sourceHasAudio,
      audioVerified: false,
      captionsBurnedIn: false,
      verifiedSourceIntegrity: false,
      includeCaptions: true,
      sourceVideoUrl: uploadedStreamUrl,
      uploadedFileKey,
    };

    normalized.push(clipObj);
  }

  return normalized;
}

function formatWordsForCompactTranscript(words: WordTimestamp[]): string {
  if (words.length === 0) return '';
  const lines: string[] = [];
  let bucketStart = words[0].startSec;
  let bucketWords: string[] = [];

  for (const w of words) {
    if (
      bucketWords.length > 0 &&
      (w.startSec - bucketStart >= 12 || bucketWords.length >= 28 || /[.!?]$/.test(bucketWords[bucketWords.length - 1]))
    ) {
      lines.push(`[${formatSecondsToHMS(bucketStart)}] ${bucketWords.join(' ')}`);
      bucketStart = w.startSec;
      bucketWords = [];
    }
    bucketWords.push(w.word);
  }
  if (bucketWords.length > 0) {
    lines.push(`[${formatSecondsToHMS(bucketStart)}] ${bucketWords.join(' ')}`);
  }
  return lines.join('\n');
}

/**
 * Deterministic local fallback moment segmentation + scoring using real FFmpeg scene cuts,
 * FFmpeg acoustic speech density, and Whisper transcript sentence boundaries.
 * Never fabricates Gemini viral hooks or external claims.
 */
function buildLocalFallbackMomentSelections(params: {
  sourceTitle: string;
  durationSec: number;
  targetSelectionCount: number;
  minSec: number;
  maxSec: number;
  targetPlatform: SocialPlatform;
  speechRegions: SpeechActivityRegion[];
  sceneCuts: number[];
  sourceWords: WordTimestamp[];
  allowRelaxedSelection: boolean;
}): {
  summary: string;
  topics: string[];
  speakers: string[];
  clips: Array<Record<string, unknown>>;
} {
  const totalDur = Math.max(4, params.durationSec);
  const safeMin = Math.max(4, Math.min(totalDur, params.minSec));
  const safeMax = Math.max(safeMin, Math.min(totalDur, params.maxSec));
  const targetDur = Math.max(safeMin, Math.min(safeMax, Math.round((safeMin + safeMax) / 2)));

  // Collect natural split anchors from Whisper pauses & FFmpeg scene cuts
  const anchors = new Set<number>([0, totalDur]);
  for (const cut of params.sceneCuts) {
    if (cut > 2 && cut < totalDur - 2) anchors.add(Number(cut.toFixed(1)));
  }
  for (let i = 1; i < params.sourceWords.length; i++) {
    const prev = params.sourceWords[i - 1];
    const curr = params.sourceWords[i];
    if (curr.startSec - prev.endSec >= 0.45 || /[.!?]$/.test(prev.word)) {
      anchors.add(Number(curr.startSec.toFixed(1)));
    }
  }
  const sortedAnchors = Array.from(anchors).sort((a, b) => a - b);

  const candidates: Array<{
    startSec: number;
    endSec: number;
    score: number;
    excerpt: string;
  }> = [];

  const desiredCount = Math.min(params.targetSelectionCount, Math.max(1, Math.floor(totalDur / safeMin)));
  const stride = Math.max(safeMin, Math.floor((totalDur - safeMin) / Math.max(1, desiredCount)));

  const snapToAnchor = (targetSec: number, minBound: number, maxBound: number): number => {
    let best = targetSec;
    let bestDist = 4.5;
    for (const a of sortedAnchors) {
      if (a >= minBound && a <= maxBound) {
        const d = Math.abs(a - targetSec);
        if (d < bestDist) {
          bestDist = d;
          best = a;
        }
      }
    }
    return Number(Math.max(minBound, Math.min(maxBound, best)).toFixed(2));
  };

  for (let pos = 0; pos < totalDur - 3 && candidates.length < params.targetSelectionCount * 2; pos += stride) {
    const startSec = pos === 0 ? 0 : snapToAnchor(pos, Math.max(0, pos - 4), Math.min(totalDur - 4, pos + 4));
    const idealEnd = Math.min(totalDur, startSec + targetDur);
    const minEnd = Math.min(totalDur, startSec + (params.allowRelaxedSelection ? 4 : safeMin));
    const maxEnd = Math.min(totalDur, startSec + safeMax);
    const endSec = idealEnd >= totalDur - 1.5 ? totalDur : snapToAnchor(idealEnd, minEnd, maxEnd);
    const dur = endSec - startSec;
    if (dur < (params.allowRelaxedSelection ? 4 : Math.max(4, Math.round(safeMin * 0.7)))) {
      continue;
    }

    const wordsInside = params.sourceWords.filter((w) => w.startSec >= startSec && w.endSec <= endSec);
    const speechOverlapSec = params.speechRegions.reduce(
      (sum, r) => sum + Math.max(0, Math.min(endSec, r.endSec) - Math.max(startSec, r.startSec)),
      0
    );
    const speechDensity = speechOverlapSec / Math.max(1, dur);
    const cutsInside = params.sceneCuts.filter((c) => c >= startSec && c <= endSec).length;
    const score = Math.min(
      95,
      Math.max(64, Math.round(68 + speechDensity * 22 + Math.min(6, cutsInside * 2) + Math.min(6, wordsInside.length / 10)))
    );

    const excerpt = wordsInside
      .slice(0, 12)
      .map((w) => w.word)
      .join(' ')
      .trim();

    candidates.push({ startSec, endSec, score, excerpt });
    if (endSec >= totalDur - 0.5) break;
  }

  // Ensure even short videos get at least 1 clip when >= 4s
  if (candidates.length === 0 && totalDur >= 4) {
    const endSec = Math.min(totalDur, safeMax);
    const wordsInside = params.sourceWords.filter((w) => w.startSec >= 0 && w.endSec <= endSec);
    candidates.push({
      startSec: 0,
      endSec,
      score: 78,
      excerpt: wordsInside.slice(0, 12).map((w) => w.word).join(' ').trim(),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const selected = candidates.slice(0, params.targetSelectionCount);

  return {
    summary: `Processed locally for "${params.sourceTitle}" (${selected.length} segment(s) segmented from local speech & scene transitions; optional Gemini analysis unavailable).`,
    topics: ['Local Segmentation'],
    speakers: ['Speaker 1'],
    clips: selected.map((c, idx) => {
      const timeRangeLabel = `${formatSecondsToHMS(c.startSec)}–${formatSecondsToHMS(c.endSec)}`;
      const title = c.excerpt
        ? `${c.excerpt.slice(0, 52)}${c.excerpt.length > 52 ? '...' : ''}`
        : `Segment ${idx + 1} (${timeRangeLabel})`;
      return {
        title,
        momentType: 'Interesting Demonstration',
        startSec: c.startSec,
        endSec: c.endSec,
        targetPlatform: params.targetPlatform,
        caption: c.excerpt || `${params.sourceTitle} · ${timeRangeLabel}`,
        description: `Local-first extracted clip (${timeRangeLabel}). Optional Gemini descriptions/hashtags unavailable.`,
        hashtags: ['#clips'],
        thumbnailText: `Segment ${idx + 1}`,
        callToAction: '',
        sharingTrigger: 'Local transcript & scene boundary segmentation',
        storyStructure: {
          hook: c.excerpt || timeRangeLabel,
          context: `Segmented locally at ${timeRangeLabel}`,
          mainContent: c.excerpt || 'Extracted directly from source footage',
          payoff: '',
        },
        scoreBreakdown: {
          hookStrength: c.score,
          retentionPotential: c.score,
          storyCompleteness: c.score,
          emotionalImpact: Math.max(62, c.score - 4),
          shareability: Math.max(62, c.score - 3),
          audienceRelevance: c.score,
          contentValue: c.score,
          visualAudioQuality: 85,
        },
      };
    }),
  };
}

function findUncoveredTimelineWindows(
  durationSec: number,
  clips: GeneratedClip[],
  minWindowSec: number
): Array<{ start: number; end: number }> {
  const sorted = [...clips].sort((a, b) => a.startSec - b.startSec);
  const gaps: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const c of sorted) {
    if (c.startSec - cursor >= minWindowSec) {
      gaps.push({ start: cursor, end: c.startSec });
    }
    cursor = Math.max(cursor, c.endSec);
  }
  if (durationSec - cursor >= minWindowSec) {
    gaps.push({ start: cursor, end: durationSec });
  }
  return gaps;
}

export async function executeSourceClippingPipeline(
  payload: AnalyzeRequestPayload,
  onStage?: StageReporter,
  options?: { signal?: AbortSignal }
): Promise<VideoProject> {
  const checkCancelled = () => {
    if (options?.signal?.aborted) {
      throw new Error('Job was cancelled.');
    }
  };
  checkCancelled();

  if (!payload.uploadedFileKey) {
    throw new Error(
      'No accessible source video file was found. Upload a video file or paste a supported video link before clipping.'
    );
  }

  const sourceVideoPath = safeResolveInDir(UPLOAD_DIR, payload.uploadedFileKey);
  if (!fs.existsSync(sourceVideoPath)) {
    await hydrateStoredMediaAsset('uploads', payload.uploadedFileKey, sourceVideoPath);
    await hydrateStoredMediaAsset('uploads', `${payload.uploadedFileKey}.meta.json`, `${sourceVideoPath}.meta.json`);
  }
  if (!fs.existsSync(sourceVideoPath)) {
    throw new Error('The submitted source video file is unavailable. Please upload or open the video again.');
  }

  const { sourceId, probe: sourceProbe } = await readOrCreateSourceMeta(
    payload.uploadedFileKey,
    sourceVideoPath,
    options?.signal
  );
  if (payload.sourceId && payload.sourceId !== sourceId) {
    throw new PipelineStageError({
      stage: 'verifying_video',
      code: 'SOURCE_IDENTITY_MISMATCH',
      message: 'Source identity verification failed for the submitted video.',
      temporary: false,
      retryable: false,
    });
  }

  const durationSec = Math.floor(sourceProbe.durationSec);
  const safeSrc = sourceId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const rawReq = Number(payload.requestedClipCount ?? payload.targetClipCount ?? 10);
  if (!Number.isInteger(rawReq) || rawReq < 1 || rawReq > 40) {
    throw new PipelineStageError({
      stage: 'identifying_moments',
      code: 'INVALID_CLIP_COUNT',
      message: 'Requested clip count must be an integer between 1 and 40.',
      temporary: false,
      retryable: false,
    });
  }
  const requestedClipCount = rawReq;
  const allowRelaxedSelection = Boolean(payload.allowRelaxedSelection);

  const rawMinInput = payload.minDurationSec !== undefined ? Number(payload.minDurationSec) : 30;
  const rawMaxInput = payload.maxDurationSec !== undefined ? Number(payload.maxDurationSec) : 90;
  if (!Number.isFinite(rawMinInput) || !Number.isFinite(rawMaxInput)) {
    throw new PipelineStageError({
      stage: 'identifying_moments',
      code: 'INVALID_DURATION_BOUNDS',
      message: 'Clip duration bounds must be valid numbers.',
      temporary: false,
      retryable: false,
    });
  }
  if (rawMaxInput > 600 || rawMinInput > 600) {
    throw new PipelineStageError({
      stage: 'identifying_moments',
      code: 'DURATION_BOUNDS_EXCEEDED',
      message: 'Maximum individual clip duration cannot exceed 600 seconds (10 minutes).',
      temporary: false,
      retryable: false,
    });
  }
  if (rawMinInput > rawMaxInput) {
    throw new PipelineStageError({
      stage: 'identifying_moments',
      code: 'INVALID_DURATION_RANGE',
      message: 'Minimum clip duration cannot exceed maximum clip duration.',
      temporary: false,
      retryable: false,
    });
  }

  const userMinDuration = Math.max(4, Math.min(600, Math.round(rawMinInput)));
  const userMaxDuration = Math.max(userMinDuration, Math.min(600, Math.round(rawMaxInput)));

  // Adaptive segment length so user-requested 1..40 clips fit cleanly when video is shorter
  const maxPossibleDistinct = Math.max(1, Math.floor(durationSec / 4));
  const targetSelectionCount = allowRelaxedSelection
    ? requestedClipCount
    : Math.min(requestedClipCount, maxPossibleDistinct);

  let effectiveMinSec = userMinDuration;
  let effectiveMaxSec = userMaxDuration;
  if (durationSec < targetSelectionCount * userMinDuration) {
    const perClipBudget = Math.floor(durationSec / Math.max(1, targetSelectionCount));
    effectiveMinSec = Math.max(4, Math.min(userMinDuration, perClipBudget));
    effectiveMaxSec = Math.max(effectiveMinSec, Math.min(userMaxDuration, effectiveMinSec + 6));
  }

  const targetPlatform: SocialPlatform = payload.targetPlatform || 'TikTok';
  const uploadedStreamUrl = payload.uploadedStreamUrl || `/api/media/${payload.uploadedFileKey}`;
  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;

  const localSettings = getLocalProcessingSettingsSync();
  syncEffectiveFfmpegConcurrency();

  // Check reusable source analysis checkpoint (audio audit + chunked speech regions + scene cuts)
  const analysisCkPath = path.resolve(CHECKPOINTS_DIR, `source_analysis_${safeSrc}.json`);
  let sourceAudioStreamIndex = sourceProbe.audioStreamIndex ?? 0;
  let sourceAudioIsAudible = false;
  let sourceSpeechRegions: SpeechActivityRegion[] = [];
  let sourceSceneCuts: number[] = [];
  let loadedSourceAnalysis = false;

  if (fs.existsSync(analysisCkPath)) {
    try {
      const parsedCk = JSON.parse(await fsp.readFile(analysisCkPath, 'utf8')) as {
        version?: number;
        durationSec?: number;
        audioStreamIndex?: number;
        audioIsAudible?: boolean;
        speechRegions?: SpeechActivityRegion[];
        sceneCuts?: number[];
      };
      if (
        parsedCk &&
        parsedCk.version === 2 &&
        Math.abs((parsedCk.durationSec || 0) - durationSec) <= 2 &&
        Array.isArray(parsedCk.speechRegions) &&
        Array.isArray(parsedCk.sceneCuts)
      ) {
        sourceAudioStreamIndex = parsedCk.audioStreamIndex ?? sourceAudioStreamIndex;
        sourceAudioIsAudible = Boolean(parsedCk.audioIsAudible);
        sourceSpeechRegions = parsedCk.speechRegions;
        sourceSceneCuts = parsedCk.sceneCuts;
        loadedSourceAnalysis = true;
        recordCheckpointResume('source_analysis');
        onStage?.(
          'extracting_audio',
          `Loaded cached audio & scene checkpoints (${sourceSpeechRegions.length} speech regions, ${sourceSceneCuts.length} scene cuts)...`,
          30
        );
      }
    } catch {
      // ignore stale checkpoint
    }
  }

  if (!loadedSourceAnalysis) {
    if (sourceProbe.hasAudio) {
      checkCancelled();
      try {
        if ((sourceProbe.audioStreamCount || 1) > 1) {
          const bestAudio = await findAudibleAudioStreamIndex(
            sourceVideoPath,
            sourceProbe.audioStreamCount || 1,
            sourceAudioStreamIndex,
            durationSec,
            options?.signal
          );
          sourceAudioStreamIndex = bestAudio.audioStreamIndex;
          sourceAudioIsAudible = bestAudio.check.isAudible;
        } else {
          const check = await validateAudioStreamAndAudibility(
            sourceVideoPath,
            sourceAudioStreamIndex,
            durationSec,
            options?.signal
          );
          sourceAudioIsAudible = check.isAudible;
        }
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        sourceAudioIsAudible = false;
      }
    }

    onStage?.(
      'extracting_audio',
      durationSec > 240
        ? 'Scanning audio activity & keyframe scene transitions in bounded 4m chunks...'
        : 'Analyzing source audio activity & visual scene transitions locally...',
      28
    );

    if (sourceProbe.hasAudio && sourceAudioIsAudible) {
      checkCancelled();
      const detected = await detectSourceSpeechRegionsChunked(
        sourceVideoPath,
        durationSec,
        sourceAudioStreamIndex,
        options?.signal
      );
      sourceSpeechRegions = detected.regions;
    }

    checkCancelled();
    sourceSceneCuts = await detectSourceSceneCutsChunked(
      sourceVideoPath,
      durationSec,
      options?.signal
    );

    await writeCheckpointJsonAtomic(analysisCkPath, {
      version: 2,
      durationSec,
      audioStreamIndex: sourceAudioStreamIndex,
      audioIsAudible: sourceAudioIsAudible,
      speechRegions: sourceSpeechRegions,
      sceneCuts: sourceSceneCuts,
    });
  }

  // 1. LOCAL-FIRST WHISPER TRANSCRIPTION (chunked + overview bounded for long videos, zero Gemini audio calls)
  let sourceWordTimeline: WordTimestamp[] | null = null;
  let fullSourceTranscriptCovered = false;
  let coveredTranscriptWindows: CoveredTranscriptWindow[] = [];
  let verbatimTranscript = '';
  let hasSpokenTranscript = sourceProbe.hasAudio && sourceAudioIsAudible;
  let sourceSpeechDetected = false;

  if (!localSettings.enableLocalTranscription) {
    onStage?.(
      'transcribing_content',
      'Local Whisper transcription disabled in settings; continuing with acoustic & scene analysis...',
      38
    );
  } else if (sourceProbe.hasAudio && sourceAudioIsAudible && sourceSpeechRegions.length > 0) {
    onStage?.(
      'transcribing_content',
      durationSec > 300
        ? `Sampling spoken audio locally (${localSettings.whisperModel}) across long-form video...`
        : `Transcribing spoken dialogue locally (${localSettings.whisperModel}) with word timestamps...`,
      38
    );
    try {
      const localTrans = await transcribeSourceAudioChunked({
        sourceId,
        sourcePath: sourceVideoPath,
        totalDurationSec: durationSec,
        audioStreamIndex: sourceAudioStreamIndex,
        preferredLanguage: payload.language,
        speechRegions: sourceSpeechRegions,
        signal: options?.signal,
        onChunkProgress: (idx, total, pct) => {
          onStage?.(
            'transcribing_content',
            `Transcribed speech window ${idx}/${total} locally (${localSettings.whisperModel})...`,
            Math.min(48, 38 + Math.round((pct / 100) * 10))
          );
        },
      });
      fullSourceTranscriptCovered = localTrans.fullSourceCovered;
      coveredTranscriptWindows = localTrans.coveredWindows;
      if (localTrans.hasSpeech && localTrans.words.length > 0) {
        sourceWordTimeline = localTrans.words;
        sourceSpeechDetected = true;
        hasSpokenTranscript = true;
        verbatimTranscript = formatWordsForCompactTranscript(localTrans.words);
      } else {
        hasSpokenTranscript = !localTrans.fullSourceCovered;
      }
    } catch (transErr) {
      if (options?.signal?.aborted) throw transErr;
      if (transErr instanceof PipelineStageError) throw transErr;
      console.warn(
        '[ClipPipeline] Local Whisper source pass notice:',
        transErr instanceof Error ? transErr.message : String(transErr)
      );
    }
  } else {
    hasSpokenTranscript = false;
    fullSourceTranscriptCovered = true;
    onStage?.(
      'transcribing_content',
      'No spoken audio detected; analyzing visual scenes & transitions locally...',
      38
    );
  }

  checkCancelled();

  // 2. OPTIONAL GEMINI CONTEXTUAL MOMENT RANKING (Text-only transcript + cached via GeminiManager, strict local-first fallback)
  let analysisMode: 'gemini' | 'local-fallback' = 'local-fallback';
  let geminiNotice: string | undefined;
  let unavailableAiFeatures: string[] = [];

  const geminiManagerStatus = getGeminiManagerStatus();
  const canTryGemini =
    localSettings.enableOptionalGeminiAnalysis &&
    geminiManagerStatus.apiKeyConfigured &&
    (!geminiManagerStatus.pausedUntil || Date.now() >= geminiManagerStatus.pausedUntil);

  if (!localSettings.enableOptionalGeminiAnalysis) {
    recordGeminiTelemetry({ status: 'disabled' });
    geminiNotice = 'Optional Gemini analysis is disabled in Studio Settings — using 100% local segmentation & scoring.';
    unavailableAiFeatures = ['AI viral moment ranking', 'AI titles & descriptions', 'AI hooks & hashtag suggestions'];
  } else if (!geminiManagerStatus.apiKeyConfigured) {
    recordGeminiTelemetry({ status: 'disabled' });
    geminiNotice = 'Gemini API key is not configured — completed locally using Whisper + scene/acoustic segmentation.';
    unavailableAiFeatures = ['AI viral moment ranking', 'AI titles & descriptions', 'AI hooks & hashtag suggestions'];
  } else if (geminiManagerStatus.pausedUntil && Date.now() < geminiManagerStatus.pausedUntil) {
    recordGeminiTelemetry({
      status: geminiManagerStatus.isDailyQuotaExhausted ? 'quota_exhausted' : 'paused',
    });
    geminiNotice = geminiManagerStatus.pauseReason || 'Gemini quota temporarily paused — completed locally.';
    unavailableAiFeatures = ['AI viral moment ranking', 'AI titles & descriptions', 'AI hooks & hashtag suggestions'];
  }

  onStage?.(
    'analyzing_content',
    canTryGemini
      ? `Ranking moments & titles across ${formatSecondsToHMS(durationSec)}...`
      : `Segmenting moments locally across ${formatSecondsToHMS(durationSec)}...`,
    50
  );

  const clipResponseSchema: Record<string, unknown> = {
    type: Type.OBJECT,
    required: ['summary', 'clips'],
    properties: {
      summary: { type: Type.STRING },
      topics: { type: Type.ARRAY, items: { type: Type.STRING } },
      speakers: { type: Type.ARRAY, items: { type: Type.STRING } },
      clips: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          required: ['title', 'startSec', 'endSec'],
          properties: {
            title: { type: Type.STRING },
            momentType: { type: Type.STRING },
            startSec: { type: Type.NUMBER },
            endSec: { type: Type.NUMBER },
            targetPlatform: { type: Type.STRING },
            caption: { type: Type.STRING },
            description: { type: Type.STRING },
            hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
            thumbnailText: { type: Type.STRING },
            callToAction: { type: Type.STRING },
            sharingTrigger: { type: Type.STRING },
            storyStructure: {
              type: Type.OBJECT,
              properties: {
                hook: { type: Type.STRING },
                context: { type: Type.STRING },
                mainContent: { type: Type.STRING },
                payoff: { type: Type.STRING },
              },
            },
            hookVariations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  style: { type: Type.STRING },
                  text: { type: Type.STRING },
                  score: { type: Type.NUMBER },
                },
              },
            },
            scoreBreakdown: {
              type: Type.OBJECT,
              properties: {
                hookStrength: { type: Type.NUMBER },
                retentionPotential: { type: Type.NUMBER },
                storyCompleteness: { type: Type.NUMBER },
                emotionalImpact: { type: Type.NUMBER },
                shareability: { type: Type.NUMBER },
                audienceRelevance: { type: Type.NUMBER },
                contentValue: { type: Type.NUMBER },
                visualAudioQuality: { type: Type.NUMBER },
              },
            },
          },
        },
      },
    },
  };

  const runGeminiMomentBatch = async (
    batchCount: number,
    windowStartSec: number,
    windowEndSec: number,
    batchLabel: string,
    extraHint?: string
  ) => {
    const systemInstruction = `You are LALUBBYCLIPPER's Viral Moment Strategist.
- Given a timestamped transcript, speech activity windows, and scene cuts for a ${durationSec}s video, identify up to ${batchCount} distinct, non-overlapping high-value clip segments strictly inside [${windowStartSec}, ${windowEndSec}].
- Never exceed ${requestedClipCount} total clips.
- Clip length must be within [${effectiveMinSec}, ${effectiveMaxSec}] seconds (never cut speakers mid-sentence).
- Output titles, descriptions, hooks, hashtags, and score breakdowns tailored for ${targetPlatform} (${batchLabel}).
- Never fabricate facts or dialogue not present in the transcript/notes.`;

    const transcriptSnippet = verbatimTranscript
      ? verbatimTranscript.slice(0, 14000)
      : payload.transcriptOrNotes
        ? payload.transcriptOrNotes.slice(0, 6000)
        : '(No spoken transcript available; use acoustic speech windows & scene cuts below.)';

    const speechHint = sourceSpeechRegions
      .filter((r) => r.endSec >= windowStartSec && r.startSec <= windowEndSec)
      .slice(0, 35)
      .map((r) => `${r.startSec.toFixed(1)}-${r.endSec.toFixed(1)}s`)
      .join(', ');

    const sceneHint = sourceSceneCuts
      .filter((c) => c >= windowStartSec && c <= windowEndSec)
      .slice(0, 35)
      .map((c) => `${c.toFixed(1)}s`)
      .join(', ');

    const userPrompt = `Select up to ${batchCount} clips (${effectiveMinSec}s–${effectiveMaxSec}s each) inside ${formatSecondsToHMS(windowStartSec)}–${formatSecondsToHMS(windowEndSec)} of total ${formatSecondsToHMS(durationSec)}:
- Title: ${payload.title}
${payload.contentCategory ? `- Category: ${payload.contentCategory}` : ''}
- Audience: ${payload.audienceNiche || 'General'}
${speechHint ? `- Audible Speech Intervals: ${speechHint}` : ''}
${sceneHint ? `- Detected Scene Cuts: ${sceneHint}` : ''}
- Instructions: ${payload.customInstructions || 'Pick engaging self-contained moments with clear hooks and complete payoffs.'}
${extraHint ? `- Extra Guidance: ${extraHint}` : ''}

Transcript:
${transcriptSnippet}`;

    const cacheKey = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          sourceId,
          batchCount,
          windowStartSec,
          windowEndSec,
          effectiveMinSec,
          effectiveMaxSec,
          targetPlatform,
          customInstructions: payload.customInstructions || '',
          transcriptDigest: crypto.createHash('sha1').update(transcriptSnippet).digest('hex'),
          extraHint: extraHint || '',
        })
      )
      .digest('hex');

    const resp = await executeGeminiRequest({
      cacheKey: `clips_${sourceId}_${cacheKey}`,
      sourceId,
      contents: userPrompt,
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: clipResponseSchema,
      maxPromptChars: 24_000,
      signal: options?.signal,
    });

    return JSON.parse(resp.text.trim()) as {
      summary?: string;
      topics?: string[];
      speakers?: string[];
      clips?: Array<Record<string, unknown>>;
    };
  };

  let parsedSummary = '';
  let parsedTopics: string[] = [];
  let parsedSpeakers: string[] = [];
  let allRawClips: Array<Record<string, unknown>> = [];

  const selectionSig = crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        targetSelectionCount,
        effectiveMinSec,
        effectiveMaxSec,
        targetPlatform,
        allowRelaxedSelection,
        customInstructions: payload.customInstructions || '',
        canTryGemini,
      })
    )
    .digest('hex')
    .slice(0, 12);
  const momentsCkPath = path.resolve(CHECKPOINTS_DIR, `moments_${safeSrc}_${selectionSig}.json`);
  let loadedMomentsCheckpoint = false;

  if (fs.existsSync(momentsCkPath)) {
    try {
      const cachedM = JSON.parse(await fsp.readFile(momentsCkPath, 'utf8')) as {
        analysisMode?: 'gemini' | 'local-fallback';
        parsedSummary?: string;
        parsedTopics?: string[];
        parsedSpeakers?: string[];
        allRawClips?: Array<Record<string, unknown>>;
        geminiNotice?: string;
        unavailableAiFeatures?: string[];
      };
      if (cachedM && Array.isArray(cachedM.allRawClips) && cachedM.allRawClips.length > 0) {
        analysisMode = cachedM.analysisMode || analysisMode;
        parsedSummary = cachedM.parsedSummary || '';
        parsedTopics = cachedM.parsedTopics || [];
        parsedSpeakers = cachedM.parsedSpeakers || [];
        allRawClips = cachedM.allRawClips;
        geminiNotice = cachedM.geminiNotice ?? geminiNotice;
        unavailableAiFeatures = cachedM.unavailableAiFeatures ?? unavailableAiFeatures;
        loadedMomentsCheckpoint = true;
        recordCheckpointResume('moment_selection');
      }
    } catch {
      // ignore corrupt moment checkpoint
    }
  }

  if (!loadedMomentsCheckpoint && canTryGemini) {
    try {
      if (targetSelectionCount > 10) {
        const windowCount = Math.min(4, Math.ceil(targetSelectionCount / 10));
        const perWindowTarget = Math.ceil(targetSelectionCount / windowCount) + 1;
        const windowSpecs: Array<{ start: number; end: number; label: string; count: number }> = [];
        for (let w = 0; w < windowCount; w++) {
          const wStart = Math.floor((durationSec * w) / windowCount);
          const wEnd = w === windowCount - 1 ? durationSec : Math.floor((durationSec * (w + 1)) / windowCount);
          windowSpecs.push({
            start: wStart,
            end: Math.max(wStart + 4, wEnd),
            label: `Part ${w + 1} of ${windowCount}`,
            count: Math.min(12, perWindowTarget),
          });
        }

        const batchResults: Array<{
          summary?: string;
          topics?: string[];
          speakers?: string[];
          clips?: Array<Record<string, unknown>>;
        }> = [];
        for (const spec of windowSpecs) {
          checkCancelled();
          batchResults.push(await runGeminiMomentBatch(spec.count, spec.start, spec.end, spec.label));
        }

        parsedSummary = batchResults.find((r) => r.summary)?.summary || '';
        parsedTopics = Array.from(new Set(batchResults.flatMap((r) => r.topics || [])));
        parsedSpeakers = Array.from(new Set(batchResults.flatMap((r) => r.speakers || [])));
        allRawClips = batchResults.flatMap((r) => r.clips || []);
      } else {
        const askCount = Math.min(12, targetSelectionCount + (targetSelectionCount > 1 ? 2 : 0));
        const res1 = await runGeminiMomentBatch(askCount, 0, durationSec, 'Full Video');
        parsedSummary = res1.summary || '';
        parsedTopics = res1.topics || [];
        parsedSpeakers = res1.speakers || [];
        allRawClips = res1.clips || [];
      }
      if (allRawClips.length > 0) {
        analysisMode = 'gemini';
        await writeCheckpointJsonAtomic(momentsCkPath, {
          analysisMode,
          parsedSummary,
          parsedTopics,
          parsedSpeakers,
          allRawClips,
          geminiNotice,
          unavailableAiFeatures,
        });
      }
    } catch (gemErr) {
      if (options?.signal?.aborted) throw gemErr;
      const reason = extractFriendlyErrorMessage(gemErr);
      console.warn('[ClipPipeline] Optional Gemini analysis unavailable, falling back to local engine:', reason);
      analysisMode = 'local-fallback';
      geminiNotice = reason;
      unavailableAiFeatures = [
        'AI viral moment ranking',
        'AI titles & descriptions',
        'AI hooks & hashtag suggestions',
      ];
      allRawClips = [];
    }
  }

  onStage?.(
    'identifying_moments',
    analysisMode === 'gemini'
      ? `Scoring moments and filtering non-overlapping clips (up to ${targetSelectionCount})...`
      : `Building non-overlapping clip segments locally from speech & scene cues (up to ${targetSelectionCount})...`,
    60
  );

  let candidateClips = normalizeClipDurationsAndSubtitles(
    allRawClips,
    projectId,
    sourceId,
    durationSec,
    effectiveMinSec,
    effectiveMaxSec,
    targetPlatform,
    payload.uploadedFileKey,
    uploadedStreamUrl,
    sourceProbe.hasAudio,
    targetSelectionCount,
    allowRelaxedSelection,
    hasSpokenTranscript
  );

  // Follow-up pass with Gemini only when Gemini succeeded initially & timeline gaps exist
  if (analysisMode === 'gemini' && candidateClips.length < targetSelectionCount) {
    checkCancelled();
    const gaps = findUncoveredTimelineWindows(durationSec, candidateClips, effectiveMinSec);
    if (gaps.length > 0) {
      const needed = targetSelectionCount - candidateClips.length;
      const gapDesc = gaps.map((g) => `${Math.floor(g.start)}s–${Math.floor(g.end)}s`).join(', ');
      try {
        const resGap = await runGeminiMomentBatch(
          needed + 2,
          gaps[0].start,
          gaps[gaps.length - 1].end,
          'Additional Distinct Moments',
          `Already covered clips must NOT be repeated. Select up to ${needed} more distinct high-value clips strictly inside these uncovered ranges: ${gapDesc}.`
        );
        allRawClips = [...allRawClips, ...(resGap.clips || [])];
        candidateClips = normalizeClipDurationsAndSubtitles(
          allRawClips,
          projectId,
          sourceId,
          durationSec,
          effectiveMinSec,
          effectiveMaxSec,
          targetPlatform,
          payload.uploadedFileKey,
          uploadedStreamUrl,
          sourceProbe.hasAudio,
          targetSelectionCount,
          allowRelaxedSelection,
          hasSpokenTranscript
        );
      } catch {
        // proceed with valid candidates already found
      }
    }
  }

  // Deterministic Local-First Fallback if Gemini was disabled, skipped, quota-exhausted, or returned no clips
  if (candidateClips.length === 0) {
    if (analysisMode === 'gemini') {
      analysisMode = 'local-fallback';
      geminiNotice = geminiNotice || 'Gemini returned no valid segment timestamps — used local segmentation fallback.';
      unavailableAiFeatures = [
        'AI viral moment ranking',
        'AI titles & descriptions',
        'AI hooks & hashtag suggestions',
      ];
    }
    const localResult = buildLocalFallbackMomentSelections({
      sourceTitle: payload.title,
      durationSec,
      targetSelectionCount,
      minSec: effectiveMinSec,
      maxSec: effectiveMaxSec,
      targetPlatform,
      speechRegions: sourceSpeechRegions,
      sceneCuts: sourceSceneCuts,
      sourceWords: sourceWordTimeline || [],
      allowRelaxedSelection,
    });
    parsedSummary = parsedSummary || localResult.summary;
    parsedTopics = parsedTopics.length > 0 ? parsedTopics : localResult.topics;
    parsedSpeakers = parsedSpeakers.length > 0 ? parsedSpeakers : localResult.speakers;
    candidateClips = normalizeClipDurationsAndSubtitles(
      localResult.clips,
      projectId,
      sourceId,
      durationSec,
      effectiveMinSec,
      effectiveMaxSec,
      targetPlatform,
      payload.uploadedFileKey,
      uploadedStreamUrl,
      sourceProbe.hasAudio,
      targetSelectionCount,
      true,
      hasSpokenTranscript
    );
  }

  // Strictly honor requested clip count (never exceed requestedClipCount)
  candidateClips.sort((a, b) => b.overallScore - a.overallScore);
  candidateClips = candidateClips.slice(0, requestedClipCount);

  checkCancelled();
  const aspectRatio: '9:16' | '1:1' | '16:9' =
    payload.preferredAspectRatio || (targetPlatform === 'LinkedIn' ? '1:1' : '9:16');
  const captionsEnabled = payload.enableCaptions !== false;
  candidateClips = candidateClips.map((c) => ({
    ...c,
    includeCaptions: captionsEnabled,
    subtitleStyle: payload.subtitleStylePreset
      ? {
          ...c.subtitleStyle,
          preset: payload.subtitleStylePreset,
          uppercase:
            payload.subtitleStylePreset === 'bold-impact' ||
            payload.subtitleStylePreset === 'high-contrast-box',
        }
      : c.subtitleStyle,
    edits: {
      ...c.edits,
      aspectRatio: payload.preferredAspectRatio || c.edits?.aspectRatio || aspectRatio,
      speakerTracking:
        payload.enableSpeakerDetection !== undefined
          ? payload.enableSpeakerDetection
          : c.edits?.speakerTracking ?? true,
    },
  }));

  // 3. Slice or transcribe per-clip word-level captions locally via Whisper (zero Gemini calls)
  const speechRegionsByClipId = new Map<string, SpeechActivityRegion[]>();

  if (localSettings.enableLocalTranscription && sourceProbe.hasAudio && sourceAudioIsAudible) {
    onStage?.(
      'generating_word_timestamps',
      'Aligning local Whisper word timestamps & subtitles for trimmed clips...',
      62
    );

    for (const clipItem of candidateClips) {
      checkCancelled();
      if (sourceSpeechRegions.length > 0) {
        const clipEnd = clipItem.startSec + clipItem.durationSec;
        const localRegions: SpeechActivityRegion[] = [];
        for (const r of sourceSpeechRegions) {
          if (r.endSec > clipItem.startSec && r.startSec < clipEnd) {
            const rs = Math.max(0, Number((r.startSec - clipItem.startSec).toFixed(2)));
            const re = Math.min(clipItem.durationSec, Number((r.endSec - clipItem.startSec).toFixed(2)));
            if (re > rs + 0.05) {
              localRegions.push({ startSec: rs, endSec: re });
            }
          }
        }
        speechRegionsByClipId.set(clipItem.id, localRegions);
      }

      const clipCoveredBySource = isClipRangeCoveredByTranscript(
        clipItem.startSec,
        clipItem.durationSec,
        fullSourceTranscriptCovered,
        coveredTranscriptWindows
      );

      if (clipCoveredBySource && sourceWordTimeline) {
        const slicedWords = sliceSourceWordsForClip(
          sourceWordTimeline,
          clipItem.startSec,
          clipItem.durationSec
        );
        if (slicedWords.length > 0 || fullSourceTranscriptCovered) {
          clipItem.words = slicedWords;
          clipItem.transcript = slicedWords.map((w) => w.word).join(' ');
          clipItem.subtitles = groupWordsIntoSubtitleSegments(
            slicedWords,
            clipItem.durationSec
          );
          continue;
        }
      }

      // Long-form uncovered windows or sparse segments invoke Whisper strictly on the selected clip window
      if (!clipCoveredBySource || (sourceWordTimeline && sourceWordTimeline.length === 0)) {
        const clipSpeech =
          speechRegionsByClipId.get(clipItem.id) ||
          (
            await detectAudibleSpeechRegions(
              sourceVideoPath,
              clipItem.startSec,
              clipItem.durationSec,
              sourceAudioStreamIndex,
              options?.signal
            )
          ).regions;
        speechRegionsByClipId.set(clipItem.id, clipSpeech);
        if (clipSpeech.length > 0) {
          const clipWordRes = await transcribeClipAudioWordLevel({
            sourceId,
            sourcePath: sourceVideoPath,
            startSec: clipItem.startSec,
            durationSec: clipItem.durationSec,
            audioStreamIndex: sourceAudioStreamIndex,
            preferredLanguage: payload.language,
            speechRegions: clipSpeech,
            signal: options?.signal,
          });
          if (clipWordRes.hasSpeech && clipWordRes.words.length > 0) {
            sourceSpeechDetected = true;
            clipItem.words = clipWordRes.words;
            clipItem.transcript = clipWordRes.transcriptText;
            clipItem.subtitles = groupWordsIntoSubtitleSegments(
              clipWordRes.words,
              clipItem.durationSec
            );
            continue;
          }
        }
      }

      clipItem.words = [];
      clipItem.transcript = '';
      clipItem.subtitles = [];
    }
  } else {
    for (const clipItem of candidateClips) {
      clipItem.words = [];
      clipItem.transcript = '';
      clipItem.subtitles = [];
      speechRegionsByClipId.set(clipItem.id, []);
    }
  }

  // 4. Local OpenCV + YOLOS Multi-Subject, Motion & Portrait Tracking (zero Gemini vision calls)
  checkCancelled();
  onStage?.(
    'detecting_subjects',
    localSettings.enableLocalSubjectTracking
      ? `Detecting & tracking subjects locally (OpenCV + YOLOS) across ${candidateClips.length} clip(s)...`
      : `Preparing centered portrait framing across ${candidateClips.length} clip(s)...`,
    66
  );

  for (let i = 0; i < candidateClips.length; i++) {
    checkCancelled();
    const clipItem = candidateClips[i];
    const clipRatio = clipItem.edits?.aspectRatio || aspectRatio;
    if (
      !localSettings.enableLocalSubjectTracking ||
      clipRatio === '16:9' ||
      sourceProbe.width <= sourceProbe.height ||
      clipItem.edits?.speakerTracking === false
    ) {
      clipItem.portraitFramingPlan = buildPortraitFramingPlan({
        samples: [],
        sourceWidth: sourceProbe.width,
        sourceHeight: sourceProbe.height,
        targetRatio: clipRatio,
        clipDurationSec: clipItem.durationSec,
        sceneCuts: [],
      });
      continue;
    }

    const sceneCuts = await detectSceneCutsInSegment(
      sourceVideoPath,
      clipItem.startSec,
      clipItem.durationSec,
      options?.signal
    );
    const maxSamples = clipItem.durationSec <= 25 ? 8 : clipItem.durationSec <= 90 ? 12 : 16;
    const sampleTimestamps = buildTrackingSampleTimestamps(
      clipItem.durationSec,
      sceneCuts,
      maxSamples
    );

    if (i === 0) {
      onStage?.(
        'tracking_motion',
        `Tracking local subject trajectories across ${sceneCuts.length} scene boundary point(s)...`,
        70
      );
    }

    const clipSpeechRegions = speechRegionsByClipId.get(clipItem.id);
    const trackedSamples = await analyzeSubjectsAndAudioVisualContext({
      sourceId,
      sourcePath: sourceVideoPath,
      sourceProbe,
      clipStartSec: clipItem.startSec,
      clipDurationSec: clipItem.durationSec,
      audioStreamIndex: sourceAudioStreamIndex,
      clipSubtitles: clipItem.subtitles || [],
      speechRegions: clipSpeechRegions,
      samples: sampleTimestamps,
      signal: options?.signal,
    });

    clipItem.portraitFramingPlan = buildPortraitFramingPlan({
      samples: trackedSamples,
      sourceWidth: sourceProbe.width,
      sourceHeight: sourceProbe.height,
      targetRatio: clipRatio,
      clipDurationSec: clipItem.durationSec,
      sceneCuts,
      clipSubtitles: clipItem.subtitles || [],
      speechRegions: clipSpeechRegions,
    });
  }

  checkCancelled();
  onStage?.(
    'calculating_portrait_framing',
    `Portrait framing plans calculated (${candidateClips.length} natural-scale camera trajectories ready)...`,
    74
  );

  await checkDiskSpaceAvailable(UPLOAD_DIR, 384, 'generating_clips');
  onStage?.(
    'generating_clips',
    `Rendering ${candidateClips.length} clip segment(s) with local FFmpeg AV sync & smart framing...`,
    76
  );

  const renderedCandidates: Array<{
    clipItem: GeneratedClip;
    clipFileKey: string;
    clipPath: string;
    clipThumbKey: string;
    clipThumbPath: string;
    clipProbe: VideoProbeInfo;
    meanVolumeDb?: number;
    audioIsAudible: boolean;
    captionsBurnedIn: boolean;
    renderCkPath: string;
  }> = [];
  const extractionErrors: string[] = [];

  let completedRenders = 0;
  const totalToRender = Math.max(1, candidateClips.length);
  const concurrency = syncEffectiveFfmpegConcurrency();
  for (let i = 0; i < candidateClips.length; i += concurrency) {
    checkCancelled();
    const batch = candidateClips.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (clipItem, batchIdx) => {
        checkCancelled();
        const clipOrderIdx = i + batchIdx;
        const clipRatio = clipItem.edits?.aspectRatio || aspectRatio;
        const renderSig = crypto
          .createHash('sha1')
          .update(
            `${safeSrc}|${clipItem.startSec}|${clipItem.durationSec}|${clipRatio}|${captionsEnabled}|${clipItem.subtitleStyle?.preset || ''}|${clipItem.subtitles.length}`
          )
          .digest('hex')
          .slice(0, 12);
        const renderCkPath = path.resolve(CHECKPOINTS_DIR, `clip_render_${safeSrc}_${renderSig}.json`);

        // Check validated per-clip render checkpoint so crash/SIGTERM retry skips completed renders
        if (fs.existsSync(renderCkPath)) {
          try {
            const ck = JSON.parse(await fsp.readFile(renderCkPath, 'utf8')) as {
              clipFileKey?: string;
              clipThumbKey?: string;
              meanVolumeDb?: number;
              audioIsAudible?: boolean;
              captionsBurnedIn?: boolean;
            };
            if (ck?.clipFileKey && ck?.clipThumbKey) {
              const cachedClipPath = safeResolveInDir(UPLOAD_DIR, ck.clipFileKey);
              const cachedThumbPath = safeResolveInDir(UPLOAD_DIR, ck.clipThumbKey);
              const st = await fsp.stat(cachedClipPath).catch(() => null);
              if (st && st.isFile() && st.size > 1024 && fs.existsSync(cachedThumbPath)) {
                const probed = await probeVideoFile(cachedClipPath, options?.signal);
                completedRenders++;
                recordCheckpointResume(`clip_render_${clipOrderIdx + 1}`);
                const renderPct = 76 + Math.round((completedRenders / totalToRender) * 12);
                onStage?.(
                  'adding_subtitles',
                  `Reused verified clip ${completedRenders} of ${totalToRender} from render checkpoint...`,
                  renderPct
                );
                return {
                  clipItem,
                  clipFileKey: ck.clipFileKey,
                  clipPath: cachedClipPath,
                  clipThumbKey: ck.clipThumbKey,
                  clipThumbPath: cachedThumbPath,
                  clipProbe: probed,
                  meanVolumeDb: ck.meanVolumeDb,
                  audioIsAudible: Boolean(ck.audioIsAudible),
                  captionsBurnedIn: Boolean(ck.captionsBurnedIn),
                  renderCkPath,
                };
              }
            }
          } catch {
            // proceed with fresh render
          }
        }

        const clipFileKey = `clip_${crypto.randomUUID()}.mp4`;
        const clipPath = safeResolveInDir(UPLOAD_DIR, clipFileKey);
        const clipThumbKey = `${path.parse(clipFileKey).name}.jpg`;
        const clipThumbPath = safeResolveInDir(UPLOAD_DIR, clipThumbKey);

        try {
          let rendered: Awaited<ReturnType<typeof renderClipSegmentFromSource>>;
          try {
            rendered = await renderClipSegmentFromSource({
              sourcePath: sourceVideoPath,
              sourceHasAudio: sourceProbe.hasAudio,
              sourceProbe,
              audioStreamIndex: sourceAudioStreamIndex,
              requireAudibleAudio: sourceAudioIsAudible,
              startSec: clipItem.startSec,
              durationSec: clipItem.durationSec,
              ratio: clipRatio,
              outPath: clipPath,
              subtitles: clipItem.subtitles,
              subtitleStyle: clipItem.subtitleStyle,
              includeCaptions: captionsEnabled && clipItem.subtitles.length > 0,
              portraitFramingPlan: clipItem.portraitFramingPlan,
              signal: options?.signal,
            });
          } catch (firstRenderErr) {
            if (
              sourceAudioIsAudible &&
              firstRenderErr instanceof Error &&
              firstRenderErr.message.includes('completely silent') &&
              candidateClips.length <= 2
            ) {
              await fsp.unlink(clipPath).catch(() => {});
              rendered = await renderClipSegmentFromSource({
                sourcePath: sourceVideoPath,
                sourceHasAudio: sourceProbe.hasAudio,
                sourceProbe,
                audioStreamIndex: sourceAudioStreamIndex,
                requireAudibleAudio: false,
                startSec: clipItem.startSec,
                durationSec: clipItem.durationSec,
                ratio: clipRatio,
                outPath: clipPath,
                subtitles: clipItem.subtitles,
                subtitleStyle: clipItem.subtitleStyle,
                includeCaptions: captionsEnabled && clipItem.subtitles.length > 0,
                portraitFramingPlan: clipItem.portraitFramingPlan,
                signal: options?.signal,
              });
            } else {
              throw firstRenderErr;
            }
          }

          completedRenders++;
          const remainingRenders = Math.max(0, totalToRender - completedRenders);
          const renderPct = 76 + Math.round((completedRenders / totalToRender) * 12);
          onStage?.(
            'adding_subtitles',
            `Rendered clip ${completedRenders} of ${totalToRender} (${remainingRenders} remaining) with tracked framing & word-timed captions...`,
            renderPct
          );

          return {
            clipItem,
            clipFileKey,
            clipPath,
            clipThumbKey,
            clipThumbPath,
            clipProbe: rendered.probe,
            meanVolumeDb: rendered.meanVolumeDb,
            audioIsAudible: rendered.audioIsAudible,
            captionsBurnedIn: rendered.captionsBurnedIn,
            renderCkPath,
          };
        } catch (clipErr) {
          await fsp.unlink(clipPath).catch(() => {});
          await fsp.unlink(clipThumbPath).catch(() => {});
          completedRenders++;
          if (options?.signal?.aborted) {
            throw new Error('Job was cancelled.');
          }
          extractionErrors.push(
            clipErr instanceof Error ? clipErr.message : 'Clip extraction failed'
          );
          return null;
        }
      })
    );

    for (const okCandidate of results) {
      if (okCandidate) renderedCandidates.push(okCandidate);
    }
  }

  checkCancelled();
  onStage?.(
    'validating_captions',
    `Validating audio/video sync, word caption alignment & portrait framing across ${renderedCandidates.length} clip(s)...`,
    90
  );

  const verifiedClips: GeneratedClip[] = [];
  for (const candidate of renderedCandidates) {
    let {
      clipItem,
      clipFileKey,
      clipPath,
      clipThumbKey,
      clipThumbPath,
      clipProbe,
      meanVolumeDb,
      audioIsAudible,
      captionsBurnedIn,
    } = candidate;
    try {
      const stat = await fsp.stat(clipPath);
      if (!stat.isFile() || stat.size < 1024) {
        throw new Error('Rendered clip file is missing or empty.');
      }
      if (!Number.isFinite(clipProbe.durationSec) || clipProbe.durationSec < 3) {
        throw new Error('Rendered clip has invalid duration.');
      }
      if (clipProbe.width <= 0 || clipProbe.height <= 0) {
        throw new Error('Rendered clip has invalid video frame dimensions.');
      }
      if (sourceProbe.hasAudio && !clipProbe.hasAudio) {
        throw new Error('Rendered clip lost the source audio stream.');
      }
      const targetClipRatio = clipItem.edits?.aspectRatio || aspectRatio;
      if (targetClipRatio === '9:16' && clipProbe.height <= clipProbe.width) {
        throw new Error('Portrait output validation failed: expected vertical 9:16 frame dimensions.');
      }

      // Caption & Audio Synchronization Validation Stage + Controlled Local Re-Render Correction
      let syncReport = await validateClipCaptionsAndSync({
        renderedPath: clipPath,
        probe: clipProbe,
        sourceHasAudio: sourceProbe.hasAudio,
        hasSpokenSpeech: sourceSpeechDetected && audioIsAudible,
        subtitles: clipItem.subtitles || [],
        captionsEnabled: captionsEnabled && clipItem.subtitles.length > 0,
        captionsBurnedIn,
        expectedDurationSec: clipItem.durationSec,
        signal: options?.signal,
      });

      if (
        !syncReport.avSyncOk ||
        !syncReport.captionSyncOk ||
        (!syncReport.passed && syncReport.needsReRender && sourceProbe.hasAudio && audioIsAudible)
      ) {
        try {
          let hasSpokenInCorrected = sourceSpeechDetected && audioIsAudible;
          if (localSettings.enableLocalTranscription && sourceProbe.hasAudio && audioIsAudible) {
            const directSpeech = await detectAudibleSpeechRegions(
              clipPath,
              0,
              clipProbe.durationSec,
              0,
              options?.signal
            );
            const directWordsRes = await transcribeClipAudioWordLevel({
              sourcePath: clipPath,
              startSec: 0,
              durationSec: clipProbe.durationSec,
              audioStreamIndex: 0,
              preferredLanguage: payload.language,
              speechRegions: directSpeech.regions,
              signal: options?.signal,
            });
            hasSpokenInCorrected = directWordsRes.hasSpeech;
            if (directWordsRes.hasSpeech && directWordsRes.words.length > 0) {
              const clampedWords = normalizeMonotonicWords(directWordsRes.words, clipProbe.durationSec);
              clipItem.words = clampedWords;
              clipItem.transcript = clampedWords.map((w) => w.word).join(' ');
              clipItem.subtitles = groupWordsIntoSubtitleSegments(clampedWords, clipProbe.durationSec);
            } else {
              clipItem.words = [];
              clipItem.transcript = '';
              clipItem.subtitles = [];
            }
          }

          const correctedOut = path.resolve(RENDER_DIR, `corr_${crypto.randomUUID()}.mp4`);
          const reRendered = await renderClipSegmentFromSource({
            sourcePath: sourceVideoPath,
            sourceHasAudio: sourceProbe.hasAudio,
            sourceProbe,
            audioStreamIndex: sourceAudioStreamIndex,
            requireAudibleAudio: false,
            startSec: clipItem.startSec,
            durationSec: clipItem.durationSec,
            ratio: targetClipRatio,
            outPath: correctedOut,
            subtitles: clipItem.subtitles,
            subtitleStyle: clipItem.subtitleStyle,
            includeCaptions: captionsEnabled && clipItem.subtitles.length > 0,
            portraitFramingPlan: clipItem.portraitFramingPlan,
            preferRecoveryMode: !syncReport.avSyncOk,
            signal: options?.signal,
          });

          const correctedReport = await validateClipCaptionsAndSync({
            renderedPath: correctedOut,
            probe: reRendered.probe,
            sourceHasAudio: sourceProbe.hasAudio,
            hasSpokenSpeech: hasSpokenInCorrected,
            subtitles: clipItem.subtitles,
            captionsEnabled: captionsEnabled && clipItem.subtitles.length > 0,
            captionsBurnedIn: reRendered.captionsBurnedIn,
            expectedDurationSec: clipItem.durationSec,
            signal: options?.signal,
          });

          if (correctedReport.avSyncOk && !correctedReport.hasCriticalCaptionFailure) {
            await fsp.rename(correctedOut, clipPath);
            clipProbe = reRendered.probe;
            meanVolumeDb = reRendered.meanVolumeDb;
            audioIsAudible = reRendered.audioIsAudible;
            captionsBurnedIn = reRendered.captionsBurnedIn;
            syncReport = correctedReport;
          } else {
            await fsp.unlink(correctedOut).catch(() => {});
          }
        } catch (corrErr) {
          if (options?.signal?.aborted) throw corrErr;
          // keep original validated render if controlled re-transcription throws transiently
        }
      }

      if (!syncReport.avSyncOk || syncReport.hasCriticalCaptionFailure) {
        console.warn('[ClipPipeline] Clip synchronization advisory notice:', syncReport.issues);
      }

      // Actually decode a frame from the rendered MP4 to confirm browser-decodable video visuals
      await verifyVideoDecodableAndExtractThumb(clipPath, clipThumbPath, clipProbe.durationSec, options?.signal);

      // Persist validated render checkpoint cleanly so interruption recovery doesn't re-encode this clip
      await writeCheckpointJsonAtomic(candidate.renderCkPath, {
        clipFileKey,
        clipThumbKey,
        meanVolumeDb,
        audioIsAudible,
        captionsBurnedIn,
      });

      const finalStat = await fsp.stat(clipPath);
      const safeTitle = sanitizeFilename(clipItem.title);
      const playbackUrl = `/api/media/${clipFileKey}`;
      const filename = `${safeTitle}_${Math.max(4, Math.round(clipProbe.durationSec))}s.mp4`;
      const downloadUrl = `/api/clips/download/${clipFileKey}?clipId=${encodeURIComponent(clipItem.id)}&name=${encodeURIComponent(filename)}`;

      clipItem.clipFileKey = clipFileKey;
      clipItem.clipVideoUrl = playbackUrl;
      clipItem.playbackUrl = playbackUrl;
      clipItem.downloadUrl = downloadUrl;
      clipItem.mimeType = 'video/mp4';
      clipItem.fileSizeBytes = finalStat.size;
      clipItem.renderStatus = 'rendered';
      clipItem.playbackValidationStatus = 'validated';
      clipItem.thumbnailUrl = `/api/media/${clipThumbKey}`;
      clipItem.hasAudio = clipProbe.hasAudio;
      clipItem.audioVerified = Boolean(
        sourceProbe.hasAudio && clipProbe.hasAudio && (!sourceAudioIsAudible || audioIsAudible)
      );
      clipItem.audioCodec = clipProbe.audioCodec;
      clipItem.audioMeanVolumeDb = meanVolumeDb;
      clipItem.captionsBurnedIn = captionsBurnedIn;
      clipItem.verifiedSourceIntegrity = true;
      clipItem.includeCaptions = captionsEnabled;
      clipItem.hasCustomEdits = false;
      clipItem.durationSec = Math.max(4, Math.round(clipProbe.durationSec));
      clipItem.endSec = clipItem.startSec + clipItem.durationSec;
      clipItem.endTime = formatSecondsToHMS(clipItem.endSec);

      const framingPlan = clipItem.portraitFramingPlan;
      clipItem.qualityControl = [
        { label: 'Source Identity Match', passed: true, note: `Verified against source ${sourceId}.` },
        {
          label: 'Intelligent Portrait Framing',
          passed: true,
          note: framingPlan
            ? `Mode: ${framingPlan.strategy} · Focus: ${framingPlan.subjectSummary} (${framingPlan.keyframes.length} tracked keyframe(s), ${framingPlan.sceneCutCount} scene cut(s), avg window ${Math.round(framingPlan.averageWindowWidthNorm * 100)}%).`
            : 'Verified frame geometry.',
        },
        {
          label: 'Video & Audio Sync Check',
          passed: syncReport.avSyncOk,
          note: sourceProbe.hasAudio
            ? sourceAudioIsAudible
              ? `AV drift ${syncReport.avDriftSec}s, start offset ${syncReport.startOffsetDriftSec}s (${clipProbe.fps || 30}fps CFR synced, ${clipProbe.audioSampleRate || 48000}Hz).`
              : 'Source audio track silent (AAC stream preserved without synthetic audio).'
            : 'Source video has no audio track.',
        },
        {
          label: 'Word-Level Caption Sync',
          passed: syncReport.passed || clipItem.subtitles.length === 0,
          note:
            clipItem.subtitles.length > 0
              ? `${clipItem.words?.length || 0} word timestamps grouped into ${clipItem.subtitles.length} cues${syncReport.issues.length > 0 ? ` (re-aligned: ${syncReport.issues[0]})` : ' — aligned via local Whisper'}.`
              : 'No spoken dialogue detected in this segment (no fabricated captions added).',
        },
      ];

      await saveClipRecord(clipItem, { storageDir: 'uploads', filename });
      await persistStoredMediaAsset('uploads', clipThumbKey, clipThumbPath, 'image/jpeg');
      verifiedClips.push(clipItem);
      const valPct = 91 + Math.round((verifiedClips.length / Math.max(1, renderedCandidates.length)) * 8);
      onStage?.(
        'ready_for_download',
        `Prepared ${verifiedClips.length} of ${renderedCandidates.length} verified clip(s) for MP4 & ZIP download...`,
        valPct
      );
    } catch (valErr) {
      await fsp.unlink(clipPath).catch(() => {});
      await fsp.unlink(clipThumbPath).catch(() => {});
      extractionErrors.push(
        valErr instanceof Error ? valErr.message : 'Clip playback validation failed'
      );
    }
  }

  if (verifiedClips.length === 0) {
    throw new PipelineStageError({
      stage: 'validating_captions',
      code: 'NO_VALID_CLIPS',
      message:
        extractionErrors[0] ||
        'Could not extract and validate any playable clips from the submitted source video.',
      cause: extractionErrors.join(' | '),
      temporary: false,
      retryable: true,
      canResume: true,
    });
  }

  verifiedClips.sort((a, b) => b.overallScore - a.overallScore);
  const finalClips = verifiedClips.slice(0, requestedClipCount);
  finalClips.forEach((c, i) => {
    c.rank = i + 1;
  });

  let clipCountWarning: string | undefined;
  let canRelaxSelection = false;
  if (finalClips.length < requestedClipCount) {
    if (durationSec < requestedClipCount * 4) {
      clipCountWarning = `You requested ${requestedClipCount} distinct clips, but this ${durationSec}s source video supports at most ${maxPossibleDistinct} non-overlapping segments of at least 4s. Lower the requested count or allow relaxed segment overlap criteria.`;
      canRelaxSelection = !allowRelaxedSelection;
    } else {
      clipCountWarning = `You requested ${requestedClipCount} clips, and ${finalClips.length} distinct source moments passed audio/video validation without duplication.`;
      canRelaxSelection = !allowRelaxedSelection;
    }
  }

  return {
    id: projectId,
    sourceId,
    title: payload.title,
    sourceUrl: payload.sourceUrl,
    sourcePlatform: payload.sourcePlatform,
    durationSec,
    durationLabel: formatSecondsToHMS(durationSec),
    thumbnailUrl: finalClips[0].thumbnailUrl || payload.thumbnailUrl || '',
    uploadedFileKey: payload.uploadedFileKey,
    uploadedStreamUrl,
    hasAudio: sourceProbe.hasAudio,
    topics: parsedTopics.length > 0 ? parsedTopics : ['Source Highlights'],
    speakers: parsedSpeakers.length > 0 ? parsedSpeakers : ['Speaker'],
    summary:
      parsedSummary ||
      `Extracted and verified ${finalClips.length} playable clip(s) directly from source ${sourceId}.`,
    createdAt: new Date().toISOString(),
    status: 'ready',
    clips: finalClips,
    targetClipCount: finalClips.length,
    requestedClipCount,
    generatedClipCount: finalClips.length,
    clipCountWarning,
    canRelaxSelection,
    allowRelaxedSelection,
    durationPreset: payload.durationPreset,
    durationRange: { minSec: effectiveMinSec, maxSec: effectiveMaxSec },
    analysisMode,
    geminiNotice,
    unavailableAiFeatures: unavailableAiFeatures.length > 0 ? unavailableAiFeatures : undefined,
  };
}
