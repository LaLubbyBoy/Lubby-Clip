import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import type { SubtitleSegment } from '../../src/types.ts';
import {
  CHECKPOINTS_DIR,
  HF_CACHE_DIR,
  RENDER_DIR,
  runSubprocessWithKill,
  withFfmpegSlot,
} from './security.ts';
import { recordCheckpointResume, recordVisionDuration } from './diagnostics.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';
import {
  clearLoadedLocalModel,
  ensureRamForModel,
  registerLoadedLocalModel,
  withVisionSlot,
} from './resourceManager.ts';
import type { VideoProbeInfo } from './mediaVerify.ts';
import type { SpeechActivityRegion } from './captionSync.ts';
import type {
  DetectedSubjectObservation,
  FrameSubjectSample,
} from './portraitTracking.ts';

const VISION_MODEL_ID = 'Xenova/yolos-tiny';

interface YolosDetection {
  label: string;
  score: number;
  box: { xmin: number; ymin: number; xmax: number; ymax: number };
}

type ObjectDetectionPipeline = ((
  input: unknown,
  options?: Record<string, unknown>
) => Promise<YolosDetection[]>) & {
  dispose?: () => Promise<void>;
};

let activeVisionPipeline: ObjectDetectionPipeline | null = null;
let loadingVisionPromise: Promise<ObjectDetectionPipeline> | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedCvInstance: any = null;

const ANIMAL_LABELS = new Set([
  'bird',
  'cat',
  'dog',
  'horse',
  'sheep',
  'cow',
  'elephant',
  'bear',
  'zebra',
  'giraffe',
]);

const SOUND_OBJECT_LABELS = new Set([
  'cell phone',
  'laptop',
  'tv',
  'keyboard',
  'remote',
  'car',
  'motorcycle',
  'airplane',
  'bus',
  'train',
  'truck',
  'boat',
  'bicycle',
  'microphone',
]);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

async function getOpenCv() {
  if (cachedCvInstance?.Mat) {
    return cachedCvInstance;
  }
  const cvModRaw = (await import('@techstark/opencv-js')) as unknown as {
    default?: unknown;
  };
  const cvMod = cvModRaw?.default ?? cvModRaw;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let resolved: any;
  if (cvMod && typeof (cvMod as Promise<unknown>).then === 'function') {
    resolved = await (cvMod as Promise<unknown>);
  } else if ((cvMod as { Mat?: unknown })?.Mat) {
    resolved = cvMod;
  } else {
    resolved = await new Promise((resolve) => {
      const mod = cvMod as { onRuntimeInitialized?: () => void; Mat?: unknown };
      const prev = mod.onRuntimeInitialized;
      mod.onRuntimeInitialized = () => {
        prev?.();
        resolve(mod);
      };
      setTimeout(() => resolve(mod), 1500);
    });
  }
  cachedCvInstance = resolved;
  return resolved;
}

async function getVisionPipeline(): Promise<ObjectDetectionPipeline> {
  await ensureRamForModel('vision', 1500);

  if (activeVisionPipeline) {
    return activeVisionPipeline;
  }
  if (loadingVisionPromise) {
    return loadingVisionPromise;
  }

  loadingVisionPromise = (async () => {
    const transformers = await import('@huggingface/transformers');
    transformers.env.cacheDir = HF_CACHE_DIR;
    transformers.env.allowLocalModels = true;

    const loaded = (await transformers.pipeline(
      'object-detection',
      VISION_MODEL_ID,
      {
        dtype: 'q8',
      }
    )) as unknown as ObjectDetectionPipeline;

    activeVisionPipeline = loaded;
    registerLoadedLocalModel('vision', VISION_MODEL_ID, async () => {
      try {
        await activeVisionPipeline?.dispose?.();
      } catch {
        // ignore
      }
      activeVisionPipeline = null;
      clearLoadedLocalModel('vision');
    });
    return loaded;
  })().finally(() => {
    loadingVisionPromise = null;
  });

  return loadingVisionPromise;
}

