import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  Check,
  CheckSquare,
  ClipboardPaste,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileText,
  FolderArchive,
  Link2,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  BatchExportStatus,
  BrandKitConfig,
  GeneratedClip,
  VideoProject,
} from '../types';
import { ClipPlayer } from './ClipPlayer';
import {
  classifyHttpOrNetworkError,
  fetchBinaryWithRangeSupport,
  triggerBlobDownload,
} from '../utils/downloadHelper';

interface InlineCardVisualProps {
  clip: GeneratedClip;
  isPlaying: boolean;
  isAutoAdvance: boolean;
  isSelected: boolean;
  registerVideoRef?: (el: HTMLVideoElement | null) => void;
  onPlayStateChange: (playing: boolean) => void;
  onToggleSelect: (e: React.MouseEvent) => void;
  onEnded?: () => void;
}

const InlineCardVisual: React.FC<InlineCardVisualProps> = ({
  clip,
  isPlaying,
  isAutoAdvance,
  isSelected,
  registerVideoRef,
  onPlayStateChange,
  onToggleSelect,
  onEnded,
}) => {
  const [videoError, setVideoError] = useState<string | null>(null);
  const [loadedDuration, setLoadedDuration] = useState<number | null>(null);
  const [mutedByAutoplay, setMutedByAutoplay] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const usingExtractedClip = Boolean(clip.playbackUrl || clip.clipVideoUrl);
  const playbackSrc = clip.playbackUrl || clip.clipVideoUrl || clip.sourceVideoUrl || '';

  useEffect(() => {
    setVideoError(null);
    setMutedByAutoplay(false);
    const el = videoRef.current;
    if (el) {
      el.defaultMuted = false;
      el.muted = false;
      el.volume = 1;
    }
  }, [playbackSrc, clip.id]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !playbackSrc) return;

    if (isPlaying && el.paused) {
      if (!usingExtractedClip && el.currentTime < (clip.startSec || 0)) {
        el.currentTime = clip.startSec || 0;
      }
      el.defaultMuted = false;
      el.muted = false;
      el.volume = 1;
      el.play()
        .then(() => {
          setMutedByAutoplay(false);
        })
        .catch(() => {
          if (isAutoAdvance) {
            el.muted = true;
            setMutedByAutoplay(true);
            el.play().catch(() => {
              onPlayStateChange(false);
            });
          } else {
            onPlayStateChange(false);
          }
        });
    } else if (!isPlaying && !el.paused) {
      el.pause();
    }
  }, [isPlaying, isAutoAdvance, playbackSrc, usingExtractedClip, clip.startSec, onPlayStateChange]);

  const handleUnmuteInPlace = (e: React.MouseEvent) => {
    e.stopPropagation();
    const el = videoRef.current;
    if (!el) return;
    el.defaultMuted = false;
    el.muted = false;
    el.volume = 1;
    setMutedByAutoplay(false);
    if (el.paused) {
      el.play().catch(() => {});
    }
  };

  return (
    <div
      className="relative aspect-video bg-black overflow-hidden"
      onClick={(e) => e.stopPropagation()}
    >
      {playbackSrc && !videoError ? (
        <video
          ref={(el) => {
            videoRef.current = el;
            registerVideoRef?.(el);
            if (el && !mutedByAutoplay && el.paused) {
              el.defaultMuted = false;
            }
          }}
          controls
          playsInline
          preload="metadata"
          poster={clip.thumbnailUrl || undefined}
          src={playbackSrc}
          onLoadedMetadata={() => {
            const el = videoRef.current;
            if (!el) return;
            el.defaultMuted = false;
            if (!mutedByAutoplay) {
              el.muted = false;
              el.volume = 1;
            }
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setLoadedDuration(Math.round(el.duration));
            }
            if (!usingExtractedClip) {
              el.currentTime = clip.startSec || 0;
            }
          }}
          onVolumeChange={() => {
            const el = videoRef.current;
            if (!el) return;
            if (!el.muted && el.volume > 0 && mutedByAutoplay) {
              setMutedByAutoplay(false);
            }
          }}
          onPlay={() => onPlayStateChange(true)}
          onPause={() => onPlayStateChange(false)}
          onTimeUpdate={() => {
            const el = videoRef.current;
            if (!el || usingExtractedClip) return;
            const endBoundary = clip.endSec || (clip.startSec || 0) + (clip.durationSec || 30);
            if (el.currentTime >= endBoundary) {
              el.pause();
              el.currentTime = clip.startSec || 0;
              onEnded?.();
            }
          }}
          onEnded={() => {
            onPlayStateChange(false);
            onEnded?.();
          }}
          onError={() => {
            onPlayStateChange(false);
            setVideoError('Could not load clip video stream. Try refreshing or re-clipping.');
          }}
          className="w-full h-full object-contain bg-black"
        >
          Your browser does not support video playback.
        </video>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center text-xs text-red-300 bg-slate-950">
          <AlertTriangle className="w-5 h-5 text-red-400 mb-1.5" />
          <span>{videoError || 'Source video segment unavailable.'}</span>
        </div>
      )}

      {/* Checkbox Select Button */}
      <button
        type="button"
        onClick={onToggleSelect}
        aria-label={isSelected ? 'Deselect clip' : 'Select clip for batch download'}
        className={`absolute top-2.5 left-2.5 z-10 w-7 h-7 rounded-md flex items-center justify-center border transition-colors cursor-pointer ${
          isSelected
            ? 'bg-amber-500 border-amber-400 text-slate-950'
            : 'bg-black/65 border-white/25 text-white hover:bg-black/85'
        }`}
      >
        {isSelected ? <Check className="w-4 h-4 stroke-[3]" /> : null}
      </button>

      {/* Auto-muted unmute prompt if browser policy blocked unmuted auto-advance */}
      {isPlaying && mutedByAutoplay && clip.hasAudio && (
        <button
          type="button"
          onClick={handleUnmuteInPlace}
          className="absolute bottom-11 right-2.5 z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-bold shadow-md cursor-pointer"
        >
          <VolumeX className="w-3.5 h-3.5" />
          Tap to Unmute
        </button>
      )}

      {/* Score & Verified Badge */}
      <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1.5 pointer-events-none">
        {loadedDuration !== null && (
          <div className="px-1.5 py-0.5 rounded bg-black/75 text-white/90 text-[11px] font-mono tabular-nums">
            {loadedDuration}s
          </div>
        )}
        <div className="px-2 py-0.5 rounded bg-black/75 text-white text-xs font-mono tabular-nums font-semibold">
          {clip.overallScore}/100
        </div>
      </div>
    </div>
  );
};

