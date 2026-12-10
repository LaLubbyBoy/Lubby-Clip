import type {
  PortraitFramingPlan,
  PortraitTrackingKeyframe,
  SubtitleSegment,
} from '../../src/types.ts';
import { runSubprocessWithKill, withFfmpegSlot } from './security.ts';
import type { VideoProbeInfo } from './mediaVerify.ts';
import type { SpeechActivityRegion } from './captionSync.ts';
import { detectAndTrackSubjectsLocally } from './localVision.ts';

export interface DetectedSubjectObservation {
  id: string;
  category: 'person' | 'speaker' | 'animal' | 'object' | 'sound_source';
  label: string;
  isSpeaking: boolean;
  isSoundSource: boolean;
  isPrimarySubject: boolean;
  importanceReason: string;
  xmin: number; // 0..1000
  xmax: number; // 0..1000
  ymin: number; // 0..1000
  ymax: number; // 0..1000
  faceXmin?: number;
  faceXmax?: number;
  faceYmin?: number;
  faceYmax?: number;
}

export interface FrameSubjectSample {
  tSec: number;
  isSceneCut: boolean;
  audioVisualLinkConfidence: 'high' | 'medium' | 'uncertain';
  subjects: DetectedSubjectObservation[];
  sceneDescription?: string;
}

export interface FramingBoxResult {
  centerXNorm: number;
  centerYNorm: number;
  windowWidthNorm: number;
  windowHeightNorm: number;
  framingMode: 'dynamic_crop' | 'natural_canvas';
  subjectLabel: string;
  isSpeaking: boolean;
  isSoundSource: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function toEvenInt(v: number, minEven = 64): number {
  const rounded = Math.round(v);
  const even = rounded - (rounded % 2);
  return Math.max(minEven, even);
}

/**
 * Detects real visual scene/shot cuts using FFmpeg's `scdet` filter.
 * For long source scans (`skipNonKeyframes: true`), decodes only keyframes (`-skip_frame nokey` before `-i`)
 * so multi-hour sources finish in seconds without excessive CPU use.
 */
export async function detectSceneCutsInSegment(
  sourcePath: string,
  startSec: number,
  durationSec: number,
  signal?: AbortSignal,
  options?: { skipNonKeyframes?: boolean }
): Promise<number[]> {
  if (signal?.aborted) throw new Error('Job was cancelled.');
  const safeDur = Math.max(2, durationSec);
  const preSeek = Math.max(0, startSec - 3);
  const innerSeek = Math.max(0, startSec - preSeek);
  const skipArgs = options?.skipNonKeyframes ? ['-skip_frame', 'nokey'] : [];

  try {
    const { stderr } = await withFfmpegSlot(
      'probe',
      () =>
        runSubprocessWithKill(
          'ffmpeg',
          [
            '-hide_banner',
            '-v',
            'info',
            ...(preSeek > 0 ? ['-ss', preSeek.toFixed(3)] : []),
            ...skipArgs,
            '-i',
            sourcePath,
            ...(innerSeek > 0 ? ['-ss', innerSeek.toFixed(3)] : []),
            '-t',
            safeDur.toFixed(3),
            '-vf',
            options?.skipNonKeyframes
              ? 'scale=240:-2,scdet=threshold=5.0'
              : 'fps=4,scale=240:-2,scdet=threshold=5.0',
            '-an',
            '-f',
            'null',
            '-',
          ],
          { timeoutMs: Math.min(120000, Math.max(25000, Math.round(safeDur * 400))), signal }
        ),
      signal
    );

    const cuts: number[] = [];
    const regex = /lavfi\.scd\.time:\s*([\d.]+)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(stderr)) !== null) {
      const t = Number(match[1]);
      if (Number.isFinite(t) && t > 0.35 && t < safeDur - 0.35) {
        if (cuts.length === 0 || t - cuts[cuts.length - 1] >= 0.6) {
          cuts.push(Number(t.toFixed(2)));
        }
      }
    }
    return cuts;
  } catch (err) {
    if (signal?.aborted) {
      throw err instanceof Error ? err : new Error('Job was cancelled.');
    }
    return [];
  }
}

/**
 * Scans long-form source files (up to 60m+) in sequential 240s chunks using keyframe-only
 * `scdet` decoding so scene detection remains fast and memory-safe.
 */
export async function detectSourceSceneCutsChunked(
  sourcePath: string,
  totalDurationSec: number,
  signal?: AbortSignal,
  chunkSizeSec = 240
): Promise<number[]> {
  const safeTotal = Math.max(2, totalDurationSec);
  if (safeTotal <= chunkSizeSec + 15) {
    return detectSceneCutsInSegment(sourcePath, 0, safeTotal, signal, {
      skipNonKeyframes: safeTotal > 240,
    });
  }

  const allCuts: number[] = [];
  for (let offset = 0; offset < safeTotal - 1; offset += chunkSizeSec) {
    if (signal?.aborted) throw new Error('Job was cancelled.');
    const winDur = Math.min(chunkSizeSec, safeTotal - offset);
    if (winDur < 2) break;

    const partCuts = await detectSceneCutsInSegment(sourcePath, offset, winDur, signal, {
      skipNonKeyframes: true,
    });

    for (const relT of partCuts) {
      const absT = Number((offset + relT).toFixed(2));
      if (absT > 0.4 && absT < safeTotal - 0.4) {
        if (allCuts.length === 0 || absT - allCuts[allCuts.length - 1] >= 0.8) {
          allCuts.push(absT);
        }
      }
    }
  }
  return allCuts;
}