interface MotionRegionNorm {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  areaFrac: number;
  motionEnergy: number;
}

/**
 * Extracts normalized grayscale buffer + OpenCV motion bounding boxes comparing against previous frame.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function computeOpenCvMotionRegions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cv: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prevGray: any | null,
  currRgba: Uint8ClampedArray,
  width: number,
  height: number,
  isSceneCut: boolean
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  currGray: any;
  motionRegions: MotionRegionNorm[];
  globalMotionScore: number;
} {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let srcMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let grayMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let blurredMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let diffMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let threshMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dilatedMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let kernelMat: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let contours: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let hierarchy: any = null;

  try {
    srcMat = cv.matFromImageData({
      data: currRgba,
      width,
      height,
    });
    grayMat = new cv.Mat();
    cv.cvtColor(srcMat, grayMat, cv.COLOR_RGBA2GRAY);
    blurredMat = new cv.Mat();
    cv.GaussianBlur(grayMat, blurredMat, new cv.Size(5, 5), 0);

    const motionRegions: MotionRegionNorm[] = [];
    let globalMotionScore = 0;

    if (prevGray && !isSceneCut) {
      diffMat = new cv.Mat();
      cv.absdiff(prevGray, blurredMat, diffMat);
      threshMat = new cv.Mat();
      cv.threshold(diffMat, threshMat, 22, 255, cv.THRESH_BINARY);

      const nonZero = cv.countNonZero(threshMat);
      globalMotionScore = nonZero / Math.max(1, width * height);

      kernelMat = cv.Mat.ones(5, 5, cv.CV_8U);
      dilatedMat = new cv.Mat();
      cv.dilate(threshMat, dilatedMat, kernelMat, new cv.Point(-1, -1), 2);

      contours = new cv.MatVector();
      hierarchy = new cv.Mat();
      cv.findContours(dilatedMat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

      const totalArea = Math.max(1, width * height);
      const count = contours.size();
      for (let idx = 0; idx < count; idx++) {
        const cnt = contours.get(idx);
        try {
          const rect = cv.boundingRect(cnt);
          const areaFrac = (rect.width * rect.height) / totalArea;
          if (areaFrac >= 0.015 && areaFrac <= 0.92) {
            motionRegions.push({
              xmin: clamp(Math.round((rect.x / width) * 1000), 0, 990),
              ymin: clamp(Math.round((rect.y / height) * 1000), 0, 990),
              xmax: clamp(Math.round(((rect.x + rect.width) / width) * 1000), 10, 1000),
              ymax: clamp(Math.round(((rect.y + rect.height) / height) * 1000), 10, 1000),
              areaFrac,
              motionEnergy: areaFrac,
            });
          }
        } finally {
          cnt.delete();
        }
      }

      motionRegions.sort((a, b) => b.areaFrac - a.areaFrac);
    }

    const outGray = blurredMat;
    blurredMat = null; // caller owns outGray lifecycle
    return {
      currGray: outGray,
      motionRegions: motionRegions.slice(0, 6),
      globalMotionScore,
    };
  } finally {
    srcMat?.delete?.();
    grayMat?.delete?.();
    blurredMat?.delete?.();
    diffMat?.delete?.();
    threshMat?.delete?.();
    dilatedMat?.delete?.();
    kernelMat?.delete?.();
    contours?.delete?.();
    hierarchy?.delete?.();
  }
}

function boxIoUOrOverlap(
  a: { xmin: number; ymin: number; xmax: number; ymax: number },
  b: { xmin: number; ymin: number; xmax: number; ymax: number }
): number {
  const ixMin = Math.max(a.xmin, b.xmin);
  const iyMin = Math.max(a.ymin, b.ymin);
  const ixMax = Math.min(a.xmax, b.xmax);
  const iyMax = Math.min(a.ymax, b.ymax);
  if (ixMax <= ixMin || iyMax <= iyMin) return 0;
  const inter = (ixMax - ixMin) * (iyMax - iyMin);
  const areaA = Math.max(1, (a.xmax - a.xmin) * (a.ymax - a.ymin));
  return inter / areaA;
}

async function extractTrackingFramesLocal(
  sourcePath: string,
  clipStartSec: number,
  samples: Array<{ tSec: number; isSceneCut: boolean }>,
  signal?: AbortSignal
): Promise<Array<{ tSec: number; isSceneCut: boolean; index: number; jpegPath: string }>> {
  if (samples.length === 0) return [];
  const sortedSamples = samples
    .map((s, idx) => ({ ...s, origIdx: idx }))
    .sort((a, b) => a.tSec - b.tSec);

  const prefix = `ltrk_${crypto.randomUUID().slice(0, 8)}`;
  const minAbs = Math.max(0, clipStartSec + sortedSamples[0].tSec);
  const maxAbs = Math.max(minAbs + 0.5, clipStartSec + sortedSamples[sortedSamples.length - 1].tSec);
  const spanSec = maxAbs - minAbs;

  const extractedByIdx = new Map<number, string>();

  // Fast single-pass batched FFmpeg extraction using `select` when samples lie within <= 120s span
  if (spanSec <= 120 && sortedSamples.length >= 2) {
    const preSeek = Math.max(0, minAbs - 2.0);
    const localTimes = sortedSamples.map((s) => Math.max(0, clipStartSec + s.tSec - preSeek));
    const selectClause = localTimes
      .map((t) => `gte(t,${t.toFixed(2)})*lt(t,${(t + 0.28).toFixed(2)})`)
      .join('+');
    const outPattern = path.resolve(RENDER_DIR, `${prefix}_batch_%02d.jpg`);

    try {
      await withFfmpegSlot(
        'probe',
        () =>
          runSubprocessWithKill(
            'ffmpeg',
            [
              '-y',
              ...(preSeek > 0 ? ['-ss', preSeek.toFixed(3)] : []),
              '-i',
              sourcePath,
              '-t',
              (maxAbs - preSeek + 0.8).toFixed(3),
              '-vf',
              `select='${selectClause}',scale=480:-2`,
              '-vsync',
              'vfr',
              '-frames:v',
              String(sortedSamples.length),
              '-q:v',
              '4',
              outPattern,
            ],
            { timeoutMs: Math.min(45000, 12000 + Math.round(spanSec * 300)), signal }
          ),
        signal
      );

      for (let i = 0; i < sortedSamples.length; i++) {
        const candidate = path.resolve(
          RENDER_DIR,
          `${prefix}_batch_${String(i + 1).padStart(2, '0')}.jpg`
        );
        const st = await fsp.stat(candidate).catch(() => null);
        if (st && st.isFile() && st.size > 200) {
          extractedByIdx.set(sortedSamples[i].origIdx, candidate);
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  // Extract any missing timestamps via targeted seeks
  const missing = sortedSamples.filter((s) => !extractedByIdx.has(s.origIdx));
  const batchSize = 3;
  for (let b = 0; b < missing.length; b += batchSize) {
    if (signal?.aborted) throw new Error('Job was cancelled.');
    const slice = missing.slice(b, b + batchSize);
    await Promise.all(
      slice.map(async (sample) => {
        const absSec = Math.max(0, clipStartSec + sample.tSec);
        const framePath = path.resolve(RENDER_DIR, `${prefix}_${sample.origIdx}.jpg`);
        const preSeek = Math.max(0, absSec - 1.5);
        const innerSeek = Math.max(0, absSec - preSeek);

        try {
          await withFfmpegSlot(
            'probe',
            () =>
              runSubprocessWithKill(
                'ffmpeg',
                [
                  '-y',
                  ...(preSeek > 0 ? ['-ss', preSeek.toFixed(3)] : []),
                  '-i',
                  sourcePath,
                  ...(innerSeek > 0 ? ['-ss', innerSeek.toFixed(3)] : []),
                  '-frames:v',
                  '1',
                  '-vf',
                  'scale=480:-2',
                  '-q:v',
                  '4',
                  framePath,
                ],
                { timeoutMs: 15000, signal }
              ),
            signal
          );
          const st = await fsp.stat(framePath).catch(() => null);
          if (st && st.isFile() && st.size > 200) {
            extractedByIdx.set(sample.origIdx, framePath);
          } else {
            await fsp.unlink(framePath).catch(() => {});
          }
        } catch (err) {
          await fsp.unlink(framePath).catch(() => {});
          if (signal?.aborted) throw err;
        }
      })
    );
  }

  return sortedSamples
    .map((s) => {
      const jpegPath = extractedByIdx.get(s.origIdx);
      if (!jpegPath) return null;
      return {
        tSec: s.tSec,
        isSceneCut: s.isSceneCut,
        index: s.origIdx + 1,
        jpegPath,
      };
    })
    .filter((item): item is { tSec: number; isSceneCut: boolean; index: number; jpegPath: string } => Boolean(item))
    .sort((a, b) => a.index - b.index);
}

function getVisionCheckpointPath(
  sourceId: string,
  clipStartSec: number,
  clipDurationSec: number,
  sampleTimes: number[]
): string {
  const safeSrc = sourceId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const sig = crypto
    .createHash('sha1')
    .update(
      `${safeSrc}|${clipStartSec.toFixed(2)}|${clipDurationSec.toFixed(2)}|${sampleTimes
        .map((t) => t.toFixed(2))
        .join(',')}`
    )
    .digest('hex')
    .slice(0, 12);
  return path.resolve(CHECKPOINTS_DIR, `vision_${safeSrc}_${sig}.json`);
}

/**
 * Fully local subject detection + tracking combining:
 * - `@techstark/opencv-js` frame-to-frame foreground motion contours
 * - `@huggingface/transformers` (`Xenova/yolos-tiny`) person/animal/object bounding boxes
 * - Acoustic speech regions & subtitle cues
 * Zero video frames are sent to Gemini.
 */
