import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Film,
  FolderOpen,
  Link2,
  Loader2,
  Package,
  Play,
  Plus,
  AlertTriangle,
} from 'lucide-react';
import type { IngestionJobState, VideoProject } from '../types';

interface DashboardViewProps {
  projects: VideoProject[];
  jobs: IngestionJobState[];
  onQuickSubmitUrl: (url: string) => void;
  onOpenProject: (projectId: string) => void;
  onNavigate: (section: 'create' | 'queue' | 'clips' | 'scheduler' | 'exports' | 'settings') => void;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  projects,
  jobs,
  onQuickSubmitUrl,
  onOpenProject,
  onNavigate,
}) => {
  const [quickUrl, setQuickUrl] = useState('');

  const totalClips = projects.reduce((sum, p) => sum + p.clips.length, 0);
  const completedJobsCount = jobs.filter((j) => j.status === 'completed').length;
  const activeJobsCount = jobs.filter(
    (j) => j.status === 'queued' || j.status === 'processing'
  ).length;
  const downloadableClipsCount = projects.reduce(
    (sum, p) => sum + p.clips.filter((c) => Boolean(c.clipFileKey)).length,
    0
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = quickUrl.trim();
    if (!cleaned) {
      onNavigate('create');
      return;
    }
    onQuickSubmitUrl(cleaned);
    setQuickUrl('');
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Header + Quick Link Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            AI Video Clipping Studio Overview
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Submit TikTok, X, or direct video links, upload source files, track jobs, and export ZIP packs.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="flex items-center gap-2 w-full lg:w-auto lg:min-w-[440px]">
          <div className="relative flex-1">
            <Link2 className="w-4 h-4 text-amber-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={quickUrl}
              onChange={(e) => setQuickUrl(e.target.value)}
              placeholder="Paste a TikTok, X, or direct video link..."
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
            Open in Studio
          </button>
        </form>
      </div>

      {/* KPI Metrics Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Videos Submitted</span>
            <Link2 className="w-4 h-4 text-slate-400" />
          </div>
          <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
            {Math.max(projects.length, jobs.length)}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {projects.length} saved project{projects.length === 1 ? '' : 's'}
          </p>
        </div>

        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Clips Generated</span>
            <Film className="w-4 h-4 text-amber-500" />
          </div>
          <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
            {totalClips}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {downloadableClipsCount} MP4 ready for ZIP export
          </p>
        </div>

        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Active Queue</span>
            <Loader2 className={`w-4 h-4 text-amber-500 ${activeJobsCount > 0 ? 'animate-spin' : ''}`} />
          </div>
          <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
            {activeJobsCount}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {activeJobsCount > 0 ? 'Processing in background queue' : 'Queue idle'}
          </p>
        </div>

        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Completed Jobs</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-500" />
          </div>
          <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
            {completedJobsCount}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Across persisted pipeline runs
          </p>
        </div>
      </div>

      {/* Two-Column Main Activity Area */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Recent Projects */}
        <section className="lg:col-span-7 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FolderOpen className="w-4 h-4 text-amber-500" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Recent Source Video Projects
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('clips')}
              className="text-xs font-semibold text-amber-600 dark:text-amber-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              View Clips
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {projects.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                No videos clipped yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Paste a TikTok, X, or direct video link—or upload an original video file—to generate up to 40 AI-ranked clips with synced captions.
              </p>
              <button
                type="button"
                onClick={() => onNavigate('create')}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Create &amp; Import
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {projects.slice(0, 6).map((proj) => {
                const mp4Ready = proj.clips.filter((c) => Boolean(c.clipFileKey)).length;
                return (
                  <div
                    key={proj.id}
                    className="px-5 py-3.5 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      <div className="w-20 aspect-video rounded-lg bg-slate-950 overflow-hidden shrink-0 border border-slate-200 dark:border-slate-800">
                        {proj.thumbnailUrl ? (
                          <img
                            src={proj.thumbnailUrl}
                            alt={proj.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-slate-600">
                            <Film className="w-4 h-4" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {proj.title}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate mt-0.5">
                          {proj.sourcePlatform} · {proj.durationLabel} · {proj.clips.length} clips
                          {mp4Ready > 0 ? ` · ${mp4Ready} MP4` : ''}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onOpenProject(proj.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Play className="w-3 h-3" />
                      Open Clips
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Recent Queue Activity & Quick Shortcuts */}
        <section className="lg:col-span-5 space-y-5">
          <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-amber-500" />
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  Recent Queue Activity
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('queue')}
                className="text-xs font-semibold text-amber-600 dark:text-amber-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                Open Queue
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {jobs.length === 0 ? (
              <div className="p-6 text-xs text-slate-500 dark:text-slate-400">
                No recent jobs recorded in queue yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {jobs.slice(0, 5).map((j) => {
                  const titleText =
                    j.resolvedMetadata?.title || j.url || 'Source Video Job';
                  return (
                    <div key={j.jobId} className="px-5 py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {titleText}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                          {j.status.toUpperCase()} · {j.progressPct}% · {formatRelativeTime(j.updatedAt)}
                        </p>
                      </div>
                      {j.status === 'completed' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                      ) : j.status === 'failed' ? (
                        <AlertTriangle className="w-4 h-4 text-red-500 shrink-0" />
                      ) : (
                        <Loader2 className="w-4 h-4 text-amber-500 animate-spin shrink-0" />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center gap-2">
              <Package className="w-4 h-4 text-amber-500" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Batch Export Manager
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Package selected MP4 clips across projects with SRT subtitle files, JSON metadata, and selectable output resolution (`Original`, `1080p`, `720p`, `480p`).
            </p>
            <button
              type="button"
              onClick={() => onNavigate('exports')}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5" />
              Open Batch Exports ({downloadableClipsCount} MP4 ready)
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