/**
 * Builds intelligent sample timestamps prioritizing scene boundaries while bounding frame volume.
 */
export function buildTrackingSampleTimestamps(
  durationSec: number,
  sceneCuts: number[],
  maxSamples = 16
): Array<{ tSec: number; isSceneCut: boolean }> {
  const safeDur = Math.max(2, durationSec);
  const points = new Map<number, boolean>();

  points.set(Number(Math.min(0.25, safeDur * 0.05).toFixed(2)), false);
  for (const cut of sceneCuts) {
    const before = Number(Math.max(0.1, cut - 0.12).toFixed(2));
    const after = Number(Math.min(safeDur - 0.1, cut + 0.22).toFixed(2));
    if (!points.has(before)) points.set(before, false);
    points.set(after, true);
  }

  // Fill temporal gaps with uniform samples so rapid intra-shot motion and direction changes are captured
  const targetStep =
    safeDur <= 10
      ? 1.1
      : safeDur <= 22
        ? 1.6
        : safeDur <= 60
          ? 3.2
          : safeDur <= 180
            ? 7.5
            : Math.max(12, safeDur / (maxSamples - 2));
  for (let t = targetStep; t < safeDur - 0.25; t += targetStep) {
    const rounded = Number(t.toFixed(2));
    const nearExisting = Array.from(points.keys()).some((k) => Math.abs(k - rounded) < targetStep * 0.45);
    if (!nearExisting) {
      points.set(rounded, false);
    }
  }

  const endT = Number(Math.max(0.4, safeDur - 0.25).toFixed(2));
  if (!Array.from(points.keys()).some((k) => Math.abs(k - endT) < 0.5)) {
    points.set(endT, false);
  }

  const sorted = Array.from(points.entries())
    .map(([tSec, isSceneCut]) => ({ tSec, isSceneCut }))
    .sort((a, b) => a.tSec - b.tSec);

  if (sorted.length <= maxSamples) return sorted;

  // Keep all scene cuts + evenly downsample intermediate samples up to maxSamples
  const cutsOnly = sorted.filter((s) => s.isSceneCut);
  const nonCuts = sorted.filter((s) => !s.isSceneCut);
  const budgetForNonCuts = Math.max(3, maxSamples - cutsOnly.length);
  const chosenNonCuts: Array<{ tSec: number; isSceneCut: boolean }> = [];
  for (let i = 0; i < budgetForNonCuts; i++) {
    const idx = Math.min(
      nonCuts.length - 1,
      Math.floor((i * nonCuts.length) / Math.max(1, budgetForNonCuts))
    );
    if (nonCuts[idx]) chosenNonCuts.push(nonCuts[idx]);
  }
  const merged = [...cutsOnly.slice(0, maxSamples), ...chosenNonCuts]
    .sort((a, b) => a.tSec - b.tSec)
    .slice(0, maxSamples);
  return merged;
}

/**
 * Runs local OpenCV + YOLOS subject detection and motion tracking paired with speech activity cues.
 * Zero video frames are uploaded or sent to Gemini.
 */
export async function analyzeSubjectsAndAudioVisualContext(params: {
  sourceId?: string;
  sourcePath: string;
  sourceProbe: VideoProbeInfo;
  clipStartSec: number;
  clipDurationSec: number;
  audioStreamIndex?: number;
  clipSubtitles: SubtitleSegment[];
  speechRegions?: SpeechActivityRegion[];
  samples: Array<{ tSec: number; isSceneCut: boolean }>;
  signal?: AbortSignal;
}): Promise<FrameSubjectSample[]> {
  return detectAndTrackSubjectsLocally({
    sourceId: params.sourceId,
    sourcePath: params.sourcePath,
    sourceProbe: params.sourceProbe,
    clipStartSec: params.clipStartSec,
    clipDurationSec: params.clipDurationSec,
    clipSubtitles: params.clipSubtitles,
    speechRegions: params.speechRegions,
    samples: params.samples,
    signal: params.signal,
  });
}

/**
 * Selects the optimal natural-scale focus region for a single tracked frame,
 * preserving headroom, co-speakers/interacting subjects, and sound-producing objects
 * without aggressive zoom.
 */
