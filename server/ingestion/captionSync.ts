import crypto from 'crypto';
import fsp from 'fs/promises';
import path from 'path';
import type {
  SubtitleSegment,
  SubtitleStyleConfig,
  WordTimestamp,
} from '../../src/types.ts';
import { RENDER_DIR, runSubprocessWithKill, withFfmpegSlot } from './security.ts';
import { transcribeAudioLocallyWithWhisper } from './localWhisper.ts';
import type { VideoProbeInfo } from './mediaVerify.ts';

export interface SpeechActivityRegion {
  startSec: number;
  endSec: number;
}

export interface WordTranscriptionResult {
  language: string;
  hasSpeech: boolean;
  words: WordTimestamp[];
  uncertaintyCount: number;
  transcriptText: string;
}

export interface CaptionSyncValidationReport {
  passed: boolean;
  avSyncOk: boolean;
  captionSyncOk: boolean;
  hasCriticalCaptionFailure: boolean;
  videoDurationSec: number;
  audioDurationSec: number;
  avDriftSec: number;
  startOffsetDriftSec: number;
  wordCount: number;
  subtitleCount: number;
  speechRegionCount: number;
  uncoveredSpeechSec: number;
  silentCaptionSec: number;
  outOfBoundsCount: number;
  outOfOrderCount: number;
  captionsBurnedIn: boolean;
  issues: string[];
  needsReRender: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

function hexToAssColor(hex: string): string {
  const clean = (hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return '&H000B9EF5';
  }
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

function formatAssTime(sec: number): string {
  const totalCs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(totalCs / 360000);
  const m = Math.floor((totalCs % 360000) / 6000);
  const s = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Analyzes an audio stream segment via FFmpeg silencedetect to find exact audible
 * intervals `[startSec, endSec]` relative to the segment start (0..durationSec).
 */
export async function detectAudibleSpeechRegions(
  mediaPath: string,
  startSec: number,
  durationSec: number,
  audioStreamIndex = 0,
  signal?: AbortSignal
): Promise<{
  regions: SpeechActivityRegion[];
  silenceSpans: Array<{ startSec: number; endSec: number }>;
  lastSoundEndSec: number;
}> {
  if (signal?.aborted) throw new Error('Job was cancelled.');
  const safeDur = Math.max(1, durationSec);
  const preSeek = Math.max(0, startSec - 3);
  const innerSeek = Math.max(0, startSec - preSeek);

  try {
    const endTrim = innerSeek + safeDur;
    const { stderr } = await withFfmpegSlot(
      'probe',
      () =>
        runSubprocessWithKill(
          'ffmpeg',
          [
            '-hide_banner',
            '-v',
            'info',
            '-ss',
            preSeek.toFixed(3),
            '-i',
            mediaPath,
            '-map',
            `0:a:${audioStreamIndex}`,
            '-vn',
            '-af',
            `atrim=start=${innerSeek.toFixed(3)}:end=${endTrim.toFixed(3)},asetpts=PTS-${innerSeek.toFixed(3)}/TB,aresample=first_pts=0,silencedetect=noise=-40dB:d=0.35`,
            '-t',
            safeDur.toFixed(3),
            '-f',
            'null',
            '-',
          ],
          { timeoutMs: Math.min(90000, Math.max(20000, Math.round(safeDur * 300))), signal }
        ),
      signal
    );

    const silences: Array<{ startSec: number; endSec: number }> = [];
    let currentSilenceStart: number | null = null;
    for (const line of stderr.split(/\r?\n/)) {
      const mStart = line.match(/silence_start:\s*([-\d.]+)/);
      if (mStart) {
        currentSilenceStart = clamp(Number(mStart[1]) || 0, 0, safeDur);
        continue;
      }
      const mEnd = line.match(/silence_end:\s*([-\d.]+)/);
      if (mEnd) {
        const sEnd = clamp(Number(mEnd[1]) || safeDur, 0, safeDur);
        const sStart = currentSilenceStart !== null ? currentSilenceStart : 0;
        if (sEnd > sStart + 0.05) {
          silences.push({ startSec: sStart, endSec: sEnd });
        }
        currentSilenceStart = null;
      }
    }
    if (currentSilenceStart !== null && currentSilenceStart < safeDur - 0.1) {
      silences.push({ startSec: currentSilenceStart, endSec: safeDur });
    }

    const regions: SpeechActivityRegion[] = [];
    let cursor = 0;
    for (const s of silences) {
      if (s.startSec - cursor >= 0.15) {
        regions.push({
          startSec: Number(cursor.toFixed(2)),
          endSec: Number(s.startSec.toFixed(2)),
        });
      }
      cursor = Math.max(cursor, s.endSec);
    }
    if (safeDur - cursor >= 0.15) {
      regions.push({
        startSec: Number(cursor.toFixed(2)),
        endSec: Number(safeDur.toFixed(2)),
      });
    }

    const lastSoundEndSec =
      regions.length > 0 ? regions[regions.length - 1].endSec : 0;

    return { regions, silenceSpans: silences, lastSoundEndSec };
  } catch (err) {
    if (signal?.aborted) {
      throw err instanceof Error ? err : new Error('Job was cancelled.');
    }
    return {
      regions: [{ startSec: 0, endSec: Number(safeDur.toFixed(2)) }],
      silenceSpans: [],
      lastSoundEndSec: safeDur,
    };
  }
}

/**
 * Scans long-form source videos in bounded 240s chunks so silencedetect memory and
 * FFmpeg execution time stay capped across 10m-60m+ files, merging adjacent regions.
 */
export async function detectSourceSpeechRegionsChunked(
  mediaPath: string,
  totalDurationSec: number,
  audioStreamIndex = 0,
  signal?: AbortSignal,
  chunkSizeSec = 240
): Promise<{
  regions: SpeechActivityRegion[];
  silenceSpans: Array<{ startSec: number; endSec: number }>;
  lastSoundEndSec: number;
}> {
  const safeTotal = Math.max(1, totalDurationSec);
  if (safeTotal <= chunkSizeSec + 15) {
    return detectAudibleSpeechRegions(mediaPath, 0, safeTotal, audioStreamIndex, signal);
  }

  const allRegions: SpeechActivityRegion[] = [];
  const allSilences: Array<{ startSec: number; endSec: number }> = [];

  for (let offset = 0; offset < safeTotal - 0.25; offset += chunkSizeSec) {
    if (signal?.aborted) throw new Error('Job was cancelled.');
    const winDur = Math.min(chunkSizeSec, safeTotal - offset);
    if (winDur < 0.5) break;

    const part = await detectAudibleSpeechRegions(
      mediaPath,
      offset,
      winDur,
      audioStreamIndex,
      signal
    );

    for (const r of part.regions) {
      const absStart = Number((offset + r.startSec).toFixed(2));
      const absEnd = Number(Math.min(safeTotal, offset + r.endSec).toFixed(2));
      if (absEnd <= absStart + 0.05) continue;
      const prev = allRegions[allRegions.length - 1];
      if (prev && absStart - prev.endSec <= 0.35) {
        prev.endSec = Math.max(prev.endSec, absEnd);
      } else {
        allRegions.push({ startSec: absStart, endSec: absEnd });
      }
    }

    for (const s of part.silenceSpans) {
      allSilences.push({
        startSec: Number((offset + s.startSec).toFixed(2)),
        endSec: Number(Math.min(safeTotal, offset + s.endSec).toFixed(2)),
      });
    }
  }

  return {
    regions: allRegions,
    silenceSpans: allSilences,
    lastSoundEndSec: allRegions.length > 0 ? allRegions[allRegions.length - 1].endSec : 0,
  };
}

/**
 * Locally transcribes spoken audio and computes word-level timestamps using Whisper + acoustic gating.
 * Zero Gemini API calls are made for audio transcription or caption generation.
 */
export async function transcribeClipAudioWordLevel(params: {
  sourceId?: string;
  sourcePath: string;
  startSec: number;
  durationSec: number;
  audioStreamIndex: number;
  preferredLanguage?: string;
  speechRegions: SpeechActivityRegion[];
  signal?: AbortSignal;
}): Promise<WordTranscriptionResult> {
  return transcribeAudioLocallyWithWhisper({
    sourceId: params.sourceId,
    sourcePath: params.sourcePath,
    startSec: params.startSec,
    durationSec: params.durationSec,
    audioStreamIndex: params.audioStreamIndex,
    preferredLanguage: params.preferredLanguage,
    speechRegions: params.speechRegions,
    signal: params.signal,
  });
}

/**
 * Ensures every word has finite, non-decreasing timestamps bounded inside [0..clipDuration]
 * with sequential transcript position indices, handling brief cross-speaker overlaps cleanly.
 */
export function normalizeMonotonicWords(
  words: WordTimestamp[],
  clipDurationSec: number
): WordTimestamp[] {
  const maxDur = Math.max(0.5, clipDurationSec);
  const sorted = [...words]
    .filter((w) => w.word && Number.isFinite(w.startSec))
    .map((w, origIdx) => ({ w, origIdx }))
    .sort((a, b) => (a.w.startSec !== b.w.startSec ? a.w.startSec - b.w.startSec : a.origIdx - b.origIdx));

  const out: WordTimestamp[] = [];
  let prevStart = 0;
  let prevEnd = 0;
  let prevSpeaker: string | undefined;

  for (const { w } of sorted) {
    const speakerChanged = Boolean(prevSpeaker && w.speaker && prevSpeaker !== w.speaker);
    let s = clamp(Number(w.startSec), 0, maxDur - 0.05);
    if (out.length > 0) {
      if (speakerChanged) {
        // Cross-speaker overlap: preserve actual spoken onset relative to previous word start
        if (s < prevStart + 0.02) {
          s = Math.min(maxDur - 0.05, prevStart + 0.02);
        }
      } else if (s < prevEnd - 0.02) {
        s = Math.min(maxDur - 0.05, prevEnd);
      }
    }
    const rawE = Number.isFinite(w.endSec) && w.endSec > s ? w.endSec : s + 0.25;
    const e = clamp(Math.max(s + 0.05, rawE), s + 0.04, maxDur);
    if (e <= s + 0.02) continue;

    out.push({
      word: w.word.trim(),
      startSec: Number(s.toFixed(2)),
      endSec: Number(e.toFixed(2)),
      index: out.length,
      speaker: w.speaker,
      confidence: w.confidence || (w.word.includes('[unclear]') ? 'uncertain' : 'high'),
    });
    prevStart = Number(s.toFixed(2));
    prevEnd = Number(e.toFixed(2));
    prevSpeaker = w.speaker;
  }

  return out;
}

/**
 * Slices a source-level word timeline (`0..sourceDuration`) cleanly into a trimmed clip's
 * local timeline `[0..clipDuration]`, filtering boundary-clipped words and re-indexing cleanly.
 */
export function sliceSourceWordsForClip(
  sourceWords: WordTimestamp[],
  clipStartSec: number,
  clipDurationSec: number
): WordTimestamp[] {
  const clipEnd = clipStartSec + clipDurationSec;
  const sliced: WordTimestamp[] = [];

  for (const w of sourceWords) {
    const wordDur = Math.max(0.05, w.endSec - w.startSec);
    const overlapStart = Math.max(clipStartSec, w.startSec);
    const overlapEnd = Math.min(clipEnd, w.endSec);
    const overlap = overlapEnd - overlapStart;
    // Skip tiny boundary fragments (< 60ms and < 45% of the word) so prior/next words aren't dragged in
    if (overlap < 0.06 && overlap / wordDur < 0.45) continue;

    const localStart = clamp(w.startSec - clipStartSec, 0, clipDurationSec - 0.05);
    const localEnd = clamp(w.endSec - clipStartSec, localStart + 0.05, clipDurationSec);
    if (localEnd <= localStart + 0.03) continue;
    sliced.push({
      ...w,
      startSec: Number(localStart.toFixed(2)),
      endSec: Number(localEnd.toFixed(2)),
    });
  }

  return normalizeMonotonicWords(sliced, clipDurationSec);
}

/**
 * Groups word-level timestamps into readable subtitle cue phrases without ever modifying
 * individual word timestamps or spoken order.
 */
export function groupWordsIntoSubtitleSegments(
  words: WordTimestamp[],
  clipDurationSec: number,
  maxWordsPerCue = 5
): SubtitleSegment[] {
  const cleanWords = normalizeMonotonicWords(words, clipDurationSec);
  if (cleanWords.length === 0) return [];

  const groups: WordTimestamp[][] = [];
  let current: WordTimestamp[] = [];

  for (let i = 0; i < cleanWords.length; i++) {
    const w = cleanWords[i];
    const prev = current[current.length - 1];
    const gapFromPrev = prev ? w.startSec - prev.endSec : 0;
    const speakerChanged = Boolean(prev?.speaker && w.speaker && prev.speaker !== w.speaker);
    const endsSentence = prev ? /[.!?]$/.test(prev.word) : false;

    if (
      current.length > 0 &&
      (current.length >= maxWordsPerCue ||
        speakerChanged ||
        endsSentence ||
        gapFromPrev >= 0.42 ||
        w.endSec - current[0].startSec >= 3.2)
    ) {
      groups.push(current);
      current = [];
    }
    current.push(w);
  }
  if (current.length > 0) groups.push(current);

  return groups.map((grp, idx) => {
    const text = grp.map((g) => g.word).join(' ').trim();
    const keywords = grp
      .filter(
        (g) =>
          g.confidence !== 'uncertain' &&
          !g.word.includes('[unclear]') &&
          g.word.replace(/[^a-zA-Z0-9]/g, '').length >= 5
      )
      .slice(0, 2)
      .map((g) => g.word);
    const uncertainCount = grp.filter((g) => g.confidence === 'uncertain' || g.word.includes('[unclear]')).length;

    return {
      id: `sub-w-${idx}`,
      startSec: grp[0].startSec,
      endSec: grp[grp.length - 1].endSec,
      text,
      highlightWords: keywords,
      speaker: grp[0].speaker,
      ...(uncertainCount > 0 ? { uncertainCount } : {}),
      words: grp,
    };
  });
}

function wrapCaptionWords(words: WordTimestamp[], maxCharsPerLine: number): WordTimestamp[][] {
  if (words.length === 0) return [];
  const lines: WordTimestamp[][] = [];
  let line: WordTimestamp[] = [];
  let charCount = 0;

  for (const w of words) {
    const needed = (line.length > 0 ? 1 : 0) + w.word.length;
    if (line.length > 0 && charCount + needed > maxCharsPerLine && lines.length === 0) {
      lines.push(line);
      line = [w];
      charCount = w.word.length;
    } else {
      line.push(w);
      charCount += needed;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function formatSpeakerShortLabel(speaker: string): string {
  const clean = speaker.trim();
  const numMatch = clean.match(/speaker\s*(\d+)/i);
  if (numMatch) return `S${numMatch[1]}`;
  return clean.slice(0, 12);
}

/**
 * Renders ASS subtitle events from exact word-level timestamps across ALL caption presets.
 * Switching caption style NEVER alters word wording or word timestamps.
 */
export function buildWordTimedAssContent(
  subtitles: SubtitleSegment[],
  style: SubtitleStyleConfig,
  playResX: number,
  playResY: number
): string {
  const accentAss = hexToAssColor(style.highlightColor || '#F59E0B');
  const isVertical = playResY > playResX;
  const preset = style.preset || 'bold-impact';

  const fontSizePx =
    style.fontSize === 'xl'
      ? isVertical ? 54 : 50
      : style.fontSize === 'lg'
        ? isVertical ? 46 : 42
        : isVertical ? 38 : 36;
  const alignment = style.position === 'top' ? 8 : style.position === 'center' ? 5 : 2;
  const marginV =
    style.position === 'bottom'
      ? Math.round(playResY * (isVertical ? 0.14 : 0.11))
      : style.position === 'top'
        ? Math.round(playResY * 0.10)
        : 40;
  const overlapMarginV =
    style.position === 'top' ? marginV + fontSizePx * 2 : marginV + fontSizePx * 2;
  const marginLR = isVertical ? 56 : 72;
  const maxCharsPerLine = isVertical ? 24 : 38;

  const isBoxed = preset === 'high-contrast-box';
  const isMinimal = preset === 'minimal' || preset === 'clean-studio' || preset === 'standard';
  const useKaraokeTiming =
    preset === 'karaoke-amber' || preset === 'bold-impact' || preset === 'high-contrast-box';
  const borderStyle = isBoxed ? 3 : 1;
  const outline = isMinimal ? 2 : 4;
  const shadow = preset === 'minimal' ? 1 : 2;
  const backColour = isBoxed ? '&H99000000' : '&H88000000';
  // Contrasting unspoken syllable colour so progressive \kf sweeps cleanly as each word is spoken
  const secondaryColour = useKaraokeTiming ? '&H00D4DCE6' : '&H00FFFFFF';

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,${fontSizePx},&H00FFFFFF,${secondaryColour},&H00000000,${backColour},${preset === 'minimal' || preset === 'standard' ? 0 : -1},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},${alignment},${marginLR},${marginLR},${marginV},1
Style: OverlapSpeaker,DejaVu Sans,${fontSizePx},&H00FFFFFF,${secondaryColour},&H00000000,${backColour},${preset === 'minimal' || preset === 'standard' ? 0 : -1},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},${alignment},${marginLR},${marginLR},${overlapMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const validSubs = subtitles
    .filter((seg) => Boolean(seg.text.trim()) && seg.endSec > seg.startSec)
    .sort((a, b) => a.startSec - b.startSec);

  const distinctSpeakers = Array.from(
    new Set(validSubs.map((s) => s.speaker?.trim()).filter((sp): sp is string => Boolean(sp)))
  );
  const multiSpeaker = distinctSpeakers.length >= 2;

  const eventLines: string[] = [];
  let prevSpeaker: string | undefined;
  let prevCueEnd = -1;

  for (const seg of validSubs) {
    const wordsList: WordTimestamp[] =
      Array.isArray(seg.words) && seg.words.length > 0
        ? seg.words
        : (() => {
            const rawTokens = seg.text.trim().split(/\s+/).filter(Boolean);
            const span = Math.max(0.2, seg.endSec - seg.startSec);
            const per = span / Math.max(1, rawTokens.length);
            return rawTokens.map((w, i) => ({
              word: w,
              startSec: Number((seg.startSec + i * per).toFixed(2)),
              endSec: Number((seg.startSec + (i + 1) * per).toFixed(2)),
            }));
          })();

    const segSpeaker = seg.speaker?.trim() || wordsList[0]?.speaker?.trim();
    const speakerChanged = multiSpeaker && Boolean(segSpeaker) && segSpeaker !== prevSpeaker;
    const isSimultaneousOverlap =
      multiSpeaker &&
      speakerChanged &&
      seg.startSec < prevCueEnd - 0.05;

    const speakerPrefix =
      speakerChanged && segSpeaker
        ? `{\\c${accentAss}\\b1}${escapeAssText(formatSpeakerShortLabel(segSpeaker))}:{\\c&H00FFFFFF&${preset === 'minimal' || preset === 'standard' ? '\\b0' : ''}} `
        : '';

    prevSpeaker = segSpeaker;
    prevCueEnd = Math.max(prevCueEnd, seg.endSec);

    if (preset === 'word-by-word') {
      // Pure word-by-word: each individual word appears right on its own word boundary
      for (const w of wordsList) {
        const isUncertain = w.confidence === 'uncertain' || w.word.includes('[unclear]');
        const txt = escapeAssText(style.uppercase && !isUncertain ? w.word.toUpperCase() : w.word);
        const isBoldKw =
          !isUncertain &&
          (seg.highlightWords || []).some(
            (hw) => hw.toLowerCase().replace(/[^a-z0-9']/g, '') === w.word.toLowerCase().replace(/[^a-z0-9']/g, '')
          );
        const styled = isUncertain
          ? `{\\c&H00A8B0BA&\\i1}${txt}{\\c&H00FFFFFF&\\i0}`
          : isBoldKw
            ? `{\\c${accentAss}\\b1}${txt}{\\c&H00FFFFFF&}`
            : txt;
        eventLines.push(
          `Dialogue: ${isSimultaneousOverlap ? 1 : 0},${formatAssTime(w.startSec)},${formatAssTime(w.endSec)},${isSimultaneousOverlap ? 'OverlapSpeaker' : 'Default'},,0,0,0,,${speakerPrefix}${styled}`
        );
      }
      continue;
    }

    const wrapped = wrapCaptionWords(wordsList, maxCharsPerLine);
    const highlights = new Set(
      (seg.highlightWords || []).map((w) => w.toLowerCase().replace(/[^a-z0-9']/g, ''))
    );

    let cursorSec = seg.startSec;
    const lineStrings = wrapped.map((lineWords) =>
      lineWords
        .map((w) => {
          const isUncertain = w.confidence === 'uncertain' || w.word.includes('[unclear]');
          const displayWord = escapeAssText(style.uppercase && !isUncertain ? w.word.toUpperCase() : w.word);
          const clean = w.word.toLowerCase().replace(/[^a-z0-9']/g, '');
          const gapCs = Math.max(0, Math.round((w.startSec - cursorSec) * 100));
          const durCs = Math.max(4, Math.round((w.endSec - w.startSec) * 100));
          cursorSec = Math.max(cursorSec, w.endSec);

          const gapTag = useKaraokeTiming && gapCs > 1 ? `{\\k${gapCs}}` : '';
          if (isUncertain) {
            return `${gapTag}{\\kf${durCs}\\c&H00A8B0BA&\\i1}${displayWord}{\\c&H00FFFFFF&\\i0}`;
          }
          if (preset === 'karaoke-amber') {
            return `${gapTag}{\\kf${durCs}\\1c${accentAss}}${displayWord}{\\1c&H00FFFFFF&}`;
          }
          if (highlights.has(clean) && (preset === 'bold-impact' || preset === 'high-contrast-box')) {
            return `${gapTag}{\\kf${durCs}\\c${accentAss}\\b1}${displayWord}{\\c&H00FFFFFF&}`;
          }
          if (useKaraokeTiming) {
            return `${gapTag}{\\kf${durCs}}${displayWord}`;
          }
          return displayWord;
        })
        .join(' ')
    );

    const layer = isSimultaneousOverlap ? 1 : 0;
    const assStyleName = isSimultaneousOverlap ? 'OverlapSpeaker' : 'Default';
    eventLines.push(
      `Dialogue: ${layer},${formatAssTime(seg.startSec)},${formatAssTime(seg.endSec)},${assStyleName},,0,0,0,,${speakerPrefix}${lineStrings.join('\\N')}`
    );
  }

  return header + eventLines.join('\n') + '\n';
}

/**
 * Validates final rendered clip AV synchronization, word ordering, timestamp containment,
 * acoustic speech alignment, and caption burn-in before marking a clip completed.
 */
export async function validateClipCaptionsAndSync(params: {
  renderedPath: string;
  probe: VideoProbeInfo;
  sourceHasAudio: boolean;
  hasSpokenSpeech: boolean;
  subtitles: SubtitleSegment[];
  captionsEnabled: boolean;
  captionsBurnedIn?: boolean;
  expectedDurationSec?: number;
  signal?: AbortSignal;
}): Promise<CaptionSyncValidationReport> {
  const issues: string[] = [];
  const avDriftSec = params.probe.hasAudio
    ? Math.abs(params.probe.videoDurationSec - params.probe.audioDurationSec)
    : 0;
  const startOffsetDriftSec = params.probe.hasAudio
    ? Math.abs((params.probe.videoStartTimeSec || 0) - (params.probe.audioStartTimeSec || 0))
    : 0;
  const videoStart = params.probe.videoStartTimeSec || 0;
  const audioStart = params.probe.audioStartTimeSec || 0;

  let avSyncOk = true;
  let captionSyncOk = true;
  let hasCriticalCaptionFailure = false;
  let needsReRender = false;

  if (params.sourceHasAudio && !params.probe.hasAudio) {
    avSyncOk = false;
    needsReRender = true;
    issues.push('Rendered clip lost source audio track.');
  }
  if (avDriftSec > 0.25) {
    avSyncOk = false;
    needsReRender = true;
    issues.push(`Audio/video duration drift (${avDriftSec.toFixed(3)}s) exceeds 0.25s tolerance.`);
  }
  if (startOffsetDriftSec > 0.12) {
    avSyncOk = false;
    needsReRender = true;
    issues.push(`Stream start timestamp offset (${startOffsetDriftSec.toFixed(3)}s) exceeds 0.12s.`);
  }
  if (videoStart < -0.05 || (params.probe.hasAudio && audioStart < -0.05)) {
    avSyncOk = false;
    needsReRender = true;
    issues.push(`Negative stream start timestamp detected (v=${videoStart.toFixed(3)}s, a=${audioStart.toFixed(3)}s).`);
  }
  if (typeof params.expectedDurationSec === 'number' && params.expectedDurationSec >= 4) {
    const durTol = Math.max(0.9, params.expectedDurationSec * 0.035);
    const durDiff = Math.abs(params.probe.videoDurationSec - params.expectedDurationSec);
    if (durDiff > durTol) {
      avSyncOk = false;
      needsReRender = true;
      issues.push(
        `Rendered clip duration (${params.probe.videoDurationSec.toFixed(2)}s) deviated from target (${params.expectedDurationSec.toFixed(2)}s).`
      );
    }
  }

  const clipDur = Math.max(0.5, params.probe.durationSec);
  const rawSubs = params.subtitles;
  const subs = [...rawSubs].sort((a, b) => a.startSec - b.startSec);
  const rawWords = rawSubs.flatMap((s) => s.words || []);
  const allWords = subs.flatMap((s) => s.words || []);
  let outOfBoundsCount = 0;
  let outOfOrderCount = 0;

  // Check structural subtitle & word timestamp ordering/containment on original order
  for (let i = 0; i < rawSubs.length; i++) {
    const s = rawSubs[i];
    if (!Number.isFinite(s.startSec) || !Number.isFinite(s.endSec)) {
      outOfBoundsCount++;
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push(`Subtitle #${i + 1} has missing/invalid timestamp.`);
    } else if (s.startSec < -0.05 || s.endSec > clipDur + 0.35 || s.endSec <= s.startSec) {
      outOfBoundsCount++;
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push(
        `Subtitle #${i + 1} timing (${s.startSec.toFixed(2)}s–${s.endSec.toFixed(2)}s) exceeds clip duration (${clipDur.toFixed(2)}s).`
      );
    }
    if (i > 0 && s.startSec < rawSubs[i - 1].startSec - 0.05) {
      outOfOrderCount++;
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push(`Subtitle #${i + 1} is out of chronological order.`);
    }
  }

  for (let i = 0; i < rawWords.length; i++) {
    const w = rawWords[i];
    if (
      !Number.isFinite(w.startSec) ||
      !Number.isFinite(w.endSec) ||
      w.startSec < -0.05 ||
      w.endSec > clipDur + 0.35 ||
      w.endSec <= w.startSec
    ) {
      outOfBoundsCount++;
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push(`Word "${w.word}" timestamp (${w.startSec}s–${w.endSec}s) lies outside clip duration.`);
      break;
    }
    if (
      i > 0 &&
      (w.startSec < rawWords[i - 1].startSec - 0.05 ||
        (typeof w.index === 'number' &&
          typeof rawWords[i - 1].index === 'number' &&
          w.index <= rawWords[i - 1].index!))
    ) {
      outOfOrderCount++;
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push(`Word "${w.word}" appears out of chronological order.`);
      break;
    }
  }

  if (params.captionsEnabled && subs.length > 0) {
    if (allWords.length === 0) {
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push('Subtitles lack required word-level timestamps.');
    }
    if (params.captionsBurnedIn === false) {
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push('Captions were enabled but were not burned into the final rendered MP4.');
    }
  }

  let speechRegions: SpeechActivityRegion[] = [];
  let uncoveredSpeechSec = 0;
  let silentCaptionSec = 0;

  if (params.probe.hasAudio && params.captionsEnabled && params.hasSpokenSpeech) {
    const detected = await detectAudibleSpeechRegions(
      params.renderedPath,
      0,
      clipDur,
      0,
      params.signal
    );
    speechRegions = detected.regions;

    if (subs.length === 0 && detected.lastSoundEndSec > 2.5) {
      captionSyncOk = false;
      hasCriticalCaptionFailure = true;
      needsReRender = true;
      issues.push('Spoken audio activity detected but clip has no generated captions.');
    } else if (subs.length > 0) {
      const lastSubEnd = subs[subs.length - 1].endSec;
      if (detected.lastSoundEndSec > 0.3 && lastSubEnd > detected.lastSoundEndSec + 1.5) {
        captionSyncOk = false;
        hasCriticalCaptionFailure = true;
        needsReRender = true;
        issues.push(
          `Captions continue ${lastSubEnd.toFixed(2)}s past final audio energy (${detected.lastSoundEndSec.toFixed(2)}s).`
        );
      }

      // Compute total audible region > 1.5s that lacks any subtitle overlap
      for (const reg of speechRegions) {
        const regDur = reg.endSec - reg.startSec;
        if (regDur < 1.5) continue;
        const covered = subs.some(
          (s) => Math.min(reg.endSec, s.endSec) - Math.max(reg.startSec, s.startSec) > 0.25
        );
        if (!covered) {
          uncoveredSpeechSec += regDur;
        }
      }
      if (uncoveredSpeechSec >= Math.max(4.0, clipDur * 0.35)) {
        captionSyncOk = false;
        needsReRender = true;
        issues.push(
          `Detected ${uncoveredSpeechSec.toFixed(1)}s of active audio dialogue with missing captions.`
        );
      }

      // Detect captions placed inside silent audio spans with zero acoustic energy overlap
      if (speechRegions.length > 0) {
        let totalCaptionedDur = 0;
        for (const s of subs) {
          const sDur = Math.max(0.05, s.endSec - s.startSec);
          totalCaptionedDur += sDur;
          const activeOverlap = speechRegions.reduce(
            (sum, reg) => sum + Math.max(0, Math.min(s.endSec, reg.endSec) - Math.max(s.startSec, reg.startSec)),
            0
          );
          if (activeOverlap < Math.min(0.12, sDur * 0.2)) {
            silentCaptionSec += sDur;
          }
        }
        if (subs.length >= 2 && totalCaptionedDur > 1.5 && silentCaptionSec / totalCaptionedDur > 0.65) {
          captionSyncOk = false;
          hasCriticalCaptionFailure = true;
          needsReRender = true;
          issues.push(
            `Subtitles appear mostly during silent intervals (${silentCaptionSec.toFixed(1)}s/${totalCaptionedDur.toFixed(1)}s) rather than matching spoken audio.`
          );
        }
      }
    }
  }

  return {
    passed: avSyncOk && captionSyncOk && issues.length === 0,
    avSyncOk,
    captionSyncOk,
    hasCriticalCaptionFailure,
    videoDurationSec: Number(params.probe.videoDurationSec.toFixed(3)),
    audioDurationSec: Number(params.probe.audioDurationSec.toFixed(3)),
    avDriftSec: Number(avDriftSec.toFixed(3)),
    startOffsetDriftSec: Number(startOffsetDriftSec.toFixed(3)),
    wordCount: allWords.length,
    subtitleCount: subs.length,
    speechRegionCount: speechRegions.length,
    uncoveredSpeechSec: Number(uncoveredSpeechSec.toFixed(2)),
    silentCaptionSec: Number(silentCaptionSec.toFixed(2)),
    outOfBoundsCount,
    outOfOrderCount,
    captionsBurnedIn: Boolean(params.captionsBurnedIn),
    issues,
    needsReRender,
  };
}
