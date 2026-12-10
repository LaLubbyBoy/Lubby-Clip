export type SocialPlatform =
  | 'TikTok'
  | 'Instagram Reels'
  | 'Facebook Reels'
  | 'LinkedIn'
  | 'X';

export type SourcePlatform =
  | 'TikTok'
  | 'Twitch'
  | 'Facebook'
  | 'Instagram'
  | 'X'
  | 'Vimeo'
  | 'Webpage'
  | 'Direct Upload'
  | 'Direct Video URL';

export type MomentType =
  | 'Surprising Information'
  | 'Strong Opinion'
  | 'Personal Story'
  | 'Useful Tutorial'
  | 'Funny Moment'
  | 'Emotional Moment'
  | 'Interesting Demonstration'
  | 'Controversial Discussion';

export interface WordTimestamp {
  word: string;
  startSec: number;
  endSec: number;
  index?: number;
  speaker?: string;
  confidence?: 'high' | 'uncertain';
}

export interface SubtitleSegment {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  highlightWords: string[];
  speaker?: string;
  uncertainCount?: number;
  words?: WordTimestamp[];
}

export interface PortraitTrackingKeyframe {
  tSec: number;
  centerXNorm: number;
  centerYNorm: number;
  windowWidthNorm: number;
  windowHeightNorm: number;
  subjectLabel: string;
  isSpeaking?: boolean;
  isSoundSource?: boolean;
  isSceneCut?: boolean;
  framingMode: 'dynamic_crop' | 'natural_canvas';
}

export interface PortraitFramingPlan {
  strategy: 'dynamic_crop' | 'natural_canvas' | 'direct_fit';
  sourceWidth: number;
  sourceHeight: number;
  targetRatio: '9:16' | '1:1' | '16:9';
  averageWindowWidthNorm: number;
  subjectSummary: string;
  sceneCutCount: number;
  keyframes: PortraitTrackingKeyframe[];
}

export interface HookVariation {
  style: 'Curiosity' | 'Surprise' | 'Question';
  text: string;
  score: number;
}

export interface ScoreBreakdown {
  hookStrength: number;
  retentionPotential: number;
  storyCompleteness: number;
  emotionalImpact: number;
  shareability: number;
  audienceRelevance: number;
  contentValue: number;
  visualAudioQuality: number;
}

export interface QualityCheckItem {
  label: string;
  passed: boolean;
  note: string;
}

export type SubtitlePresetId =
  | 'standard'
  | 'bold-impact'
  | 'karaoke-amber'
  | 'word-by-word'
  | 'minimal'
  | 'clean-studio'
  | 'high-contrast-box';

export interface SubtitleStyleConfig {
  preset: SubtitlePresetId;
  fontSize: 'md' | 'lg' | 'xl';
  position: 'bottom' | 'center' | 'top';
  uppercase: boolean;
  highlightColor: string;
}

export interface ClipEditsConfig {
  silenceRemoval: boolean;
  fillerWordRemoval: boolean;
  dynamicZoom: boolean;
  speakerTracking: boolean;
  aspectRatio: '9:16' | '1:1' | '16:9';
  bRollSuggestion: string;
  musicMood: string;
  hookRepositioned: boolean;
  loopEnding: boolean;
}

export interface ClipPerformance {
  views: number;
  avgWatchTimeSec: number;
  completionRate: number;
  shares: number;
  saves: number;
  publishedPlatform: SocialPlatform;
}