function selectFrameFramingBox(
  sample: FrameSubjectSample,
  srcW: number,
  srcH: number,
  targetRatio: '9:16' | '1:1' | '16:9',
  previousCenterXNorm: number,
  audioContext?: { speechActive: boolean; activeSpeakerLabel?: string }
): FramingBoxResult {
  const targetAspect = targetRatio === '9:16' ? 9 / 16 : targetRatio === '1:1' ? 1 : 16 / 9;
  const srcAspect = srcW / Math.max(1, srcH);
  const fullHeightSliceNorm = clamp(targetAspect / Math.max(0.2, srcAspect), 0.25, 1.0);

  if (sample.subjects.length === 0) {
    return {
      centerXNorm: previousCenterXNorm,
      centerYNorm: 0.5,
      windowWidthNorm: srcW > srcH && targetRatio === '9:16' ? Math.max(fullHeightSliceNorm, 0.56) : fullHeightSliceNorm,
      windowHeightNorm: 1.0,
      framingMode: srcW > srcH && targetRatio === '9:16' ? 'natural_canvas' : 'dynamic_crop',
      subjectLabel: 'Scene Center',
      isSpeaking: false,
      isSoundSource: false,
    };
  }

  const audioReliable = sample.audioVisualLinkConfidence !== 'uncertain';
  const speechActiveNow = audioContext ? audioContext.speechActive : true;
  const activeSpeakerHint = audioContext?.activeSpeakerLabel?.trim().toLowerCase() || '';

  // Score each detected subject using audio-visual importance + acoustic gating + visual primacy + continuity
  const scored = sample.subjects
    .map((s) => {
      const cx = (s.xmin + s.xmax) / 2000;
      let score = 0;
      if (s.isSpeaking && audioReliable && speechActiveNow) {
        score += 50;
      }
      if (s.isSoundSource && audioReliable && speechActiveNow) {
        score += 35;
      }
      if (activeSpeakerHint && audioReliable && speechActiveNow) {
        const lbl = `${s.label} ${s.id}`.toLowerCase();
        const hintNum = activeSpeakerHint.match(/(\d+)/)?.[1];
        if (lbl.includes(activeSpeakerHint) || (hintNum && lbl.includes(hintNum))) {
          score += 22;
        }
      }
      if (s.isPrimarySubject) score += 30;
      if (s.category === 'person' || s.category === 'speaker') score += 15;
      if (s.category === 'animal') score += 10;
      // Continuity tie-breaker: prevents jumping between near-equal subjects on uncertain cues or silent moments
      const continuityPenalty = !audioReliable || !speechActiveNow ? 28 : 8;
      score -= Math.abs(cx - previousCenterXNorm) * continuityPenalty;
      return { subj: s, score };
    })
    .sort((a, b) => b.score - a.score);

  const primary = scored[0].subj;
  let uXmin = primary.xmin / 1000;
  let uXmax = primary.xmax / 1000;
  let uYmin = primary.ymin / 1000;
  let uYmax = primary.ymax / 1000;

  // Include active face margin + generous headroom above face/top so heads are never cut off
  if (primary.faceYmin !== undefined) {
    uYmin = Math.min(uYmin, Math.max(0, primary.faceYmin / 1000 - 0.08));
  } else {
    uYmin = Math.max(0, uYmin - 0.05);
  }
  uYmax = Math.min(1, uYmax + 0.04);

  // Include secondary interacting speakers / participants / sound-producing objects when within natural frame reach
  const secondaries = scored.slice(1).filter((entry) => {
    const s = entry.subj;
    return (
      (s.isSpeaking && speechActiveNow) ||
      (s.isSoundSource && speechActiveNow) ||
      s.isPrimarySubject ||
      ((s.category === 'person' || s.category === 'speaker') && entry.score >= 10)
    );
  });

  let label = primary.label;
  let groupedParticipants = false;
  if (secondaries.length > 0 && targetRatio !== '16:9') {
    for (const secEntry of secondaries.slice(0, 2)) {
      const sec = secEntry.subj;
      const candMin = Math.min(uXmin, sec.xmin / 1000);
      const candMax = Math.max(uXmax, sec.xmax / 1000);
      // Group interacting speakers/participants/action objects if union fits within 92% of landscape width
      if (candMax - candMin <= 0.92) {
        uXmin = candMin;
        uXmax = candMax;
        uYmin = Math.min(uYmin, Math.max(0, sec.ymin / 1000 - 0.06));
        uYmax = Math.max(uYmax, Math.min(1, sec.ymax / 1000 + 0.04));
        if (!label.includes(sec.label)) {
          label = `${label} + ${sec.label}`;
        }
        groupedParticipants = true;
      }
    }
  }

  const subjectWidthNorm = Math.max(0.08, uXmax - uXmin);
  const subjectHeightNorm = Math.max(0.12, uYmax - uYmin);

  // Use face X center if face is tightly detected inside a wide torso/prop box, else union center
  const faceCenterXNorm =
    primary.faceXmin !== undefined && primary.faceXmax !== undefined && !groupedParticipants
      ? (primary.faceXmin + primary.faceXmax) / 2000
      : (uXmin + uXmax) / 2;
  // Bias toward faceX when single subject has arms/props extending asymmetrically
  const unionCenterXNorm = (uXmin + uXmax) / 2;
  const centerXNorm = clamp(unionCenterXNorm * 0.65 + faceCenterXNorm * 0.35, 0.05, 0.95);
  const centerYNorm = clamp((uYmin + uYmax) / 2, 0.15, 0.85);

  if (targetRatio === '16:9' || srcW <= srcH) {
    return {
      centerXNorm,
      centerYNorm,
      windowWidthNorm: 1.0,
      windowHeightNorm: 1.0,
      framingMode: 'dynamic_crop',
      subjectLabel: label,
      isSpeaking: primary.isSpeaking,
      isSoundSource: primary.isSoundSource,
    };
  }

  // Natural-scale width calculation:
  // Add surrounding movement/context breathing margin (+22% horizontal buffer around subject group).
  const desiredWithMargin = clamp(subjectWidthNorm + 0.22, fullHeightSliceNorm, 0.95);

  // Strict Anti-Excessive-Zoom rule:
  // Avoid scaling narrow 9:16 strips up onto portraits when people/faces/hands already fill medium height (>=30%),
  // when multiple interacting subjects are present, or when subject+margin exceeds narrow full-height slice.
  const portraitEnlargementFactor = targetRatio === '9:16' && srcW > srcH ? srcAspect / targetAspect : 1.0;
  const needsNaturalCanvas =
    groupedParticipants ||
    desiredWithMargin > fullHeightSliceNorm * 1.06 ||
    subjectWidthNorm > fullHeightSliceNorm * 0.65 ||
    (portraitEnlargementFactor > 1.45 && subjectHeightNorm > 0.30);

  if (needsNaturalCanvas) {
    const minNaturalW = groupedParticipants ? 0.68 : 0.54;
    const windowWidthNorm = clamp(Math.max(desiredWithMargin, minNaturalW), fullHeightSliceNorm, 0.96);
    return {
      centerXNorm,
      centerYNorm,
      windowWidthNorm,
      windowHeightNorm: 1.0,
      framingMode: 'natural_canvas',
      subjectLabel: label,
      isSpeaking: primary.isSpeaking,
      isSoundSource: primary.isSoundSource,
    };
  }

  return {
    centerXNorm,
    centerYNorm,
    windowWidthNorm: fullHeightSliceNorm,
    windowHeightNorm: 1.0,
    framingMode: 'dynamic_crop',
    subjectLabel: label,
    isSpeaking: primary.isSpeaking,
    isSoundSource: primary.isSoundSource,
  };
}

