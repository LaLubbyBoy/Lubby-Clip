import crypto from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import type {
  AnalyzeRequestPayload,
  ClipDurationPresetId,
  IngestionJobState,
  IngestionStageKey,
  IngestionStageStatus,
  JobLifecycleState,
  SocialPlatform,
  SourcePlatform,
  SubtitleStyleConfig,
} from '../../src/types.ts';
import { retrieveVideoFromUrl, type PlatformTokens } from './adapters.ts';
import { executeSourceClippingPipeline, extractFriendlyErrorMessage } from './clipPipeline.ts';
import {
  listPersistedJobsSync,
  loadJobStateAsync,
  loadJobStateSync,
  persistStoredMediaAsset,
  saveClipRecord,
  saveJobStateSync,
} from './persistence.ts';
import { UPLOAD_DIR, CHECKPOINTS_DIR, getActiveSubprocessCount, safeResolveInDir } from './security.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';
import { getSystemResourceStatus, syncEffectiveFfmpegConcurrency } from './resourceManager.ts';
import {
  buildStageErrorInfo,
  createInitialJobDiagnostics,
  readQuickAvailableRamMb,
  runWithJobDiagnostics,
  sampleDiagnosticsMemory,
} from './diagnostics.ts';
import { getGeminiManagerStatus } from './geminiManager.ts';

/**
 * Standard 9-stage workflow for supported URLs & direct uploads
 */
const STAGE_DEFINITIONS: Array<{ key: IngestionStageKey; label: string; defaultPct: number }> = [
  { key: 'validating_link', label: 'Validating source', defaultPct: 5 },
  { key: 'retrieving_source_video', label: 'Acquiring actual media', defaultPct: 16 },
  { key: 'extracting_audio', label: 'Extracting audio & scene cuts', defaultPct: 24 },
  { key: 'transcribing_content', label: 'Transcribing spoken audio', defaultPct: 34 },
  { key: 'analyzing_content', label: 'Analysing video', defaultPct: 42 },
  { key: 'detecting_subjects', label: 'Detecting subjects & speakers', defaultPct: 50 },
  { key: 'tracking_motion', label: 'Tracking motion & audio context', defaultPct: 58 },
  { key: 'identifying_moments', label: 'Selecting clips & word timestamps', defaultPct: 65 },
  { key: 'calculating_portrait_framing', label: 'Calculating natural portrait framing', defaultPct: 71 },
  { key: 'generating_clips', label: 'Rendering clips with AV sync', defaultPct: 80 },
  { key: 'adding_subtitles', label: 'Burning word-synced captions', defaultPct: 88 },
  { key: 'validating_captions', label: 'Validating AV sync, captions & framing', defaultPct: 95 },
  { key: 'ready_for_download', label: 'Preparing downloads', defaultPct: 100 },
];

const STAGE_ALIAS_MAP: Partial<Record<IngestionStageKey, IngestionStageKey>> = {
  validating_link: 'validating_link',
  identifying_platform: 'validating_link',
  accessing_video: 'retrieving_source_video',
  retrieving_source_video: 'retrieving_source_video',
  verifying_video: 'retrieving_source_video',
  preparing_video: 'extracting_audio',
  extracting_audio: 'extracting_audio',
  transcribing_content: 'transcribing_content',
  analyzing_content: 'analyzing_content',
  detecting_subjects: 'detecting_subjects',
  tracking_motion: 'tracking_motion',
  analyzing_av_context: 'tracking_motion',
  identifying_moments: 'identifying_moments',
  generating_word_timestamps: 'identifying_moments',
  calculating_portrait_framing: 'calculating_portrait_framing',
  generating_clips: 'generating_clips',
  generating_captions: 'identifying_moments',
  rendering_clips: 'generating_clips',
  adding_subtitles: 'adding_subtitles',
  validating_av_sync: 'validating_captions',
  validating_captions: 'validating_captions',
  validating_portrait_framing: 'validating_captions',
  validating_playback: 'validating_captions',
  ready_for_download: 'ready_for_download',
  error: 'error',
};

const jobs = new Map<string, IngestionJobState>();
const activeJobAbortControllers = new Map<string, AbortController>();
const activeFingerprintToJobId = new Map<string, string>();
const jobIdToFingerprint = new Map<string, string>();
const jobRetryInputs = new Map<string, StartIngestAndClipInput>();
const pendingQueue: Array<{
  jobId: string;
  input: StartIngestAndClipInput;
  fingerprint: string;
}> = [];
const runningJobIds = new Set<string>();
let backpressureRetryTimer: ReturnType<typeof setTimeout> | null = null;
const MEMORY_BACKPRESSURE_MIN_MB = 350;
const jobEmitter = new EventEmitter();
jobEmitter.setMaxListeners(100);

function getMaxConcurrentJobs(): number {
  const settings = getLocalProcessingSettingsSync();
  return Math.max(1, Math.min(2, settings.processingConcurrency || 2));
}

function getJobInputCheckpointPath(jobId: string): string {
  return safeResolveInDir(CHECKPOINTS_DIR, `job_input_${jobId}.json`);
}

