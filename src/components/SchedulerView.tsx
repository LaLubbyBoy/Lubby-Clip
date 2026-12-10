import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  Film,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  X,
  XCircle,
} from 'lucide-react';
import type {
  GeneratedClip,
  PublishingCapability,
  ScheduledPost,
  ScheduledPostStatus,
  SocialPlatform,
  VideoProject,
} from '../types';
import {
  classifyHttpOrNetworkError,
  fetchBinaryWithRangeSupport,
  triggerBlobDownload,
} from '../utils/downloadHelper';

interface SchedulerViewProps {
  projects: VideoProject[];
  initialClipId?: string | null;
  onConsumedInitialClip?: () => void;
  onGoToCreate: () => void;
  onSchedulesChanged?: (schedules: ScheduledPost[]) => void;
}

const DESTINATION_PLATFORMS: SocialPlatform[] = [
  'TikTok',
  'Instagram Reels',
  'Facebook Reels',
  'LinkedIn',
  'X',
];

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Australia/Sydney',
];

function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDefaultScheduleDateTime(): { date: string; time: string } {
  const target = new Date(Date.now() + 60 * 60 * 1000);
  const y = target.getFullYear();
  const m = String(target.getMonth() + 1).padStart(2, '0');
  const d = String(target.getDate()).padStart(2, '0');
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  return { date: `${y}-${m}-${d}`, time: `${hh}:${mm}` };
}

function formatInTimeZone(utcIso: string, timeZone: string): string {
  try {
    const dt = new Date(utcIso);
    if (Number.isNaN(dt.getTime())) return utcIso;
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(dt);
  } catch {
    return utcIso;
  }
}