/**
 * Computes smoothed, shot-aware tracking keyframes with predictive motion lead,
 * deadband jitter suppression, and instant scene-cut snaps.
 */
export function buildPortraitFramingPlan(params: {
  samples: FrameSubjectSample[];
  sourceWidth: number;
  sourceHeight: number;
  targetRatio: '9:16' | '1:1' | '16:9';
  clipDurationSec: number;
  sceneCuts: number[];
  clipSubtitles?: SubtitleSegment[];
  speechRegions?: SpeechActivityRegion[];
}): PortraitFramingPlan {
  const { samples, sourceWidth, sourceHeight, targetRatio, clipDurationSec } = params;

  if (targetRatio === '16:9' || sourceWidth <= sourceHeight) {
    return {
      strategy: 'direct_fit',
      sourceWidth,
      sourceHeight,
      targetRatio,
      averageWindowWidthNorm: 1.0,
      subjectSummary: 'Native orientation fit (no horizontal cropping required)',
      sceneCutCount: params.sceneCuts.length,
      keyframes: [
        {
          tSec: 0,
          centerXNorm: 0.5,
          centerYNorm: 0.5,
          windowWidthNorm: 1.0,
          windowHeightNorm: 1.0,
          subjectLabel: 'Full Frame',
          framingMode: 'dynamic_crop',
        },
      ],
    };
  }

  if (samples.length === 0) {
    const srcAspect = sourceWidth / Math.max(1, sourceHeight);
    const defaultW = targetRatio === '9:16' && srcAspect >= 1.4 ? 0.56 : clamp((targetRatio === '9:16' ? 9 / 16 : 1) / srcAspect, 0.32, 0.95);
    return {
      strategy: targetRatio === '9:16' && srcAspect >= 1.4 ? 'natural_canvas' : 'dynamic_crop',
      sourceWidth,
      sourceHeight,
      targetRatio,
      averageWindowWidthNorm: defaultW,
      subjectSummary: 'Natural center framing (no distinct subject tracking offsets required)',
      sceneCutCount: params.sceneCuts.length,
      keyframes: [
        {
          tSec: 0,
          centerXNorm: 0.5,
          centerYNorm: 0.5,
          windowWidthNorm: defaultW,
          windowHeightNorm: 1.0,
          subjectLabel: 'Center',
          framingMode: targetRatio === '9:16' && srcAspect >= 1.4 ? 'natural_canvas' : 'dynamic_crop',
        },
      ],
    };
  }

  const rawBoxes: Array<{ tSec: number; isSceneCut: boolean; box: FramingBoxResult }> = [];
  let prevCx = 0.5;
  for (const sample of samples) {
    const activeCue = params.clipSubtitles?.find(
      (s) => sample.tSec >= s.startSec - 0.15 && sample.tSec <= s.endSec + 0.15
    );
    const speechActive = params.speechRegions && params.speechRegions.length > 0
      ? params.speechRegions.some((r) => sample.tSec >= r.startSec - 0.2 && sample.tSec <= r.endSec + 0.2) || Boolean(activeCue)
      : params.clipSubtitles && params.clipSubtitles.length > 0
        ? Boolean(activeCue)
        : true;
    const box = selectFrameFramingBox(sample, sourceWidth, sourceHeight, targetRatio, prevCx, {
      speechActive,
      activeSpeakerLabel: activeCue?.speaker,
    });
    prevCx = box.centerXNorm;
    rawBoxes.push({ tSec: sample.tSec, isSceneCut: sample.isSceneCut, box });
  }

  // Overall strategy: natural_canvas if any continuous shot requires natural scale to avoid excessive zoom
  const naturalCanvasVotes = rawBoxes.filter((r) => r.box.framingMode === 'natural_canvas').length;
  const strategy: PortraitFramingPlan['strategy'] =
    naturalCanvasVotes > 0 ? 'natural_canvas' : 'dynamic_crop';

  // Segment into continuous shots at scene cuts, compute per-shot optimal window width,
  // suppress single-frame speaker ping-pong spikes, and apply velocity-adaptive predictive smoothing.
  const smoothed: PortraitTrackingKeyframe[] = [];
  let shotStart = 0;

  const processShot = (startIdx: number, endIdx: number) => {
    const slice = rawBoxes.slice(startIdx, endIdx);
    if (slice.length === 0) return;

    // Determine consistent shot-level framing width so FFmpeg maintains rock-solid scale inside each shot
    const shotNatVotes = slice.filter((s) => s.box.framingMode === 'natural_canvas').length;
    const shotMode: 'dynamic_crop' | 'natural_canvas' =
      shotNatVotes > 0 || strategy === 'natural_canvas' ? 'natural_canvas' : 'dynamic_crop';
    const shotWidths = slice.map((s) => s.box.windowWidthNorm).sort((a, b) => a - b);
    const wideInShotRatio = slice.filter((s) => s.box.windowWidthNorm > 0.72).length / Math.max(1, slice.length);
    const pctIdx = wideInShotRatio >= 0.4
      ? Math.min(shotWidths.length - 1, Math.floor(shotWidths.length * 0.75))
      : Math.min(shotWidths.length - 1, Math.floor(shotWidths.length * 0.5));
    const shotWin =
      shotMode === 'natural_canvas'
        ? clamp(shotWidths[pctIdx], 0.52, wideInShotRatio >= 0.4 ? 0.94 : 0.74)
        : slice[0].box.windowWidthNorm;
    const shotHalfBound = shotWin / 2;

    const xs = slice.map((item) => clamp(item.box.centerXNorm, shotHalfBound, 1 - shotHalfBound));
    const ys = slice.map((item) => item.box.centerYNorm);
    const labels = slice.map((item) => item.box.subjectLabel);

    // 1. Single-frame anti-ping-pong hysteresis: prevent unnecessary subject switches on 1 isolated frame
    if (xs.length >= 3) {
      for (let i = 1; i < xs.length - 1; i++) {
        const distPrev = Math.abs(xs[i] - xs[i - 1]);
        const distNext = Math.abs(xs[i] - xs[i + 1]);
        const spanNeighbors = Math.abs(xs[i + 1] - xs[i - 1]);
        if (distPrev > 0.20 && distNext > 0.20 && spanNeighbors < 0.14) {
          xs[i] = Number(((xs[i - 1] + xs[i + 1]) / 2).toFixed(4));
          labels[i] = labels[i - 1];
        }
      }
    }

    // 2. Velocity-adaptive tracking + predictive directional lead between keyframes
    if (xs.length >= 2) {
      for (let i = 1; i < xs.length; i++) {
        const diff = xs[i] - xs[i - 1];
        const dt = Math.max(0.2, slice[i].tSec - slice[i - 1].tSec);
        const vel = diff / dt;

        // Deadband hysteresis: ignore < 2% stationary detection noise
        if (Math.abs(diff) < 0.02) {
          xs[i] = xs[i - 1];
        } else {
          // Adaptive tracking rate: fast movement (|vel| >= 0.16/s) tracks up to 0.78/s + predictive lead
          const isFastMotion = Math.abs(vel) >= 0.16;
          const maxRate = isFastMotion ? 0.78 : 0.28;
          const maxStep = maxRate * dt;
          const gain = isFastMotion ? 0.94 : 0.75;
          const rawTarget = xs[i - 1] + clamp(diff * gain, -maxStep, maxStep);
          // Predictive lead along consistent motion direction without overshooting bounds
          const prevVel = i >= 2
            ? (xs[i - 1] - xs[i - 2]) / Math.max(0.2, slice[i - 1].tSec - slice[i - 2].tSec)
            : vel;
          const sameDirection = vel * prevVel > 0;
          const leadOffset = isFastMotion && sameDirection ? clamp(vel * 0.14, -0.06, 0.06) : 0;
          xs[i] = clamp(rawTarget + leadOffset, shotHalfBound, 1 - shotHalfBound);
        }
      }
      // Direction-aware backward look-ahead: ease smoothly during monotonic motion,
      // but NEVER pull a turnaround peak inward when the subject reverses direction!
      for (let i = xs.length - 2; i >= 0; i--) {
        const dNext = xs[i + 1] - xs[i];
        const dPrev = i > 0 ? xs[i] - xs[i - 1] : dNext;
        const isTurnaroundApex = dPrev * dNext < 0;
        if (!isTurnaroundApex) {
          xs[i] = clamp(xs[i] * 0.8 + xs[i + 1] * 0.2, shotHalfBound, 1 - shotHalfBound);
        }
      }
    }

    slice.forEach((item, localIdx) => {
      let kfTime = Number(item.tSec.toFixed(2));
      if (item.isSceneCut && localIdx === 0 && params.sceneCuts.length > 0) {
        const nearestCut = params.sceneCuts.find((c) => item.tSec >= c && item.tSec - c <= 0.4);
        if (nearestCut !== undefined) {
          kfTime = Number(nearestCut.toFixed(2));
        }
      }
      smoothed.push({
        tSec: kfTime,
        centerXNorm: Number(clamp(xs[localIdx], shotHalfBound, 1 - shotHalfBound).toFixed(4)),
        centerYNorm: Number(clamp(ys[localIdx], 0.2, 0.8).toFixed(4)),
        windowWidthNorm: Number(shotWin.toFixed(4)),
        windowHeightNorm: 1.0,
        subjectLabel: labels[localIdx],
        isSpeaking: item.box.isSpeaking,
        isSoundSource: item.box.isSoundSource,
        isSceneCut: item.isSceneCut,
        framingMode: shotMode,
      });
    });
  };

  for (let i = 1; i < rawBoxes.length; i++) {
    if (rawBoxes[i].isSceneCut) {
      processShot(shotStart, i);
      shotStart = i;
    }
  }
  processShot(shotStart, rawBoxes.length);

  // Ensure start=0 and end=clipDurationSec coverage
  if (smoothed.length > 0 && smoothed[0].tSec > 0.05) {
    smoothed.unshift({ ...smoothed[0], tSec: 0, isSceneCut: false });
  }
  if (smoothed.length > 0 && smoothed[smoothed.length - 1].tSec < clipDurationSec - 0.1) {
    smoothed.push({
      ...smoothed[smoothed.length - 1],
      tSec: Number(clipDurationSec.toFixed(2)),
      isSceneCut: false,
    });
  }

  const avgWin =
    smoothed.length > 0
      ? smoothed.reduce((acc, k) => acc + k.windowWidthNorm, 0) / smoothed.length
      : 0.56;
  const distinctLabels = Array.from(new Set(smoothed.map((k) => k.subjectLabel).filter(Boolean)));
  return {
    strategy,
    sourceWidth,
    sourceHeight,
    targetRatio,
    averageWindowWidthNorm: Number(avgWin.toFixed(3)),
    subjectSummary: distinctLabels.slice(0, 4).join(', ') || 'Tracked Primary Subject',
    sceneCutCount: params.sceneCuts.length,
    keyframes: smoothed,
  };
}

