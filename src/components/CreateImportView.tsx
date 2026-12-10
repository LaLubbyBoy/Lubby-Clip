import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  ClipboardPaste,
  Clock,
  Film,
  Link2,
  Loader2,
  Lock,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  UploadCloud,
  Wand2,
} from 'lucide-react';
import type {
  ClipDurationPresetId,
  IngestionJobState,
  IngestionStageStatus,
  SocialPlatform,
  SourcePlatform,
  VideoProject,
} from '../types';
import {
  uploadVideoFileResumable,
  type UploadedSourceMetadata,
} from '../utils/chunkedUpload';
import type { SubtitleStyleConfig } from '../types';

interface CreateImportViewProps {
  onProjectCreated: (project: VideoProject) => void;
  defaultPlatform: SocialPlatform;
  defaultSubtitlePreset?: SubtitleStyleConfig['preset'];
  existingProjectUrls?: string[];
  onBatchQueued?: (jobs: IngestionJobState[]) => void;
  pendingAutoUrl?: string | null;
  onConsumedPendingUrl?: () => void;
}

interface PlatformCapability {
  id: string;
  name: string;
  publicSupport: boolean;
  oauthConfigured: boolean;
  connected: boolean;
  supportsQuickToken?: boolean;
  accountName?: string;
  missingEnvVars: string[];
  statusNote?: string;
}

const CLIP_PREFS_STORAGE_KEY = 'lalubbyclipper_clip_prefs_v1';

const DURATION_PRESETS: Array<{
  id: Exclude<ClipDurationPresetId, 'custom'>;
  name: string;
  rangeText: string;
  min: number;
  max: number;
}> = [
  { id: 'short', name: 'Short Clips', rangeText: '30s – 1m 30s', min: 30, max: 90 },
  { id: 'medium', name: 'Medium Clips', rangeText: '1m – 3m', min: 60, max: 180 },
  { id: 'long', name: 'Long Clips', rangeText: '3m – 5m', min: 180, max: 300 },
  { id: 'extended', name: 'Extended Clips', rangeText: '5m – 10m', min: 300, max: 600 },
];

const PLATFORMS: SocialPlatform[] = [
  'TikTok',
  'Instagram Reels',
  'Facebook Reels',
  'LinkedIn',
  'X',
];

const DEFAULT_PIPELINE_STAGES: IngestionStageStatus[] = [
  { key: 'validating_link', label: 'Validating source', detail: 'Check URL syntax, video ID, and safety', status: 'pending' },
  { key: 'retrieving_source_video', label: 'Acquiring actual media', detail: 'Retrieve and verify real video & original audio', status: 'pending' },
  { key: 'extracting_audio', label: 'Extracting audio & scene cuts', detail: 'Extract 16 kHz audio, VFR cadence & shot cuts', status: 'pending' },
  { key: 'transcribing_content', label: 'Transcribing spoken audio', detail: 'Run verbatim speech-to-text transcription', status: 'pending' },
  { key: 'analyzing_content', label: 'Analysing video', detail: 'Evaluate speech, scenes, and narrative arc', status: 'pending' },
  { key: 'detecting_subjects', label: 'Detecting subjects & speakers', detail: 'Locate people, faces, objects & co-speakers', status: 'pending' },
  { key: 'tracking_motion', label: 'Tracking motion & audio context', detail: 'Align active speaker audio with motion keyframes', status: 'pending' },
  { key: 'identifying_moments', label: 'Selecting clips & word timestamps', detail: 'Generate clip selections & verbatim word timing', status: 'pending' },
  { key: 'calculating_portrait_framing', label: 'Calculating natural portrait framing', detail: 'Preserve scale & framing across shots', status: 'pending' },
  { key: 'generating_clips', label: 'Rendering clips with AV sync', detail: 'Cut exact non-overlapping segments with locked AV sync', status: 'pending' },
  { key: 'adding_subtitles', label: 'Burning word-synced captions', detail: 'Burn timed captions matching audio cadence', status: 'pending' },
  { key: 'validating_captions', label: 'Validating AV sync, captions & framing', detail: 'Verify stream drift, word sync & portrait bounds', status: 'pending' },
  { key: 'ready_for_download', label: 'Preparing downloads', detail: 'Package verified MP4 & batch ZIP exports', status: 'pending' },
];

type VerifiedSourceMeta = UploadedSourceMetadata;

