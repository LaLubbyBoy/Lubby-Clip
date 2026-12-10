import type { BrandKitConfig, VideoProject } from '../types';

export const CREATOR_AVATAR_URL =
  '/src/assets/images/avatar_creator_profile_1795957227355.jpg';

// Mandatory Source-Only Rule: Never seed fake or static-image clips.
export const SEED_PROJECTS: VideoProject[] = [];

export const DEFAULT_BRAND_KIT: BrandKitConfig = {
  brandName: 'LALUBBYCLIPPER Studio',
  primaryColor: '#0F172A',
  accentColor: '#F59E0B',
  defaultSubtitlePreset: 'bold-impact',
  watermarkText: '@lalubbyclips',
  showWatermark: false,
  defaultPlatform: 'TikTok',
};

export const TWELVE_WORKFLOW_STEPS = [
  { step: 1, title: 'Analyze Entire Video', detail: 'Audio, visual scenes, speakers, topics & full context' },
  { step: 2, title: 'Detect Viral Moments', detail: 'Surprises, stories, opinions, tutorials & reactions' },
  { step: 3, title: 'Score 8 Dimensions', detail: 'Hook 20%, Retention 20%, Story 15%, Emotion, Shares & more' },
  { step: 4, title: 'Find Strongest Hook', detail: 'Generates Curiosity, Surprise & Question openings' },
  { step: 5, title: 'Extract Complete Story', detail: 'Hook -> Context -> Main Content -> Payoff' },
  { step: 6, title: 'Calibrate Clip Length', detail: 'Fits 30s–90s without losing essential meaning' },
  { step: 7, title: 'Verify Source Integrity', detail: 'Extracts exact source frames & audio via FFmpeg' },
  { step: 8, title: 'Optimize For Platform', detail: '9:16 vertical, 1:1 square & mobile UI safe zones' },
  { step: 9, title: 'Bold Synced Subtitles', detail: 'Optional word-highlighted captions + title & hashtags' },
  { step: 10, title: 'Quality Control Check', detail: 'FFprobe validates playable video, audio sync & source ID' },
  { step: 11, title: 'Export & Publish Pack', detail: 'Single MP4, selected ZIP, or Download All Clipped Videos' },
  { step: 12, title: 'Learn From Performance', detail: 'Compares watch time, completion & shares over time' },
];