export interface GeneratedClip {
  id: string;
  projectId: string;
  rank: number;
  title: string;
  momentType: MomentType;
  startTime: string;
  endTime: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  overallScore: number;
  scoreBreakdown: ScoreBreakdown;
  storyStructure: {
    hook: string;
    context: string;
    mainContent: string;
    payoff: string;
  };
  activeHookIndex: number;
  hookVariations: HookVariation[];
  targetPlatform: SocialPlatform;
  caption: string;
  description: string;
  hashtags: string[];
  thumbnailText: string;
  callToAction: string;
  sharingTrigger: string;
  subtitles: SubtitleSegment[];
  subtitleStyle: SubtitleStyleConfig;
  edits: ClipEditsConfig;
  qualityControl: QualityCheckItem[];
  thumbnailUrl: string;
  sourceId: string;
  clipFileKey: string;
  clipVideoUrl: string;
  playbackUrl?: string;
  downloadUrl?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  renderStatus?: 'rendered' | 'failed';
  playbackValidationStatus?: 'validated' | 'failed';
  hasAudio: boolean;
  audioVerified?: boolean;
  audioCodec?: string;
  audioMeanVolumeDb?: number;
  captionsBurnedIn?: boolean;
  verifiedSourceIntegrity: boolean;
  includeCaptions?: boolean;
  hasCustomEdits?: boolean;
  sourceVideoUrl?: string;
  uploadedFileKey?: string;
  transcript?: string;
  words?: WordTimestamp[];
  portraitFramingPlan?: PortraitFramingPlan;
  selectionReason?: string;
  recommendedCaptionStyle?: SubtitleStyleConfig['preset'];
  performance?: ClipPerformance;
}

export type LocalWhisperModelId =
  | 'Xenova/whisper-tiny'
  | 'Xenova/whisper-base'
  | 'Xenova/whisper-small';

export interface LocalProcessingSettings {
  enableLocalTranscription: boolean;
  whisperModel: LocalWhisperModelId;
  enableLocalSubjectTracking: boolean;
  processingConcurrency: number;
  enableOptionalGeminiAnalysis: boolean;
  updatedAt?: string;
}

export interface SystemResourceStatus {
  totalRamMb: number;
  freeRamMb: number;
  availableRamMb: number;
  processRssMb: number;
  cpuCount: number;
  activeFfmpegEncode: number;
  activeFfmpegProbe: number;
  maxFfmpegEncode: number;
  maxFfmpegProbe: number;
  activeWhisperJobs: number;
  activeVisionJobs: number;
  loadedWhisperModel: string | null;
  loadedVisionModel: string | null;
}

export interface GeminiManagerStatus {
  apiKeyConfigured: boolean;
  enabled: boolean;
  activeRequests: number;
  queuedRequests: number;
  maxConcurrent: number;
  totalRequestsMade: number;
  cacheHits: number;
  totalInputTokensEstimated: number;
  pausedUntil: number | null;
  pauseReason: string | null;
  isDailyQuotaExhausted: boolean;
}

export interface VideoProject {
  id: string;
  sourceId: string;
  title: string;
  sourceUrl: string;
  sourcePlatform: SourcePlatform;
  durationSec: number;
  durationLabel: string;
  thumbnailUrl: string;
  uploadedFileKey?: string;
  uploadedStreamUrl?: string;
  hasAudio: boolean;
  topics: string[];
  speakers: string[];
  summary: string;
  createdAt: string;
  status: 'ready' | 'analyzing' | 'error';
  clips: GeneratedClip[];
  targetClipCount: number;
  requestedClipCount?: number;
  generatedClipCount?: number;
  clipCountWarning?: string;
  canRelaxSelection?: boolean;
  allowRelaxedSelection?: boolean;
  durationPreset?: ClipDurationPresetId;
  durationRange: { minSec: number; maxSec: number };
  analysisMode?: 'gemini' | 'local-fallback';
  geminiNotice?: string;
  unavailableAiFeatures?: string[];
}

export type ClipDurationPresetId = 'short' | 'medium' | 'long' | 'extended' | 'custom';

export type UrlClassification =
  | 'direct_video_url'
  | 'social_media_url'
  | 'webpage_url'
  | 'invalid_url'
  | 'unsupported_url';

