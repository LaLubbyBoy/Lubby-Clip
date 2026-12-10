import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import os from 'os';
import type {
  IngestionStageKey,
  IngestionStageStatus,
  JobDiagnostics,
  PipelineStageErrorInfo,
} from '../../src/types.ts';

const diagnosticsStorage = new AsyncLocalStorage<JobDiagnostics>();

export class PipelineStageError extends Error {
  readonly stage: IngestionStageKey;
  readonly code: string;
  readonly temporary: boolean;
  readonly retryable: boolean;
  readonly canResume: boolean;
  readonly userAction: string;
  readonly rawCause: string;

  constructor(params: {
    stage: IngestionStageKey;
    code?: string;
    message: string;
    cause?: string;
    temporary?: boolean;
    retryable?: boolean;
    canResume?: boolean;
    userAction?: string;
  }) {
    super(params.message);
    this.name = 'PipelineStageError';
    this.stage = params.stage;
    this.code = params.code || 'PIPELINE_STAGE_ERROR';
    this.temporary = Boolean(params.temporary);
    this.retryable = params.retryable ?? this.temporary;
    this.canResume = params.canResume ?? true;
    this.rawCause = sanitizeDiagnosticText(params.cause || params.message);
    this.userAction =
      params.userAction ||
      (this.temporary
        ? 'Click Retry Job to resume cleanly from saved checkpoints.'
        : 'Review the error details or upload a different video source.');
  }

  toInfo(): PipelineStageErrorInfo {
    return {
      stage: this.stage,
      code: this.code,
      message: this.message,
      cause: this.rawCause,
      temporary: this.temporary,
      retryable: this.retryable,
      canResume: this.canResume,
      userAction: this.userAction,
    };
  }
}

/**
 * Strips API keys, Bearer tokens, OAuth query params, and secrets from diagnostic text.
 */
export function sanitizeDiagnosticText(raw: string): string {
  return String(raw || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(key|token|secret|password|sig|signature|authorization|access_token|code)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .slice(0, 600);
}

export function createInitialJobDiagnostics(params: {
  jobId: string;
  sourceType: 'url' | 'upload';
  retryCount?: number;
  sourceDurationSec?: number;
  sourceFileSizeBytes?: number;
  stages: IngestionStageStatus[];
}): JobDiagnostics {
  return {
    jobId: params.jobId,
    sourceType: params.sourceType,
    sourceDurationSec: params.sourceDurationSec,
    sourceFileSizeBytes: params.sourceFileSizeBytes,
    workerStatus: 'queued',
    totalDurationMs: 0,
    ffmpegTimeMs: 0,
    whisperTimeMs: 0,
    visionTimeMs: 0,
    geminiRequests: 0,
    geminiCacheHits: 0,
    geminiEstimatedTokens: 0,
    geminiStatus: 'unused',
    peakRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    lastAvailableRamMb: readQuickAvailableRamMb(),
    cpuUserMs: 0,
    cpuSystemMs: 0,
    retryCount: params.retryCount || 0,
    resumedFromCheckpoints: [],
    stageTimings: params.stages.map((s) => ({
      stage: s.key,
      label: s.label,
      status: s.status,
      detail: s.detail,
    })),
  };
}

export function readQuickAvailableRamMb(): number {
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = raw.match(/^MemAvailable:\s*(\d+)\s*kB/m);
    if (match?.[1]) {
      return Math.round(Number(match[1]) / 1024);
    }
  } catch {
    // ignore non-Linux fallback
  }
  return freeMb;
}

export async function runWithJobDiagnostics<T>(
  diag: JobDiagnostics,
  fn: () => Promise<T>
): Promise<T> {
  diag.startedAt = diag.startedAt || new Date().toISOString();
  diag.workerStatus = 'running';
  const cpuStart = process.cpuUsage();
  try {
    return await diagnosticsStorage.run(diag, fn);
  } finally {
    const cpuDelta = process.cpuUsage(cpuStart);
    diag.cpuUserMs += Math.round(cpuDelta.user / 1000);
    diag.cpuSystemMs += Math.round(cpuDelta.system / 1000);
    sampleDiagnosticsMemory(diag);
    if (diag.startedAt) {
      diag.totalDurationMs = Math.max(
        diag.totalDurationMs,
        Date.now() - Date.parse(diag.startedAt)
      );
    }
  }
}

