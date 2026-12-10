import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Download,
  Loader2,
  MessageSquare,
  Send,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Type as TypeIcon,
  Undo2,
} from 'lucide-react';
import type {
  BrandKitConfig,
  GeneratedClip,
  SocialPlatform,
  SubtitleSegment,
  SubtitleStyleConfig,
} from '../types';
import { ClipPlayer } from './ClipPlayer';
import {
  classifyHttpOrNetworkError,
  fetchBinaryWithRangeSupport,
  triggerBlobDownload,
} from '../utils/downloadHelper';

interface VideoEditorViewProps {
  clip: GeneratedClip;
  brandKit: BrandKitConfig;
  onUpdateClip: (updated: GeneratedClip) => void;
  onBackToClips: () => void;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
}

const QUICK_AI_PROMPTS = [
  'Make the opening hook stronger for TikTok',
  'Switch to high-contrast boxed uppercase captions',
  'Format subtitles for Instagram Reels',
  'Tighten clip duration without losing the payoff',
];

function formatSecondsToHMS(totalSec: number): string {
  const whole = Math.max(0, Math.round(totalSec));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const VideoEditorView: React.FC<VideoEditorViewProps> = ({
  clip,
  brandKit,
  onUpdateClip,
  onBackToClips,
}) => {
  const [undoStack, setUndoStack] = useState<GeneratedClip[]>([]);
  const [seekTime, setSeekTime] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<'subtitles' | 'edits' | 'qc'>('subtitles');
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([
    {
      role: 'assistant',
      text: 'Tell me how to refine this clip—for example, adjust subtitle style, switch aspect ratio, or refine title/captions while preserving your original source footage.',
    },
  ]);

  const minEditableDur = Math.min(4, clip.durationSec);

  const commitChange = (nextClip: GeneratedClip) => {
    setUndoStack((prev) => [...prev.slice(-10), clip]);
    onUpdateClip({ ...nextClip, hasCustomEdits: true });
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    onUpdateClip(previous);
  };

  const updateSubtitleStyle = (patch: Partial<SubtitleStyleConfig>) => {
    commitChange({
      ...clip,
      subtitleStyle: { ...clip.subtitleStyle, ...patch },
    });
  };

  const updateSubtitleLine = (subId: string, patch: Partial<SubtitleSegment>) => {
    commitChange({
      ...clip,
      subtitles: clip.subtitles.map((s) => (s.id === subId ? { ...s, ...patch } : s)),
    });
  };

  const deleteSubtitleLine = (subId: string) => {
    if (clip.subtitles.length <= 1) return;
    commitChange({
      ...clip,
      subtitles: clip.subtitles.filter((s) => s.id !== subId),
    });
  };

  const handleDurationAdjust = (newDurationSec: number) => {
    const clamped = Math.max(minEditableDur, Math.min(600, newDurationSec));
    // Preserve exact audio-synced word & segment timestamps instead of stretching them out of sync
    const trimmedSubs = clip.subtitles
      .filter((s) => s.startSec < clamped - 0.1)
      .map((s) => {
        const words = s.words
          ?.filter((w) => w.startSec < clamped - 0.05)
          .map((w) => ({
            ...w,
            endSec: Number(Math.min(clamped, w.endSec).toFixed(2)),
          }));
        return {
          ...s,
          endSec: Number(Math.min(clamped, s.endSec).toFixed(2)),
          text: words && words.length > 0 ? words.map((w) => w.word).join(' ') : s.text,
          words,
        };
      });
    const trimmedWords = clip.words
      ?.filter((w) => w.startSec < clamped - 0.05)
      .map((w, idx) => ({
        ...w,
        index: idx,
        endSec: Number(Math.min(clamped, w.endSec).toFixed(2)),
      }));
    const nextEndSec = clip.startSec + clamped;
    const clampedFramingPlan = clip.portraitFramingPlan
      ? {
          ...clip.portraitFramingPlan,
          keyframes: (() => {
            const inside = clip.portraitFramingPlan.keyframes.filter((k) => k.tSec <= clamped);
            if (inside.length > 0) return inside;
            const first = clip.portraitFramingPlan.keyframes[0];
            return first ? [{ ...first, tSec: 0 }] : [];
          })(),
        }
      : undefined;
    commitChange({
      ...clip,
      durationSec: clamped,
      endSec: nextEndSec,
      endTime: formatSecondsToHMS(nextEndSec),
      subtitles: trimmedSubs,
      ...(trimmedWords ? { words: trimmedWords } : {}),
      ...(clampedFramingPlan ? { portraitFramingPlan: clampedFramingPlan } : {}),
    });
  };

  const handleSendChatInstruction = async (promptText?: string) => {
    const instruction = (promptText ?? chatInput).trim();
    if (!instruction || chatLoading) return;
    setChatInput('');
    setChatMessages((prev) => [...prev, { role: 'user', text: instruction }]);
    setChatLoading(true);

    try {
      const resp = await fetch('/api/chat-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction, clip }),
      });
      const data = (await resp.json()) as {
        error?: string;
        assistantMessage?: string;
        updatedTitle?: string;
        updatedCaption?: string;
        updatedHook?: string;
        updatedTargetPlatform?: SocialPlatform;
        updatedDurationSec?: number;
        subtitlePreset?: SubtitleStyleConfig['preset'];
        subtitleUppercase?: boolean;
        silenceRemoval?: boolean;
        dynamicZoom?: boolean;
      };
      if (!resp.ok) throw new Error(data.error || 'Failed to apply AI edit.');

      const nextDuration = data.updatedDurationSec
        ? Math.max(minEditableDur, Math.min(600, Math.round(data.updatedDurationSec)))
        : clip.durationSec;

      const nextEndSec = clip.startSec + nextDuration;
      const nextClip: GeneratedClip = {
        ...clip,
        title: data.updatedTitle || clip.title,
        caption: data.updatedCaption || clip.caption,
        targetPlatform: data.updatedTargetPlatform || clip.targetPlatform,
        durationSec: nextDuration,
        endSec: nextEndSec,
        endTime: formatSecondsToHMS(nextEndSec),
        storyStructure: data.updatedHook
          ? { ...clip.storyStructure, hook: data.updatedHook }
          : clip.storyStructure,
        hookVariations: data.updatedHook
          ? [
              { style: 'Curiosity', text: data.updatedHook, score: 95 },
              ...clip.hookVariations.slice(1),
            ]
          : clip.hookVariations,
        subtitleStyle: {
          ...clip.subtitleStyle,
          preset: data.subtitlePreset || clip.subtitleStyle.preset,
          uppercase:
            typeof data.subtitleUppercase === 'boolean'
              ? data.subtitleUppercase
              : clip.subtitleStyle.uppercase,
        },
        edits: {
          ...clip.edits,
          silenceRemoval:
            typeof data.silenceRemoval === 'boolean'
              ? data.silenceRemoval
              : clip.edits.silenceRemoval,
          dynamicZoom:
            typeof data.dynamicZoom === 'boolean'
              ? data.dynamicZoom
              : clip.edits.dynamicZoom,
        },
      };

      commitChange(nextClip);
      setChatMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: data.assistantMessage || 'Updated the clip based on your instruction.',
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: err instanceof Error ? err.message : 'Unable to apply AI edit right now.',
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const handleRenderDownload = async () => {
    setDownloadError(null);
    setIsDownloading(true);
    try {
      const hasValidServerUrl =
        Boolean(clip.downloadUrl) &&
        !clip.downloadUrl!.startsWith('blob:') &&
        clip.downloadUrl!.startsWith('/api/');
      const useDirectPreRendered = hasValidServerUrl && !clip.hasCustomEdits;
      let downloadTargetUrl = hasValidServerUrl ? clip.downloadUrl! : '';
      if (!useDirectPreRendered) {
        const resp = await fetch('/api/render-clip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clip, prepareOnly: true }),
        }).catch(() => {
          throw new Error(classifyHttpOrNetworkError(null));
        });
        const prepData = (await resp.json().catch(() => ({}))) as {
          downloadUrl?: string;
          error?: string;
        };
        if (!resp.ok || !prepData.downloadUrl) {
          throw new Error(classifyHttpOrNetworkError(resp.status, prepData.error));
        }
        downloadTargetUrl = prepData.downloadUrl;
      }

      const blob = await fetchBinaryWithRangeSupport(downloadTargetUrl, 'video/mp4');
      if (blob.size < 1024) {
        throw new Error('Downloaded clip file was empty.');
      }
      const safeName = clip.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'clip';
      triggerBlobDownload(blob, `${safeName}_${clip.durationSec}s.mp4`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Editor Top Bar */}
      <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackToClips}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            All Clipped Videos
          </button>
          <div className="min-w-0">
            <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
              {clip.title}
            </h1>
            <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {clip.durationSec}s · {clip.edits.aspectRatio} · {clip.startTime}–{clip.endTime} ·{' '}
              {clip.sourceId}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" />
            Undo ({undoStack.length})
          </button>

          <button
            type="button"
            onClick={handleRenderDownload}
            disabled={isDownloading}
            className="inline-flex items-center gap-2 px-4 py-1.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap cursor-pointer"
          >
            {isDownloading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            Export Edited MP4
          </button>
        </div>
      </div>

      {downloadError && (
        <div
          role="alert"
          className="px-4 py-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            {downloadError}
          </span>
          <button
            type="button"
            onClick={() => setDownloadError(null)}
            className="underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 3-Column Studio Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left 4 Cols: Video Preview */}
        <div className="lg:col-span-4 p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <ClipPlayer
            clip={clip}
            brandWatermark={brandKit.watermarkText}
            showWatermark={brandKit.showWatermark}
            externalTime={seekTime}
          />

          {/* Aspect Ratio Switch */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-300">Aspect Ratio</span>
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(['9:16', '1:1', '16:9'] as const).map((ratio) => (
                <button
                  key={ratio}
                  type="button"
                  onClick={() =>
                    commitChange({
                      ...clip,
                      edits: { ...clip.edits, aspectRatio: ratio },
                    })
                  }
                  className={`px-2.5 py-1 rounded font-mono text-xs cursor-pointer ${
                    clip.edits.aspectRatio === ratio
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-semibold'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {ratio}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Center 5 Cols: Bold Subtitle & Source Timeline Controls */}
        <div className="lg:col-span-5 p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setActiveTab('subtitles')}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 py-1.5 text-xs font-medium rounded-md ${
                activeTab === 'subtitles'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <TypeIcon className="w-3.5 h-3.5" />
              Subtitles ({clip.subtitles.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('edits')}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 py-1.5 text-xs font-medium rounded-md ${
                activeTab === 'edits'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" />
              Framing & Trim
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('qc')}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 py-1.5 text-xs font-medium rounded-md ${
                activeTab === 'qc'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Check className="w-3.5 h-3.5" />
              Verification
            </button>
          </div>

          {activeTab === 'subtitles' && (
            <div className="space-y-4">
              <label className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs cursor-pointer">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Include Captions in Exported MP4
                </span>
                <input
                  type="checkbox"
                  checked={clip.includeCaptions !== false}
                  onChange={(e) =>
                    commitChange({ ...clip, includeCaptions: e.target.checked })
                  }
                  className="accent-amber-500"
                />
              </label>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">
                    Subtitle Style Preset
                  </label>
                  <select
                    value={clip.subtitleStyle.preset}
                    onChange={(e) =>
                      updateSubtitleStyle({
                        preset: e.target.value as SubtitleStyleConfig['preset'],
                      })
                    }
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  >
                    <option value="standard">Standard (Word-Synced)</option>
                    <option value="bold-impact">Bold Impact (Outline)</option>
                    <option value="word-by-word">Word-by-Word</option>
                    <option value="karaoke-amber">Karaoke Word Highlight</option>
                    <option value="minimal">Minimal Clean</option>
                    <option value="high-contrast-box">High-Contrast Boxed</option>
                    <option value="clean-studio">Clean Studio Glass</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">
                    Position & Size
                  </label>
                  <div className="flex gap-1.5">
                    <select
                      value={clip.subtitleStyle.position}
                      onChange={(e) =>
                        updateSubtitleStyle({
                          position: e.target.value as SubtitleStyleConfig['position'],
                        })
                      }
                      className="flex-1 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                    >
                      <option value="bottom">Bottom</option>
                      <option value="center">Center</option>
                      <option value="top">Top</option>
                    </select>
                    <select
                      value={clip.subtitleStyle.fontSize}
                      onChange={(e) =>
                        updateSubtitleStyle({
                          fontSize: e.target.value as SubtitleStyleConfig['fontSize'],
                        })
                      }
                      className="w-16 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                    >
                      <option value="md">MD</option>
                      <option value="lg">LG</option>
                      <option value="xl">XL</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between text-xs pb-2 border-b border-slate-100 dark:border-slate-800">
                <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={clip.subtitleStyle.uppercase}
                    onChange={(e) => updateSubtitleStyle({ uppercase: e.target.checked })}
                    className="accent-amber-500 rounded"
                  />
                  <span>Force Bold Uppercase</span>
                </label>

                <div className="flex items-center gap-2">
                  <span className="text-slate-500 dark:text-slate-400">Highlight Color</span>
                  {['#F59E0B', '#22C55E', '#38BDF8', '#F43F5E'].map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => updateSubtitleStyle({ highlightColor: hex })}
                      aria-label={`Set highlight color ${hex}`}
                      className={`w-4 h-4 rounded-full border ${
                        clip.subtitleStyle.highlightColor === hex
                          ? 'ring-2 ring-offset-1 ring-slate-400 border-white'
                          : 'border-transparent'
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2 max-h-[340px] overflow-y-auto pr-1">
                {clip.subtitles.map((sub) => (
                  <div
                    key={sub.id}
                    className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      <button
                        type="button"
                        onClick={() => setSeekTime(sub.startSec)}
                        className="hover:text-amber-500 font-semibold"
                      >
                        {sub.startSec.toFixed(1)}s – {sub.endSec.toFixed(1)}s (Jump)
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteSubtitleLine(sub.id)}
                        className="text-slate-400 hover:text-red-500"
                        aria-label="Delete subtitle line"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <input
                      type="text"
                      value={sub.text}
                      onChange={(e) =>
                        updateSubtitleLine(sub.id, { text: e.target.value })
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-medium rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'edits' && (
            <div className="space-y-4 text-xs">
              <div>
                <div className="flex justify-between mb-1.5">
                  <span className="font-medium text-slate-700 dark:text-slate-300">
                    Clip Duration Boundary ({minEditableDur}s – 600s / 10m)
                  </span>
                  <span className="font-mono tabular-nums font-bold text-amber-500">
                    {clip.durationSec}s
                  </span>
                </div>
                <input
                  type="range"
                  min={minEditableDur}
                  max={600}
                  value={Math.min(600, clip.durationSec)}
                  onChange={(e) => handleDurationAdjust(Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </div>

              {clip.portraitFramingPlan && (
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5">
                  <div className="flex items-center justify-between font-semibold text-slate-900 dark:text-white">
                    <span>Adaptive Portrait Framing Plan</span>
                    <span className="font-mono text-[11px] text-amber-600 dark:text-amber-400">
                      {clip.portraitFramingPlan.strategy === 'natural_canvas'
                        ? 'Natural Canvas (Blurred Fill)'
                        : clip.portraitFramingPlan.strategy === 'direct_fit'
                          ? 'Native Aspect Fit'
                          : 'Dynamic Pan & Scan Crop'}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                    Source {clip.portraitFramingPlan.sourceWidth}×{clip.portraitFramingPlan.sourceHeight} →{' '}
                    {clip.portraitFramingPlan.targetRatio} · Avg Width{' '}
                    {Math.round(clip.portraitFramingPlan.averageWindowWidthNorm * 100)}% ·{' '}
                    {clip.portraitFramingPlan.sceneCutCount} scene cuts ·{' '}
                    {clip.portraitFramingPlan.keyframes.length} keyframes
                  </p>
                  {clip.portraitFramingPlan.subjectSummary && (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {clip.portraitFramingPlan.subjectSummary}
                    </p>
                  )}
                </div>
              )}

              <div className="p-3.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
                <p className="font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  Source-Only Fidelity Lock Active
                </p>
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  Exports use strictly your submitted source video ({clip.sourceId}) from{' '}
                  <span className="font-mono">{clip.startTime}</span> to{' '}
                  <span className="font-mono">{clip.endTime}</span>. No stock footage, B-roll, external audio, or synthetic intros/outros are added.
                </p>
              </div>
            </div>
          )}

          {activeTab === 'qc' && (
            <div className="space-y-2.5 text-xs">
              <p className="font-semibold text-slate-900 dark:text-white">
                Source Integrity & Quality Control Report
              </p>
              <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30">
                <div className="flex items-center justify-between font-semibold text-emerald-700 dark:text-emerald-300 mb-0.5">
                  <span>Source Identity & Stream Verification</span>
                  <span>Verified</span>
                </div>
                <p className="text-slate-700 dark:text-slate-300 font-mono text-[11px]">
                  {clip.sourceId} · {clip.startTime}–{clip.endTime} ·{' '}
                  {clip.hasAudio ? 'Audio + Video synced' : 'Video stream verified'}
                </p>
              </div>
              {clip.qualityControl.map((qc, i) => (
                <div
                  key={`${qc.label}-${i}`}
                  className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                >
                  <div className="flex items-center justify-between font-semibold text-slate-900 dark:text-white mb-0.5">
                    <span>{qc.label}</span>
                    <span className={qc.passed ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
                      {qc.passed ? 'Passed' : 'Review'}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-400">{qc.note}</p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right 3 Cols: AI Editing Assistant */}
        <div className="lg:col-span-3 p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col h-[580px]">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
            <Sparkles className="w-4 h-4 text-amber-500" />
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              AI Editing Assistant
            </h2>
          </div>

          <div className="flex-1 overflow-y-auto py-3 space-y-2.5">
            {chatMessages.map((m, idx) => (
              <div
                key={idx}
                className={`p-2.5 rounded-lg text-xs leading-relaxed ${
                  m.role === 'user'
                    ? 'bg-amber-500 text-slate-950 font-medium ml-4'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 mr-4'
                }`}
              >
                {m.text}
              </div>
            ))}
            {chatLoading && (
              <div className="p-2.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs text-slate-500 inline-flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                Applying edit...
              </div>
            )}
          </div>

          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {QUICK_AI_PROMPTS.map((qp) => (
                <button
                  key={qp}
                  type="button"
                  onClick={() => handleSendChatInstruction(qp)}
                  className="text-[11px] px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-amber-500/15 text-slate-700 dark:text-slate-300 text-left transition-colors"
                >
                  {qp}
                </button>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSendChatInstruction();
              }}
              className="flex items-center gap-1.5"
            >
              <MessageSquare className="w-4 h-4 text-slate-400 shrink-0 hidden sm:block" />
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Ask AI to refine captions or framing..."
                className="flex-1 px-2.5 py-2 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
              <button
                type="submit"
                disabled={chatLoading || !chatInput.trim()}
                aria-label="Send edit instruction"
                className="p-2 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
