import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Download,
  Film,
  Loader2,
  Package,
  RefreshCw,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import type {
  BatchExportStatus,
  ExportQualityPreset,
  GeneratedClip,
  VideoProject,
} from '../types';

interface BatchExportsViewProps {
  projects: VideoProject[];
  defaultQuality: ExportQualityPreset;
  onGoToCreate: () => void;
}

const QUALITY_OPTIONS: Array<{ value: ExportQualityPreset; label: string; hint: string }> = [
  { value: 'original', label: 'Original Render', hint: 'Uses verified studio render dimensions (fastest)' },
  { value: '1080p', label: '1080p HD', hint: 'Full HD (1080x1920 / 1920x1080)' },
  { value: '720p', label: '720p Standard', hint: 'Balanced size & crisp clarity (720x1280 / 1280x720)' },
  { value: '480p', label: '480p Compact', hint: 'Smaller ZIP size for rapid sharing' },
];

export const BatchExportsView: React.FC<BatchExportsViewProps> = ({
  projects,
  defaultQuality,
  onGoToCreate,
}) => {
  const [selectedProjectId, setSelectedProjectId] = useState<string>('all');
  const [quality, setQuality] = useState<ExportQualityPreset>(defaultQuality || 'original');
  const [archiveName, setArchiveName] = useState('LALUBBY_BATCH_CLIPS');
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);

  const [activeExport, setActiveExport] = useState<BatchExportStatus | null>(null);
  const [exportHistory, setExportHistory] = useState<BatchExportStatus[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);

  const pollTimerRef = useRef<number | null>(null);

  const allDownloadableClips = useMemo<Array<{ clip: GeneratedClip; projectTitle: string }>>(() => {
    const list: Array<{ clip: GeneratedClip; projectTitle: string }> = [];
    for (const p of projects) {
      if (selectedProjectId !== 'all' && p.id !== selectedProjectId) continue;
      for (const c of p.clips) {
        const isExportable = Boolean(
          c.uploadedFileKey || c.clipFileKey || c.verifiedSourceIntegrity
        );
        if (isExportable) {
          list.push({ clip: c, projectTitle: p.title });
        }
      }
    }
    return list;
  }, [projects, selectedProjectId]);

  useEffect(() => {
    setSelectedClipIds(allDownloadableClips.map((item) => item.clip.id));
  }, [allDownloadableClips.length, selectedProjectId]);

  const fetchHistory = async () => {
    try {
      const resp = await fetch('/api/export-batch');
      if (resp.ok) {
        const data = (await resp.json()) as { exports?: BatchExportStatus[] };
        if (data.exports) {
          setExportHistory(data.exports);
          const inFlight = data.exports.find((e) => e.status === 'processing');
          if (inFlight && !activeExport) {
            setActiveExport(inFlight);
          }
        }
      }
    } catch {
      // ignore transient network errors
    }
  };

  useEffect(() => {
    void fetchHistory();
    return () => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!activeExport || activeExport.status !== 'processing') {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const poll = async () => {
      try {
        const resp = await fetch(`/api/export-batch/status/${encodeURIComponent(activeExport.exportId)}`);
        if (!resp.ok) return;
        const st = (await resp.json()) as BatchExportStatus;
        setActiveExport(st);
        if (st.status !== 'processing') {
          void fetchHistory();
        }
      } catch {
        // retry on next tick
      }
    };

    pollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 1000);
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeExport?.exportId, activeExport?.status]);

  const selectedClips = useMemo(
    () =>
      allDownloadableClips
        .filter((item) => selectedClipIds.includes(item.clip.id))
        .map((item) => item.clip),
    [allDownloadableClips, selectedClipIds]
  );

  const toggleClip = (clipId: string) => {
    setSelectedClipIds((prev) =>
      prev.includes(clipId) ? prev.filter((id) => id !== clipId) : [...prev, clipId]
    );
  };

  const handleStartBatchExport = async (overrideClips?: GeneratedClip[]) => {
    const targetClips = overrideClips || selectedClips;
    if (targetClips.length === 0) {
      setErrorMsg('Select at least one MP4-ready clip to export.');
      return;
    }
    if (activeExport?.status === 'processing') {
      setErrorMsg('A batch export is already running. Wait for it to finish or cancel it first.');
      return;
    }

    setErrorMsg(null);
    setIsStarting(true);
    try {
      const resp = await fetch('/api/export-batch/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clips: targetClips,
          projectId: selectedProjectId !== 'all' ? selectedProjectId : undefined,
          quality,
          archiveName: archiveName.trim() || 'LALUBBY_BATCH_CLIPS',
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as BatchExportStatus & { error?: string };
      if (!resp.ok) {
        throw new Error(data.error || 'Could not start batch export.');
      }
      setActiveExport(data);
      void fetchHistory();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Batch export failed.');
    } finally {
      setIsStarting(false);
    }
  };

  const handleCancelExport = async () => {
    if (!activeExport || activeExport.status !== 'processing') return;
    try {
      const resp = await fetch(
        `/api/export-batch/cancel/${encodeURIComponent(activeExport.exportId)}`,
        { method: 'POST' }
      );
      if (resp.ok) {
        const updated = (await resp.json()) as BatchExportStatus;
        setActiveExport(updated);
        void fetchHistory();
      }
    } catch {
      // ignore
    }
  };

  const handleRetryFailedClips = () => {
    if (!activeExport?.failedClips?.length) return;
    const failedIds = new Set(activeExport.failedClips.map((f) => f.id));
    const retryClips = allDownloadableClips
      .filter((item) => failedIds.has(item.clip.id))
      .map((item) => item.clip);
    if (retryClips.length > 0) {
      void handleStartBatchExport(retryClips);
    }
  };

  const progressPct =
    activeExport && activeExport.total > 0
      ? Math.round((activeExport.processed / activeExport.total) * 100)
      : 0;

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
            Batch ZIP Export Manager
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Select verified clips across projects, pick output quality, and package MP4s + SRT subtitles into a clean ZIP archive.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchHistory()}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh Exports
        </button>
      </div>

      {allDownloadableClips.length === 0 ? (
        <div className="p-10 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-center space-y-3">
          <Package className="w-8 h-8 text-amber-500 mx-auto" />
          <p className="text-base font-bold text-slate-900 dark:text-white">
            No Downloadable MP4 Clips Ready Yet
          </p>
          <p className="text-xs text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
            Upload a video file or import an accessible TikTok, X, or direct MP4 URL so clips are rendered into verified MP4s for batch ZIP export.
          </p>
          <button
            type="button"
            onClick={onGoToCreate}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
          >
            Add Video / Authorized Source
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 7 Cols: Clip Selector */}
          <div className="lg:col-span-7 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4 text-amber-500" />
                <span className="text-sm font-bold text-slate-900 dark:text-white">
                  Selectable Clips ({selectedClipIds.length}/{allDownloadableClips.length})
                </span>
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white max-w-[200px]"
                >
                  <option value="all">All Projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedClipIds(allDownloadableClips.map((item) => item.clip.id))
                  }
                  className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedClipIds([])}
                  className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[540px] overflow-y-auto">
              {allDownloadableClips.map(({ clip, projectTitle }) => {
                const checked = selectedClipIds.includes(clip.id);
                return (
                  <label
                    key={clip.id}
                    className={`px-5 py-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 ${
                      checked ? 'bg-amber-500/5' : ''
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          toggleClip(clip.id);
                        }}
                        className="text-amber-500 shrink-0 cursor-pointer"
                        aria-label={`Select ${clip.title}`}
                      >
                        {checked ? (
                          <CheckSquare className="w-4 h-4" />
                        ) : (
                          <Square className="w-4 h-4 text-slate-400" />
                        )}
                      </button>

                      {clip.thumbnailUrl ? (
                        <img
                          src={clip.thumbnailUrl}
                          alt={clip.title}
                          referrerPolicy="no-referrer"
                          className="w-12 aspect-[9/16] rounded object-cover border border-slate-200 dark:border-slate-800 shrink-0"
                        />
                      ) : null}

                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          #{clip.rank} · {clip.title}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate mt-0.5">
                          {projectTitle} · {clip.durationSec}s · {clip.edits?.aspectRatio || '9:16'} · Score {clip.overallScore}
                        </p>
                      </div>
                    </div>

                    <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                      {clip.fileSizeBytes
                        ? `${(clip.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB`
                        : 'MP4 Ready'}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Right 5 Cols: Configuration + Active Progress + History */}
          <div className="lg:col-span-5 space-y-5">
            <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Package className="w-4 h-4 text-amber-500" />
                Export Settings
              </h2>

              <div className="space-y-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    ZIP Archive Filename
                  </label>
                  <input
                    type="text"
                    value={archiveName}
                    onChange={(e) => setArchiveName(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  />
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Output Resolution / Quality
                  </label>
                  <div className="space-y-1.5">
                    {QUALITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setQuality(opt.value)}
                        className={`w-full text-left px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
                          quality === opt.value
                            ? 'border-amber-500 bg-amber-500/10 text-slate-900 dark:text-white'
                            : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="font-semibold text-xs">{opt.label}</div>
                        <div className="text-[11px] opacity-80 mt-0.5">{opt.hint}</div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {errorMsg && (
                <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-400">
                  {errorMsg}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    isStarting ||
                    selectedClipIds.length === 0 ||
                    activeExport?.status === 'processing'
                  }
                  onClick={() => void handleStartBatchExport()}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer disabled:opacity-50"
                >
                  {isStarting || activeExport?.status === 'processing' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Package className="w-4 h-4" />
                  )}
                  Start Batch ZIP ({selectedClipIds.length})
                </button>

                {activeExport?.status === 'processing' && (
                  <button
                    type="button"
                    onClick={() => void handleCancelExport()}
                    className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-semibold rounded-lg border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Cancel
                  </button>
                )}
              </div>
            </div>

            {/* Active / Latest Export Progress */}
            {activeExport && (
              <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                    {activeExport.status === 'completed' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                    ) : activeExport.status === 'failed' ? (
                      <AlertTriangle className="w-4 h-4 text-red-500" />
                    ) : activeExport.status === 'cancelled' ? (
                      <XCircle className="w-4 h-4 text-slate-400" />
                    ) : (
                      <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
                    )}
                    {activeExport.archiveName || activeExport.exportId}
                  </span>
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {progressPct}%
                  </span>
                </div>

                <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      activeExport.status === 'completed'
                        ? 'bg-emerald-500'
                        : activeExport.status === 'failed'
                          ? 'bg-red-500'
                          : activeExport.status === 'cancelled'
                            ? 'bg-slate-400'
                            : 'bg-amber-500'
                    }`}
                    style={{ width: `${Math.max(4, progressPct)}%` }}
                  />
                </div>

                <div className="grid grid-cols-4 gap-2 text-center py-2 px-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-[11px] font-mono tabular-nums">
                  <div>
                    <p className="text-slate-500">Selected</p>
                    <p className="font-bold text-slate-900 dark:text-white">{activeExport.total}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Succeeded</p>
                    <p className="font-bold text-emerald-500">{activeExport.succeeded}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Failed</p>
                    <p className="font-bold text-red-500">{activeExport.failedClips.length}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Remaining</p>
                    <p className="font-bold text-slate-900 dark:text-white">
                      {Math.max(0, activeExport.total - activeExport.processed)}
                    </p>
                  </div>
                </div>

                {activeExport.error && (
                  <p className="text-xs text-red-600 dark:text-red-400">{activeExport.error}</p>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {activeExport.status === 'completed' && activeExport.downloadUrl && (
                    <a
                      href={activeExport.downloadUrl}
                      download={`${activeExport.archiveName || 'LALUBBY_BATCH_CLIPS'}.zip`}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-bold rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download ZIP (
                      {activeExport.fileSizeBytes
                        ? `${(activeExport.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB`
                        : 'Ready'}
                      )
                    </a>
                  )}

                  {activeExport.failedClips.length > 0 && activeExport.status !== 'processing' && (
                    <button
                      type="button"
                      onClick={handleRetryFailedClips}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Retry Failed ({activeExport.failedClips.length})
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Export History */}
            {exportHistory.length > 0 && (
              <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Recent ZIP Packages
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {exportHistory.slice(0, 6).map((item) => (
                    <div key={item.exportId} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 dark:text-white truncate">
                          {item.archiveName || item.exportId}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {item.status} · {item.quality || 'original'} · {item.succeeded}/{item.total} clips
                        </p>
                      </div>
                      {item.status === 'completed' && item.downloadUrl && (
                        <a
                          href={item.downloadUrl}
                          download
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 shrink-0"
                        >
                          <Download className="w-3 h-3" />
                          ZIP
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
