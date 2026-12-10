import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Film,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import type { IngestionJobState } from '../types';

interface ProcessingQueueViewProps {
  jobs: IngestionJobState[];
  isRefreshing: boolean;
  onRefresh: () => void;
  onRetryJob: (jobId: string) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onOpenJobProject: (jobId: string) => Promise<void>;
  onGoToCreate: () => void;
}

type QueueFilter = 'all' | 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';

function formatMs(ms?: number): string {
  if (!Number.isFinite(ms) || (ms ?? 0) < 0) return '—';
  const totalMs = Math.round(ms!);
  if (totalMs < 1000) return `${totalMs}ms`;
  const sec = totalMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

export const ProcessingQueueView: React.FC<ProcessingQueueViewProps> = ({
  jobs,
  isRefreshing,
  onRefresh,
  onRetryJob,
  onCancelJob,
  onOpenJobProject,
  onGoToCreate,
}) => {
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [busyJobIds, setBusyJobIds] = useState<Record<string, boolean>>({});
  const [expandedDiagnostics, setExpandedDiagnostics] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveJobs = jobs.some((j) => j.status === 'queued' || j.status === 'processing');

  useEffect(() => {
    if (!hasActiveJobs) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveJobs]);

  const counts = {
    all: jobs.length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    processing: jobs.filter((j) => j.status === 'processing').length,
    completed: jobs.filter((j) => j.status === 'completed').length,
    failed: jobs.filter((j) => j.status === 'failed').length,
    cancelled: jobs.filter((j) => j.status === 'cancelled').length,
  };

  const filtered = filter === 'all' ? jobs : jobs.filter((j) => j.status === filter);

  const runAction = async (jobId: string, fn: () => Promise<void>) => {
    setBusyJobIds((prev) => ({ ...prev, [jobId]: true }));
    try {
      await fn();
    } finally {
      setBusyJobIds((prev) => ({ ...prev, [jobId]: false }));
    }
  };

  return (
    <div className="max-w-6xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
            Processing Queue
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Monitor active, waiting, completed, and failed clipping jobs across page refreshes.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={onGoToCreate}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Queue Video
          </button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 dark:border-slate-800 pb-3">
        {(
          [
            { id: 'all', label: 'All Jobs' },
            { id: 'processing', label: 'Processing' },
            { id: 'queued', label: 'Waiting' },
            { id: 'completed', label: 'Completed' },
            { id: 'failed', label: 'Failed' },
            { id: 'cancelled', label: 'Cancelled' },
          ] as Array<{ id: QueueFilter; label: string }>
        ).map((tab) => {
          const active = filter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer font-mono tabular-nums ${
                active
                  ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {tab.label} ({counts[tab.id]})
            </button>
          );
        })}
      </div>

      {/* Queue List */}
      {filtered.length === 0 ? (
        <div className="py-14 text-center rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2">
          <p className="text-sm font-semibold text-slate-900 dark:text-white">
            No {filter === 'all' ? '' : `${filter} `}jobs in queue
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Submit TikTok, X, or direct video URLs, or upload source video files to see live processing status here.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((job) => {
            const busy = Boolean(busyJobIds[job.jobId]);
            const activeStage = job.stages?.find((s) => s.status === 'active');
            const titleText =
              job.resolvedMetadata?.title ||
              (job as IngestionJobState & { projectTitle?: string }).projectTitle ||
              job.url ||
              `Job ${job.jobId}`;
            const clipCount =
              job.project?.clips?.length ??
              (job as IngestionJobState & { projectClipCount?: number }).projectClipCount ??
              job.clipRecords?.length ??
              0;
            const diag = job.diagnostics;
            const startMs = Date.parse(diag?.startedAt || job.createdAt || '') || nowMs;
            const endMs =
              job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
                ? Date.parse(job.completedAt || diag?.completedAt || job.updatedAt || '') || nowMs
                : nowMs;
            const elapsedMs =
              diag?.totalDurationMs && (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
                ? diag.totalDurationMs
                : Math.max(0, endMs - startMs);
            const diagOpen = Boolean(expandedDiagnostics[job.jobId]);

            return (
              <div
                key={job.jobId}
                className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3"
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    {job.resolvedMetadata?.thumbnailUrl ? (
                      <img
                        src={job.resolvedMetadata.thumbnailUrl}
                        alt={titleText}
                        referrerPolicy="no-referrer"
                        className="w-20 aspect-video rounded-lg object-cover border border-slate-200 dark:border-slate-800 shrink-0"
                      />
                    ) : (
                      <div className="w-20 aspect-video rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-center shrink-0">
                        <Film className="w-4 h-4 text-slate-400" />
                      </div>
                    )}

                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        {job.status === 'completed' ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                        ) : job.status === 'failed' ? (
                          <AlertTriangle className="w-4 h-4 text-red-500 shrink-0" />
                        ) : job.status === 'cancelled' ? (
                          <XCircle className="w-4 h-4 text-slate-400 shrink-0" />
                        ) : job.status === 'queued' ? (
                          <Clock className="w-4 h-4 text-amber-500 shrink-0" />
                        ) : (
                          <Loader2 className="w-4 h-4 text-amber-500 animate-spin shrink-0" />
                        )}
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                          {titleText}
                        </h3>
                      </div>

                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5 truncate">
                        {job.platform || 'Video'} · {job.status === 'queued' ? 'Waiting in queue' : job.lifecycleState} · {job.progressPct}% · Elapsed {formatMs(elapsedMs)}
                        {job.requestedClipCount ? ` · Target ${job.requestedClipCount} clips` : ''}
                        {job.retryCount ? ` · Retry #${job.retryCount}` : ''}
                      </p>

                      {job.url && (
                        <p className="text-[11px] text-slate-400 dark:text-slate-500 truncate mt-0.5">
                          {job.url}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Action Controls */}
                  <div className="flex items-center gap-2 shrink-0">
                    {diag && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDiagnostics((prev) => ({
                            ...prev,
                            [job.jobId]: !prev[job.jobId],
                          }))
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 whitespace-nowrap cursor-pointer"
                      >
                        {diagOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                        <Activity className="w-3 h-3" />
                        Diagnostics
                      </button>
                    )}

                    {job.status === 'completed' && (clipCount > 0 || (job as IngestionJobState & { hasProject?: boolean }).hasProject) && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => runAction(job.jobId, () => onOpenJobProject(job.jobId))}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        <Film className="w-3.5 h-3.5" />
                        Open Clips ({clipCount})
                      </button>
                    )}

                    {(job.status === 'queued' || job.status === 'processing') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => runAction(job.jobId, () => onCancelJob(job.jobId))}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        <Square className="w-3 h-3" />
                        Cancel
                      </button>
                    )}

                    {(job.status === 'failed' || job.status === 'cancelled') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => runAction(job.jobId, () => onRetryJob(job.jobId))}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Retry Job
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress Bar & Active Stage / Provider Info */}
                <div className="space-y-1.5">
                  <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        job.status === 'failed'
                          ? 'bg-red-500'
                          : job.status === 'cancelled'
                            ? 'bg-slate-400'
                            : job.status === 'completed'
                              ? 'bg-emerald-500'
                              : 'bg-amber-500'
                      }`}
                      style={{ width: `${Math.max(2, job.progressPct)}%` }}
                    />
                  </div>

                  {job.pausedReason && job.status === 'queued' && (
                    <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                      {job.pausedReason}
                    </div>
                  )}

                  {activeStage && (job.status === 'processing' || job.status === 'queued') && (
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {activeStage.label}:
                      </span>{' '}
                      {activeStage.detail || 'Queued for execution'}
                    </p>
                  )}

                  {job.error && (job.status === 'failed' || job.status === 'cancelled') && (
                    <div className="space-y-1">
                      <p className="text-xs text-red-600 dark:text-red-400">
                        {job.error}
                      </p>
                      {job.errorDetail?.userAction && (
                        <p className="text-[11px] text-slate-600 dark:text-slate-300">
                          <span className="font-semibold">Next step:</span> {job.errorDetail.userAction}
                        </p>
                      )}
                    </div>
                  )}

                  {diagOpen && diag && (
                    <div className="mt-2 pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5 text-[11px]">
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 font-mono tabular-nums">
                        <div className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                          <div className="text-slate-400">FFmpeg</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">{formatMs(diag.ffmpegTimeMs)}</div>
                        </div>
                        <div className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                          <div className="text-slate-400">Whisper</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">{formatMs(diag.whisperTimeMs)}</div>
                        </div>
                        <div className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                          <div className="text-slate-400">Vision</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">{formatMs(diag.visionTimeMs)}</div>
                        </div>
                        <div className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                          <div className="text-slate-400">Gemini</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">
                            {diag.geminiStatus} ({diag.geminiRequests} req / {diag.geminiCacheHits} hit)
                          </div>
                        </div>
                        <div className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                          <div className="text-slate-400">Peak RSS</div>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">{diag.peakRssMb} MB</div>
                        </div>
                      </div>

                      {diag.resumedFromCheckpoints.length > 0 && (
                        <p className="text-emerald-700 dark:text-emerald-400 font-mono">
                          Checkpoints reused: {diag.resumedFromCheckpoints.join(', ')}
                        </p>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 font-mono tabular-nums">
                        {diag.stageTimings
                          .filter((st) => st.status !== 'pending' || st.durationMs !== undefined)
                          .map((st) => (
                            <div
                              key={st.stage}
                              className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-50/70 dark:bg-slate-950/60 text-slate-600 dark:text-slate-300"
                            >
                              <span className="truncate">{st.label}</span>
                              <span className="shrink-0 text-slate-500 dark:text-slate-400">
                                {st.status} · {formatMs(st.durationMs)}
                              </span>
                            </div>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