/**
 * Generates an FFmpeg piecewise-linear expression for horizontal pixel offset x(t)
 * across tracked keyframes (in shot-local time starting at timeBaseSec), snapping cleanly at scene cuts.
 */
export function buildPiecewiseXExpression(
  keyframes: PortraitTrackingKeyframe[],
  srcWidth: number,
  cropWidth: number,
  timeBaseSec = 0
): string {
  const maxOffset = Math.max(0, srcWidth - cropWidth);
  if (maxOffset === 0 || keyframes.length === 0) return '0';

  const pxAt = (k: PortraitTrackingKeyframe) => {
    const rawCenter = k.centerXNorm * srcWidth;
    return Math.round(clamp(rawCenter - cropWidth / 2, 0, maxOffset));
  };

  if (keyframes.length === 1) {
    return String(pxAt(keyframes[0]));
  }

  // Condense redundant consecutive keyframes with identical pixel offsets
  const pts: Array<{ t: number; x: number; cut: boolean }> = [];
  for (const k of keyframes) {
    const relT = Math.max(0, Number((k.tSec - timeBaseSec).toFixed(2)));
    const x = pxAt(k);
    if (
      pts.length >= 2 &&
      !k.isSceneCut &&
      !pts[pts.length - 1].cut &&
      Math.abs(pts[pts.length - 1].x - x) <= 2 &&
      Math.abs(pts[pts.length - 2].x - x) <= 2
    ) {
      pts[pts.length - 1].t = relT;
    } else {
      pts.push({ t: relT, x, cut: Boolean(k.isSceneCut) });
    }
  }

  if (pts.length === 1) return String(pts[0].x);

  // Build nested right-associative if(lt(t, t_{i+1}), segmentExpr, ...)
  // Limit segments cleanly (<= 48) so FFmpeg expression parser depth never overflows
  const trimmed = pts.slice(0, 48);
  let expr = String(trimmed[trimmed.length - 1].x);

  for (let i = trimmed.length - 2; i >= 0; i--) {
    const a = trimmed[i];
    const b = trimmed[i + 1];
    const dt = Math.max(0.05, b.t - a.t);
    const segExpr =
      b.cut || a.x === b.x
        ? String(a.x) // Snap cleanly across scene cuts instead of sliding
        : `(${a.x}+(${b.x - a.x})*(t-${a.t.toFixed(2)})/${dt.toFixed(2)})`;
    expr = `if(lt(t,${b.t.toFixed(2)}),${segExpr},${expr})`;
  }

  return `clip(${expr},0,${maxOffset})`;
}