export function getActiveJobDiagnostics(): JobDiagnostics | undefined {
  return diagnosticsStorage.getStore();
}

export function sampleDiagnosticsMemory(target?: JobDiagnostics): void {
  const d = target || getActiveJobDiagnostics();
  if (!d) return;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  d.peakRssMb = Math.max(d.peakRssMb || 0, rssMb);
  d.lastAvailableRamMb = readQuickAvailableRamMb();
}

export function recordFfmpegDuration(elapsedMs: number): void {
  const d = getActiveJobDiagnostics();
  if (!d || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  d.ffmpegTimeMs += Math.round(elapsedMs);
  sampleDiagnosticsMemory(d);
}

export function recordWhisperDuration(elapsedMs: number): void {
  const d = getActiveJobDiagnostics();
  if (!d || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  d.whisperTimeMs += Math.round(elapsedMs);
  sampleDiagnosticsMemory(d);
}

export function recordVisionDuration(elapsedMs: number): void {
  const d = getActiveJobDiagnostics();
  if (!d || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  d.visionTimeMs += Math.round(elapsedMs);
  sampleDiagnosticsMemory(d);
}

export function recordGeminiTelemetry(update: {
  requests?: number;
  cacheHits?: number;
  estimatedTokens?: number;
  status?: JobDiagnostics['geminiStatus'];
}): void {
  const d = getActiveJobDiagnostics();
  if (!d) return;
  if (update.requests) d.geminiRequests += update.requests;
  if (update.cacheHits) d.geminiCacheHits += update.cacheHits;
  if (update.estimatedTokens) d.geminiEstimatedTokens += update.estimatedTokens;
  if (update.status) d.geminiStatus = update.status;
}

export function recordCheckpointResume(checkpointName: string): void {
  const d = getActiveJobDiagnostics();
  if (!d || !checkpointName) return;
  if (!d.resumedFromCheckpoints.includes(checkpointName)) {
    d.resumedFromCheckpoints.push(checkpointName);
  }
}

export function buildStageErrorInfo(
  err: unknown,
  fallbackStage: IngestionStageKey = 'error',
  fallbackCode?: string
): PipelineStageErrorInfo {
  if (err instanceof PipelineStageError) {
    return err.toInfo();
  }
  const msg = sanitizeDiagnosticText(
    err instanceof Error ? err.message : String(err || 'Unexpected processing failure.')
  );
  const lower = msg.toLowerCase();

  const isQuotaOrDemand =
    lower.includes('high demand') ||
    lower.includes('quota') ||
    lower.includes('429') ||
    lower.includes('503');
  const isNetwork =
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('stalled');
  const isDisk = lower.includes('disk space') || lower.includes('enospc');
  const isCorruptOrSilent =
    lower.includes('corrupted') ||
    lower.includes('no video') ||
    lower.includes('no audible') ||
    lower.includes('shorter than 4') ||
    lower.includes('drm');
  const isCancelled = lower.includes('cancelled');

  const temporary = !isCancelled && !isCorruptOrSilent && (isNetwork || isQuotaOrDemand || lower.includes('restart') || lower.includes('killed'));
  const retryable = !isCancelled && !isCorruptOrSilent;
  const canResume = retryable;

  let userAction = 'Review the source video and click Retry Job to resume from saved checkpoints.';
  if (isDisk) {
    userAction = 'Free temporary storage space in settings/exports or retry with a shorter clip batch.';
  } else if (isNetwork) {
    userAction = 'Verify the source URL is reachable or upload the MP4 file directly, then click Retry Job.';
  } else if (isQuotaOrDemand) {
    userAction = 'Gemini is temporarily busy or quota-limited; local clipping works without Gemini if re-retried or if Gemini is toggled off in Settings.';
  } else if (isCorruptOrSilent) {
    userAction = 'Provide a valid non-DRM video with decodable frames and at least 4 seconds duration.';
  } else if (isCancelled) {
    userAction = 'Click Retry Job if you want to restart processing from saved checkpoints.';
  }

  return {
    stage: fallbackStage,
    code: fallbackCode || (isDisk ? 'LOW_DISK_SPACE' : isNetwork ? 'NETWORK_TIMEOUT' : isCorruptOrSilent ? 'INVALID_MEDIA' : 'STAGE_FAILED'),
    message: msg,
    cause: msg,
    temporary,
    retryable,
    canResume,
    userAction,
  };
}