export const SchedulerView: React.FC<SchedulerViewProps> = ({
  projects,
  initialClipId,
  onConsumedInitialClip,
  onGoToCreate,
  onSchedulesChanged,
}) => {
  const localTz = useMemo(() => getBrowserTimeZone(), []);
  const timeZoneOptions = useMemo(() => {
    const set = new Set([localTz, ...COMMON_TIMEZONES]);
    return Array.from(set);
  }, [localTz]);

  const selectableClips = useMemo<
    Array<{ clip: GeneratedClip; projectTitle: string }>
  >(() => {
    const list: Array<{ clip: GeneratedClip; projectTitle: string }> = [];
    for (const p of projects) {
      for (const c of p.clips) {
        list.push({ clip: c, projectTitle: p.title });
      }
    }
    return list;
  }, [projects]);

  const defaults = useMemo(() => getDefaultScheduleDateTime(), []);

  const [selectedClipId, setSelectedClipId] = useState<string>(
    initialClipId || selectableClips[0]?.clip.id || ''
  );
  const [platform, setPlatform] = useState<SocialPlatform>('TikTok');
  const [scheduledDate, setScheduledDate] = useState<string>(defaults.date);
  const [scheduledTime, setScheduledTime] = useState<string>(defaults.time);
  const [timeZone, setTimeZone] = useState<string>(localTz);
  const [caption, setCaption] = useState<string>('');

  const [schedules, setSchedules] = useState<ScheduledPost[]>([]);
  const [capabilities, setCapabilities] = useState<PublishingCapability[]>([]);
  const [statusFilter, setStatusFilter] = useState<'All' | 'Due' | ScheduledPostStatus>('All');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmMessage, setConfirmMessage] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Edit modal/inline state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDate, setEditDate] = useState<string>('');
  const [editTime, setEditTime] = useState<string>('');
  const [editTimeZone, setEditTimeZone] = useState<string>(localTz);
  const [editPlatform, setEditPlatform] = useState<SocialPlatform>('TikTok');
  const [editError, setEditError] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);

  const selectedEntry = useMemo(
    () => selectableClips.find((item) => item.clip.id === selectedClipId) || selectableClips[0],
    [selectableClips, selectedClipId]
  );

  useEffect(() => {
    if (initialClipId && selectableClips.some((c) => c.clip.id === initialClipId)) {
      const target = selectableClips.find((c) => c.clip.id === initialClipId);
      setSelectedClipId(initialClipId);
      if (target) {
        setPlatform(target.clip.targetPlatform || 'TikTok');
        setCaption(
          [target.clip.caption, ...(target.clip.hashtags || [])].filter(Boolean).join(' ')
        );
      }
      onConsumedInitialClip?.();
    } else if (!selectedClipId && selectableClips[0]) {
      setSelectedClipId(selectableClips[0].clip.id);
    }
  }, [initialClipId, selectableClips]);

  useEffect(() => {
    if (selectedEntry && !caption) {
      setCaption(
        [selectedEntry.clip.caption, ...(selectedEntry.clip.hashtags || [])]
          .filter(Boolean)
          .join(' ')
      );
    }
  }, [selectedEntry?.clip.id]);

  const fetchSchedules = async (showSpinner = false) => {
    if (showSpinner) setIsLoading(true);
    try {
      const resp = await fetch('/api/schedules');
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        schedules?: ScheduledPost[];
        publishingCapabilities?: PublishingCapability[];
      };
      const list = Array.isArray(data.schedules) ? data.schedules : [];
      setSchedules(list);
      onSchedulesChanged?.(list);
      if (Array.isArray(data.publishingCapabilities)) {
        setCapabilities(data.publishingCapabilities);
      }
    } catch {
      // keep existing UI state on transient error
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    void fetchSchedules(true);
    const timer = window.setInterval(() => {
      void fetchSchedules(false);
    }, 15000);
    return () => window.clearInterval(timer);
  }, []);

  const selectedCapability = useMemo(
    () => capabilities.find((c) => c.platform === platform),
    [capabilities, platform]
  );

  const dueCount = useMemo(
    () => schedules.filter((s) => s.status === 'Scheduled' && s.dueReached).length,
    [schedules]
  );

  const handleScheduleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setConfirmMessage(null);

    if (!selectedEntry) {
      setFormError('Select a generated clip before scheduling a post.');
      return;
    }
    if (!scheduledDate || !scheduledTime) {
      setFormError('Choose both a publication date and time.');
      return;
    }

    setIsSubmitting(true);
    try {
      const clip = selectedEntry.clip;
      const resp = await fetch('/api/schedules', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          clipId: clip.id,
          projectId: clip.projectId,
          clipTitle: clip.title,
          clipThumbnailUrl: clip.thumbnailUrl,
          clipDurationSec: clip.durationSec,
          clipFileKey: clip.clipFileKey,
          sourceId: clip.sourceId,
          playbackUrl: clip.playbackUrl || clip.clipVideoUrl,
          downloadUrl: clip.downloadUrl,
          platform,
          scheduledDate,
          scheduledTime,
          timeZone,
          caption: caption.trim(),
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        schedule?: ScheduledPost;
        error?: string;
      };
      if (!resp.ok || !data.schedule) {
        setFormError(data.error || `Failed to schedule post (HTTP ${resp.status}).`);
        return;
      }

      setConfirmMessage(
        `Scheduled "${data.schedule.clipTitle}" for ${data.schedule.platform} on ${formatInTimeZone(
          data.schedule.scheduledAtUtc,
          data.schedule.timeZone
        )} (${data.schedule.timeZone}).`
      );
      await fetchSchedules(false);
    } catch {
      setFormError('Could not connect to server to save schedule.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStartEdit = (post: ScheduledPost) => {
    setEditingId(post.id);
    setEditDate(post.scheduledDate);
    setEditTime(post.scheduledTime);
    setEditTimeZone(post.timeZone);
    setEditPlatform(post.platform);
    setEditError(null);
  };

  const handleSaveEdit = async (id: string) => {
    setEditError(null);
    setIsSavingEdit(true);
    try {
      const resp = await fetch(`/api/schedules/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          platform: editPlatform,
          scheduledDate: editDate,
          scheduledTime: editTime,
          timeZone: editTimeZone,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      if (!resp.ok) {
        setEditError(data.error || 'Could not update scheduled post.');
        return;
      }
      setEditingId(null);
      setConfirmMessage('Updated scheduled post time & destination.');
      await fetchSchedules(false);
    } catch {
      setEditError('Network error while saving schedule.');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleCancelPost = async (id: string) => {
    setFormError(null);
    try {
      const resp = await fetch(`/api/schedules/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (resp.ok) {
        setConfirmMessage('Scheduled post cancelled.');
        await fetchSchedules(false);
      }
    } catch {
      setFormError('Failed to cancel scheduled post.');
    }
  };

  const handleDownloadClipMp4 = async (post: ScheduledPost) => {
    const url =
      post.downloadUrl ||
      (post.clipFileKey
        ? `/api/clips/download/${post.clipFileKey}?clipId=${encodeURIComponent(post.clipId)}`
        : `/api/clips/by-id/${encodeURIComponent(post.clipId)}/download`);
    setDownloadingId(post.id);
    setFormError(null);
    try {
      const blob = await fetchBinaryWithRangeSupport(url, 'video/mp4');
      const safeName =
        (post.clipTitle || 'clip').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) +
        `_${post.clipDurationSec}s.mp4`;
      triggerBlobDownload(blob, safeName);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : classifyHttpOrNetworkError(null));
    } finally {
      setDownloadingId(null);
    }
  };

  const handleCopyCaption = async (post: ScheduledPost) => {
    const text = post.caption || post.clipTitle;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(post.id);
      setTimeout(() => setCopiedId((prev) => (prev === post.id ? null : prev)), 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const filteredSchedules = useMemo(() => {
    if (statusFilter === 'All') return schedules;
    if (statusFilter === 'Due') {
      return schedules.filter((s) => s.status === 'Scheduled' && s.dueReached);
    }
    return schedules.filter((s) => s.status === statusFilter);
  }, [schedules, statusFilter]);

  const renderStatusBadge = (post: ScheduledPost) => {
    if (post.status === 'Scheduled' && post.dueReached) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/40">
          <Clock className="w-3 h-3" />
          Due · Manual Publish
        </span>
      );
    }
    switch (post.status) {
      case 'Scheduled':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30">
            <CalendarClock className="w-3 h-3" />
            Scheduled
          </span>
        );
      case 'Publishing':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
            <Loader2 className="w-3 h-3 animate-spin" />
            Publishing
          </span>
        );
      case 'Published':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
            <CheckCircle2 className="w-3 h-3" />
            Published
          </span>
        );
      case 'Failed':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30">
            <AlertTriangle className="w-3 h-3" />
            Failed
          </span>
        );
      case 'Cancelled':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
            <XCircle className="w-3 h-3" />
            Cancelled
          </span>
        );
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <CalendarClock className="w-6 h-6 text-amber-500" />
            Posting Scheduler
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Schedule generated clips with exact dates, times, and time zones. Scheduled posts persist across reloads and notify you when due.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchSchedules(true)}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          Refresh Schedule
        </button>
      </div>

      {dueCount > 0 && (
        <div
          role="status"
          className="px-4 py-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-xs text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>
              {dueCount} scheduled post{dueCount === 1 ? ' has' : 's have'} reached publish time. Download the verified MP4 clip below to publish manually on your destination platform.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setStatusFilter('Due')}
            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold cursor-pointer"
          >
            View Due Posts ({dueCount})
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 5 Cols: Schedule Creation Form */}
        <form
          onSubmit={handleScheduleSubmit}
          className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4"
        >
          <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Plus className="w-4 h-4 text-amber-500" />
            Schedule a Clip Post
          </h2>

          {selectableClips.length === 0 ? (
            <div className="p-6 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-center space-y-3">
              <Film className="w-7 h-7 text-amber-500 mx-auto" />
              <p className="text-xs font-semibold text-slate-900 dark:text-white">
                No Generated Clips Available Yet
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Create or upload a video first so you can pick a generated clip to schedule.
              </p>
              <button
                type="button"
                onClick={onGoToCreate}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Create Clips First
              </button>
            </div>
          ) : (
            <>
              {/* Clip Selector */}
              <div>
                <label
                  htmlFor="schedule-clip-select"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Select Clip
                </label>
                <select
                  id="schedule-clip-select"
                  value={selectedEntry?.clip.id || ''}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedClipId(id);
                    const found = selectableClips.find((item) => item.clip.id === id);
                    if (found) {
                      setPlatform(found.clip.targetPlatform || 'TikTok');
                      setCaption(
                        [found.clip.caption, ...(found.clip.hashtags || [])]
                          .filter(Boolean)
                          .join(' ')
                      );
                    }
                    setFormError(null);
                  }}
                  className="w-full px-3 py-2 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                >
                  {selectableClips.map(({ clip, projectTitle }) => (
                    <option key={clip.id} value={clip.id}>
                      #{clip.rank} · {clip.title} ({clip.durationSec}s · {projectTitle})
                    </option>
                  ))}
                </select>
              </div>

              {/* Selected Clip Preview Card */}
              {selectedEntry && (
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center gap-3">
                  {selectedEntry.clip.thumbnailUrl ? (
                    <img
                      src={selectedEntry.clip.thumbnailUrl}
                      alt={selectedEntry.clip.title}
                      referrerPolicy="no-referrer"
                      className="w-16 aspect-video rounded object-cover border border-slate-200 dark:border-slate-800 shrink-0"
                    />
                  ) : (
                    <div className="w-16 aspect-video rounded bg-slate-900 flex items-center justify-center shrink-0">
                      <Film className="w-4 h-4 text-slate-500" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                      {selectedEntry.clip.title}
                    </p>
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      {selectedEntry.clip.durationSec}s · {selectedEntry.clip.edits?.aspectRatio || '9:16'} ·{' '}
                      {selectedEntry.projectTitle}
                    </p>
                  </div>
                </div>
              )}

              {/* Destination Platform Selector */}
              <div>
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Destination Platform
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {DESTINATION_PLATFORMS.map((dest) => (
                    <button
                      key={dest}
                      type="button"
                      onClick={() => {
                        setPlatform(dest);
                        setFormError(null);
                      }}
                      className={`px-2.5 py-2 text-xs rounded-lg border transition-colors whitespace-nowrap truncate cursor-pointer ${
                        platform === dest
                          ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      {dest}
                    </button>
                  ))}
                </div>
              </div>

              {/* Date & Time Pickers */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="schedule-date-input"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Publish Date
                  </label>
                  <input
                    id="schedule-date-input"
                    type="date"
                    required
                    min={getTodayDateString()}
                    value={scheduledDate}
                    onChange={(e) => {
                      setScheduledDate(e.target.value);
                      setFormError(null);
                    }}
                    className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label
                    htmlFor="schedule-time-input"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Publish Time
                  </label>
                  <input
                    id="schedule-time-input"
                    type="time"
                    required
                    value={scheduledTime}
                    onChange={(e) => {
                      setScheduledTime(e.target.value);
                      setFormError(null);
                    }}
                    className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              {/* Time Zone Selector */}
              <div>
                <label
                  htmlFor="schedule-tz-select"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Time Zone (Local Default: {localTz})
                </label>
                <div className="relative">
                  <Globe className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <select
                    id="schedule-tz-select"
                    value={timeZone}
                    onChange={(e) => {
                      setTimeZone(e.target.value);
                      setFormError(null);
                    }}
                    className="w-full pl-8 pr-3 py-2 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  >
                    {timeZoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz === localTz ? `${tz} (Local)` : tz}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Post Caption */}
              <div>
                <label
                  htmlFor="schedule-caption-input"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Post Caption &amp; Hashtags (Optional)
                </label>
                <textarea
                  id="schedule-caption-input"
                  rows={3}
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Caption and hashtags ready to copy when posting..."
                  className="w-full px-3 py-2 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                />
              </div>

              {/* Honest Integration Notice */}
              <div className="p-3 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                {selectedCapability && !selectedCapability.autoPublishSupported
                  ? `Reminder Mode for ${platform}: ${selectedCapability.reason}`
                  : `Saved posts are tracked persistently and checked automatically when due.`}
              </div>

              {formError && (
                <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {formError}
                </div>
              )}

              {confirmMessage && (
                <div className="px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{confirmMessage}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-display font-bold text-xs inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Saving Schedule...
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4" />
                    Schedule Post
                  </>
                )}
              </button>
            </>
          )}
        </form>

        {/* Right 7 Cols: Scheduled Posts Queue / Dashboard */}
        <div className="lg:col-span-7 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CalendarClock className="w-4 h-4 text-amber-500" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Scheduled Posts ({filteredSchedules.length})
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              {(['All', 'Scheduled', 'Due', 'Cancelled', 'Failed'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setStatusFilter(tab)}
                  className={`px-2.5 py-1 text-[11px] rounded-md transition-colors cursor-pointer ${
                    statusFilter === tab
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-semibold shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {tab === 'Due' ? `Due (${dueCount})` : tab}
                </button>
              ))}
            </div>
          </div>

          {filteredSchedules.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <CalendarClock className="w-8 h-8 text-slate-400 mx-auto" />
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                No scheduled posts in this view
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Pick a clip, destination platform, future date/time, and timezone on the left to schedule a post.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredSchedules.map((post) => {
                const isEditing = editingId === post.id;
                const canModify =
                  post.status === 'Scheduled' || post.status === 'Failed';
                return (
                  <div key={post.id} className="p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        {post.clipThumbnailUrl ? (
                          <img
                            src={post.clipThumbnailUrl}
                            alt={post.clipTitle}
                            referrerPolicy="no-referrer"
                            className="w-20 aspect-video rounded-lg object-cover border border-slate-200 dark:border-slate-800 shrink-0"
                          />
                        ) : (
                          <div className="w-20 aspect-video rounded-lg bg-slate-950 flex items-center justify-center border border-slate-200 dark:border-slate-800 shrink-0">
                            <Film className="w-4 h-4 text-slate-500" />
                          </div>
                        )}

                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            {renderStatusBadge(post)}
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                              {post.platform}
                            </span>
                            <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              {post.clipDurationSec}s
                            </span>
                          </div>

                          <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                            {post.clipTitle}
                          </p>

                          <p className="text-xs font-mono text-slate-600 dark:text-slate-400">
                            {formatInTimeZone(post.scheduledAtUtc, post.timeZone)} ({post.timeZone})
                          </p>
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleDownloadClipMp4(post)}
                          disabled={downloadingId === post.id}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 cursor-pointer"
                        >
                          {downloadingId === post.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          Download MP4
                        </button>

                        {post.caption && (
                          <button
                            type="button"
                            onClick={() => void handleCopyCaption(post)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                          >
                            {copiedId === post.id ? (
                              <Check className="w-3.5 h-3.5 text-emerald-500" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                            {copiedId === post.id ? 'Copied' : 'Caption'}
                          </button>
                        )}

                        {canModify && !isEditing && (
                          <button
                            type="button"
                            onClick={() => handleStartEdit(post)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Edit
                          </button>
                        )}

                        {canModify && (
                          <button
                            type="button"
                            onClick={() => void handleCancelPost(post.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-red-300 dark:border-red-900/60 text-red-600 dark:text-red-300 hover:bg-red-500/10 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>

                    {(post.deliveryNote || post.lastError) && (
                      <div
                        className={`px-3 py-2 rounded-lg text-[11px] leading-relaxed ${
                          post.status === 'Failed'
                            ? 'bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
                            : 'bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-200'
                        }`}
                      >
                        {post.lastError || post.deliveryNote}
                      </div>
                    )}

                    {/* Inline Edit Schedule Form */}
                    {isEditing && (
                      <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                          <select
                            value={editPlatform}
                            onChange={(e) => setEditPlatform(e.target.value as SocialPlatform)}
                            aria-label="Edit destination platform"
                            className="px-2.5 py-1.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                          >
                            {DESTINATION_PLATFORMS.map((p) => (
                              <option key={p} value={p}>
                                {p}
                              </option>
                            ))}
                          </select>
                          <input
                            type="date"
                            min={getTodayDateString()}
                            value={editDate}
                            onChange={(e) => setEditDate(e.target.value)}
                            aria-label="Edit scheduled date"
                            className="px-2.5 py-1.5 font-mono rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                          />
                          <input
                            type="time"
                            value={editTime}
                            onChange={(e) => setEditTime(e.target.value)}
                            aria-label="Edit scheduled time"
                            className="px-2.5 py-1.5 font-mono rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                          />
                          <select
                            value={editTimeZone}
                            onChange={(e) => setEditTimeZone(e.target.value)}
                            aria-label="Edit timezone"
                            className="px-2.5 py-1.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                          >
                            {timeZoneOptions.map((tz) => (
                              <option key={tz} value={tz}>
                                {tz}
                              </option>
                            ))}
                          </select>
                        </div>

                        {editError && (
                          <p className="text-xs text-red-600 dark:text-red-400">{editError}</p>
                        )}

                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="px-3 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            Cancel Edit
                          </button>
                          <button
                            type="button"
                            disabled={isSavingEdit}
                            onClick={() => void handleSaveEdit(post.id)}
                            className="px-3 py-1.5 text-xs font-bold rounded bg-amber-500 hover:bg-amber-400 text-slate-950 disabled:opacity-50 cursor-pointer"
                          >
                            {isSavingEdit ? 'Saving...' : 'Save Changes'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
