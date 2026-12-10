import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  Cpu,
  FolderOpen,
  HardDrive,
  Loader2,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Trash2,
} from 'lucide-react';
import type {
  BrandKitConfig,
  ExportQualityPreset,
  GeminiManagerStatus,
  LocalProcessingSettings,
  LocalWhisperModelId,
  SocialPlatform,
  SubtitleStyleConfig,
  SystemResourceStatus,
  VideoProject,
} from '../types';

interface WhisperModelOption {
  id: LocalWhisperModelId;
  label: string;
  approxDownloadMb: number;
  minRamMb: number;
  speedNote: string;
  installed: boolean;
}

interface LocalSettingsApiPayload {
  settings: LocalProcessingSettings;
  installedWhisperModels: WhisperModelOption[];
  resources: SystemResourceStatus;
  gemini: GeminiManagerStatus;
}

interface ProjectsAndBrandViewProps {
  mode: 'projects' | 'brand-analytics' | 'settings';
  projects: VideoProject[];
  activeProjectId: string;
  brandKit: BrandKitConfig;
  defaultExportQuality?: ExportQualityPreset;
  onUpdateExportQuality?: (quality: ExportQualityPreset) => void;
  onSelectProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
  onUpdateBrandKit: (kit: BrandKitConfig) => void;
  onGoToCreate: () => void;
}