export type IngestionStageKey =
  | 'validating_link'
  | 'identifying_platform'
  | 'accessing_video'
  | 'retrieving_source_video'
  | 'verifying_video'
  | 'preparing_video'
  | 'extracting_audio'
  | 'transcribing_content'
  | 'analyzing_content'
  | 'detecting_subjects'
  | 'tracking_motion'
  | 'analyzing_av_context'
  | 'identifying_moments'
  | 'generating_word_timestamps'
  | 'calculating_portrait_framing'
  | 'generating_clips'
  | 'generating_captions'
  | 'rendering_clips'
  | 'adding_subtitles'
  | 'validating_av_sync'
  | 'validating_captions'
  | 'validating_portrait_framing'
  | 'validating_playback'
  | 'ready_for_download'
  | 'error';

export interface IngestionStageStatus {
  key: IngestionStageKey;
  label: string;
  detail: string;
  status: 'pending' | 'active' | 'done' | 'error';
  updatedAt?: string;
}

export type JobLifecycleState =
  | 'QUEUED'
  | 'VALIDATING'
  | 'EXTRACTING_AUDIO'
  | 'TRANSCRIBING'
  | 'ANALYZING_VIDEO'
  | 'DETECTING_SUBJECTS'
  | 'TRACKING_MOTION'
  | 'ANALYZING_AUDIO_VISUAL_CONTEXT'
  | 'GENERATING_CLIP_SELECTIONS'
  | 'GENERATING_WORD_TIMESTAMPS'
  | 'CALCULATING_PORTRAIT_FRAMING'
  | 'GENERATING_CAPTIONS'
  | 'DOWNLOADING'
  | 'MERGING'
  | 'UPLOADING'
  | 'EXTRACTED'
  | 'EXTRACTING'
  | 'CLIPPING'
  | 'ANALYZING'
  | 'GENERATING_CLIPS'
  | 'RENDERING'
  | 'BURNING_CAPTIONS'
  | 'VALIDATING_AUDIO_VIDEO_SYNC'
  | 'VALIDATING_CAPTIONS'
  | 'VALIDATING_PORTRAIT_FRAMING'
  | 'VALIDATING_OUTPUTS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface JobClipRecordSummary {
  clipId: string;
  title: string;
  clipFileKey: string;
  playbackUrl: string;
  downloadUrl: string;
  fileSizeBytes: number;
  durationSec: number;
  hasAudio: boolean;
  renderStatus: 'rendered' | 'failed';
  playbackValidationStatus: 'validated' | 'failed';
}

export interface ResumableUploadSession {
  uploadId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
  bytesReceived: number;
  status: 'in_progress' | 'completed' | 'aborted';
  resumed?: boolean;
}

export interface PipelineStageErrorInfo {
  stage: IngestionStageKey;
  code: string;
  message: string;
  cause: string;
  temporary: boolean;
  retryable: boolean;
  canResume: boolean;
  userAction: string;
}

export interface StageDiagnosticEntry {
  stage: IngestionStageKey;
  label: string;
  status: 'pending' | 'active' | 'done' | 'error';
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  detail?: string;
}

export interface JobDiagnostics {
  jobId: string;
  sourceType: 'url' | 'upload';
  sourceDurationSec?: number;
  sourceFileSizeBytes?: number;
  workerStatus:
    | 'queued'
    | 'running'
    | 'waiting_resource'
    | 'retrying'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';
  startedAt?: string;
  completedAt?: string;
  totalDurationMs: number;
  ffmpegTimeMs: number;
  whisperTimeMs: number;
  visionTimeMs: number;
  geminiRequests: number;
  geminiCacheHits: number;
  geminiEstimatedTokens: number;
  geminiStatus: 'unused' | 'ok' | 'disabled' | 'paused' | 'quota_exhausted' | 'high_demand';
  peakRssMb: number;
  lastAvailableRamMb: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  retryCount: number;
  resumedFromCheckpoints: string[];
  stageTimings: StageDiagnosticEntry[];
  errorDetail?: PipelineStageErrorInfo;
}