/**
 * Splits keyframes into shot groups separated at scene cuts when shot crop widths diverge
 * (e.g. a solo shot vs. a wide two-person conversation shot inside the same clip).
 */
function buildShotSegments(
  keyframes: PortraitTrackingKeyframe[],
  clipDurationSec?: number
): Array<{ startSec: number; endSec: number; windowWidthNorm: number; keyframes: PortraitTrackingKeyframe[] }> {
  if (keyframes.length === 0) return [];
  const rawShots: PortraitTrackingKeyframe[][] = [];
  let cur: PortraitTrackingKeyframe[] = [];

  for (const k of keyframes) {
    if (k.isSceneCut && cur.length > 0) {
      rawShots.push(cur);
      cur = [k];
    } else {
      cur.push(k);
    }
  }
  if (cur.length > 0) rawShots.push(cur);

  // Coalesce adjacent shots whose window widths match within 0.14 so simple clips use a single pass
  const merged: Array<{ startSec: number; endSec: number; windowWidthNorm: number; keyframes: PortraitTrackingKeyframe[] }> = [];
  for (let i = 0; i < rawShots.length; i++) {
    const shotKfs = rawShots[i];
    const isLast = i === rawShots.length - 1;
    const nextStart = !isLast
      ? rawShots[i + 1][0].tSec
      : Math.max(shotKfs[shotKfs.length - 1].tSec, clipDurationSec || 0);
    const startSec = i === 0 ? 0 : shotKfs[0].tSec;
    const endSec = Math.max(startSec + 0.1, nextStart);
    const shotW = shotKfs[0].windowWidthNorm;

    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.windowWidthNorm - shotW) < 0.14) {
      prev.endSec = endSec;
      prev.keyframes.push(...shotKfs);
    } else {
      merged.push({
        startSec,
        endSec,
        windowWidthNorm: shotW,
        keyframes: [...shotKfs],
      });
    }
  }
  return merged;
}