interface ClipsGalleryViewProps {
  project: VideoProject;
  brandKit: BrandKitConfig;
  selectedClipIds: string[];
  onToggleSelectClip: (clipId: string) => void;
  onSelectAllClips: () => void;
  onClearSelection: () => void;
  onOpenEditor: (clip: GeneratedClip) => void;
  onScheduleClip?: (clip: GeneratedClip) => void;
  onUpdateClip: (clip: GeneratedClip) => void;
  onQuickPasteUrl: (url: string) => void;
  onBackToWorkspace?: () => void;
}

export const ClipsGalleryView: React.FC<ClipsGalleryViewProps> = ({
  project,
  brandKit,
  selectedClipIds,
  onToggleSelectClip,
  onSelectAllClips,
  onClearSelection,
  onOpenEditor,
  onScheduleClip,
  onUpdateClip,
  onQuickPasteUrl,
  onBackToWorkspace,
}) => {
  const [quickLinkInput, setQuickLinkInput] = useState('');
  const [activeClipId, setActiveClipId] = useState<string>(
    project.clips[0]?.id || ''
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'score' | 'duration' | 'timeline'>('score');
  const [platformFilter, setPlatformFilter] = useState<string>('All');

  const [mediaUnavailableNotice, setMediaUnavailableNotice] = useState<string | null>(null);
  const [downloadingClipId, setDownloadingClipId] = useState<string | null>(null);
  const [retryingClipId, setRetryingClipId] = useState<string | null>(null);
  const [playingCardId, setPlayingCardId] = useState<string | null>(null);
  const [autoPlayAll, setAutoPlayAll] = useState(false);
  const [batchStatus, setBatchStatus] = useState<string | null>(null);
  const [batchProgressPct, setBatchProgressPct] = useState<number | null>(null);
  const [batchWarning, setBatchWarning] = useState<string | null>(null);
  const [batchSuccess, setBatchSuccess] = useState<string | null>(null);
  const [lastFailedClipIds, setLastFailedClipIds] = useState<string[]>([]);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const batchExportingRef = useRef<boolean>(false);
  const lastCompletedBatchRef = useRef<{ signature: string; status: BatchExportStatus } | null>(null);
  const cardVideoRefs = useRef<Record<string, HTMLVideoElement | null>>({});

  const playCardFromUserGesture = (targetClip: GeneratedClip, allowMutedFallback = false) => {
    Object.entries(cardVideoRefs.current).forEach(([id, el]) => {
      if (id !== targetClip.id && el && !el.paused) {
        el.pause();
      }
    });
    const el = cardVideoRefs.current[targetClip.id];
    if (el) {
      const hasExtracted = Boolean(targetClip.playbackUrl || targetClip.clipVideoUrl);
      if (!hasExtracted && el.currentTime < (targetClip.startSec || 0)) {
        el.currentTime = targetClip.startSec || 0;
      }
      el.defaultMuted = false;
      el.muted = false;
      el.volume = 1;
      el.play().catch(() => {
        if (allowMutedFallback) {
          el.muted = true;
          el.play().catch(() => setPlayingCardId(null));
        }
      });
    }
    setActiveClipId(targetClip.id);
    setPlayingCardId(targetClip.id);
  };

  useEffect(() => {
    let cancelled = false;
    setMediaUnavailableNotice(null);
    if (!project?.clips?.length) return;
    void fetch('/api/projects/verify-availability', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadedFileKey: project.uploadedFileKey,
        clips: project.clips.map((c) => ({
          id: c.id,
          clipFileKey: c.clipFileKey,
        })),
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((res: { sourceAvailable?: boolean; missingClipIds?: string[] } | null) => {
        if (cancelled || !res) return;
        const missingCount = res.missingClipIds?.length || 0;
        if (missingCount > 0 && !res.sourceAvailable) {
          setMediaUnavailableNotice(
            `Temporary server video files for "${project.title}" were cleared after an earlier server restart. Re-import or re-upload the source video to regenerate playable clips.`
          );
        } else if (missingCount > 0 && res.sourceAvailable) {
          setMediaUnavailableNotice(
            `${missingCount} pre-rendered clip file(s) expired on temporary disk, but your original source video is still present—click Download to re-render cleanly.`
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project.id, project.uploadedFileKey, project.title, project.clips]);

  const filteredClips = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = project.clips.filter((c) => {
      if (platformFilter !== 'All' && c.targetPlatform !== platformFilter) {
        return false;
      }
      if (!q) return true;
      const inTitle = c.title.toLowerCase().includes(q);
      const inMoment = c.momentType.toLowerCase().includes(q);
      const inSubs = c.subtitles.some((s) => s.text.toLowerCase().includes(q));
      return inTitle || inMoment || inSubs;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'duration') return b.durationSec - a.durationSec;
      if (sortBy === 'timeline') return a.startSec - b.startSec;
      return b.overallScore - a.overallScore;
    });
  }, [project.clips, searchQuery, sortBy, platformFilter]);

  const activeClip = useMemo(() => {
    return (
      project.clips.find((c) => c.id === activeClipId) ||
      filteredClips[0] ||
      project.clips[0] ||
      null
    );
  }, [project.clips, activeClipId, filteredClips]);

  const allSelected =
    project.clips.length > 0 && selectedClipIds.length === project.clips.length;

  const handleDownloadSingleClip = async (clip: GeneratedClip) => {
    setDownloadError(null);
    setBatchSuccess(null);
    setDownloadingClipId(clip.id);
    try {
      const safeName = clip.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'clip';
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

      let blob: Blob;
      try {
        blob = await fetchBinaryWithRangeSupport(downloadTargetUrl, 'video/mp4');
      } catch (firstDlErr) {
        // If pre-rendered clip expired (404/410) but source still exists, try re-rendering once cleanly
        if (
          useDirectPreRendered &&
          firstDlErr instanceof Error &&
          (firstDlErr.message.includes('expired') || firstDlErr.message.includes('not found'))
        ) {
          const resp = await fetch('/api/render-clip', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clip: { ...clip, hasCustomEdits: true }, prepareOnly: true }),
          }).catch(() => {
            throw firstDlErr;
          });
          const prepData = (await resp.json().catch(() => ({}))) as {
            downloadUrl?: string;
            error?: string;
          };
          if (!resp.ok || !prepData.downloadUrl) {
            throw new Error(classifyHttpOrNetworkError(resp.status, prepData.error));
          }
          blob = await fetchBinaryWithRangeSupport(prepData.downloadUrl, 'video/mp4');
        } else {
          throw firstDlErr;
        }
      }

      if (blob.size < 1024) {
        throw new Error('Downloaded clip file was empty.');
      }
      triggerBlobDownload(blob, `${safeName}_${clip.durationSec}s.mp4`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingClipId(null);
    }
  };

  const handleBatchDownload = async (clipsToExport: GeneratedClip[], label: string) => {
    if (clipsToExport.length === 0 || batchExportingRef.current) return;
    if (clipsToExport.length === 1) {
      await handleDownloadSingleClip(clipsToExport[0]);
      return;
    }

    batchExportingRef.current = true;
    setDownloadError(null);
    setBatchWarning(null);
    setBatchSuccess(null);
    setLastFailedClipIds([]);
    setBatchProgressPct(0);

    const exportSignature = `${project.id}:${label}:${clipsToExport
      .map((c) => `${c.id}:${c.hasCustomEdits ? '1' : '0'}:${c.durationSec}`)
      .join(',')}`;

    try {
      let finalStatus: BatchExportStatus | null = null;
      const cached = lastCompletedBatchRef.current;
      if (cached && cached.signature === exportSignature && cached.status.downloadUrl) {
        finalStatus = cached.status;
      }

      if (!finalStatus) {
        setBatchStatus(`Starting ZIP archive for ${clipsToExport.length} verified clips...`);
        const startResp = await fetch('/api/export-batch/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: project.id,
            clips: clipsToExport,
            archiveName: `LALUBBY_${project.title.slice(0, 24)}_${label}`,
          }),
        }).catch(() => {
          throw new Error(classifyHttpOrNetworkError(null));
        });
        const startData = (await startResp.json().catch(() => ({}))) as BatchExportStatus & {
          error?: string;
        };
        if (!startResp.ok || !startData.exportId) {
          throw new Error(classifyHttpOrNetworkError(startResp.status, startData.error));
        }

        let lastChangeAt = Date.now();
        let lastProcessed = -1;
        let transientPollFailures = 0;

        while (true) {
          await new Promise((r) => setTimeout(r, 800));
          let stResp: Response;
          try {
            stResp = await fetch(`/api/export-batch/status/${encodeURIComponent(startData.exportId)}`);
          } catch {
            transientPollFailures++;
            if (transientPollFailures <= 5) {
              setBatchStatus('Connection temporarily interrupted — retrying ZIP status check...');
              continue;
            }
            throw new Error(classifyHttpOrNetworkError(null));
          }

          const stData = (await stResp.json().catch(() => ({}))) as BatchExportStatus & {
            error?: string;
          };
          if (!stResp.ok) {
            if (stResp.status >= 500 || stResp.status === 429) {
              transientPollFailures++;
              if (transientPollFailures <= 5 && Date.now() - lastChangeAt < 5 * 60 * 1000) {
                continue;
              }
            }
            throw new Error(classifyHttpOrNetworkError(stResp.status, stData.error));
          }
          transientPollFailures = 0;

          if (stData.processed !== lastProcessed) {
            lastProcessed = stData.processed;
            lastChangeAt = Date.now();
          } else if (Date.now() - lastChangeAt > 5 * 60 * 1000) {
            throw new Error('Batch ZIP packaging stalled on the server. Click Download All to retry.');
          }

          const pct = stData.total > 0 ? Math.round((stData.processed / stData.total) * 70) : 0;
          setBatchProgressPct(pct);
          setBatchStatus(
            `Packaging clip ${Math.min(stData.processed + 1, stData.total)} of ${stData.total} into ZIP (${pct}%)...`
          );

          if (stData.status === 'completed' && stData.downloadUrl) {
            finalStatus = stData;
            lastCompletedBatchRef.current = { signature: exportSignature, status: stData };
            break;
          }
          if (stData.status === 'failed') {
            if (stData.failedClips?.length) {
              setLastFailedClipIds(stData.failedClips.map((f) => f.id));
            }
            throw new Error(stData.error || 'Batch ZIP packaging failed on the server.');
          }
        }
      }

      if (!finalStatus?.downloadUrl) {
        throw new Error('Batch ZIP export did not produce a valid download link.');
      }

      if (finalStatus.failedClips && finalStatus.failedClips.length > 0) {
        setLastFailedClipIds(finalStatus.failedClips.map((f) => f.id));
        const failedNames = finalStatus.failedClips.map((f) => `${f.title} (${f.reason})`).join('; ');
        setBatchWarning(
          `Packaged ${finalStatus.succeeded} valid clip(s). Skipped ${finalStatus.failedClips.length} unavailable clip(s): ${failedNames}`
        );
      }

      setBatchStatus(`Downloading ZIP (${finalStatus.succeeded} MP4 clips)...`);
      let blob: Blob;
      try {
        blob = await fetchBinaryWithRangeSupport(
          finalStatus.downloadUrl,
          'application/zip',
          (loaded, total) => {
            const dlPct = total > 0 ? 70 + Math.round((loaded / total) * 30) : 85;
            const mbLoaded = (loaded / (1024 * 1024)).toFixed(1);
            const mbTotal = (total / (1024 * 1024)).toFixed(1);
            setBatchProgressPct(dlPct);
            setBatchStatus(`Downloading ZIP (${mbLoaded} MB / ${mbTotal} MB)...`);
          }
        );
      } catch (zipErr) {
        if (
          zipErr instanceof Error &&
          (zipErr.message.includes('expired') || zipErr.message.includes('not found'))
        ) {
          lastCompletedBatchRef.current = null;
        }
        throw zipErr;
      }

      if (blob.size < 64) {
        throw new Error('Generated ZIP archive was empty.');
      }
      const zipFilename = `LALUBBYCLIPPER_${label}_${finalStatus.succeeded}_clips.zip`;
      triggerBlobDownload(blob, zipFilename);
      setBatchSuccess(`Downloaded ${zipFilename} with ${finalStatus.succeeded} verified MP4 clip(s).`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Batch export failed.');
    } finally {
      batchExportingRef.current = false;
      setBatchStatus(null);
      setBatchProgressPct(null);
    }
  };

  const handleDownloadSrt = (clip: GeneratedClip) => {
    const formatTime = (sec: number) => {
      const clamped = Math.max(0, sec);
      const h = Math.floor(clamped / 3600);
      const m = Math.floor((clamped % 3600) / 60);
      const s = Math.floor(clamped % 60);
      const ms = Math.floor((clamped - Math.floor(clamped)) * 1000);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
    };
    const srt = clip.subtitles
      .map((s, i) => `${i + 1}\n${formatTime(s.startSec)} --> ${formatTime(s.endSec)}\n${s.text}\n`)
      .join('\n');
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, `${clip.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40)}.srt`);
  };

  const handleCopyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const handleRetrySingleClip = async (clip: GeneratedClip) => {
    setDownloadError(null);
    setRetryingClipId(clip.id);
    try {
      const resp = await fetch('/api/render-clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clip: { ...clip, hasCustomEdits: true },
          prepareOnly: true,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        clipFileKey?: string;
        playbackUrl?: string;
        downloadUrl?: string;
        error?: string;
      };
      if (!resp.ok || !data.playbackUrl) {
        throw new Error(classifyHttpOrNetworkError(resp.status, data.error));
      }
      onUpdateClip({
        ...clip,
        clipFileKey: data.clipFileKey || clip.clipFileKey,
        clipVideoUrl: data.playbackUrl,
        playbackUrl: data.playbackUrl,
        downloadUrl: data.downloadUrl || clip.downloadUrl,
        renderStatus: 'rendered',
        playbackValidationStatus: 'validated',
        hasCustomEdits: false,
      });
      setBatchSuccess(`Re-rendered "${clip.title}" with verified audio & captions.`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Failed to retry clip rendering.');
    } finally {
      setRetryingClipId(null);
    }
  };

  const handleQuickPasteFromClipboard = async () => {
    setDownloadError(null);
    if (!navigator.clipboard?.readText) {
      setDownloadError('Clipboard read unavailable. Paste the link directly into the box.');
      return;
    }
    try {
      const clipText = (await navigator.clipboard.readText()).trim();
      if (/^https?:\/\/\S+/i.test(clipText)) {
        onQuickPasteUrl(clipText);
        setQuickLinkInput('');
      } else if (clipText) {
        setQuickLinkInput(clipText);
      }
    } catch {
      setDownloadError('Clipboard permission denied. Paste your link directly into the box.');
    }
  };

  if (project.clips.length === 0) {
    return (
      <div className="max-w-3xl mx-auto py-16 text-center space-y-3">
        <p className="text-lg font-semibold text-slate-900 dark:text-white">
          No verified clipped videos generated for this project yet.
        </p>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Use Create & Import to upload a video file or paste an accessible video link.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Quick Paste Accessible Video Link Bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = quickLinkInput.trim();
          if (trimmed && /^https?:\/\//i.test(trimmed)) {
            onQuickPasteUrl(trimmed);
            setQuickLinkInput('');
          }
        }}
        className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5"
      >
        <div className="flex items-center gap-2 flex-1 min-w-0 px-2">
          <Link2 className="w-4 h-4 text-amber-500 shrink-0" />
          <input
            type="url"
            value={quickLinkInput}
            onChange={(e) => setQuickLinkInput(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text').trim();
              if (/^https?:\/\/\S+/i.test(pasted)) {
                e.preventDefault();
                onQuickPasteUrl(pasted);
                setQuickLinkInput('');
              }
            }}
            placeholder="Paste a TikTok, Twitch, X, Vimeo link or direct video URL (.mp4, .mov, .webm)..."
            aria-label="Paste video link to open and clip"
            className="w-full py-1.5 text-xs sm:text-sm bg-transparent text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={() => void handleQuickPasteFromClipboard()}
          className="px-3 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 inline-flex items-center justify-center gap-1.5 cursor-pointer"
        >
          <ClipboardPaste className="w-3.5 h-3.5" />
          Paste Link
        </button>
        <button
          type="submit"
          disabled={!/^https?:\/\/\S+/i.test(quickLinkInput.trim())}
          className="px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          Open Link & Clip
        </button>
      </form>

      {/* Results Page Heading + Original Source Details + Batch Download Controls */}
      <div className="p-4 sm:p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white">
              Your Clips Are Ready!
            </h1>
            <span className="px-2.5 py-0.5 text-xs font-mono font-bold rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
              {project.generatedClipCount ?? project.clips.length} of{' '}
              {project.requestedClipCount ?? project.targetClipCount} requested
            </span>
          </div>

          <p className="text-sm font-medium text-slate-800 dark:text-slate-200 truncate">
            {project.title}
          </p>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>{project.sourcePlatform}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{project.durationLabel} source</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 font-mono text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="w-3.5 h-3.5" />
              {project.sourceId}
            </span>
            {project.sourceUrl && /^https?:\/\//i.test(project.sourceUrl) && (
              <>
                <span aria-hidden="true">·</span>
                <a
                  href={project.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 hover:underline font-medium"
                >
                  <ExternalLink className="w-3 h-3" />
                  Open Source
                </a>
              </>
            )}
          </div>
        </div>

        {/* Workspace Return + Batch Download Controls */}
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {onBackToWorkspace && (
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Workspace
            </button>
          )}

          <button
            type="button"
            onClick={allSelected ? onClearSelection : onSelectAllClips}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {allSelected ? (
              <CheckSquare className="w-3.5 h-3.5 text-amber-500" />
            ) : (
              <Square className="w-3.5 h-3.5" />
            )}
            {allSelected ? 'Deselect All' : `Select All (${project.clips.length})`}
          </button>

          <button
            type="button"
            disabled={selectedClipIds.length === 0 || Boolean(batchStatus)}
            onClick={() =>
              handleBatchDownload(
                project.clips.filter((c) => selectedClipIds.includes(c.id)),
                'selected'
              )
            }
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border border-amber-500/70 bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-45 text-amber-700 dark:text-amber-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Download Selected ({selectedClipIds.length})
          </button>

          <button
            type="button"
            disabled={Boolean(batchStatus)}
            onClick={() => handleBatchDownload(project.clips, 'all_clips')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-slate-950 transition-colors whitespace-nowrap shrink-0 shadow-xs cursor-pointer"
          >
            {batchStatus ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FolderArchive className="w-3.5 h-3.5" />
            )}
            Download All Clipped Videos ({project.clips.length})
          </button>
        </div>
      </div>

      {mediaUnavailableNotice && (
        <div
          role="status"
          className="px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>{mediaUnavailableNotice}</span>
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {project.sourceUrl && /^https?:\/\//i.test(project.sourceUrl) ? (
              <button
                type="button"
                onClick={() => onQuickPasteUrl(project.sourceUrl)}
                className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer"
              >
                Re-Import Source Video
              </button>
            ) : onBackToWorkspace ? (
              <button
                type="button"
                onClick={onBackToWorkspace}
                className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer"
              >
                Go to Import / Upload
              </button>
            ) : null}
          </div>
        </div>
      )}

      {project.analysisMode === 'local-fallback' && (
        <div
          role="status"
          className="px-4 py-3 rounded-lg bg-slate-100 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200 space-y-1"
        >
          <p className="font-semibold text-slate-900 dark:text-white">
            Processed in Local-First Mode{' '}
            <span className="font-normal text-slate-600 dark:text-slate-400">
              — Local speech transcription, subject tracking, captions, MP4 rendering, and ZIP export completed without Gemini.
            </span>
          </p>
          {project.geminiNotice && (
            <p className="text-amber-700 dark:text-amber-300">{project.geminiNotice}</p>
          )}
          {Array.isArray(project.unavailableAiFeatures) && project.unavailableAiFeatures.length > 0 && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Unavailable optional AI features: {project.unavailableAiFeatures.join(' · ')}
            </p>
          )}
        </div>
      )}

      {project.clipCountWarning && (
        <div className="px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>{project.clipCountWarning}</span>
          </span>
          {onBackToWorkspace && (
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold shrink-0 cursor-pointer"
            >
              Adjust Count / Relax Selection
            </button>
          )}
        </div>
      )}

      {(batchStatus || downloadError || batchWarning || batchSuccess) && (
        <div
          className={`px-4 py-3 rounded-lg text-xs font-medium space-y-2 ${
            downloadError
              ? 'bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
              : batchSuccess && !batchWarning && !batchStatus
                ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-200'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2">
              {batchStatus && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
              {downloadError || batchStatus || batchWarning || batchSuccess}
            </span>
            <div className="flex items-center gap-3 shrink-0">
              {lastFailedClipIds.length > 0 && !batchStatus && (
                <button
                  type="button"
                  onClick={() => {
                    const retryTargets = project.clips.filter((c) => lastFailedClipIds.includes(c.id));
                    if (retryTargets.length > 0) {
                      void handleBatchDownload(
                        retryTargets.map((c) => ({ ...c, hasCustomEdits: true })),
                        'retry_failed'
                      );
                    }
                  }}
                  className="px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer"
                >
                  Retry Failed Clips ({lastFailedClipIds.length})
                </button>
              )}
              {(downloadError || batchWarning || batchSuccess) && !batchStatus && (
                <button
                  type="button"
                  onClick={() => {
                    setDownloadError(null);
                    setBatchWarning(null);
                    setBatchSuccess(null);
                    setLastFailedClipIds([]);
                  }}
                  className="underline shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              )}
            </div>
          </div>
          {batchStatus && batchProgressPct !== null && (
            <div className="h-1.5 w-full rounded-full bg-amber-500/20 overflow-hidden">
              <div
                className="h-full bg-amber-500 transition-[width] duration-200"
                style={{ width: `${Math.max(4, batchProgressPct)}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Search, Platform Filter & Sort Strip */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search clips by title, topic, or spoken subtitle text..."
            className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (autoPlayAll || playingCardId) {
                setAutoPlayAll(false);
                setPlayingCardId(null);
              } else if (filteredClips[0]) {
                setAutoPlayAll(true);
                playCardFromUserGesture(filteredClips[0], true);
              }
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
              autoPlayAll || playingCardId
                ? 'border-amber-500 bg-amber-500/15 text-amber-600 dark:text-amber-400'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-amber-500/60'
            }`}
          >
            {autoPlayAll || playingCardId ? (
              <>
                <Pause className="w-3.5 h-3.5" />
                Stop Preview
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" />
                Play All Clips
              </>
            )}
          </button>

          <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            {['All', 'TikTok', 'Instagram Reels', 'Facebook Reels', 'LinkedIn', 'X'].map(
              (plat) => (
                <button
                  key={plat}
                  type="button"
                  onClick={() => setPlatformFilter(plat)}
                  className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap ${
                    platformFilter === plat
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-semibold shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {plat}
                </button>
              )
            )}
          </div>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'score' | 'duration' | 'timeline')}
            aria-label="Sort clipped videos"
            className="px-3 py-1.5 text-xs rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200"
          >
            <option value="score">Sort: Highest Viral Score</option>
            <option value="duration">Sort: Longest Duration</option>
            <option value="timeline">Sort: Video Timeline Order</option>
          </select>
        </div>
      </div>

      {/* Main Split: All Clipped Videos Grid (7 cols) + Active Player (5 cols) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
          {filteredClips.map((clip, clipIdx) => {
            const isSelected = selectedClipIds.includes(clip.id);
            const isActive = activeClip?.id === clip.id;
            const isDownloading = downloadingClipId === clip.id;
            const isCardPlaying = playingCardId === clip.id;

            return (
              <div
                key={clip.id}
                onClick={() => setActiveClipId(clip.id)}
                className={`rounded-xl bg-white dark:bg-slate-900 border transition-colors cursor-pointer overflow-hidden flex flex-col ${
                  isActive
                    ? 'border-amber-500 ring-1 ring-amber-500/40'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <InlineCardVisual
                  clip={clip}
                  isPlaying={isCardPlaying}
                  isAutoAdvance={autoPlayAll}
                  isSelected={isSelected}
                  registerVideoRef={(el) => {
                    cardVideoRefs.current[clip.id] = el;
                  }}
                  onToggleSelect={(e) => {
                    e.stopPropagation();
                    onToggleSelectClip(clip.id);
                  }}
                  onPlayStateChange={(playing) => {
                    if (playing) {
                      setActiveClipId(clip.id);
                      setPlayingCardId(clip.id);
                    } else if (playingCardId === clip.id) {
                      setPlayingCardId(null);
                    }
                  }}
                  onEnded={() => {
                    if (autoPlayAll) {
                      const nextClip = filteredClips[(clipIdx + 1) % filteredClips.length];
                      if (nextClip) {
                        setPlayingCardId(nextClip.id);
                        setActiveClipId(nextClip.id);
                      }
                    } else {
                      setPlayingCardId(null);
                    }
                  }}
                />

                {/* Card Body */}
                <div className="p-3.5 flex-1 flex flex-col justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      <span className="font-semibold text-amber-600 dark:text-amber-400">
                        #{clip.rank}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{clip.durationSec}s</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {clip.startTime}–{clip.endTime}
                      </span>
                    </div>

                    <h3 className="mt-1 text-sm font-semibold text-slate-900 dark:text-white leading-snug line-clamp-2">
                      {clip.title}
                    </h3>

                    {clip.selectionReason && (
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 line-clamp-2">
                        {clip.selectionReason}
                      </p>
                    )}

                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate inline-flex items-center gap-1">
                      <Volume2 className="w-3 h-3 shrink-0" />
                      <span>
                        {clip.momentType} · {clip.edits.aspectRatio} ·{' '}
                        {clip.captionsBurnedIn || (clip.subtitles?.length ?? 0) > 0
                          ? 'Captions Ready'
                          : 'No Speech'}
                      </span>
                    </p>
                  </div>

                  {/* Card Actions */}
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isCardPlaying) {
                          setAutoPlayAll(false);
                          setPlayingCardId(null);
                        } else {
                          playCardFromUserGesture(clip, false);
                        }
                      }}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-amber-500/60 bg-amber-500/10 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300 transition-colors whitespace-nowrap cursor-pointer"
                    >
                      {isCardPlaying ? (
                        <Pause className="w-3.5 h-3.5" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current" />
                      )}
                      {isCardPlaying ? 'Pause' : 'Play'}
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDownloadSingleClip(clip);
                      }}
                      disabled={isDownloading}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white transition-colors whitespace-nowrap cursor-pointer"
                    >
                      {isDownloading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      {isDownloading ? 'Rendering...' : 'MP4'}
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenEditor(clip);
                      }}
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      Edit
                    </button>

                    {onScheduleClip && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onScheduleClip(clip);
                        }}
                        aria-label="Schedule clip post"
                        className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <CalendarClock className="w-3.5 h-3.5 text-amber-500" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Right Sticky Live Player & Source Verification Inspector */}
        {activeClip && (
          <div className="xl:col-span-5 xl:sticky xl:top-20 space-y-4 p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="min-w-0">
                <p className="text-xs font-mono tabular-nums text-amber-600 dark:text-amber-400 font-semibold">
                  Clip #{activeClip.rank} · Viral Score {activeClip.overallScore}/100
                </p>
                <h2 className="text-base font-bold text-slate-900 dark:text-white truncate">
                  {activeClip.title}
                </h2>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onScheduleClip && (
                  <button
                    type="button"
                    onClick={() => onScheduleClip(activeClip)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer"
                  >
                    <CalendarClock className="w-3.5 h-3.5 text-amber-500" />
                    Schedule
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenEditor(activeClip)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Open Studio Editor
                </button>
              </div>
            </div>

            <ClipPlayer
              clip={activeClip}
              brandWatermark={brandKit.watermarkText}
              showWatermark={brandKit.showWatermark}
            />

            {(activeClip.selectionReason || activeClip.transcript) && (
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
                {activeClip.selectionReason && (
                  <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                    <strong className="text-slate-900 dark:text-white">Why Selected:</strong>{' '}
                    {activeClip.selectionReason}
                  </p>
                )}
                {activeClip.transcript && (
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
                    <strong className="text-slate-900 dark:text-slate-200">Verbatim Transcript:</strong>{' '}
                    “{activeClip.transcript}”
                  </p>
                )}
                {activeClip.recommendedCaptionStyle && (
                  <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    Suggested Ratio: {activeClip.edits.aspectRatio} · Recommended Caption Style: {activeClip.recommendedCaptionStyle}
                  </p>
                )}
              </div>
            )}

            {/* Hook Variations */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                  3 Opening Hook Variations
                </span>
                <span className="text-slate-500 dark:text-slate-400">Title & caption framing</span>
              </div>
              <div className="space-y-1.5">
                {activeClip.hookVariations.map((hook, idx) => (
                  <button
                    key={hook.style}
                    type="button"
                    onClick={() =>
                      onUpdateClip({ ...activeClip, activeHookIndex: idx })
                    }
                    className={`w-full text-left p-2.5 rounded-lg border text-xs transition-colors ${
                      activeClip.activeHookIndex === idx
                        ? 'border-amber-500 bg-amber-500/10 text-slate-900 dark:text-white'
                        : 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono text-[11px] mb-0.5">
                      <span className="font-semibold text-amber-600 dark:text-amber-400">
                        Hook {String.fromCharCode(65 + idx)} — {hook.style}
                      </span>
                      <span className="tabular-nums text-slate-500">{hook.score}/100</span>
                    </div>
                    <p className="leading-snug">{hook.text}</p>
                  </button>
                ))}
              </div>
            </div>

            {/* Complete Story Breakdown */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
              <p className="font-semibold text-slate-900 dark:text-white">
                Extracted Segment Summary
              </p>
              <div className="space-y-1.5 text-slate-600 dark:text-slate-400">
                <p>
                  <strong className="text-slate-900 dark:text-slate-200">Hook:</strong>{' '}
                  {activeClip.storyStructure.hook}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-slate-200">Context:</strong>{' '}
                  {activeClip.storyStructure.context}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-slate-200">Core:</strong>{' '}
                  {activeClip.storyStructure.mainContent}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-slate-200">Payoff:</strong>{' '}
                  {activeClip.storyStructure.payoff}
                </p>
              </div>
            </div>

            {/* 8-Dimension Weighted Scoring */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
              <p className="text-xs font-semibold text-slate-900 dark:text-white">
                8-Criteria Viral Quality Breakdown
              </p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                {[
                  { label: 'Hook Strength (20%)', val: activeClip.scoreBreakdown.hookStrength },
                  { label: 'Retention (20%)', val: activeClip.scoreBreakdown.retentionPotential },
                  { label: 'Story Arc (15%)', val: activeClip.scoreBreakdown.storyCompleteness },
                  { label: 'Emotion (10%)', val: activeClip.scoreBreakdown.emotionalImpact },
                  { label: 'Shareability (10%)', val: activeClip.scoreBreakdown.shareability },
                  { label: 'Relevance (10%)', val: activeClip.scoreBreakdown.audienceRelevance },
                  { label: 'Value (10%)', val: activeClip.scoreBreakdown.contentValue },
                  { label: 'Audio/Video (5%)', val: activeClip.scoreBreakdown.visualAudioQuality },
                ].map((metric) => (
                  <div key={metric.label}>
                    <div className="flex justify-between text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                      <span>{metric.label}</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-200">
                        {metric.val}
                      </span>
                    </div>
                    <div className="h-1 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-amber-500"
                        style={{ width: `${metric.val}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Publishing Caption, Description, Hashtags & Export Actions */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-900 dark:text-white">
                  Social Publishing Pack ({activeClip.targetPlatform})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    handleCopyText(
                      `${activeClip.title}\n\n${activeClip.caption}\n\n${activeClip.description}\n\n${activeClip.hashtags.join(' ')}`,
                      activeClip.id
                    )
                  }
                  className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline"
                >
                  {copiedId === activeClip.id ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy Pack
                    </>
                  )}
                </button>
              </div>
              <p className="text-xs font-medium text-slate-800 dark:text-slate-200 leading-relaxed">
                {activeClip.caption}
              </p>
              {activeClip.description && (
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  {activeClip.description}
                </p>
              )}
              {activeClip.hashtags.length > 0 && (
                <p className="text-xs text-amber-600/90 dark:text-amber-400/90 font-mono">
                  {activeClip.hashtags.join(' ')}
                </p>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleDownloadSingleClip(activeClip)}
                  disabled={downloadingClipId === activeClip.id}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-bold rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-950 hover:opacity-90 transition-opacity cursor-pointer"
                >
                  {downloadingClipId === activeClip.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  Download Verified MP4
                </button>
                <button
                  type="button"
                  onClick={() => handleRetrySingleClip(activeClip)}
                  disabled={retryingClipId === activeClip.id}
                  title="Re-render clip audio, framing & subtitles"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {retryingClipId === activeClip.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="w-3.5 h-3.5" />
                  )}
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadSrt(activeClip)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  .SRT
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