function saveJobInputCheckpointSync(jobId: string, input: StartIngestAndClipInput): void {
  try {
    const filePath = getJobInputCheckpointPath(jobId);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ jobId, input: sanitizeInputForRetry(input), savedAt: new Date().toISOString() }),
      'utf8'
    );
    fs.renameSync(tmpPath, filePath);
  } catch {
    // non-fatal checkpoint write warning
  }
}

function loadJobInputCheckpointSync(jobId: string): StartIngestAndClipInput | null {
  try {
    const filePath = getJobInputCheckpointPath(jobId);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { input?: StartIngestAndClipInput };
    return parsed?.input || null;
  } catch {
    return null;
  }
}

function deleteJobInputCheckpointSync(jobId: string): void {
  try {
    const filePath = getJobInputCheckpointPath(jobId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup error
  }
}

function mapStageToLifecycleState(
  status: IngestionJobState['status'],
  stage: IngestionStageKey
): JobLifecycleState {
  if (status === 'queued') return 'QUEUED';
  if (status === 'completed') return 'COMPLETED';
  if (status === 'cancelled') return 'CANCELLED';
  if (status === 'failed' || stage === 'error') return 'FAILED';

  switch (stage) {
    case 'validating_link':
    case 'identifying_platform':
      return 'VALIDATING';
    case 'accessing_video':
    case 'retrieving_source_video':
    case 'verifying_video':
      return 'DOWNLOADING';
    case 'preparing_video':
    case 'extracting_audio':
      return 'EXTRACTING_AUDIO';
    case 'transcribing_content':
      return 'TRANSCRIBING';
    case 'analyzing_content':
      return 'ANALYZING_VIDEO';
    case 'detecting_subjects':
      return 'DETECTING_SUBJECTS';
    case 'tracking_motion':
      return 'TRACKING_MOTION';
    case 'analyzing_av_context':
      return 'ANALYZING_AUDIO_VISUAL_CONTEXT';
    case 'identifying_moments':
      return 'GENERATING_CLIP_SELECTIONS';
    case 'generating_word_timestamps':
    case 'generating_captions':
      return 'GENERATING_WORD_TIMESTAMPS';
    case 'calculating_portrait_framing':
      return 'CALCULATING_PORTRAIT_FRAMING';
    case 'generating_clips':
    case 'rendering_clips':
      return 'RENDERING';
    case 'adding_subtitles':
      return 'BURNING_CAPTIONS';
    case 'validating_av_sync':
      return 'VALIDATING_AUDIO_VIDEO_SYNC';
    case 'validating_captions':
    case 'validating_playback':
      return 'VALIDATING_CAPTIONS';
    case 'validating_portrait_framing':
      return 'VALIDATING_PORTRAIT_FRAMING';
    case 'ready_for_download':
      return 'COMPLETED';
    default:
      return 'ANALYZING_VIDEO';
  }
}

function buildJobFingerprint(input: StartIngestAndClipInput): string {
  const sourceKey = input.uploadedFileKey || input.sourceId || (input.url || '').trim().toLowerCase();
  const count = input.requestedClipCount ?? input.targetClipCount;
  return `${sourceKey}|${count}|${input.minDurationSec}|${input.maxDurationSec}|${input.targetPlatform}|${Boolean(input.allowRelaxedSelection)}`;
}

function createInitialStages(): IngestionStageStatus[] {
  return STAGE_DEFINITIONS.map((s) => ({
    key: s.key,
    label: s.label,
    detail: '',
    status: 'pending',
  }));
}

function ensureJobDiagnostics(job: IngestionJobState) {
  if (!job.diagnostics) {
    job.diagnostics = createInitialJobDiagnostics({
      jobId: job.jobId,
      sourceType: job.sourceMeta?.uploadedFileKey ? 'upload' : job.url ? 'url' : 'upload',
      retryCount: job.retryCount || 0,
      sourceDurationSec: job.sourceMeta?.durationSec || job.resolvedMetadata?.durationSec,
      stages: job.stages || [],
    });
  }
  return job.diagnostics;
}

function syncDiagnosticsStageTransition(
  job: IngestionJobState,
  targetStage: IngestionStageKey,
  targetIdx: number,
  detail: string,
  nowIso: string
) {
  const diag = ensureJobDiagnostics(job);
  const nowMs = Date.parse(nowIso) || Date.now();

  if (targetIdx >= 0) {
    for (let i = 0; i < job.stages.length; i++) {
      const stageKey = job.stages[i].key;
      let entry = diag.stageTimings.find((t) => t.stage === stageKey);
      if (!entry) {
        entry = {
          stage: stageKey,
          label: job.stages[i].label,
          status: job.stages[i].status,
          detail: job.stages[i].detail,
        };
        diag.stageTimings.push(entry);
      }

      if (i < targetIdx) {
        if (entry.status !== 'done') {
          entry.status = 'done';
          entry.startedAt = entry.startedAt || nowIso;
          entry.completedAt = entry.completedAt || nowIso;
          const startMs = Date.parse(entry.startedAt) || nowMs;
          entry.durationMs = Math.max(entry.durationMs ?? 0, nowMs - startMs);
        }
      } else if (i === targetIdx) {
        if (!entry.startedAt) {
          entry.startedAt = nowIso;
        }
        entry.detail = detail;
        if (targetStage === 'ready_for_download') {
          entry.status = 'done';
          entry.completedAt = nowIso;
          const startMs = Date.parse(entry.startedAt) || nowMs;
          entry.durationMs = Math.max(0, nowMs - startMs);
        } else {
          entry.status = 'active';
        }
      }
    }
  }

  sampleDiagnosticsMemory(diag);
  if (diag.startedAt) {
    diag.totalDurationMs = Math.max(diag.totalDurationMs || 0, nowMs - (Date.parse(diag.startedAt) || nowMs));
  }
}

function persistAndEmit(job: IngestionJobState) {
  job.lifecycleState = mapStageToLifecycleState(job.status, job.currentStage);
  job.updatedAt = new Date().toISOString();
  jobs.set(job.jobId, job);
  saveJobStateSync(job);
  jobEmitter.emit(job.jobId, structuredClone(job));
}

function advanceStage(
  job: IngestionJobState,
  rawStage: IngestionStageKey,
  detail: string,
  progressPct?: number
) {
  if (job.status === 'cancelled' || job.status === 'failed') return;
  let targetIdx = job.stages.findIndex((s) => s.key === rawStage);
  let stage: IngestionStageKey = rawStage;
  if (targetIdx < 0) {
    const mapped = STAGE_ALIAS_MAP[rawStage];
    if (mapped) {
      stage = mapped;
      targetIdx = job.stages.findIndex((s) => s.key === stage);
    }
  }
  const now = new Date().toISOString();
  job.currentStage = stage;
  if (typeof progressPct === 'number' && Number.isFinite(progressPct)) {
    job.progressPct = Math.max(job.progressPct, Math.min(100, Math.round(progressPct)));
  } else if (targetIdx >= 0) {
    const defPct = STAGE_DEFINITIONS[targetIdx]?.defaultPct ?? job.progressPct;
    job.progressPct = Math.max(job.progressPct, defPct);
  }

  if (targetIdx >= 0) {
    for (let i = 0; i < job.stages.length; i++) {
      if (i < targetIdx) {
        if (job.stages[i].status !== 'done') {
          job.stages[i].status = 'done';
          job.stages[i].updatedAt = now;
        }
      } else if (i === targetIdx) {
        job.stages[i].status = stage === 'ready_for_download' ? 'done' : 'active';
        job.stages[i].detail = detail;
        job.stages[i].updatedAt = now;
      }
    }
  }

  syncDiagnosticsStageTransition(job, stage, targetIdx, detail, now);
  persistAndEmit(job);
}

function failJob(
  job: IngestionJobState,
  error: string,
  extra?: {
    errorCode?: string;
    requiresAuth?: boolean;
    missingCredentials?: string[];
  },
  rawErr?: unknown
) {
  if (job.status === 'cancelled') return;
  const now = new Date().toISOString();
  const nowMs = Date.parse(now) || Date.now();
  const activeIdx = job.stages.findIndex((s) => s.status === 'active');
  const activeStageKey: IngestionStageKey =
    activeIdx >= 0 ? job.stages[activeIdx].key : job.currentStage || 'error';

  if (activeIdx >= 0) {
    job.stages[activeIdx].status = 'error';
    job.stages[activeIdx].detail = error;
    job.stages[activeIdx].updatedAt = now;
  } else if (job.stages[0]) {
    job.stages[0].status = 'error';
    job.stages[0].detail = error;
    job.stages[0].updatedAt = now;
  }

  const errorDetail = buildStageErrorInfo(rawErr ?? error, activeStageKey, extra?.errorCode);
  errorDetail.message = error;

  const diag = ensureJobDiagnostics(job);
  diag.workerStatus = 'failed';
  diag.completedAt = now;
  diag.errorDetail = errorDetail;
  const errTiming = diag.stageTimings.find((t) => t.stage === activeStageKey);
  if (errTiming) {
    errTiming.status = 'error';
    errTiming.detail = error;
    errTiming.completedAt = now;
    if (errTiming.startedAt) {
      errTiming.durationMs = Math.max(0, nowMs - (Date.parse(errTiming.startedAt) || nowMs));
    }
  }
  sampleDiagnosticsMemory(diag);

  job.status = 'failed';
  job.currentStage = 'error';
  job.completedAt = now;
  job.pausedReason = undefined;
  job.error = error;
  job.errorCode = errorDetail.code || extra?.errorCode;
  job.errorDetail = errorDetail;
  job.requiresAuth = extra?.requiresAuth;
  job.missingCredentials = extra?.missingCredentials;

  const fp = jobIdToFingerprint.get(job.jobId);
  if (fp && activeFingerprintToJobId.get(fp) === job.jobId) {
    activeFingerprintToJobId.delete(fp);
  }
  persistAndEmit(job);
}

export interface StartIngestAndClipInput {
  url?: string;
  uploadedFileKey?: string;
  uploadedStreamUrl?: string;
  sourceId?: string;
  durationSec?: number;
  thumbnailUrl?: string;
  title?: string;
  sourcePlatform?: SourcePlatform;
  targetClipCount: number;
  requestedClipCount?: number;
  allowRelaxedSelection?: boolean;
  durationPreset?: ClipDurationPresetId;
  minDurationSec: number;
  maxDurationSec: number;
  targetPlatform: SocialPlatform;
  preferredAspectRatio?: '9:16' | '16:9' | '1:1';
  contentCategory?: string;
  language?: string;
  enableCaptions?: boolean;
  subtitleStylePreset?: SubtitleStyleConfig['preset'];
  enableHighlightDetection?: boolean;
  enableSpeakerDetection?: boolean;
  audienceNiche: string;
  customInstructions: string;
  transcriptOrNotes: string;
  retryCount?: number;
  tokens?: PlatformTokens;
}

async function finalizeClippingPipelineForJob(
  job: IngestionJobState,
  analyzePayload: AnalyzeRequestPayload,
  controller: AbortController
): Promise<void> {
  const isCancelled = () => controller.signal.aborted || job.status === 'cancelled';
  if (isCancelled()) return;

  const project = await executeSourceClippingPipeline(
    analyzePayload,
    (stage, detail, pct) => {
      if (stage === 'ready_for_download') {
        advanceStage(job, 'ready_for_download', detail, pct ?? 96);
        return;
      }
      advanceStage(job, stage, detail, pct);
    },
    { signal: controller.signal }
  );

  if (isCancelled()) return;

  if (!project || !Array.isArray(project.clips) || project.clips.length === 0) {
    failJob(job, 'No validated playable clips were produced from this source video.');
    return;
  }

  await Promise.all(
    project.clips.map((c) => saveClipRecord(c, { jobId: job.jobId, storageDir: 'uploads' }))
  );

  job.project = project;
  job.sourceId = project.sourceId;
  job.clipRecords = project.clips.map((c) => ({
    clipId: c.id,
    title: c.title,
    clipFileKey: c.clipFileKey,
    playbackUrl: c.playbackUrl || c.clipVideoUrl,
    downloadUrl: c.downloadUrl || `/api/clips/by-id/${encodeURIComponent(c.id)}/download`,
    fileSizeBytes: c.fileSizeBytes || 0,
    durationSec: c.durationSec,
    hasAudio: c.hasAudio,
    renderStatus: c.renderStatus || 'rendered',
    playbackValidationStatus: c.playbackValidationStatus || 'validated',
  }));
  job.status = 'completed';
  job.progressPct = 100;
  job.pausedReason = undefined;
  job.completedAt = new Date().toISOString();
  const diag = ensureJobDiagnostics(job);
  diag.workerStatus = 'completed';
  diag.completedAt = job.completedAt;
  if (project.durationSec > 0) {
    diag.sourceDurationSec = project.durationSec;
  }
  deleteJobInputCheckpointSync(job.jobId);
  advanceStage(
    job,
    'ready_for_download',
    `${project.clips.length} verified MP4 clip(s) ready for preview, individual download, and batch ZIP export.`,
    100
  );
}

function sanitizeInputForRetry(input: StartIngestAndClipInput): StartIngestAndClipInput {
  return {
    ...input,
    tokens: undefined,
  };
}

async function runQueuedIngestionJob(
  jobId: string,
  input: StartIngestAndClipInput,
  fingerprint: string
): Promise<void> {
  const job = jobs.get(jobId);
  const controller = activeJobAbortControllers.get(jobId);
  if (!job || !controller || controller.signal.aborted || job.status === 'cancelled') {
    activeJobAbortControllers.delete(jobId);
    if (activeFingerprintToJobId.get(fingerprint) === jobId) {
      activeFingerprintToJobId.delete(fingerprint);
    }
    return;
  }

  const isCancelled = () => controller.signal.aborted || job.status === 'cancelled';
  const requestedCount = input.requestedClipCount ?? input.targetClipCount;
  const diag = ensureJobDiagnostics(job);

  try {
    await runWithJobDiagnostics(diag, async () => {
      if (isCancelled()) return;
      job.status = 'processing';
      job.pausedReason = undefined;
      persistAndEmit(job);

    let analyzePayload: AnalyzeRequestPayload;

    if (input.uploadedFileKey && input.sourceId) {
      advanceStage(job, 'validating_link', 'Source video validated and ready.', 8);
      advanceStage(
        job,
        'retrieving_source_video',
        'Authorized uploaded source video verified (FFprobe + audio check passed).',
        22
      );
      analyzePayload = {
        sourceId: input.sourceId,
        title: input.title?.trim() || 'Uploaded Source Video',
        sourceUrl: input.url?.trim() || '',
        sourcePlatform: input.sourcePlatform || 'Direct Upload',
        durationSec: input.durationSec || 60,
        targetClipCount: requestedCount,
        requestedClipCount: requestedCount,
        allowRelaxedSelection: input.allowRelaxedSelection,
        durationPreset: input.durationPreset,
        minDurationSec: input.minDurationSec,
        maxDurationSec: input.maxDurationSec,
        targetPlatform: input.targetPlatform,
        preferredAspectRatio: input.preferredAspectRatio,
        contentCategory: input.contentCategory,
        language: input.language,
        enableCaptions: input.enableCaptions,
        subtitleStylePreset: input.subtitleStylePreset,
        enableHighlightDetection: input.enableHighlightDetection,
        enableSpeakerDetection: input.enableSpeakerDetection,
        audienceNiche: input.audienceNiche,
        customInstructions: input.customInstructions,
        transcriptOrNotes: input.transcriptOrNotes,
        uploadedFileKey: input.uploadedFileKey,
        uploadedStreamUrl: input.uploadedStreamUrl || `/api/media/${input.uploadedFileKey}`,
        thumbnailUrl: input.thumbnailUrl,
      };
    } else if (input.url) {
      const retrieved = await retrieveVideoFromUrl(
        input.url,
        input.tokens || {},
        (stage, detail, pct) => advanceStage(job, stage, detail, pct),
        controller.signal
      );

      if (isCancelled()) return;

      job.classification = retrieved.classification;
      job.platform = retrieved.platform;
      job.retrievalMethod = retrieved.retrievalMethod;

      if (
        retrieved.title ||
        retrieved.author ||
        retrieved.description ||
        retrieved.durationSec > 0 ||
        retrieved.thumbnailUrl
      ) {
        job.resolvedMetadata = {
          title: retrieved.title || undefined,
          author: retrieved.author || undefined,
          description: retrieved.description || undefined,
          durationSec: retrieved.durationSec > 0 ? retrieved.durationSec : undefined,
          normalizedUrl: retrieved.url || undefined,
          thumbnailUrl: retrieved.thumbnailUrl || undefined,
        };
      }

      if (!retrieved.ok || !retrieved.uploadedFileKey || !retrieved.sourceId) {
        failJob(
          job,
          retrieved.errorMessage || 'Could not retrieve playable video from URL.',
          {
            errorCode: retrieved.errorCode,
            requiresAuth: retrieved.requiresAuth,
            missingCredentials: retrieved.missingCredentials,
          }
        );
        return;
      }

      job.sourceId = retrieved.sourceId;
      job.sourceMeta = {
        sourceId: retrieved.sourceId,
        uploadedFileKey: retrieved.uploadedFileKey,
        uploadedStreamUrl:
          retrieved.uploadedStreamUrl || `/api/media/${retrieved.uploadedFileKey}`,
        thumbnailUrl: retrieved.thumbnailUrl,
        durationSec: retrieved.durationSec,
        hasAudio: retrieved.hasAudio,
        title: retrieved.title,
        author: retrieved.author,
      };
      persistAndEmit(job);

      try {
        const srcKey = retrieved.uploadedFileKey;
        const srcPath = safeResolveInDir(UPLOAD_DIR, srcKey);
        const thumbKey = `${path.parse(srcKey).name}.jpg`;
        const thumbPath = safeResolveInDir(UPLOAD_DIR, thumbKey);
        const metaKey = `${srcKey}.meta.json`;
        const metaPath = `${srcPath}.meta.json`;
        await Promise.all([
          persistStoredMediaAsset('uploads', srcKey, srcPath, 'video/mp4'),
          fs.existsSync(thumbPath)
            ? persistStoredMediaAsset('uploads', thumbKey, thumbPath, 'image/jpeg')
            : Promise.resolve(false),
          fs.existsSync(metaPath)
            ? persistStoredMediaAsset('uploads', metaKey, metaPath, 'application/json')
            : Promise.resolve(false),
        ]);
      } catch {
        // non-fatal durable backup warning already logged inside helper
      }

      analyzePayload = {
        sourceId: retrieved.sourceId,
        title: input.title?.trim() || retrieved.title,
        sourceUrl: retrieved.url,
        sourcePlatform: retrieved.platform,
        durationSec: retrieved.durationSec,
        targetClipCount: requestedCount,
        requestedClipCount: requestedCount,
        allowRelaxedSelection: input.allowRelaxedSelection,
        durationPreset: input.durationPreset,
        minDurationSec: input.minDurationSec,
        maxDurationSec: input.maxDurationSec,
        targetPlatform: input.targetPlatform,
        preferredAspectRatio: input.preferredAspectRatio,
        contentCategory: input.contentCategory,
        language: input.language,
        enableCaptions: input.enableCaptions,
        subtitleStylePreset: input.subtitleStylePreset,
        enableHighlightDetection: input.enableHighlightDetection,
        enableSpeakerDetection: input.enableSpeakerDetection,
        audienceNiche: input.audienceNiche,
        customInstructions: input.customInstructions,
        transcriptOrNotes: input.transcriptOrNotes.trim() || retrieved.description || '',
        uploadedFileKey: retrieved.uploadedFileKey,
        uploadedStreamUrl: retrieved.uploadedStreamUrl,
        thumbnailUrl: retrieved.thumbnailUrl,
      };
    } else {
      failJob(job, 'Provide a video URL or upload a video file first.');
      return;
    }

      await finalizeClippingPipelineForJob(job, analyzePayload, controller);
    });
  } catch (err) {
    if (isCancelled()) return;
    failJob(job, extractFriendlyErrorMessage(err), undefined, err);
  } finally {
    runningJobIds.delete(jobId);
    activeJobAbortControllers.delete(jobId);
    if (activeFingerprintToJobId.get(fingerprint) === jobId) {
      activeFingerprintToJobId.delete(fingerprint);
    }
  }
}

function pumpJobQueue() {
  if (backpressureRetryTimer) {
    clearTimeout(backpressureRetryTimer);
    backpressureRetryTimer = null;
  }
  syncEffectiveFfmpegConcurrency();
  const maxConcurrent = getMaxConcurrentJobs();
  while (runningJobIds.size < maxConcurrent && pendingQueue.length > 0) {
    const availableRamMb = readQuickAvailableRamMb();
    if (availableRamMb < MEMORY_BACKPRESSURE_MIN_MB) {
      for (const item of pendingQueue) {
        const queuedJob = jobs.get(item.jobId);
        if (queuedJob && queuedJob.status === 'queued') {
          queuedJob.pausedReason = `Paused waiting for available RAM (${availableRamMb} MB free < ${MEMORY_BACKPRESSURE_MIN_MB} MB safe threshold).`;
          const diag = ensureJobDiagnostics(queuedJob);
          diag.workerStatus = 'waiting_resource';
          diag.lastAvailableRamMb = availableRamMb;
          persistAndEmit(queuedJob);
        }
      }
      backpressureRetryTimer = setTimeout(() => {
        backpressureRetryTimer = null;
        pumpJobQueue();
      }, 3000);
      backpressureRetryTimer.unref?.();
      break;
    }

    const next = pendingQueue.shift();
    if (!next) break;
    const job = jobs.get(next.jobId);
    if (!job || job.status === 'cancelled' || job.status === 'failed') continue;
    if (runningJobIds.has(next.jobId)) continue;

    runningJobIds.add(next.jobId);
    void runQueuedIngestionJob(next.jobId, next.input, next.fingerprint)
      .finally(() => {
        runningJobIds.delete(next.jobId);
        pumpJobQueue();
      });
  }
}

export function startIngestionAndClippingJob(input: StartIngestAndClipInput): IngestionJobState {
  const fingerprint = buildJobFingerprint(input);
  const existingJobId = activeFingerprintToJobId.get(fingerprint);
  if (existingJobId) {
    const existingJob = jobs.get(existingJobId);
    if (existingJob && (existingJob.status === 'queued' || existingJob.status === 'processing')) {
      return structuredClone(existingJob);
    }
    activeFingerprintToJobId.delete(fingerprint);
  }

  const jobId = `job-${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const requestedCount = input.requestedClipCount ?? input.targetClipCount;
  const initialStages = createInitialStages();
  const job: IngestionJobState = {
    jobId,
    status: 'queued',
    lifecycleState: 'QUEUED',
    url: input.url || '',
    platform: input.sourcePlatform,
    retryCount: input.retryCount ?? 0,
    currentStage: input.uploadedFileKey ? 'extracting_audio' : 'validating_link',
    progressPct: 1,
    createdAt: now,
    updatedAt: now,
    requestedClipCount: requestedCount,
    sourceId: input.sourceId,
    resolvedMetadata: input.title || input.thumbnailUrl
      ? {
          title: input.title || undefined,
          thumbnailUrl: input.thumbnailUrl || undefined,
        }
      : undefined,
    clipRecords: [],
    stages: initialStages,
    diagnostics: createInitialJobDiagnostics({
      jobId,
      sourceType: input.uploadedFileKey ? 'upload' : 'url',
      retryCount: input.retryCount ?? 0,
      sourceDurationSec: input.durationSec,
      stages: initialStages,
    }),
  };

  const controller = new AbortController();
  const cleanRetryInput = sanitizeInputForRetry(input);
  activeJobAbortControllers.set(jobId, controller);
  activeFingerprintToJobId.set(fingerprint, jobId);
  jobIdToFingerprint.set(jobId, fingerprint);
  jobRetryInputs.set(jobId, cleanRetryInput);
  saveJobInputCheckpointSync(jobId, cleanRetryInput);
  jobs.set(jobId, job);
  saveJobStateSync(job);

  if (jobs.size > 100) {
    const firstKey = jobs.keys().next().value;
    if (firstKey && !runningJobIds.has(firstKey)) {
      jobs.delete(firstKey);
      jobRetryInputs.delete(firstKey);
    }
  }

  pendingQueue.push({
    jobId,
    input,
    fingerprint,
  });

  // Schedule queue pump on next tick so HTTP POST returns 202 immediately
  setImmediate(() => {
    pumpJobQueue();
  });

  return structuredClone(job);
}

export function startBatchIngestionJobs(inputs: StartIngestAndClipInput[]): IngestionJobState[] {
  return inputs.map((item) => startIngestionAndClippingJob(item));
}

export function retryIngestionJob(jobId: string): IngestionJobState | undefined {
  const existing = jobs.get(jobId) || loadJobStateSync(jobId);
  if (!existing) return undefined;

  if (existing.status === 'queued' || existing.status === 'processing') {
    return structuredClone(existing);
  }

  const persistedLifecycleTargetPlatform = existing.project?.clips?.[0]?.targetPlatform;
  const normalizedTargetPlatform: SocialPlatform =
    persistedLifecycleTargetPlatform && (persistedLifecycleTargetPlatform as string) !== 'YouTube Shorts'
      ? persistedLifecycleTargetPlatform
      : 'TikTok';
  const safeSourcePlatform: SourcePlatform | undefined =
    (existing.platform as string) === 'YouTube' ? undefined : existing.platform;

  const savedInput = jobRetryInputs.get(jobId) || loadJobInputCheckpointSync(jobId);
  const retryInput: StartIngestAndClipInput = savedInput
    ? {
        ...savedInput,
        retryCount: (existing.retryCount || 0) + 1,
      }
    : {
        url: existing.url,
        uploadedFileKey: existing.sourceMeta?.uploadedFileKey,
        uploadedStreamUrl: existing.sourceMeta?.uploadedStreamUrl,
        sourceId: existing.sourceId,
        durationSec: existing.sourceMeta?.durationSec || existing.resolvedMetadata?.durationSec,
        thumbnailUrl: existing.sourceMeta?.thumbnailUrl || existing.resolvedMetadata?.thumbnailUrl,
        title: existing.resolvedMetadata?.title || existing.sourceMeta?.title,
        sourcePlatform: safeSourcePlatform,
        targetClipCount: existing.requestedClipCount || 10,
        requestedClipCount: existing.requestedClipCount || 10,
        durationPreset: existing.project?.durationPreset,
        minDurationSec: existing.project?.durationRange?.minSec || 30,
        maxDurationSec: existing.project?.durationRange?.maxSec || 90,
        targetPlatform: normalizedTargetPlatform,
        audienceNiche: 'General Creators & Viewers',
        customInstructions: '',
        transcriptOrNotes: '',
        retryCount: (existing.retryCount || 0) + 1,
      };

  return startIngestionAndClippingJob(retryInput);
}

export function getIngestionJob(jobId: string): IngestionJobState | undefined {
  const cached = jobs.get(jobId);
  if (cached) {
    return structuredClone(cached);
  }

  // Recover persisted job from disk (e.g. after server restart)
  const persisted = loadJobStateSync(jobId);
  if (!persisted) return undefined;

  if (
    (persisted.status === 'queued' || persisted.status === 'processing') &&
    !activeJobAbortControllers.has(jobId)
  ) {
    persisted.status = 'failed';
    persisted.lifecycleState = 'FAILED';
    persisted.currentStage = 'error';
    persisted.completedAt = new Date().toISOString();
    persisted.error =
      'The server restarted while this video was processing. Click Start Clipping to retry.';
    saveJobStateSync(persisted);
  } else {
    persisted.lifecycleState = mapStageToLifecycleState(persisted.status, persisted.currentStage);
  }

  jobs.set(jobId, persisted);
  return structuredClone(persisted);
}

export async function getIngestionJobAsync(jobId: string): Promise<IngestionJobState | undefined> {
  const local = getIngestionJob(jobId);
  if (local) return local;

  const durable = await loadJobStateAsync(jobId);
  if (!durable) return undefined;

  const updatedMs = Date.parse(durable.updatedAt || durable.createdAt || '') || 0;
  const isStaleActive =
    (durable.status === 'queued' || durable.status === 'processing') &&
    !activeJobAbortControllers.has(jobId) &&
    Date.now() - updatedMs > 5 * 60 * 1000;

  if (isStaleActive) {
    durable.status = 'failed';
    durable.lifecycleState = 'FAILED';
    durable.currentStage = 'error';
    durable.completedAt = new Date().toISOString();
    durable.error =
      'Processing timed out after an instance restart. Click Start Clipping to retry.';
    saveJobStateSync(durable);
  } else {
    durable.lifecycleState = mapStageToLifecycleState(durable.status, durable.currentStage);
  }

  jobs.set(jobId, durable);
  return structuredClone(durable);
}

export function listRecentIngestionJobs(limit = 15): IngestionJobState[] {
  const fromDisk = listPersistedJobsSync(limit);
  for (const j of fromDisk) {
    if (!jobs.has(j.jobId)) {
      if (
        (j.status === 'queued' || j.status === 'processing') &&
        !activeJobAbortControllers.has(j.jobId)
      ) {
        j.status = 'failed';
        j.lifecycleState = 'FAILED';
        j.currentStage = 'error';
        j.completedAt = new Date().toISOString();
        j.error =
          'The server restarted while this video was processing. Click Start Clipping to retry.';
        saveJobStateSync(j);
      } else {
        j.lifecycleState = mapStageToLifecycleState(j.status, j.currentStage);
      }
      jobs.set(j.jobId, j);
    }
  }
  const merged = Array.from(jobs.values()).sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return tb - ta;
  });
  return merged.slice(0, limit).map((j) => structuredClone(j));
}

export function cancelIngestionJob(jobId: string): IngestionJobState | undefined {
  const job = jobs.get(jobId) || loadJobStateSync(jobId);
  if (!job) return undefined;

  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    return structuredClone(job);
  }

  // Remove from pending FIFO queue if not started yet
  const qIdx = pendingQueue.findIndex((item) => item.jobId === jobId);
  if (qIdx >= 0) {
    pendingQueue.splice(qIdx, 1);
  }

  const controller = activeJobAbortControllers.get(jobId);
  if (controller) {
    controller.abort();
    activeJobAbortControllers.delete(jobId);
  }

  const fp = jobIdToFingerprint.get(jobId);
  if (fp && activeFingerprintToJobId.get(fp) === jobId) {
    activeFingerprintToJobId.delete(fp);
  }

  const now = new Date().toISOString();
  const activeIdx = job.stages.findIndex((s) => s.status === 'active');
  if (activeIdx >= 0) {
    job.stages[activeIdx].status = 'error';
    job.stages[activeIdx].detail = 'Cancelled by user.';
    job.stages[activeIdx].updatedAt = now;
  }
  job.status = 'cancelled';
  job.lifecycleState = 'CANCELLED';
  job.currentStage = 'error';
  job.completedAt = now;
  job.pausedReason = undefined;
  job.error = 'Processing was cancelled by user.';
  const diag = ensureJobDiagnostics(job);
  diag.workerStatus = 'cancelled';
  diag.completedAt = now;
  deleteJobInputCheckpointSync(jobId);
  persistAndEmit(job);
  pumpJobQueue();
  return structuredClone(job);
}

/**
 * Resumes interrupted queued/processing jobs from disk checkpoints after a server restart.
 * Reuses saved Whisper transcript and local Vision checkpoints so completed stages do not repeat.
 */
export function resumeInterruptedJobsOnStartup(): number {
  const persistedList = listPersistedJobsSync(40);
  let resumedCount = 0;

  for (const job of persistedList) {
    if (job.status !== 'queued' && job.status !== 'processing') continue;
    if (activeJobAbortControllers.has(job.jobId)) continue;

    const retryCount = job.retryCount || 0;
    const savedInput = loadJobInputCheckpointSync(job.jobId);
    const hasUploadedSource =
      !savedInput?.uploadedFileKey ||
      fs.existsSync(safeResolveInDir(UPLOAD_DIR, savedInput.uploadedFileKey));

    if (!savedInput || retryCount >= 2 || !hasUploadedSource) {
      job.status = 'failed';
      job.lifecycleState = 'FAILED';
      job.currentStage = 'error';
      job.completedAt = new Date().toISOString();
      job.error = !hasUploadedSource
        ? 'The uploaded source file was cleared during restart. Please upload again.'
        : 'Interrupted processing job could not be automatically resumed. Click Start Clipping to retry.';
      job.errorDetail = buildStageErrorInfo(job.error, 'error', 'INTERRUPTED_JOB_RECOVERY_FAILED');
      const diag = ensureJobDiagnostics(job);
      diag.workerStatus = 'failed';
      diag.completedAt = job.completedAt;
      diag.errorDetail = job.errorDetail;
      saveJobStateSync(job);
      jobs.set(job.jobId, job);
      continue;
    }

    const fingerprint = buildJobFingerprint(savedInput);
    const controller = new AbortController();
    job.retryCount = retryCount + 1;
    job.status = 'queued';
    job.lifecycleState = 'QUEUED';
    job.pausedReason = undefined;
    job.updatedAt = new Date().toISOString();
    const diag = ensureJobDiagnostics(job);
    diag.retryCount = job.retryCount;
    diag.workerStatus = 'queued';

    const activeStage = job.stages.find((s) => s.status === 'active');
    if (activeStage) {
      activeStage.detail = 'Resuming interrupted job from saved local checkpoint...';
      activeStage.updatedAt = job.updatedAt;
    }

    activeJobAbortControllers.set(job.jobId, controller);
    activeFingerprintToJobId.set(fingerprint, job.jobId);
    jobIdToFingerprint.set(job.jobId, fingerprint);
    jobRetryInputs.set(job.jobId, savedInput);
    jobs.set(job.jobId, job);
    saveJobStateSync(job);

    pendingQueue.push({
      jobId: job.jobId,
      input: { ...savedInput, retryCount: job.retryCount },
      fingerprint,
    });
    resumedCount++;
  }

  if (resumedCount > 0) {
    setImmediate(() => {
      pumpJobQueue();
    });
  }
  return resumedCount;
}

export function getQueueDiagnosticsSummary() {
  const recentJobs = listRecentIngestionJobs(15);
  const waitingResourceCount = pendingQueue.filter((item) => {
    const j = jobs.get(item.jobId);
    return Boolean(j?.pausedReason);
  }).length;
  return {
    queue: {
      queued: pendingQueue.length,
      running: runningJobIds.size,
      waitingResource: waitingResourceCount,
      maxConcurrentJobs: getMaxConcurrentJobs(),
      runningJobIds: Array.from(runningJobIds),
    },
    resources: getSystemResourceStatus(),
    activeSubprocesses: getActiveSubprocessCount(),
    gemini: getGeminiManagerStatus(),
    recentJobs: recentJobs.map((j) => ({
      jobId: j.jobId,
      status: j.status,
      lifecycleState: j.lifecycleState,
      currentStage: j.currentStage,
      progressPct: j.progressPct,
      pausedReason: j.pausedReason,
      errorDetail: j.errorDetail,
      diagnostics: j.diagnostics,
    })),
  };
}

export function subscribeToJob(
  jobId: string,
  listener: (state: IngestionJobState) => void
): () => void {
  jobEmitter.on(jobId, listener);
  return () => {
    jobEmitter.off(jobId, listener);
  };
}