/**
 * Generates an FFmpeg filtergraph script string for smooth subject-tracked portrait conversion
 * with natural scale (blurred ambient fill when needed), multi-shot width adaptation, and ASS captions.
 */
export function buildTrackedPortraitFilterComplex(params: {
  framingPlan: PortraitFramingPlan;
  outWidth: number;
  outHeight: number;
  clipDurationSec?: number;
  targetFps?: number;
  fpsExpr?: string;
  inputTrimStartSec?: number;
  inputTrimEndSec?: number;
  resetPtsToZero?: boolean;
  escapedAssPath?: string;
}): { filterComplex: string; cropWidth: number; cropHeight: number; strategy: PortraitFramingPlan['strategy'] } {
  const {
    framingPlan,
    outWidth,
    outHeight,
    clipDurationSec,
    targetFps,
    fpsExpr,
    inputTrimStartSec,
    inputTrimEndSec,
    resetPtsToZero,
    escapedAssPath,
  } = params;
  const srcW = Math.max(64, framingPlan.sourceWidth);
  const srcH = Math.max(64, framingPlan.sourceHeight);

  let trimPtsPart = '';
  if (
    typeof inputTrimStartSec === 'number' &&
    typeof inputTrimEndSec === 'number' &&
    inputTrimEndSec > inputTrimStartSec + 0.05
  ) {
    trimPtsPart = resetPtsToZero
      ? `trim=start=${inputTrimStartSec.toFixed(3)}:end=${inputTrimEndSec.toFixed(3)},setpts=PTS-STARTPTS,`
      : `trim=start=${inputTrimStartSec.toFixed(3)}:end=${inputTrimEndSec.toFixed(3)},setpts=PTS-${inputTrimStartSec.toFixed(3)}/TB,`;
  } else if (resetPtsToZero !== false) {
    trimPtsPart = 'setpts=PTS-STARTPTS,';
  }

  const effectiveFps = fpsExpr || (targetFps ? String(targetFps) : undefined);
  const fpsPart = effectiveFps ? `fps=${effectiveFps}:start_time=0,` : '';
  const fpsPrefix = `${trimPtsPart}${fpsPart}`;
  const assSuffix = escapedAssPath ? `,ass='${escapedAssPath}'` : '';

  if (framingPlan.strategy === 'direct_fit') {
    const base =
      framingPlan.targetRatio === '16:9' || srcW <= srcH
        ? `[0:v:0]${fpsPrefix}scale=w=${outWidth}:h=${outHeight}:force_original_aspect_ratio=decrease,pad=${outWidth}:${outHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1${assSuffix}[vout]`
        : `[0:v:0]${fpsPrefix}scale=w=${outWidth}:h=${outHeight}:force_original_aspect_ratio=increase,crop=${outWidth}:${outHeight},setsar=1${assSuffix}[vout]`;
    return { filterComplex: base, cropWidth: srcW, cropHeight: srcH, strategy: 'direct_fit' };
  }

  const shots = buildShotSegments(framingPlan.keyframes, clipDurationSec);
  const useMultiShotWidth =
    shots.length > 1 &&
    shots.length <= 6 &&
    framingPlan.targetRatio !== '16:9';

  if (useMultiShotWidth) {
    const cropHeight = toEvenInt(srcH);
    const totalDur = Math.max(
      0.5,
      clipDurationSec || shots[shots.length - 1].endSec
    );
    const lines: string[] = [];

    if (framingPlan.strategy === 'natural_canvas') {
      lines.push(`[0:v:0]${fpsPrefix}split=2[bgsrc][fgall]`);
      lines.push(`[bgsrc]scale=w=${outWidth}:h=${outHeight}:force_original_aspect_ratio=increase,crop=${outWidth}:${outHeight},gblur=sigma=28,eq=brightness=-0.06:saturation=1.08,setsar=1[bg]`);
      lines.push(`[fgall]split=${shots.length}${shots.map((_, i) => `[s${i}]`).join('')}`);

      const fgInputs: string[] = [];
      for (let i = 0; i < shots.length; i++) {
        const sh = shots[i];
        const cropW = toEvenInt(clamp(sh.windowWidthNorm * srcW, srcW * 0.28, srcW));
        const xExpr = buildPiecewiseXExpression(sh.keyframes, srcW, cropW, sh.startSec);
        const fgH = toEvenInt(Math.round((outWidth * cropHeight) / cropW));
        const clampedFgH = Math.min(outHeight, Math.max(240, fgH));
        const shEnd =
          i === shots.length - 1
            ? Math.max(sh.startSec + 0.1, totalDur)
            : Math.max(sh.startSec + 0.1, sh.endSec);
        const trimClause = `trim=start=${sh.startSec.toFixed(3)}:end=${shEnd.toFixed(3)},setpts=PTS-STARTPTS`;
        lines.push(
          `[s${i}]${trimClause},crop=w=${cropW}:h=${cropHeight}:x='${xExpr}':y=0,scale=w=${outWidth}:h=${clampedFgH}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuva420p,pad=${outWidth}:${outHeight}:(ow-iw)/2:round((oh-ih)*0.45):color=black@0,setsar=1[fg${i}]`
        );
        fgInputs.push(`[fg${i}]`);
      }
      lines.push(`${fgInputs.join('')}concat=n=${shots.length}:v=1:a=0[fgmerged]`);
      lines.push(`[bg][fgmerged]overlay=0:0:shortest=1,format=yuv420p${assSuffix}[vout]`);
      return {
        filterComplex: lines.join(';'),
        cropWidth: toEvenInt(clamp(framingPlan.averageWindowWidthNorm * srcW, srcW * 0.28, srcW)),
        cropHeight,
        strategy: 'natural_canvas',
      };
    }

    // Multi-shot dynamic crop (when natural_canvas wasn't voted overall)
    lines.push(`[0:v:0]${fpsPrefix}split=${shots.length}${shots.map((_, i) => `[s${i}]`).join('')}`);
    const outInputs: string[] = [];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      const cropW = toEvenInt(clamp(sh.windowWidthNorm * srcW, srcW * 0.28, srcW));
      const xExpr = buildPiecewiseXExpression(sh.keyframes, srcW, cropW, sh.startSec);
      const shEnd =
        i === shots.length - 1
          ? Math.max(sh.startSec + 0.1, totalDur)
          : Math.max(sh.startSec + 0.1, sh.endSec);
      const trimClause = `trim=start=${sh.startSec.toFixed(3)}:end=${shEnd.toFixed(3)},setpts=PTS-STARTPTS`;
      lines.push(
        `[s${i}]${trimClause},crop=w=${cropW}:h=${cropHeight}:x='${xExpr}':y=0,scale=w=${outWidth}:h=${outHeight},setsar=1[sc${i}]`
      );
      outInputs.push(`[sc${i}]`);
    }
    lines.push(`${outInputs.join('')}concat=n=${shots.length}:v=1:a=0${assSuffix}[vout]`);
    return {
      filterComplex: lines.join(';'),
      cropWidth: toEvenInt(clamp(framingPlan.averageWindowWidthNorm * srcW, srcW * 0.28, srcW)),
      cropHeight,
      strategy: 'dynamic_crop',
    };
  }

  const cropWidth = toEvenInt(clamp(framingPlan.averageWindowWidthNorm * srcW, srcW * 0.28, srcW));
  const cropHeight = toEvenInt(srcH);
  const xExpr = buildPiecewiseXExpression(framingPlan.keyframes, srcW, cropWidth);

  if (framingPlan.strategy === 'natural_canvas' && framingPlan.targetRatio !== '16:9') {
    // Intelligent Background Extension + Tracked Natural-Scale Subject Foreground:
    // Preserves natural camera distance & multi-person/action framing without excessive zoom.
    const fgHeight = toEvenInt(Math.round((outWidth * cropHeight) / cropWidth));
    const clampedFgH = Math.min(outHeight, Math.max(240, fgHeight));
    const yRatio = clampedFgH < outHeight * 0.88 ? '0.45' : '0.50';
    const fc = [
      `[0:v:0]${fpsPrefix}split=2[bgsrc][fgsrc]`,
      `[bgsrc]scale=w=${outWidth}:h=${outHeight}:force_original_aspect_ratio=increase,crop=${outWidth}:${outHeight},gblur=sigma=28,eq=brightness=-0.06:saturation=1.08,setsar=1[bg]`,
      `[fgsrc]crop=w=${cropWidth}:h=${cropHeight}:x='${xExpr}':y=0,scale=w=${outWidth}:h=${clampedFgH}:force_original_aspect_ratio=decrease,setsar=1[fg]`,
      `[bg][fg]overlay=(W-w)/2:round((H-h)*${yRatio}):shortest=1${assSuffix}[vout]`,
    ].join(';');
    return { filterComplex: fc, cropWidth, cropHeight, strategy: 'natural_canvas' };
  }

  // Smooth full-height dynamic pan-and-scan crop (when natural proportions already fit full height)
  const fc = `[0:v:0]${fpsPrefix}crop=w=${cropWidth}:h=${cropHeight}:x='${xExpr}':y=0,scale=w=${outWidth}:h=${outHeight},setsar=1${assSuffix}[vout]`;
  return { filterComplex: fc, cropWidth, cropHeight, strategy: 'dynamic_crop' };
}