export interface IngestionJobState {
  jobId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
  lifecycleState: JobLifecycleState;
  url: string;
  classification?: UrlClassification;
  platform?: SourcePlatform;
  retrievalMethod?: string;
  sha256?: string;
  retryCount?: number;
  currentStage: IngestionStageKey;
  progressPct: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  requestedClipCount?: number;
  sourceId?: string;
  clipRecords?: JobClipRecordSummary[];
  stages: IngestionStageStatus[];
  error?: string;
  errorCode?: string;
  errorDetail?: PipelineStageErrorInfo;
  pausedReason?: string;
  diagnostics?: JobDiagnostics;
  requiresAuth?: boolean;
  missingCredentials?: string[];
  project?: VideoProject;
  sourceMeta?: {
    sourceId: string;
    uploadedFileKey: string;
    uploadedStreamUrl: string;
    thumbnailUrl?: string;
    durationSec: number;
    hasAudio: boolean;
    title: string;
    author?: string;
  };
  resolvedMetadata?: {
    title?: string;
    author?: string;
    description?: string;
    durationSec?: number;
    normalizedUrl?: string;
    thumbnailUrl?: string;
  };
}

export interface OpenedLinkResult {
  url: string;
  classification: UrlClassification;
  platform: SourcePlatform;
  title: string;
  author: string;
  description: string;
  suggestedDurationSec: number;
  retrievalMethod?: string;
  sourceId?: string;
  thumbnailUrl?: string;
  uploadedFileKey?: string;
  uploadedStreamUrl?: string;
  hasAudio?: boolean;
  hasPlayableStream: boolean;
  requiresAuth?: boolean;
  missingCredentials?: string[];
  errorCode?: string;
  extractionError?: string;
}

export interface BrandKitConfig {
  brandName: string;
  primaryColor: string;
  accentColor: string;
  defaultSubtitlePreset: SubtitleStyleConfig['preset'];
  watermarkText: string;
  showWatermark: boolean;
  defaultPlatform: SocialPlatform;
}

export type ExportQualityPreset = 'original' | '1080p' | '720p' | '480p';

export interface AnalyzeRequestPayload {
  sourceId?: string;
  title: string;
  sourceUrl: string;
  sourcePlatform: SourcePlatform;
  durationSec: number;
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
  uploadedFileKey?: string;
  uploadedStreamUrl?: string;
  thumbnailUrl?: string;
}

export interface BatchExportStatus {
  exportId: string;
  projectId?: string;
  status: 'processing' | 'completed' | 'failed' | 'cancelled';
  total: number;
  processed: number;
  succeeded: number;
  failedClips: Array<{ id: string; title: string; reason: string }>;
  quality?: ExportQualityPreset;
  downloadUrl?: string;
  fileSizeBytes?: number;
  archiveName?: string;
  createdAt?: number;
  error?: string;
}

export type ScheduledPostStatus =
  | 'Scheduled'
  | 'Publishing'
  | 'Published'
  | 'Failed'
  | 'Cancelled';

export interface ScheduledPost {
  id: string;
  clipId: string;
  projectId: string;
  clipTitle: string;
  clipThumbnailUrl?: string;
  clipDurationSec: number;
  clipFileKey?: string;
  sourceId?: string;
  playbackUrl?: string;
  downloadUrl?: string;
  platform: SocialPlatform;
  scheduledDate: string;
  scheduledTime: string;
  timeZone: string;
  scheduledAtUtc: string;
  caption?: string;
  status: ScheduledPostStatus;
  dueReached?: boolean;
  manualActionRequired?: boolean;
  deliveryNote?: string;
  attemptCount: number;
  lastAttemptAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  cancelledAt?: string;
}

export interface PublishingCapability {
  platform: SocialPlatform;
  autoPublishSupported: boolean;
  reason: string;
}