function formatDurationLabel(sec: number): string {
  const whole = Math.max(0, Math.round(sec));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const CreateImportView: React.FC<CreateImportViewProps> = ({
  onProjectCreated,
  defaultPlatform,
  defaultSubtitlePreset,
  existingProjectUrls,
  onBatchQueued,
  pendingAutoUrl,
  onConsumedPendingUrl,
}) => {
  const [importMode, setImportMode] = useState<'url' | 'upload'>('url');
  const [urlInputMode, setUrlInputMode] = useState<'single' | 'batch'>('single');
  const [sourceUrl, setSourceUrl] = useState('');
  const [batchUrlText, setBatchUrlText] = useState('');
  const [skipBatchDuplicates, setSkipBatchDuplicates] = useState(true);
  const [isQueueingBatch, setIsQueueingBatch] = useState(false);
  const [title, setTitle] = useState('');

  const loadSavedClipPrefs = () => {
    try {
      const raw = localStorage.getItem(CLIP_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          targetClipCount?: number;
          durationPreset?: ClipDurationPresetId;
          customMinDuration?: number;
          customMaxDuration?: number;
        };
        const count = Number.isInteger(parsed.targetClipCount)
          ? Math.max(1, Math.min(40, parsed.targetClipCount!))
          : 10;
        const min = Number.isFinite(parsed.customMinDuration)
          ? Math.max(4, Math.min(598, Math.round(parsed.customMinDuration!)))
          : 30;
        const max = Number.isFinite(parsed.customMaxDuration)
          ? Math.max(min + 2, Math.min(600, Math.round(parsed.customMaxDuration!)))
          : 90;
        const preset: ClipDurationPresetId =
          parsed.durationPreset &&
          ['short', 'medium', 'long', 'extended', 'custom'].includes(parsed.durationPreset)
            ? parsed.durationPreset
            : 'short';
        return { count, preset, min, max };
      }
    } catch {
      // ignore storage errors
    }
    return { count: 10, preset: 'short' as ClipDurationPresetId, min: 30, max: 90 };
  };
  const initialPrefs = loadSavedClipPrefs();

  const [targetClipCount, setTargetClipCount] = useState(initialPrefs.count);
  const [allowRelaxedSelection, setAllowRelaxedSelection] = useState(false);
  const [durationPreset, setDurationPreset] = useState<ClipDurationPresetId>(initialPrefs.preset);
  const [customMinDuration, setCustomMinDuration] = useState(initialPrefs.min);
  const [customMaxDuration, setCustomMaxDuration] = useState(initialPrefs.max);
  const [targetPlatform, setTargetPlatform] = useState<SocialPlatform>(
    PLATFORMS.includes(defaultPlatform) ? defaultPlatform : 'TikTok'
  );
  const [preferredAspectRatio, setPreferredAspectRatio] = useState<'auto' | '9:16' | '16:9' | '1:1'>('auto');
  const [contentCategory, setContentCategory] = useState('Auto-detect');
  const [language, setLanguage] = useState('Auto (Original)');
  const [enableCaptions, setEnableCaptions] = useState(true);
  const [subtitleStylePreset, setSubtitleStylePreset] = useState<SubtitleStyleConfig['preset']>(
    defaultSubtitlePreset || 'bold-impact'
  );
  const [enableHighlightDetection, setEnableHighlightDetection] = useState(true);
  const [enableSpeakerDetection, setEnableSpeakerDetection] = useState(true);
  const [audienceNiche, setAudienceNiche] = useState('General Creators & Viewers');
  const [customInstructions, setCustomInstructions] = useState(
    'Extract standalone moments directly from the submitted source video with strong opening hooks and complete context.'
  );
  const [transcriptOrNotes, setTranscriptOrNotes] = useState('');

  // Upload state
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadDetail, setUploadDetail] = useState('');
  const [uploadStatus, setUploadStatus] = useState<'idle' | 'uploading' | 'done' | 'error'>('idle');
  const [uploadedFileMeta, setUploadedFileMeta] = useState<VerifiedSourceMeta | null>(null);
  const lastFileRef = useRef<File | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Platform OAuth capability state
  const [platformCaps, setPlatformCaps] = useState<PlatformCapability[]>([]);
  const [showMetaTokenInput, setShowMetaTokenInput] = useState(false);
  const [metaTokenInput, setMetaTokenInput] = useState('');
  const [isSavingMetaToken, setIsSavingMetaToken] = useState(false);

  // Real Backend Job Pipeline state
  const [autoClipOnPaste, setAutoClipOnPaste] = useState(true);
  const [isRunningJob, setIsRunningJob] = useState(false);
  const [isCancellingJob, setIsCancellingJob] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);
  const [jobState, setJobState] = useState<IngestionJobState | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [missingCreds, setMissingCreds] = useState<string[]>([]);
  const [showUploadFallback, setShowUploadFallback] = useState(false);
  const [fallbackContext, setFallbackContext] = useState<{
    url: string;
    platform: SourcePlatform;
    durationSec?: number;
    title?: string;
    author?: string;
    thumbnailUrl?: string;
    errorCode?: string;
  } | null>(null);

  const ACTIVE_JOB_STORAGE_KEY = 'lalubby_active_job_id';

  const eventSourceRef = useRef<EventSource | null>(null);
  const sseReconnectTimerRef = useRef<number | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const isStartingRef = useRef<boolean>(false);
  const completedJobRef = useRef<string | null>(null);
  const consumedUrlRef = useRef<string | null>(null);
  const lastProgressFingerprintRef = useRef<string>('');
  const lastProgressAtRef = useRef<number>(Date.now());
  const consecutivePollFailuresRef = useRef<number>(0);

  const fetchPlatformStatus = async () => {
    try {
      const resp = await fetch('/api/auth/platforms');
      if (resp.ok) {
        const data = (await resp.json()) as { platforms?: PlatformCapability[] };
        if (data.platforms) setPlatformCaps(data.platforms);
      }
    } catch {
      // ignore
    }
  };

  const cleanupJobListeners = () => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    if (sseReconnectTimerRef.current) {
      window.clearTimeout(sseReconnectTimerRef.current);
      sseReconnectTimerRef.current = null;
    }
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const saveActiveJobId = (jobId: string) => {
    try {
      sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
      localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
    } catch {
      // ignore
    }
  };

  const clearSavedActiveJob = () => {
    try {
      sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
      localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const handleJobUpdate = (nextState: IngestionJobState) => {
    consecutivePollFailuresRef.current = 0;
    setConnectionNotice(null);
    setJobState(nextState);

    const activeStage = nextState.stages.find((s) => s.status === 'active');
    const fingerprint = `${nextState.status}|${nextState.currentStage}|${nextState.progressPct}|${activeStage?.detail || ''}|${nextState.updatedAt || ''}`;
    if (fingerprint !== lastProgressFingerprintRef.current) {
      lastProgressFingerprintRef.current = fingerprint;
      lastProgressAtRef.current = Date.now();
    }

    if (nextState.sourceMeta) {
      setUploadedFileMeta((prev) =>
        prev && prev.sourceId === nextState.sourceMeta?.sourceId
          ? prev
          : {
              uploadedFileKey: nextState.sourceMeta!.uploadedFileKey,
              uploadedStreamUrl: nextState.sourceMeta!.uploadedStreamUrl,
              sourceId: nextState.sourceMeta!.sourceId,
              thumbnailUrl: nextState.sourceMeta!.thumbnailUrl || '',
              durationSec: nextState.sourceMeta!.durationSec,
              hasAudio: nextState.sourceMeta!.hasAudio,
              fileName: nextState.sourceMeta!.title,
            }
      );
      if (nextState.sourceMeta.title) {
        setTitle((prev) => (prev.trim() ? prev : nextState.sourceMeta!.title));
      }
    }

    const isCompleted =
      nextState.status === 'completed' || nextState.currentStage === 'ready_for_download';

    if (isCompleted) {
      if (nextState.project && Array.isArray(nextState.project.clips) && nextState.project.clips.length > 0) {
        if (completedJobRef.current === nextState.jobId) return;
        completedJobRef.current = nextState.jobId;
        cleanupJobListeners();
        clearSavedActiveJob();
        setIsRunningJob(false);
        setIsCancellingJob(false);
        onProjectCreated(nextState.project);
      } else {
        void fetch(`/api/jobs/${encodeURIComponent(nextState.jobId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((fullState: IngestionJobState | null) => {
            if (fullState?.project && fullState.project.clips?.length > 0) {
              if (completedJobRef.current === fullState.jobId) return;
              completedJobRef.current = fullState.jobId;
              cleanupJobListeners();
              clearSavedActiveJob();
              setJobState(fullState);
              setIsRunningJob(false);
              setIsCancellingJob(false);
              onProjectCreated(fullState.project);
            }
          })
          .catch(() => {});
      }
      return;
    }

    if (nextState.status === 'cancelled') {
      cleanupJobListeners();
      clearSavedActiveJob();
      setIsRunningJob(false);
      setIsCancellingJob(false);
      setErrorMessage(nextState.error || 'Processing was cancelled.');
      return;
    }

    if (nextState.status === 'failed' || nextState.currentStage === 'error') {
      cleanupJobListeners();
      clearSavedActiveJob();
      setIsRunningJob(false);
      setIsCancellingJob(false);
      setErrorMessage(nextState.error || 'Failed to retrieve or clip video.');
      setMissingCreds(nextState.missingCredentials || []);
      setShowUploadFallback(true);

      const meta = nextState.resolvedMetadata;
      const preservedUrl = meta?.normalizedUrl || nextState.url || '';
      if (meta?.title) {
        setTitle((prev) => (prev.trim() ? prev : meta.title!));
      }
      if (meta?.description) {
        setTranscriptOrNotes((prev) => (prev.trim() ? prev : meta.description!.slice(0, 1500)));
      }
      if (preservedUrl && nextState.platform) {
        setFallbackContext({
          url: preservedUrl,
          platform: nextState.platform,
          durationSec: meta?.durationSec,
          title: meta?.title,
          author: meta?.author,
          thumbnailUrl: meta?.thumbnailUrl,
          errorCode: nextState.errorCode,
        });
      }
    }
  };

  const attachJobMonitors = (jobId: string) => {
    cleanupJobListeners();
    saveActiveJobId(jobId);
    lastProgressAtRef.current = Date.now();
    lastProgressFingerprintRef.current = '';
    consecutivePollFailuresRef.current = 0;

    let sseRetryDelayMs = 2000;
    let stopped = false;

    const stopAll = () => {
      stopped = true;
      cleanupJobListeners();
    };

    const pollOnce = async () => {
      if (stopped) return;
      try {
        const pResp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
        if (pResp.status === 404 || pResp.status === 410) {
          stopAll();
          clearSavedActiveJob();
          setIsRunningJob(false);
          setIsCancellingJob(false);
          setConnectionNotice(null);
          setErrorMessage('Previous clipping job is no longer active on the server. Click Start Clipping to run again.');
          return;
        }
        if (!pResp.ok) {
          consecutivePollFailuresRef.current++;
          if (consecutivePollFailuresRef.current >= 3) {
            setConnectionNotice(`Server returned HTTP ${pResp.status} while checking progress — retrying automatically...`);
          }
          return;
        }
        const state = (await pResp.json()) as IngestionJobState;
        handleJobUpdate(state);

        // Warn only if the backend has reported zero stage/progress changes for >10 minutes
        if (
          (state.status === 'queued' || state.status === 'processing') &&
          Date.now() - lastProgressAtRef.current > 10 * 60 * 1000
        ) {
          setConnectionNotice('No recent progress change from the server worker. You can keep waiting or click Cancel.');
        }
      } catch {
        consecutivePollFailuresRef.current++;
        if (consecutivePollFailuresRef.current >= 3) {
          setConnectionNotice('Connection temporarily interrupted — still checking server job status...');
        }
      }
    };

    const openSse = () => {
      if (stopped) return;
      try {
        const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
        eventSourceRef.current = es;

        es.onopen = () => {
          sseRetryDelayMs = 2000;
          setConnectionNotice(null);
        };

        es.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data) as IngestionJobState;
            sseRetryDelayMs = 2000;
            handleJobUpdate(parsed);
            if (
              parsed.status === 'completed' ||
              parsed.status === 'failed' ||
              parsed.status === 'cancelled'
            ) {
              stopped = true;
            }
          } catch {
            // ignore malformed SSE event
          }
        };

        es.onerror = () => {
          es.close();
          if (eventSourceRef.current === es) {
            eventSourceRef.current = null;
          }
          void pollOnce();
          if (!stopped && !sseReconnectTimerRef.current) {
            const delay = sseRetryDelayMs;
            sseRetryDelayMs = Math.min(15000, sseRetryDelayMs * 2);
            sseReconnectTimerRef.current = window.setTimeout(() => {
              sseReconnectTimerRef.current = null;
              openSse();
            }, delay);
          }
        };
      } catch {
        // SSE unsupported or blocked; polling fallback continues uninterrupted
      }
    };

    openSse();

    // Reliable HTTP polling keeps progress accurate even when reverse proxies buffer SSE
    pollTimerRef.current = window.setInterval(() => {
      void pollOnce();
    }, 2500);
  };

  const handleCancelJob = async () => {
    const activeJobId =
      jobState?.jobId ||
      sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY) ||
      localStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
    if (!activeJobId || isCancellingJob) return;
    setIsCancellingJob(true);
    try {
      const resp = await fetch(`/api/jobs/${encodeURIComponent(activeJobId)}/cancel`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (resp.ok) {
        const updated = (await resp.json()) as IngestionJobState;
        handleJobUpdate(updated);
      } else {
        cleanupJobListeners();
        clearSavedActiveJob();
        setIsRunningJob(false);
        setIsCancellingJob(false);
      }
    } catch {
      setIsCancellingJob(false);
    }
  };

  useEffect(() => {
    void fetchPlatformStatus();

    const recoverJob = async () => {
      try {
        let savedJobId: string | null = null;
        try {
          savedJobId =
            sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY) ||
            localStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
        } catch {
          // ignore
        }

        if (!savedJobId) {
          const listResp = await fetch('/api/jobs').catch(() => null);
          if (listResp && listResp.ok) {
            const listJson = (await listResp.json()) as {
              jobs?: Array<{ jobId: string; status: string; updatedAt: string }>;
            };
            const running = listJson.jobs?.find(
              (j) => j.status === 'queued' || j.status === 'processing'
            );
            if (running) savedJobId = running.jobId;
          }
        }

        if (!savedJobId) return;

        const r = await fetch(`/api/jobs/${encodeURIComponent(savedJobId)}`);
        if (!r.ok) {
          clearSavedActiveJob();
          return;
        }
        const savedState = (await r.json()) as IngestionJobState;
        setJobState(savedState);
        if (savedState.status === 'completed' && savedState.project?.clips?.length) {
          handleJobUpdate(savedState);
        } else if (
          savedState.status === 'failed' ||
          savedState.status === 'cancelled' ||
          savedState.currentStage === 'error'
        ) {
          handleJobUpdate(savedState);
        } else {
          setIsRunningJob(true);
          attachJobMonitors(savedJobId);
        }
      } catch {
        // leave recovery ready for manual retry
      }
    };

    void recoverJob();

    const handleOAuthMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (!origin.endsWith('.run.app') && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setErrorMessage(null);
        setShowMetaTokenInput(false);
        void fetchPlatformStatus();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        const msg =
          typeof event.data?.error === 'string' && event.data.error.trim()
            ? event.data.error
            : 'Platform sign-in was cancelled or could not be completed.';
        setErrorMessage(msg);
      }
    };
    window.addEventListener('message', handleOAuthMessage);
    return () => {
      window.removeEventListener('message', handleOAuthMessage);
      uploadAbortRef.current?.abort();
      cleanupJobListeners();
    };
  }, []);

  useEffect(() => {
    if (!isRunningJob) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunningJob]);

  useEffect(() => {
    if (pendingAutoUrl && consumedUrlRef.current !== pendingAutoUrl) {
      consumedUrlRef.current = pendingAutoUrl;
      setImportMode('url');
      setSourceUrl(pendingAutoUrl);
      setTitle('');
      onConsumedPendingUrl?.();
      void startIngestAndClipJob({ url: pendingAutoUrl });
    }
  }, [pendingAutoUrl]);

  const handleConnectPlatform = async (platformId: string) => {
    setErrorMessage(null);
    const popup = window.open('about:blank', 'oauth_popup', 'width=600,height=700');
    try {
      const resp = await fetch(`/api/auth/${encodeURIComponent(platformId)}/url`);
      const data = (await resp.json()) as { url?: string; error?: string };
      if (!resp.ok || !data.url) {
        popup?.close();
        setErrorMessage(data.error || 'OAuth credentials are not configured for this platform.');
        return;
      }
      if (!popup) {
        setErrorMessage('Please allow popups in your browser to connect your account.');
        return;
      }
      popup.location.href = data.url;
    } catch {
      popup?.close();
      setErrorMessage('Could not initiate platform sign-in.');
    }
  };

  const handleDisconnectPlatform = async (platformId: string) => {
    try {
      await fetch(`/api/auth/${encodeURIComponent(platformId)}/disconnect`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      await fetchPlatformStatus();
    } catch {
      setErrorMessage('Could not disconnect account.');
    }
  };

  const handlePasteFromClipboard = async () => {
    setErrorMessage(null);
    if (!navigator.clipboard?.readText) {
      urlInputRef.current?.focus();
      setErrorMessage('Clipboard access is unavailable in this browser. Paste your link directly into the URL field.');
      return;
    }
    try {
      const clipText = (await navigator.clipboard.readText()).trim();
      if (!clipText) {
        urlInputRef.current?.focus();
        setErrorMessage('Your clipboard is empty. Copy a video link and click Paste Link.');
        return;
      }
      setSourceUrl(clipText);
      setTitle('');
      setUploadedFileMeta(null);
      setUploadStatus('idle');
      setUploadProgress(0);
      setUploadDetail('');
      if (/^https?:\/\/\S+/i.test(clipText)) {
        if (autoClipOnPaste) {
          void startIngestAndClipJob({ url: clipText });
        }
      } else {
        urlInputRef.current?.focus();
      }
    } catch {
      urlInputRef.current?.focus();
      setErrorMessage('Browser blocked clipboard read permission. Click the URL box and press Ctrl+V / Cmd+V.');
    }
  };

  const handleSaveMetaToken = async () => {
    const trimmed = metaTokenInput.trim();
    if (!trimmed) {
      setErrorMessage('Paste a Facebook access token first.');
      return;
    }
    setIsSavingMetaToken(true);
    setErrorMessage(null);
    try {
      const resp = await fetch('/api/auth/meta/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ accessToken: trimmed }),
      });
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      if (!resp.ok) {
        setErrorMessage(data.error || 'Could not verify Facebook access token.');
        return;
      }
      setMetaTokenInput('');
      setShowMetaTokenInput(false);
      await fetchPlatformStatus();
    } catch {
      setErrorMessage('Could not save Facebook access token.');
    } finally {
      setIsSavingMetaToken(false);
    }
  };

  const startIngestAndClipJob = async (override?: { url?: string }) => {
    if (isStartingRef.current || isRunningJob) {
      return;
    }
    cleanupJobListeners();
    clearSavedActiveJob();
    completedJobRef.current = null;
    setErrorMessage(null);
    setMissingCreds([]);
    setShowUploadFallback(false);
    if (importMode === 'url' || Boolean(override?.url)) {
      setFallbackContext(null);
    }

    const effectiveUrl = (override?.url ?? sourceUrl).trim();

    if (importMode === 'url' && !override?.url && !effectiveUrl) {
      setErrorMessage('Paste a TikTok, X, social media, or direct video URL (.mp4, .mov, .webm) first.');
      return;
    }
    if (importMode === 'upload' && !override?.url && !uploadedFileMeta) {
      setErrorMessage('Please upload a playable video file first.');
      return;
    }

    if (customMaxDuration > 600 || customMinDuration > 600) {
      setErrorMessage('Maximum individual clip duration cannot exceed 600 seconds (10 minutes).');
      return;
    }
    const safeMinDur = Math.max(4, Math.min(598, Math.round(customMinDuration || 30)));
    const safeMaxDur = Math.max(safeMinDur, Math.min(600, Math.round(customMaxDuration || 90)));
    const safeClipCount = Math.max(1, Math.min(40, Math.round(targetClipCount || 10)));
    const sharedAiOptions = {
      targetClipCount: safeClipCount,
      requestedClipCount: safeClipCount,
      allowRelaxedSelection,
      durationPreset,
      minDurationSec: safeMinDur,
      maxDurationSec: safeMaxDur,
      targetPlatform,
      preferredAspectRatio: preferredAspectRatio === 'auto' ? undefined : preferredAspectRatio,
      contentCategory: contentCategory === 'Auto-detect' ? undefined : contentCategory,
      language: language === 'Auto (Original)' ? undefined : language,
      enableCaptions,
      subtitleStylePreset,
      enableHighlightDetection,
      enableSpeakerDetection,
      audienceNiche,
      customInstructions,
    };

    isStartingRef.current = true;
    setIsRunningJob(true);

    try {
      const useUploadedSource = !override?.url && Boolean(uploadedFileMeta) && importMode === 'upload';
      const bodyPayload = useUploadedSource
        ? {
            uploadedFileKey: uploadedFileMeta?.uploadedFileKey,
            uploadedStreamUrl: uploadedFileMeta?.uploadedStreamUrl,
            sourceId: uploadedFileMeta?.sourceId,
            durationSec: uploadedFileMeta?.durationSec,
            thumbnailUrl: uploadedFileMeta?.thumbnailUrl,
            title: title.trim() || uploadedFileMeta?.fileName.replace(/\.[^.]+$/, ''),
            url: fallbackContext?.url || undefined,
            sourcePlatform: (fallbackContext?.platform || 'Direct Upload') as SourcePlatform,
            ...sharedAiOptions,
            transcriptOrNotes: transcriptOrNotes.trim(),
          }
        : {
            url: effectiveUrl,
            title: title.trim() || undefined,
            ...sharedAiOptions,
            transcriptOrNotes,
          };

      const resp = await fetch('/api/ingest-and-clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(bodyPayload),
      });

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      const initialJob = (
        ct.includes('application/json') ? await resp.json().catch(() => ({})) : {}
      ) as IngestionJobState & { error?: string };
      if (!resp.ok || !initialJob.jobId) {
        if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
          throw new Error(`Server is temporarily unavailable (HTTP ${resp.status}). Please retry in a moment.`);
        }
        throw new Error(initialJob.error || `Could not start video clipping job (HTTP ${resp.status}).`);
      }

      setJobState(initialJob);
      attachJobMonitors(initialJob.jobId);
    } catch (err) {
      cleanupJobListeners();
      clearSavedActiveJob();
      setIsRunningJob(false);
      const msg =
        err instanceof TypeError
          ? 'Could not reach the backend server. Check your internet connection and click Start Clipping to retry.'
          : err instanceof Error
            ? err.message
            : 'Failed to start clipping.';
      setErrorMessage(msg);
      setShowUploadFallback(true);
    } finally {
      isStartingRef.current = false;
    }
  };

  const handleUrlPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').trim();
    if (/^https?:\/\/\S+/i.test(pasted)) {
      e.preventDefault();
      setSourceUrl(pasted);
      setTitle('');
      setUploadedFileMeta(null);
      setUploadStatus('idle');
      setUploadProgress(0);
      if (autoClipOnPaste) {
        void startIngestAndClipJob({ url: pasted });
      }
    }
  };

  const startFileUpload = async (file: File) => {
    uploadAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    uploadAbortRef.current = abortCtrl;

    lastFileRef.current = file;
    setErrorMessage(null);
    setMissingCreds([]);
    setShowUploadFallback(false);
    if (jobState?.status === 'failed' || jobState?.currentStage === 'error') {
      setJobState(null);
    }
    setUploadedFileMeta(null);
    setUploadStatus('uploading');
    setUploadProgress(1);
    setUploadDetail(`Preparing ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`);
    setImportMode('upload');
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^.]+$/, ''));
    }

    try {
      const res = await uploadVideoFileResumable(file, {
        signal: abortCtrl.signal,
        onProgress: (pct, detail) => {
          setUploadProgress(pct);
          setUploadDetail(detail);
        },
      });
      setUploadedFileMeta(res);
      setUploadStatus('done');
      setUploadProgress(100);
      setUploadDetail('Verified audio & frames ready for clipping.');
    } catch (err) {
      if (abortCtrl.signal.aborted) {
        setUploadStatus('error');
        setUploadDetail('Upload paused or cancelled. Click Resume / Retry Upload to continue.');
        setErrorMessage('Upload was interrupted before finishing. Click Resume / Retry Upload to continue from uploaded chunks.');
        return;
      }
      setUploadStatus('error');
      const msg = err instanceof Error ? err.message : 'Upload failed. Click Resume / Retry Upload to try again.';
      setUploadDetail(msg);
      setErrorMessage(msg);
    } finally {
      if (uploadAbortRef.current === abortCtrl) {
        uploadAbortRef.current = null;
      }
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) startFileUpload(file);
  };

  const parsedBatchUrls = (() => {
    const existingSet = new Set((existingProjectUrls || []).map((u) => u.trim()));
    const seen = new Set<string>();
    const results: string[] = [];
    for (const rawLine of batchUrlText.split(/\r?\n/)) {
      const cleaned = rawLine.trim();
      if (!cleaned || !/^https?:\/\/\S+/i.test(cleaned)) continue;
      if (skipBatchDuplicates && (existingSet.has(cleaned) || seen.has(cleaned))) continue;
      seen.add(cleaned);
      results.push(cleaned);
    }
    return results;
  })();

  const handleQueueBatchJobs = async () => {
    if (isQueueingBatch) return;
    if (parsedBatchUrls.length === 0) {
      setErrorMessage('Paste at least one valid video URL (one per line) to queue.');
      return;
    }
    if (customMaxDuration > 600 || customMinDuration > 600) {
      setErrorMessage('Maximum individual clip duration cannot exceed 600 seconds (10 minutes).');
      return;
    }
    setErrorMessage(null);
    setIsQueueingBatch(true);
    const safeMinDur = Math.max(4, Math.min(598, Math.round(customMinDuration || 30)));
    const safeMaxDur = Math.max(safeMinDur, Math.min(600, Math.round(customMaxDuration || 90)));
    const safeClipCount = Math.max(1, Math.min(40, Math.round(targetClipCount || 10)));
    try {
      const resp = await fetch('/api/ingest-and-clip/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          items: parsedBatchUrls.slice(0, 25).map((url) => ({ url })),
          sharedConfig: {
            targetClipCount: safeClipCount,
            requestedClipCount: safeClipCount,
            allowRelaxedSelection,
            durationPreset,
            minDurationSec: safeMinDur,
            maxDurationSec: safeMaxDur,
            targetPlatform,
            preferredAspectRatio: preferredAspectRatio === 'auto' ? undefined : preferredAspectRatio,
            contentCategory: contentCategory === 'Auto-detect' ? undefined : contentCategory,
            language: language === 'Auto (Original)' ? undefined : language,
            enableCaptions,
            subtitleStylePreset,
            enableHighlightDetection,
            enableSpeakerDetection,
            audienceNiche,
            customInstructions,
            transcriptOrNotes,
          },
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        jobs?: IngestionJobState[];
        error?: string;
      };
      if (!resp.ok || !Array.isArray(data.jobs)) {
        throw new Error(data.error || `Batch queueing failed (HTTP ${resp.status}).`);
      }
      setBatchUrlText('');
      if (onBatchQueued) {
        onBatchQueued(data.jobs);
      } else if (data.jobs[0]) {
        setJobState(data.jobs[0]);
        setIsRunningJob(true);
        attachJobMonitors(data.jobs[0].jobId);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to queue batch jobs.');
    } finally {
      setIsQueueingBatch(false);
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (importMode === 'url' && urlInputMode === 'batch') {
      await handleQueueBatchJobs();
      return;
    }
    await startIngestAndClipJob();
  };

  const stagesToRender = jobState?.stages || DEFAULT_PIPELINE_STAGES;
  const completedCount = stagesToRender.filter((s) => s.status === 'done').length;

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      {/* Header Intro */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Import Video Link Or Upload Source File
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400 max-w-2xl">
            Paste any TikTok, Twitch, X, Facebook, Instagram, Vimeo, or direct MP4/MOV/WEBM link—or upload a video file directly to generate verified short clips with preserved audio.
          </p>
        </div>

        {/* Mode Switcher */}
        <div className="inline-flex items-center p-1 rounded-lg bg-slate-100 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/60 shrink-0">
          <button
            type="button"
            onClick={() => {
              setImportMode('url');
              setErrorMessage(null);
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              importMode === 'url'
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Link2 className="w-3.5 h-3.5" />
            Social & Video Link
          </button>
          <button
            type="button"
            onClick={() => {
              setImportMode('upload');
              setErrorMessage(null);
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              importMode === 'upload'
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <UploadCloud className="w-3.5 h-3.5" />
            Upload Video File
          </button>
        </div>
      </div>

      {errorMessage && (
        (() => {
          const isUploadFallbackNotice =
            showUploadFallback &&
            importMode === 'url' &&
            (fallbackContext?.errorCode === 'MEDIA_ACCESS_RESTRICTED' ||
              fallbackContext?.errorCode === 'SOURCE_FILE_REQUIRED');

          return (
            <div
              role="alert"
              className={`px-4 py-3.5 rounded-xl border text-sm space-y-2.5 ${
                isUploadFallbackNotice
                  ? 'border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/30 text-amber-950 dark:text-amber-100'
                  : 'border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-300'
              }`}
            >
              <div className="flex items-start justify-between gap-4">
                <span className="inline-flex items-start gap-2">
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      isUploadFallbackNotice ? 'text-amber-600 dark:text-amber-400' : ''
                    }`}
                  />
                  <span className="space-y-1">
                    <span className="block">{errorMessage}</span>
                    {jobState?.errorDetail?.userAction && (
                      <span className="block text-xs opacity-90">
                        Next step: {jobState.errorDetail.userAction}
                      </span>
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setErrorMessage(null)}
                  className="text-xs font-medium underline shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>

              {isUploadFallbackNotice && fallbackContext?.title && (
                <div className="ml-6 p-2.5 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-amber-200 dark:border-amber-800/50 flex items-center gap-3">
                  {fallbackContext.thumbnailUrl && (
                    <img
                      src={fallbackContext.thumbnailUrl}
                      alt={fallbackContext.title}
                      className="w-20 h-12 rounded object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
                    />
                  )}
                  <div className="min-w-0 flex-1 text-xs">
                    <p className="font-semibold text-slate-900 dark:text-white truncate">
                      {fallbackContext.title}
                    </p>
                    <p className="text-slate-600 dark:text-slate-400 truncate">
                      {fallbackContext.platform}
                      {fallbackContext.author ? ` · ${fallbackContext.author}` : ''}
                      {fallbackContext.durationSec
                        ? ` · ${formatDurationLabel(fallbackContext.durationSec)}`
                        : ''}
                    </p>
                  </div>
                </div>
              )}

              {missingCreds.length > 0 && (
                <p className="text-xs font-mono text-red-700/90 dark:text-red-300/90 pl-6">
                  Missing server credentials: {missingCreds.join(', ')}
                </p>
              )}

              {showUploadFallback && importMode === 'url' && (
                <div className="pl-6 pt-0.5 flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setImportMode('upload');
                      setErrorMessage(null);
                      setJobState(null);
                      fileInputRef.current?.click();
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                  >
                    <UploadCloud className="w-3.5 h-3.5" />
                    Upload Video File Directly Instead
                  </button>
                  <span
                    className={`text-xs ${
                      isUploadFallbackNotice
                        ? 'text-amber-800/85 dark:text-amber-200/80'
                        : 'text-red-700/80 dark:text-red-300/80'
                    }`}
                  >
                    Your entered URL, resolved title, and clipping settings stay preserved.
                  </span>
                </div>
              )}
            </div>
          );
        })()
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.webm,.mkv"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) startFileUpload(f);
        }}
        className="hidden"
      />

      <form onSubmit={handleFormSubmit} className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 7 Cols: Video Ingestion & Source Verification */}
        <div className="lg:col-span-7 space-y-5">
          {importMode === 'url' ? (
            <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => setUrlInputMode('single')}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                        urlInputMode === 'single'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Single Video Link
                    </button>
                    <button
                      type="button"
                      onClick={() => setUrlInputMode('batch')}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                        urlInputMode === 'batch'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Multiple Video URLs
                    </button>
                  </div>

                  {urlInputMode === 'single' && (
                    <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={autoClipOnPaste}
                        onChange={(e) => setAutoClipOnPaste(e.target.checked)}
                        className="accent-amber-500 rounded"
                      />
                      <span>Auto-retrieve &amp; start clipping on paste</span>
                    </label>
                  )}
                </div>

                {urlInputMode === 'single' ? (
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      ref={urlInputRef}
                      id="social-url-input"
                      type="url"
                      value={sourceUrl}
                      onChange={(e) => setSourceUrl(e.target.value)}
                      onPaste={handleUrlPaste}
                      placeholder="Paste TikTok, Twitch, X, Facebook, Instagram, Vimeo, or .mp4/.mov/.webm link..."
                      className="flex-1 px-3.5 py-2.5 text-sm rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                    <button
                      type="button"
                      disabled={isRunningJob}
                      onClick={() => void handlePasteFromClipboard()}
                      className="px-3 py-2.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-55 transition-colors whitespace-nowrap shrink-0 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <ClipboardPaste className="w-3.5 h-3.5" />
                      Paste Link
                    </button>
                    <button
                      type="submit"
                      disabled={isRunningJob || !sourceUrl.trim()}
                      className="px-4 py-2.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-55 text-slate-950 transition-colors whitespace-nowrap shrink-0 inline-flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isRunningJob ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          Processing...
                        </>
                      ) : (
                        'Start Clipping'
                      )}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <textarea
                      rows={4}
                      value={batchUrlText}
                      onChange={(e) => setBatchUrlText(e.target.value)}
                      placeholder={'Paste multiple TikTok, X, Vimeo, or direct MP4/MOV/WEBM URLs (one per line):\nhttps://www.tiktok.com/@creator/video/...\nhttps://x.com/user/status/...\nhttps://example.com/video.mp4'}
                      className="w-full px-3.5 py-2.5 text-xs font-mono rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={skipBatchDuplicates}
                          onChange={(e) => setSkipBatchDuplicates(e.target.checked)}
                          className="accent-amber-500 rounded"
                        />
                        Skip duplicate URLs
                      </label>

                      <button
                        type="button"
                        disabled={parsedBatchUrls.length === 0 || isQueueingBatch}
                        onClick={() => void handleQueueBatchJobs()}
                        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 whitespace-nowrap cursor-pointer"
                      >
                        {isQueueingBatch ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Queueing...
                          </>
                        ) : (
                          `Queue ${Math.min(25, parsedBatchUrls.length)} Video URL${parsedBatchUrls.length === 1 ? '' : 's'}`
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Live Platform Adapter Capabilities & Optional OAuth Connections */}
              {platformCaps.length > 0 && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Backend Video Retrieval Adapters
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    {platformCaps.map((cap) => {
                      const isMeta = cap.id === 'meta';
                      const statusText = cap.statusNote
                        ? cap.statusNote
                        : cap.connected
                          ? cap.accountName
                            ? `Connected · ${cap.accountName}`
                            : 'Authorized OAuth connected'
                          : cap.publicSupport
                            ? 'Public stream adapter active'
                            : isMeta
                              ? cap.oauthConfigured
                                ? '1-click login or paste token'
                                : 'Paste a Facebook token to connect'
                              : cap.oauthConfigured
                                ? 'OAuth sign-in available'
                                : `Requires OAuth (${cap.missingEnvVars[0]})`;

                      return (
                        <div
                          key={cap.id}
                          className={`px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2 ${
                            isMeta && showMetaTokenInput ? 'sm:col-span-2' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="font-semibold text-slate-900 dark:text-white truncate">
                                {cap.name}
                              </p>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {statusText}
                              </p>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {cap.oauthConfigured && !cap.connected && cap.id !== 'x' && (
                                <button
                                  type="button"
                                  onClick={() => handleConnectPlatform(cap.id)}
                                  className="px-2.5 py-1 text-[11px] font-semibold rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 cursor-pointer"
                                >
                                  {isMeta ? 'Log in' : 'Connect'}
                                </button>
                              )}
                              {isMeta && cap.supportsQuickToken && !cap.connected && (
                                <button
                                  type="button"
                                  onClick={() => setShowMetaTokenInput((prev) => !prev)}
                                  className="px-2 py-1 text-[11px] font-medium rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  {showMetaTokenInput ? 'Close' : 'Use Token'}
                                </button>
                              )}
                              {cap.connected && cap.id !== 'x' && cap.accountName !== 'Environment Token' && (
                                <button
                                  type="button"
                                  onClick={() => handleDisconnectPlatform(cap.id)}
                                  className="px-2 py-0.5 text-[10px] font-medium rounded text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 cursor-pointer"
                                >
                                  Disconnect
                                </button>
                              )}
                              {!cap.oauthConfigured && !cap.publicSupport && !cap.supportsQuickToken && (
                                <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              )}
                              {(cap.connected || cap.publicSupport) && (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                              )}
                            </div>
                          </div>

                          {isMeta && showMetaTokenInput && !cap.connected && (
                            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
                              <div className="flex flex-col sm:flex-row gap-1.5">
                                <input
                                  type="password"
                                  value={metaTokenInput}
                                  onChange={(e) => setMetaTokenInput(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void handleSaveMetaToken();
                                    }
                                  }}
                                  placeholder="Paste Facebook Graph API access token..."
                                  className="flex-1 px-2.5 py-1.5 text-xs rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                                />
                                <button
                                  type="button"
                                  disabled={isSavingMetaToken || !metaTokenInput.trim()}
                                  onClick={() => void handleSaveMetaToken()}
                                  className="px-3 py-1.5 text-[11px] font-semibold rounded-md bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 shrink-0 cursor-pointer"
                                >
                                  {isSavingMetaToken ? 'Verifying...' : 'Save Token'}
                                </button>
                              </div>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                Quick option: copy a token from{' '}
                                <a
                                  href="https://developers.facebook.com/tools/explorer/"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="underline text-amber-600 dark:text-amber-400"
                                >
                                  Meta Graph API Explorer
                                </a>{' '}
                                and paste it here (verified server-side).
                              </p>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Retrieved Source Preview (when available during job) */}
              {jobState?.sourceMeta && (
                <div className="p-3.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-2">
                  <div className="flex items-center justify-between text-xs text-emerald-700 dark:text-emerald-300 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 shrink-0" />
                      Source Verified ({jobState.platform} · {formatDurationLabel(jobState.sourceMeta.durationSec)})
                    </span>
                    <span className="font-mono text-[11px]">{jobState.sourceMeta.sourceId}</span>
                  </div>
                  <video
                    src={jobState.sourceMeta.uploadedStreamUrl}
                    poster={jobState.sourceMeta.thumbnailUrl || undefined}
                    controls
                    preload="metadata"
                    className="w-full aspect-video rounded-md bg-black object-contain"
                  />
                </div>
              )}
            </div>
          ) : (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleDrop}
              className="p-6 rounded-xl bg-white dark:bg-slate-900 border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-amber-500/70 transition-colors text-center space-y-3"
            >
              {fallbackContext && (
                <div className="mb-2 px-3 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-left flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {fallbackContext.thumbnailUrl && (
                      <img
                        src={fallbackContext.thumbnailUrl}
                        alt={fallbackContext.title || fallbackContext.platform}
                        className="w-14 h-9 rounded object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
                      />
                    )}
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-900 dark:text-white truncate">
                        {fallbackContext.title || `Fallback upload for ${fallbackContext.platform}`}
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
                        {fallbackContext.platform}
                        {fallbackContext.author ? ` · ${fallbackContext.author}` : ''} · {fallbackContext.url}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setFallbackContext(null)}
                    className="text-[11px] font-medium underline text-slate-600 dark:text-slate-400 shrink-0 cursor-pointer"
                  >
                    Clear link
                  </button>
                </div>
              )}
              <div className="w-11 h-11 rounded-xl bg-amber-500/10 text-amber-500 flex items-center justify-center mx-auto">
                <UploadCloud className="w-6 h-6" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  Drag and drop your source video file here
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  MP4, MOV, WEBM or MKV up to 2GB · Real FFmpeg segment extraction & optional captions
                </p>
              </div>
              <div className="flex items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={uploadStatus === 'uploading'}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-950 hover:opacity-90 disabled:opacity-50 transition-opacity cursor-pointer"
                >
                  Browse Video File
                </button>
                {uploadStatus === 'uploading' && (
                  <button
                    type="button"
                    onClick={() => uploadAbortRef.current?.abort()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    Pause / Cancel
                  </button>
                )}
                {uploadStatus === 'error' && lastFileRef.current && (
                  <button
                    type="button"
                    onClick={() => lastFileRef.current && startFileUpload(lastFileRef.current)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-amber-500 text-amber-600 dark:text-amber-400 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Resume / Retry Upload
                  </button>
                )}
              </div>

              {uploadStatus !== 'idle' && (
                <div className="pt-3 text-left max-w-md mx-auto">
                  <div className="flex items-center justify-between text-xs mb-1 gap-2">
                    <span className="text-slate-700 dark:text-slate-300 truncate">
                      {uploadDetail || uploadedFileMeta?.fileName || lastFileRef.current?.name}
                    </span>
                    <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400 shrink-0">
                      {uploadProgress}%
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full transition-[width] duration-150 ${
                        uploadStatus === 'error' ? 'bg-red-500' : 'bg-amber-500'
                      }`}
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                  {uploadStatus === 'done' && uploadedFileMeta && (
                    <div className="mt-3 p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-2">
                      <p className="text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5 font-medium">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        Source verified ({formatDurationLabel(uploadedFileMeta.durationSec)} ·{' '}
                        {uploadedFileMeta.hasAudio ? 'Audio + Video synced' : 'Video stream verified'})
                      </p>
                      <p className="text-[11px] font-mono text-emerald-700/80 dark:text-emerald-300/80">
                        Source ID: {uploadedFileMeta.sourceId}
                      </p>
                      <video
                        src={uploadedFileMeta.uploadedStreamUrl}
                        poster={uploadedFileMeta.thumbnailUrl || undefined}
                        controls
                        preload="metadata"
                        className="w-full aspect-video rounded-md bg-black object-contain"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Project Details & Context */}
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Video Title / Episode Name (Optional)
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Auto-detected from source link or filename"
                  className="w-full px-3 py-2 text-sm rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Detected Duration
                </label>
                <div className="px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                  {uploadedFileMeta
                    ? formatDurationLabel(uploadedFileMeta.durationSec)
                    : jobState?.sourceMeta
                      ? formatDurationLabel(jobState.sourceMeta.durationSec)
                      : jobState?.resolvedMetadata?.durationSec && jobState.resolvedMetadata.durationSec > 0
                        ? formatDurationLabel(jobState.resolvedMetadata.durationSec)
                        : 'Auto-detected'}
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Transcript, Chapters, or Topic Context (Optional)
              </label>
              <textarea
                rows={3}
                value={transcriptOrNotes}
                onChange={(e) => setTranscriptOrNotes(e.target.value)}
                placeholder="Optional notes or timestamps to help guide moment selection from your source video..."
                className="w-full px-3 py-2 text-sm rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Custom AI Clipping Instructions
              </label>
              <textarea
                rows={2}
                value={customInstructions}
                onChange={(e) => setCustomInstructions(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
          </div>
        </div>

        {/* Right 5 Cols: Clipping Parameters & Real-Time Backend Stage Tracker */}
        <div className="lg:col-span-5 space-y-5">
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white inline-flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-amber-500" />
                Source Clipping Parameters
              </h2>
              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                Up to 40 valid clips
              </span>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-300">
                  Exact Number of Clips (1–40)
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={40}
                    step={1}
                    aria-label="Requested clip count"
                    value={targetClipCount}
                    onChange={(e) => {
                      const val = Math.round(Number(e.target.value));
                      if (Number.isFinite(val)) {
                        const clamped = Math.max(1, Math.min(40, val));
                        setTargetClipCount(clamped);
                        try {
                          localStorage.setItem(
                            CLIP_PREFS_STORAGE_KEY,
                            JSON.stringify({
                              targetClipCount: clamped,
                              durationPreset,
                              customMinDuration,
                              customMaxDuration,
                            })
                          );
                        } catch {
                          // ignore
                        }
                      }
                    }}
                    className="w-14 px-2 py-1 text-center font-mono tabular-nums font-bold text-amber-600 dark:text-amber-400 text-xs rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700"
                  />
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                    {targetClipCount === 1 ? 'clip' : 'clips'}
                  </span>
                </div>
              </div>
              <input
                type="range"
                min={1}
                max={40}
                step={1}
                aria-label="Slide to select 1 to 40 clips"
                value={targetClipCount}
                onChange={(e) => {
                  const clamped = Math.max(1, Math.min(40, Number(e.target.value)));
                  setTargetClipCount(clamped);
                  try {
                    localStorage.setItem(
                      CLIP_PREFS_STORAGE_KEY,
                      JSON.stringify({
                        targetClipCount: clamped,
                        durationPreset,
                        customMinDuration,
                        customMaxDuration,
                      })
                    );
                  } catch {
                    // ignore
                  }
                }}
                className="w-full accent-amber-500 cursor-pointer"
              />
              <div className="flex items-center justify-between gap-1.5">
                {[1, 10, 20, 30, 40].map((presetNum) => (
                  <button
                    key={presetNum}
                    type="button"
                    onClick={() => {
                      setTargetClipCount(presetNum);
                      try {
                        localStorage.setItem(
                          CLIP_PREFS_STORAGE_KEY,
                          JSON.stringify({
                            targetClipCount: presetNum,
                            durationPreset,
                            customMinDuration,
                            customMaxDuration,
                          })
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    className={`flex-1 py-1 text-[11px] font-mono tabular-nums rounded border transition-colors cursor-pointer ${
                      targetClipCount === presetNum
                        ? 'border-amber-500 bg-amber-500/15 text-amber-600 dark:text-amber-400 font-bold'
                        : 'border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    {presetNum}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={allowRelaxedSelection}
                  onChange={(e) => setAllowRelaxedSelection(e.target.checked)}
                  className="accent-amber-500 rounded"
                />
                <span>Allow shorter or relaxed segment criteria if video is short</span>
              </label>
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Clip Duration Range (up to 10 minutes)
                </span>
                <span className="text-[11px] font-mono tabular-nums text-amber-600 dark:text-amber-400">
                  {formatDurationLabel(customMinDuration)} – {formatDurationLabel(customMaxDuration)}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {DURATION_PRESETS.map((p) => {
                  const isActive = durationPreset === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => {
                        setDurationPreset(p.id);
                        setCustomMinDuration(p.min);
                        setCustomMaxDuration(p.max);
                        try {
                          localStorage.setItem(
                            CLIP_PREFS_STORAGE_KEY,
                            JSON.stringify({
                              targetClipCount,
                              durationPreset: p.id,
                              customMinDuration: p.min,
                              customMaxDuration: p.max,
                            })
                          );
                        } catch {
                          // ignore
                        }
                      }}
                      className={`px-3 py-2.5 text-xs rounded-lg border text-left transition-colors cursor-pointer ${
                        isActive
                          ? 'border-amber-500 bg-amber-500/15 ring-1 ring-amber-500/40 text-amber-700 dark:text-amber-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="font-semibold leading-tight">{p.name}</div>
                      <div className="text-[11px] font-mono tabular-nums opacity-85 mt-0.5">
                        {p.rangeText}
                      </div>
                    </button>
                  );
                })}
              </div>
              <div className="grid grid-cols-2 gap-2 mt-2 text-xs">
                <div>
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Min Duration (s)
                  </label>
                  <input
                    type="number"
                    min={4}
                    max={598}
                    value={customMinDuration}
                    onChange={(e) => {
                      const val = Math.max(4, Math.min(598, Math.round(Number(e.target.value) || 4)));
                      const nextMax = Math.max(val, Math.min(600, customMaxDuration));
                      setDurationPreset('custom');
                      setCustomMinDuration(val);
                      if (nextMax !== customMaxDuration) setCustomMaxDuration(nextMax);
                      try {
                        localStorage.setItem(
                          CLIP_PREFS_STORAGE_KEY,
                          JSON.stringify({
                            targetClipCount,
                            durationPreset: 'custom',
                            customMinDuration: val,
                            customMaxDuration: nextMax,
                          })
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    className="w-full px-2.5 py-1.5 font-mono tabular-nums rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                    Max Duration (s · max 600s)
                  </label>
                  <input
                    type="number"
                    min={6}
                    max={600}
                    value={customMaxDuration}
                    onChange={(e) => {
                      const val = Math.max(6, Math.min(600, Math.round(Number(e.target.value) || 90)));
                      const nextMin = Math.min(customMinDuration, val);
                      setDurationPreset('custom');
                      setCustomMaxDuration(val);
                      if (nextMin !== customMinDuration) setCustomMinDuration(nextMin);
                      try {
                        localStorage.setItem(
                          CLIP_PREFS_STORAGE_KEY,
                          JSON.stringify({
                            targetClipCount,
                            durationPreset: 'custom',
                            customMinDuration: nextMin,
                            customMaxDuration: val,
                          })
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    className="w-full px-2.5 py-1.5 font-mono tabular-nums rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            </div>

            <div>
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">
                Primary Platform Framing
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {PLATFORMS.map((plat) => (
                  <button
                    key={plat}
                    type="button"
                    onClick={() => setTargetPlatform(plat)}
                    className={`px-2.5 py-2 text-xs rounded-lg border transition-colors whitespace-nowrap truncate ${
                      targetPlatform === plat
                        ? 'border-amber-500 bg-amber-500/10 text-amber-600 dark:text-amber-400 font-semibold'
                        : 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    {plat}
                  </button>
                ))}
              </div>
            </div>

            {/* Extended AI Options */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Aspect Ratio
                </label>
                <select
                  value={preferredAspectRatio}
                  onChange={(e) =>
                    setPreferredAspectRatio(e.target.value as 'auto' | '9:16' | '16:9' | '1:1')
                  }
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                >
                  <option value="auto">Auto (Match Platform)</option>
                  <option value="9:16">9:16 Vertical</option>
                  <option value="16:9">16:9 Landscape</option>
                  <option value="1:1">1:1 Square</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Content Category
                </label>
                <select
                  value={contentCategory}
                  onChange={(e) => setContentCategory(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                >
                  <option value="Auto-detect">Auto-detect</option>
                  <option value="Podcast & Interview">Podcast &amp; Interview</option>
                  <option value="Education & Tutorial">Education &amp; Tutorial</option>
                  <option value="Gaming & Entertainment">Gaming &amp; Entertainment</option>
                  <option value="Business & Finance">Business &amp; Finance</option>
                  <option value="Tech & AI">Tech &amp; AI</option>
                  <option value="Sports & Commentary">Sports &amp; Commentary</option>
                  <option value="News & Opinion">News &amp; Opinion</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Spoken Language
                </label>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white"
                >
                  <option value="Auto (Original)">Auto (Original)</option>
                  <option value="English">English</option>
                  <option value="Spanish">Spanish</option>
                  <option value="French">French</option>
                  <option value="German">German</option>
                  <option value="Portuguese">Portuguese</option>
                  <option value="Japanese">Japanese</option>
                  <option value="Korean">Korean</option>
                  <option value="Hindi">Hindi</option>
                  <option value="Arabic">Arabic</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Subtitle Burn-In Preset
                </label>
                <select
                  value={subtitleStylePreset}
                  disabled={!enableCaptions}
                  onChange={(e) =>
                    setSubtitleStylePreset(e.target.value as SubtitleStyleConfig['preset'])
                  }
                  className="w-full px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white disabled:opacity-50"
                >
                  <option value="standard">Standard (Word-Synced)</option>
                  <option value="bold-impact">Bold Keywords (Outline)</option>
                  <option value="word-by-word">Word-by-Word</option>
                  <option value="karaoke-amber">Karaoke Highlight</option>
                  <option value="minimal">Minimal Clean</option>
                  <option value="high-contrast-box">High-Contrast Box</option>
                  <option value="clean-studio">Clean Studio Glass</option>
                </select>
              </div>
            </div>

            <div className="space-y-1.5 text-xs">
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-700 dark:text-slate-300">Burn-in synced captions</span>
                <input
                  type="checkbox"
                  checked={enableCaptions}
                  onChange={(e) => setEnableCaptions(e.target.checked)}
                  className="accent-amber-500 rounded"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-700 dark:text-slate-300">AI highlight &amp; hook detection</span>
                <input
                  type="checkbox"
                  checked={enableHighlightDetection}
                  onChange={(e) => setEnableHighlightDetection(e.target.checked)}
                  className="accent-amber-500 rounded"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-700 dark:text-slate-300">Speaker diarization &amp; attribution</span>
                <input
                  type="checkbox"
                  checked={enableSpeakerDetection}
                  onChange={(e) => setEnableSpeakerDetection(e.target.checked)}
                  className="accent-amber-500 rounded"
                />
              </label>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Target Audience Niche
              </label>
              <input
                type="text"
                value={audienceNiche}
                onChange={(e) => setAudienceNiche(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            {!(importMode === 'url' && urlInputMode === 'batch') && (
              <button
                type="submit"
                disabled={
                  isRunningJob ||
                  (importMode === 'url' ? !sourceUrl.trim() : !uploadedFileMeta)
                }
                className="w-full py-3 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-display font-bold text-sm transition-colors inline-flex items-center justify-center gap-2 shadow-sm cursor-pointer"
              >
                {isRunningJob ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    {stagesToRender.find((s) => s.status === 'active')?.label || 'Processing...'}
                  </>
                ) : (
                  <>
                    <Wand2 className="w-4 h-4" />
                    Start Clipping
                  </>
                )}
              </button>
            )}
          </div>

          {/* Genuine Backend Processing Stages */}
          <div className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5">
                <Film className="w-3.5 h-3.5 text-amber-500" />
                Live Video Ingestion &amp; Clipping Pipeline
              </h3>
              <div className="flex items-center gap-2">
                {jobState && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <Clock className="w-3 h-3" />
                    {(() => {
                      const diag = jobState.diagnostics;
                      const startMs = Date.parse(diag?.startedAt || jobState.createdAt || '') || nowMs;
                      const endMs =
                        jobState.status === 'completed' || jobState.status === 'failed' || jobState.status === 'cancelled'
                          ? Date.parse(jobState.completedAt || diag?.completedAt || jobState.updatedAt || '') || nowMs
                          : nowMs;
                      const elapsed =
                        diag?.totalDurationMs && (jobState.status === 'completed' || jobState.status === 'failed' || jobState.status === 'cancelled')
                          ? diag.totalDurationMs
                          : Math.max(0, endMs - startMs);
                      return elapsed < 1000
                        ? `${elapsed}ms`
                        : elapsed < 60000
                          ? `${(elapsed / 1000).toFixed(1)}s`
                          : `${Math.floor(elapsed / 60000)}m ${Math.round((elapsed % 60000) / 1000)}s`;
                    })()}
                  </span>
                )}
                {jobState?.lifecycleState && (
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    {jobState.lifecycleState}
                  </span>
                )}
                {typeof jobState?.progressPct === 'number' && (
                  <span className="text-xs font-mono tabular-nums text-amber-500 font-semibold">
                    {jobState.progressPct}%
                  </span>
                )}
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {completedCount}/{stagesToRender.length}
                </span>
                {isRunningJob && jobState?.jobId && (
                  <button
                    type="button"
                    onClick={handleCancelJob}
                    disabled={isCancellingJob}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border border-red-400/50 text-red-600 dark:text-red-300 hover:bg-red-500/10 disabled:opacity-50 cursor-pointer"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" />
                    {isCancellingJob ? 'Cancelling...' : 'Cancel'}
                  </button>
                )}
              </div>
            </div>

            {isRunningJob && typeof jobState?.progressPct === 'number' && (
              <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-amber-500 transition-[width] duration-300"
                  style={{ width: `${Math.max(3, jobState.progressPct)}%` }}
                />
              </div>
            )}

            {jobState?.pausedReason && jobState.status === 'queued' && (
              <div className="px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-800 dark:text-amber-300">
                {jobState.pausedReason}
              </div>
            )}

            {connectionNotice && (
              <div className="px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-700 dark:text-amber-300">
                {connectionNotice}
              </div>
            )}

            <div className="space-y-1.5 max-h-[360px] overflow-y-auto pr-1">
              {stagesToRender.map((stage) => {
                const isDone = stage.status === 'done';
                const isActive = stage.status === 'active';
                const isError = stage.status === 'error';
                const timing = jobState?.diagnostics?.stageTimings?.find((t) => t.stage === stage.key);
                const stageDurationMs = timing?.durationMs;
                return (
                  <div
                    key={stage.key}
                    className={`flex items-start gap-2.5 px-2.5 py-2 rounded-lg text-xs transition-colors ${
                      isActive
                        ? 'bg-amber-500/10 border border-amber-500/30 text-slate-900 dark:text-white'
                        : isError
                          ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                          : isDone
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <span className="pt-0.5 shrink-0">
                      {isActive ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-500" />
                      ) : isDone ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                      ) : isError ? (
                        <AlertTriangle className="w-3.5 h-3.5 text-red-500" />
                      ) : (
                        <Circle className="w-3.5 h-3.5 opacity-40" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-semibold leading-tight">{stage.label}</p>
                        {typeof stageDurationMs === 'number' && (
                          <span className="text-[10px] font-mono tabular-nums opacity-75 shrink-0">
                            {stageDurationMs < 1000
                              ? `${stageDurationMs}ms`
                              : `${(stageDurationMs / 1000).toFixed(1)}s`}
                          </span>
                        )}
                      </div>
                      {stage.detail && (
                        <p className="text-[11px] opacity-80 mt-0.5 break-words">{stage.detail}</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {jobState?.diagnostics && (
              <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowDiagnostics((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                >
                  {showDiagnostics ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  <Activity className="w-3 h-3" />
                  Pipeline Diagnostics
                </button>
                {showDiagnostics && (
                  <div className="mt-2 grid grid-cols-2 gap-1.5 text-[11px] font-mono tabular-nums">
                    <div className="px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                      FFmpeg: {Math.round(jobState.diagnostics.ffmpegTimeMs)}ms
                    </div>
                    <div className="px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                      Whisper: {Math.round(jobState.diagnostics.whisperTimeMs)}ms
                    </div>
                    <div className="px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                      Vision: {Math.round(jobState.diagnostics.visionTimeMs)}ms
                    </div>
                    <div className="px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                      Gemini: {jobState.diagnostics.geminiStatus} ({jobState.diagnostics.geminiRequests} req)
                    </div>
                    <div className="px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800 col-span-2">
                      Peak RSS: {jobState.diagnostics.peakRssMb} MB · Checkpoints: {jobState.diagnostics.resumedFromCheckpoints.length > 0 ? jobState.diagnostics.resumedFromCheckpoints.join(', ') : 'Fresh run'}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </form>
    </div>
  );
};