export const ProjectsAndBrandView: React.FC<ProjectsAndBrandViewProps> = ({
  mode,
  projects,
  activeProjectId,
  brandKit,
  defaultExportQuality = 'original',
  onUpdateExportQuality,
  onSelectProject,
  onDeleteProject,
  onUpdateBrandKit,
  onGoToCreate,
}) => {
  const [localPayload, setLocalPayload] = useState<LocalSettingsApiPayload | null>(null);
  const [loadingLocal, setLoadingLocal] = useState(false);
  const [savingLocal, setSavingLocal] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const loadLocalSettings = useCallback(async () => {
    setLoadingLocal(true);
    setLocalError(null);
    try {
      const resp = await fetch('/api/settings/local');
      if (!resp.ok) throw new Error('Could not load local processing settings.');
      const data = (await resp.json()) as LocalSettingsApiPayload;
      setLocalPayload(data);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to load local settings.');
    } finally {
      setLoadingLocal(false);
    }
  }, []);

  useEffect(() => {
    if (mode === 'settings') {
      void loadLocalSettings();
    }
  }, [mode, loadLocalSettings]);

  const updateLocalSetting = async (patch: Partial<LocalProcessingSettings>) => {
    setSavingLocal(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const resp = await fetch('/api/settings/local', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await resp.json().catch(() => ({}))) as LocalSettingsApiPayload & {
        error?: string;
      };
      if (!resp.ok || !data.settings) {
        throw new Error(data.error || 'Failed to save local processing settings.');
      }
      setLocalPayload(data);
      setLocalNotice('Local processing settings saved.');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to update settings.');
    } finally {
      setSavingLocal(false);
    }
  };

  const handleResetGeminiPause = async () => {
    setSavingLocal(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const resp = await fetch('/api/settings/local/reset-gemini', {
        method: 'POST',
      });
      const data = (await resp.json()) as LocalSettingsApiPayload;
      setLocalPayload(data);
      setLocalNotice('Gemini cooldown state cleared.');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not reset cooldown.');
    } finally {
      setSavingLocal(false);
    }
  };

  const handleUnloadModels = async () => {
    setSavingLocal(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const resp = await fetch('/api/settings/local/unload-models', {
        method: 'POST',
      });
      const data = (await resp.json()) as LocalSettingsApiPayload & { unloaded?: string[] };
      setLocalPayload(data);
      setLocalNotice(
        data.unloaded?.length
          ? `Unloaded local model(s): ${data.unloaded.join(', ')}.`
          : 'No local AI models were held in memory.'
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to unload models.');
    } finally {
      setSavingLocal(false);
    }
  };

  const renderProjectsGrid = () => (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-slate-900 dark:text-white inline-flex items-center gap-2">
            <FolderOpen className="w-4 h-4 text-amber-500" />
            Saved Source Video Projects
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Open, review, or remove previously processed video projects.
          </p>
        </div>
        <button
          type="button"
          onClick={onGoToCreate}
          className="px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap shrink-0 cursor-pointer"
        >
          New Video Import
        </button>
      </div>

      {projects.length === 0 ? (
        <div className="py-12 text-center space-y-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <p className="text-sm font-semibold text-slate-900 dark:text-white">
            No source video projects yet
          </p>
          <p className="text-xs text-slate-600 dark:text-slate-400 max-w-md mx-auto">
            Upload a video file or paste an accessible video link to extract playable clips from your exact source footage.
          </p>
          <button
            type="button"
            onClick={onGoToCreate}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Import Source Video
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {projects.map((proj) => {
            const isCurrent = proj.id === activeProjectId;
            const previewVideoUrl = proj.clips[0]?.clipVideoUrl || proj.uploadedStreamUrl || '';
            return (
              <div
                key={proj.id}
                className={`rounded-xl bg-white dark:bg-slate-900 border overflow-hidden flex flex-col ${
                  isCurrent
                    ? 'border-amber-500 ring-1 ring-amber-500/40'
                    : 'border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="relative aspect-video bg-slate-950">
                  {previewVideoUrl ? (
                    <video
                      src={previewVideoUrl}
                      poster={proj.thumbnailUrl || undefined}
                      muted
                      playsInline
                      preload="metadata"
                      className="w-full h-full object-cover"
                    />
                  ) : proj.thumbnailUrl ? (
                    <img
                      src={proj.thumbnailUrl}
                      alt={proj.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : null}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent pointer-events-none" />
                  <div className="absolute bottom-2.5 left-3 right-3 flex items-center justify-between text-xs text-white font-mono tabular-nums pointer-events-none">
                    <span>{proj.sourcePlatform}</span>
                    <span>{proj.durationLabel}</span>
                  </div>
                </div>

                <div className="p-4 flex-1 flex flex-col justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white line-clamp-2">
                      {proj.title}
                    </h3>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 line-clamp-2">
                      {proj.summary}
                    </p>
                    <p className="mt-2 text-xs font-mono tabular-nums text-amber-600 dark:text-amber-400 font-semibold">
                      {proj.clips.length} verified clips · {proj.sourceId}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => onSelectProject(proj.id)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-950 hover:opacity-90 cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      Open Clips ({proj.clips.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteProject(proj.id)}
                      aria-label="Delete project"
                      className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-500 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  if (mode === 'projects') {
    return (
      <div className="max-w-6xl mx-auto space-y-5">
        <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
            Source Video Projects
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Manage your submitted videos and verified source-only clips.
          </p>
        </div>
        {renderProjectsGrid()}
      </div>
    );
  }

  const publishedClips = projects.flatMap((p) => p.clips).filter((c) => c.performance);

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white inline-flex items-center gap-2">
          <Settings className="w-5 h-5 text-amber-500" />
          Studio Settings &amp; Brand Kit
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
          Configure your creator defaults, batch export resolution, and manage saved projects.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white inline-flex items-center gap-2">
            <Palette className="w-4 h-4 text-amber-500" />
            Creator Brand Kit &amp; Defaults
          </h2>

          <div className="space-y-3 text-xs">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Channel / Studio Name
              </label>
              <input
                type="text"
                value={brandKit.brandName}
                onChange={(e) => onUpdateBrandKit({ ...brandKit, brandName: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Default Bold Subtitle Preset
              </label>
              <select
                value={brandKit.defaultSubtitlePreset}
                onChange={(e) =>
                  onUpdateBrandKit({
                    ...brandKit,
                    defaultSubtitlePreset: e.target.value as SubtitleStyleConfig['preset'],
                  })
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
              >
                <option value="standard">Standard (Word-Synced)</option>
                <option value="bold-impact">Bold Impact Uppercase</option>
                <option value="word-by-word">Word-by-Word</option>
                <option value="karaoke-amber">Karaoke Highlight</option>
                <option value="minimal">Minimal Clean</option>
                <option value="high-contrast-box">High-Contrast Boxed</option>
                <option value="clean-studio">Clean Studio Minimal</option>
              </select>
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Default Target Platform
              </label>
              <select
                value={brandKit.defaultPlatform}
                onChange={(e) =>
                  onUpdateBrandKit({
                    ...brandKit,
                    defaultPlatform: e.target.value as SocialPlatform,
                  })
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
              >
                <option value="TikTok">TikTok</option>
                <option value="Instagram Reels">Instagram Reels</option>
                <option value="Facebook Reels">Facebook Reels</option>
                <option value="LinkedIn">LinkedIn</option>
                <option value="X">X</option>
              </select>
            </div>

            {onUpdateExportQuality && (
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Default Batch Export Resolution
                </label>
                <select
                  value={defaultExportQuality}
                  onChange={(e) => onUpdateExportQuality(e.target.value as ExportQualityPreset)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                >
                  <option value="original">Original Render (Fastest)</option>
                  <option value="1080p">1080p Full HD</option>
                  <option value="720p">720p Balanced HD</option>
                  <option value="480p">480p Compact</option>
                </select>
              </div>
            )}

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Handle Watermark Text
              </label>
              <input
                type="text"
                value={brandKit.watermarkText}
                onChange={(e) => onUpdateBrandKit({ ...brandKit, watermarkText: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
              />
            </div>

            <label className="flex items-center justify-between pt-1 cursor-pointer">
              <span className="text-slate-700 dark:text-slate-300">
                Overlay Handle Watermark on Previews
              </span>
              <input
                type="checkbox"
                checked={brandKit.showWatermark}
                onChange={(e) =>
                  onUpdateBrandKit({ ...brandKit, showWatermark: e.target.checked })
                }
                className="accent-amber-500"
              />
            </label>
          </div>
        </div>

        <div className="lg:col-span-7 space-y-6">
          {/* Local-First AI & Hardware Processing Settings */}
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white inline-flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-amber-500" />
                  Local Processing Settings
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Run video processing, Whisper transcription, subject tracking, captions, and MP4 rendering locally without requiring Gemini API credits.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadLocalSettings()}
                disabled={loadingLocal || savingLocal}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                {loadingLocal ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                Refresh
              </button>
            </div>

            {localError && (
              <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                {localError}
              </div>
            )}

            {localNotice && (
              <div className="px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-700 dark:text-emerald-300">
                {localNotice}
              </div>
            )}

            {localPayload ? (
              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 cursor-pointer">
                    <div>
                      <span className="block font-semibold text-slate-900 dark:text-white">
                        Local Speech Transcription
                      </span>
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Transcribe spoken audio locally with word-level timestamps &amp; SRT/ASS subtitles.
                      </span>
                    </div>
                    <input
                      type="checkbox"
                      checked={localPayload.settings.enableLocalTranscription}
                      disabled={savingLocal}
                      onChange={(e) =>
                        void updateLocalSetting({ enableLocalTranscription: e.target.checked })
                      }
                      className="mt-0.5 accent-amber-500 shrink-0"
                    />
                  </label>

                  <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 cursor-pointer">
                    <div>
                      <span className="block font-semibold text-slate-900 dark:text-white">
                        Local Subject Tracking
                      </span>
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Detect people &amp; motion via OpenCV + YOLOS for natural portrait reframing.
                      </span>
                    </div>
                    <input
                      type="checkbox"
                      checked={localPayload.settings.enableLocalSubjectTracking}
                      disabled={savingLocal}
                      onChange={(e) =>
                        void updateLocalSetting({ enableLocalSubjectTracking: e.target.checked })
                      }
                      className="mt-0.5 accent-amber-500 shrink-0"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Local Whisper Model
                    </label>
                    <select
                      value={localPayload.settings.whisperModel}
                      disabled={savingLocal || !localPayload.settings.enableLocalTranscription}
                      onChange={(e) =>
                        void updateLocalSetting({
                          whisperModel: e.target.value as LocalWhisperModelId,
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white disabled:opacity-50"
                    >
                      {localPayload.installedWhisperModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label} ({m.approxDownloadMb} MB · {m.installed ? 'Cached' : 'Auto-download'})
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      {
                        localPayload.installedWhisperModels.find(
                          (m) => m.id === localPayload.settings.whisperModel
                        )?.speedNote
                      }{' '}
                      · Min RAM:{' '}
                      {
                        localPayload.installedWhisperModels.find(
                          (m) => m.id === localPayload.settings.whisperModel
                        )?.minRamMb
                      }{' '}
                      MB
                    </p>
                  </div>

                  <div>
                    <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Processing Concurrency ({localPayload.settings.processingConcurrency} worker
                      {localPayload.settings.processingConcurrency === 1 ? '' : 's'})
                    </label>
                    <select
                      value={localPayload.settings.processingConcurrency}
                      disabled={savingLocal}
                      onChange={(e) =>
                        void updateLocalSetting({
                          processingConcurrency: Number(e.target.value),
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                    >
                      <option value={1}>1 worker (Lowest RAM usage)</option>
                      <option value={2}>2 workers (Balanced local performance)</option>
                      <option value={3}>3 workers (Fast multi-clip encoding)</option>
                      <option value={4}>4 workers (Maximum throughput)</option>
                    </select>
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Whisper &amp; Vision run 1 model at a time; setting caps active FFmpeg jobs.
                    </p>
                  </div>
                </div>

                <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 cursor-pointer">
                  <div>
                    <span className="block font-semibold text-slate-900 dark:text-white">
                      Optional Gemini AI Ranking &amp; Copy Analysis
                    </span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      When enabled and configured, selectively ranks viral moments and suggests titles, hooks, and hashtags from cached text transcripts. Clipping, captions, tracking, rendering, and ZIP export still work locally if disabled or quota-limited.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={localPayload.settings.enableOptionalGeminiAnalysis}
                    disabled={savingLocal}
                    onChange={(e) =>
                      void updateLocalSetting({ enableOptionalGeminiAnalysis: e.target.checked })
                    }
                    className="mt-0.5 accent-amber-500 shrink-0"
                  />
                </label>

                <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5">
                      <HardDrive className="w-3.5 h-3.5 text-amber-500" />
                      Local Hardware &amp; Request Cache Summary
                    </span>
                    <div className="flex items-center gap-2">
                      {(localPayload.resources.loadedWhisperModel ||
                        localPayload.resources.loadedVisionModel) && (
                        <button
                          type="button"
                          onClick={() => void handleUnloadModels()}
                          disabled={savingLocal}
                          className="px-2 py-1 text-[11px] font-medium rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                        >
                          Unload Local Models
                        </button>
                      )}
                      {localPayload.gemini.pausedUntil && (
                        <button
                          type="button"
                          onClick={() => void handleResetGeminiPause()}
                          disabled={savingLocal}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-amber-500/60 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Resume Gemini Queue
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
                    <div>
                      <span className="block text-slate-400">Available RAM</span>
                      <span>
                        {localPayload.resources.availableRamMb} / {localPayload.resources.totalRamMb} MB
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-400">FFmpeg Slots</span>
                      <span>
                        {localPayload.resources.activeFfmpegEncode}/{localPayload.resources.maxFfmpegEncode} active
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-400">Loaded Local Models</span>
                      <span className="truncate block">
                        {[
                          localPayload.resources.loadedWhisperModel?.replace('Xenova/', ''),
                          localPayload.resources.loadedVisionModel?.replace('Xenova/', ''),
                        ]
                          .filter(Boolean)
                          .join(', ') || 'On demand'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-400">Optional Gemini Cache</span>
                      <span>
                        {localPayload.gemini.cacheHits} hits · {localPayload.gemini.totalRequestsMade} calls
                      </span>
                    </div>
                  </div>

                  {localPayload.gemini.pauseReason && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300">
                      {localPayload.gemini.pauseReason}
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-500">
                Loading local engine configuration...
              </div>
            )}
          </div>

          {/* Clipped Video Metrics */}
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white inline-flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-amber-500" />
                Clipped Video Metrics
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Verified Source Exports
              </span>
            </div>

            {publishedClips.length === 0 ? (
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
                No published performance stats recorded yet. Import a video and export clips to track performance over time.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-2 pr-3 font-medium">Clip Title</th>
                      <th className="py-2 px-2 font-medium text-right">AI Score</th>
                      <th className="py-2 px-2 font-medium text-right">Views</th>
                      <th className="py-2 px-2 font-medium text-right">Completion</th>
                      <th className="py-2 pl-2 font-medium text-right">Shares</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {publishedClips.map((c) => (
                      <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 pr-3">
                          <p className="font-semibold text-slate-900 dark:text-white truncate max-w-[240px]">
                            {c.title}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {c.performance?.publishedPlatform} · {c.durationSec}s
                          </p>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums font-semibold text-amber-600 dark:text-amber-400">
                          {c.overallScore}/100
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                          {c.performance?.views.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400 font-semibold">
                          {c.performance?.completionRate}%
                        </td>
                        <td className="py-2.5 pl-2 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                          {c.performance?.shares.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Saved Source Video Projects Section */}
      {renderProjectsGrid()}
    </div>
  );
};