export async function detectAndTrackSubjectsLocally(params: {
  sourceId?: string;
  sourcePath: string;
  sourceProbe: VideoProbeInfo;
  clipStartSec: number;
  clipDurationSec: number;
  clipSubtitles: SubtitleSegment[];
  speechRegions?: SpeechActivityRegion[];
  samples: Array<{ tSec: number; isSceneCut: boolean }>;
  signal?: AbortSignal;
}): Promise<FrameSubjectSample[]> {
  if (params.samples.length === 0) return [];
  const settings = getLocalProcessingSettingsSync();
  if (!settings.enableLocalSubjectTracking) {
    return [];
  }

  if (params.sourceId) {
    const ckPath = getVisionCheckpointPath(
      params.sourceId,
      params.clipStartSec,
      params.clipDurationSec,
      params.samples.map((s) => s.tSec)
    );
    try {
      if (fs.existsSync(ckPath)) {
        const raw = await fsp.readFile(ckPath, 'utf8');
        const cached = JSON.parse(raw) as FrameSubjectSample[];
        if (Array.isArray(cached) && cached.length > 0) {
          recordCheckpointResume('vision_tracking');
          return cached;
        }
      }
    } catch {
      // ignore invalid cache
    }
  }

  const frames = await extractTrackingFramesLocal(
    params.sourcePath,
    params.clipStartSec,
    params.samples,
    params.signal
  );
  if (frames.length === 0) return [];

  try {
    const mapped = await withVisionSlot(async () => {
      if (params.signal?.aborted) throw new Error('Job was cancelled.');
      const t0 = Date.now();
      const [cv, detector] = await Promise.all([getOpenCv(), getVisionPipeline()]);
      const transformers = await import('@huggingface/transformers');
      const results: FrameSubjectSample[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let prevGray: any = null;
      let lastSubjects: DetectedSubjectObservation[] = [];

      try {
        for (let fi = 0; fi < frames.length; fi++) {
          if (params.signal?.aborted) throw new Error('Job was cancelled.');
          const f = frames[fi];
          const jpegBuf = await fsp.readFile(f.jpegPath);
          const { data: rgbaBuf, info } = await sharp(jpegBuf)
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });

          const imgW = Math.max(1, info.width);
          const imgH = Math.max(1, info.height);
          const clampedRgba = new Uint8ClampedArray(
            rgbaBuf.buffer,
            rgbaBuf.byteOffset,
            rgbaBuf.byteLength
          );

          const cvMotion = computeOpenCvMotionRegions(
            cv,
            prevGray,
            clampedRgba,
            imgW,
            imgH,
            f.isSceneCut
          );
          prevGray?.delete?.();
          prevGray = cvMotion.currGray;

          const activeCue = params.clipSubtitles.find(
            (s) => f.tSec >= s.startSec - 0.2 && f.tSec <= s.endSec + 0.2
          );
          const speechActive =
            Boolean(activeCue) ||
            Boolean(
              params.speechRegions?.some(
                (r) => f.tSec >= r.startSec - 0.2 && f.tSec <= r.endSec + 0.2
              )
            );

          // Selective YOLOS inference: run full neural detector on frame 0, scene cuts, periodic keyframe anchors,
          // or whenever OpenCV detects noticeable foreground motion; otherwise propagate prior tracked subjects.
          const isStaticFrame =
            fi > 0 &&
            !f.isSceneCut &&
            fi % 4 !== 0 &&
            lastSubjects.length > 0 &&
            cvMotion.globalMotionScore < 0.03;

          const subjects: DetectedSubjectObservation[] = [];

          if (isStaticFrame) {
            for (let li = 0; li < lastSubjects.length; li++) {
              const prevSubj = lastSubjects[li];
              const isPerson = prevSubj.category === 'person' || prevSubj.category === 'speaker';
              subjects.push({
                ...prevSubj,
                category: isPerson ? (speechActive ? 'speaker' : 'person') : prevSubj.category,
                isSpeaking: isPerson && speechActive && (li === 0 || prevSubj.isPrimarySubject),
                importanceReason: 'OpenCV static-frame tracking propagation',
              });
            }
          } else {
            const rawImg = await transformers.RawImage.read(f.jpegPath);
            const detections = await detector(rawImg, {
              threshold: 0.32,
              percentage: true,
            });

            const validDetections = (Array.isArray(detections) ? detections : [])
              .filter((d) => d && d.box && d.score >= 0.32)
              .slice(0, 8);

            for (let di = 0; di < validDetections.length; di++) {
              const det = validDetections[di];
              const isNorm =
                det.box.xmax <= 1.05 && det.box.ymax <= 1.05 && det.box.xmin >= -0.05;
              const xmin = clamp(
                Math.round((isNorm ? det.box.xmin : det.box.xmin / imgW) * 1000),
                0,
                990
              );
              const ymin = clamp(
                Math.round((isNorm ? det.box.ymin : det.box.ymin / imgH) * 1000),
                0,
                990
              );
              const xmax = clamp(
                Math.round((isNorm ? det.box.xmax : det.box.xmax / imgW) * 1000),
                xmin + 10,
                1000
              );
              const ymax = clamp(
                Math.round((isNorm ? det.box.ymax : det.box.ymax / imgH) * 1000),
                ymin + 10,
                1000
              );

              const labelLower = String(det.label || 'object').toLowerCase();
              const isPerson = labelLower === 'person';
              const isAnimal = ANIMAL_LABELS.has(labelLower);
              const isSoundCandidate = SOUND_OBJECT_LABELS.has(labelLower);

              const motionOverlap = cvMotion.motionRegions.reduce(
                (best, mr) => Math.max(best, boxIoUOrOverlap({ xmin, ymin, xmax, ymax }, mr)),
                0
              );

              const boxH = ymax - ymin;
              const boxW = xmax - xmin;
              const faceCoords = isPerson
                ? {
                    faceXmin: clamp(Math.round(xmin + boxW * 0.2), xmin, xmax),
                    faceXmax: clamp(Math.round(xmax - boxW * 0.2), xmin + 10, xmax),
                    faceYmin: ymin,
                    faceYmax: clamp(Math.round(ymin + Math.min(boxH * 0.36, 280)), ymin + 10, ymax),
                  }
                : {};

              const area = (xmax - xmin) * (ymax - ymin);
              const isMovingPrimary = motionOverlap >= 0.15;

              subjects.push({
                id: `loc-${di + 1}`,
                category: isPerson
                  ? speechActive
                    ? 'speaker'
                    : 'person'
                  : isAnimal
                    ? 'animal'
                    : isSoundCandidate && speechActive
                      ? 'sound_source'
                      : 'object',
                label: det.label,
                isSpeaking: isPerson && speechActive && (di === 0 || isMovingPrimary),
                isSoundSource: isSoundCandidate && speechActive && isMovingPrimary,
                isPrimarySubject: isPerson && (di === 0 || isMovingPrimary || area > 90000),
                importanceReason: isMovingPrimary
                  ? 'Detected subject with active local motion & presence'
                  : 'Local object detection primary bounding box',
                xmin,
                xmax,
                ymin,
                ymax,
                ...faceCoords,
              });
            }

            if (subjects.length > 0 && !subjects.some((s) => s.isPrimarySubject)) {
              const personIdx = subjects.findIndex((s) => s.category === 'person' || s.category === 'speaker');
              if (personIdx >= 0) {
                subjects[personIdx].isPrimarySubject = true;
              } else {
                subjects[0].isPrimarySubject = true;
              }
            }

            if (subjects.length === 0 && cvMotion.motionRegions.length > 0 && cvMotion.globalMotionScore < 0.7) {
              cvMotion.motionRegions.slice(0, 2).forEach((mr, mIdx) => {
                subjects.push({
                  id: `ocv-motion-${mIdx + 1}`,
                  category: 'object',
                  label: 'Active Motion Subject',
                  isSpeaking: false,
                  isSoundSource: speechActive && mIdx === 0,
                  isPrimarySubject: mIdx === 0,
                  importanceReason: 'OpenCV frame-diff motion contour',
                  xmin: mr.xmin,
                  xmax: mr.xmax,
                  ymin: mr.ymin,
                  ymax: mr.ymax,
                });
              });
            }

            if (subjects.length > 0) {
              lastSubjects = subjects;
            }
          }

          const hasSpeakingPerson = subjects.some((s) => s.isSpeaking);
          const avConf: FrameSubjectSample['audioVisualLinkConfidence'] =
            hasSpeakingPerson && subjects.filter((s) => s.category === 'speaker' || s.category === 'person').length === 1
              ? 'high'
              : speechActive && subjects.length > 0
                ? 'medium'
                : 'uncertain';

          const autoSceneCut =
            f.isSceneCut || (fi > 0 && cvMotion.globalMotionScore >= 0.65);

          results.push({
            tSec: f.tSec,
            isSceneCut: autoSceneCut,
            audioVisualLinkConfidence: avConf,
            subjects,
          });
        }
      } finally {
        prevGray?.delete?.();
        recordVisionDuration(Date.now() - t0);
      }

      return results.sort((a, b) => a.tSec - b.tSec);
    }, params.signal);

    if (params.sourceId && mapped.length > 0) {
      const ckPath = getVisionCheckpointPath(
        params.sourceId,
        params.clipStartSec,
        params.clipDurationSec,
        params.samples.map((s) => s.tSec)
      );
      const tmpPath = `${ckPath}.tmp`;
      await fsp.writeFile(tmpPath, JSON.stringify(mapped), 'utf8').catch(() => {});
      await fsp.rename(tmpPath, ckPath).catch(() => {});
    }

    return mapped;
  } catch (err) {
    console.warn(
      '[LocalVision] Subject tracking fallback:',
      err instanceof Error ? err.message : String(err)
    );
    return [];
  } finally {
    await Promise.all(frames.map((f) => fsp.unlink(f.jpegPath).catch(() => {})));
  }
}
