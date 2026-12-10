import crypto from 'crypto';
import type {
  PublishingCapability,
  ScheduledPost,
  SocialPlatform,
} from '../../src/types.ts';
import {
  listScheduledPostsAsync,
  listScheduledPostsSync,
  loadClipRecord,
  loadScheduledPost,
  saveScheduledPost,
} from './persistence.ts';

export const SUPPORTED_SCHEDULE_PLATFORMS: SocialPlatform[] = [
  'TikTok',
  'Instagram Reels',
  'Facebook Reels',
  'LinkedIn',
  'X',
];

export class ScheduleValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function isValidSchedulePlatform(value: unknown): value is SocialPlatform {
  return typeof value === 'string' && SUPPORTED_SCHEDULE_PLATFORMS.includes(value as SocialPlatform);
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

function getZonedDateParts(utcMs: number, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const lookup: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      lookup[p.type] = Number(p.value);
    }
  }
  return {
    year: lookup.year,
    month: lookup.month,
    day: lookup.day,
    hour: lookup.hour === 24 ? 0 : lookup.hour,
    minute: lookup.minute,
    second: lookup.second,
  };
}

/**
 * Converts a local calendar date (YYYY-MM-DD) and wall-clock time (HH:mm) in a given
 * IANA timezone into an exact UTC ISO-8601 timestamp string.
 */
export function zonedDateTimeToUtcIso(
  scheduledDate: string,
  scheduledTime: string,
  timeZone: string
): string {
  const cleanDate = (scheduledDate || '').trim();
  const cleanTime = (scheduledTime || '').trim();
  const cleanTz = (timeZone || '').trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new ScheduleValidationError('Invalid date format. Expected YYYY-MM-DD.', 400);
  }
  if (!/^\d{2}:\d{2}$/.test(cleanTime)) {
    throw new ScheduleValidationError('Invalid time format. Expected HH:mm.', 400);
  }
  if (!isValidTimeZone(cleanTz)) {
    throw new ScheduleValidationError(`Unsupported or invalid timezone "${cleanTz}".`, 400);
  }

  const [year, month, day] = cleanDate.split('-').map(Number);
  const [hour, minute] = cleanTime.split(':').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new ScheduleValidationError('Provided date or time is out of valid calendar range.', 400);
  }

  const probeCalendar = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  if (
    probeCalendar.getUTCFullYear() !== year ||
    probeCalendar.getUTCMonth() + 1 !== month ||
    probeCalendar.getUTCDate() !== day
  ) {
    throw new ScheduleValidationError(`"${cleanDate}" is not a valid calendar date.`, 400);
  }

  const targetAsUtcMs = probeCalendar.getTime();
  let candidateMs = targetAsUtcMs;

  // Iteratively converge candidateMs so its zoned parts equal the user's chosen wall-clock time
  for (let iter = 0; iter < 3; iter++) {
    const zoned = getZonedDateParts(candidateMs, cleanTz);
    const zonedAsUtcMs = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second,
      0
    );
    const diffMs = targetAsUtcMs - zonedAsUtcMs;
    if (diffMs === 0) break;
    candidateMs += diffMs;
  }

  return new Date(candidateMs).toISOString();
}

export function getPublishingCapabilities(): PublishingCapability[] {
  return [
    {
      platform: 'TikTok',
      autoPublishSupported: false,
      reason:
        'Scheduled due reminder active — automatic TikTok upload requires an approved Content Posting API integration (video.publish scope). Download the MP4 clip to publish manually.',
    },
    {
      platform: 'Instagram Reels',
      autoPublishSupported: false,
      reason:
        'Scheduled due reminder active — automatic Instagram Reels publishing requires Meta Business instagram_content_publish approval. Download the MP4 clip to publish manually.',
    },
    {
      platform: 'Facebook Reels',
      autoPublishSupported: false,
      reason:
        'Scheduled due reminder active — automatic Facebook Reels publishing requires Page publishing permissions. Download the MP4 clip to publish manually.',
    },
    {
      platform: 'LinkedIn',
      autoPublishSupported: false,
      reason:
        'Scheduled due reminder active — LinkedIn OAuth post-publishing integration (w_member_social) is not configured. Download the MP4 clip to publish manually.',
    },
    {
      platform: 'X',
      autoPublishSupported: false,
      reason:
        'Scheduled due reminder active — X user-context media upload / tweet publishing OAuth is not configured. Download the MP4 clip to publish manually.',
    },
  ];
}

const schedulesCache = new Map<string, ScheduledPost>();
const processingPostIds = new Set<string>();
let schedulerInitialized = false;
let schedulerInterval: ReturnType<typeof setInterval> | null = null;

function ensureSchedulesLoadedSync() {
  if (schedulerInitialized) return;
  const fromDisk = listScheduledPostsSync();
  for (const post of fromDisk) {
    if (post.status === 'Publishing') {
      post.status = 'Scheduled';
      post.deliveryNote = 'Recovered after server restart and queued for due-time check.';
      post.updatedAt = new Date().toISOString();
      void saveScheduledPost(post);
    }
    schedulesCache.set(post.id, post);
  }
  schedulerInitialized = true;
}

export async function processDueScheduledPosts(): Promise<void> {
  ensureSchedulesLoadedSync();
  const nowMs = Date.now();
  const capabilities = getPublishingCapabilities();

  for (const post of schedulesCache.values()) {
    if (post.status !== 'Scheduled') continue;
    if (post.dueReached && post.manualActionRequired) continue;
    if (processingPostIds.has(post.id)) continue;

    const scheduledMs = Date.parse(post.scheduledAtUtc);
    if (!Number.isFinite(scheduledMs) || scheduledMs > nowMs) continue;

    processingPostIds.add(post.id);
    try {
      const cap = capabilities.find((c) => c.platform === post.platform);
      const nowIso = new Date().toISOString();

      // Honest safeguard: never mark Published when no authorized auto-publishing integration exists
      const updated: ScheduledPost = {
        ...post,
        status: 'Scheduled',
        dueReached: true,
        manualActionRequired: true,
        attemptCount: (post.attemptCount || 0) + 1,
        lastAttemptAt: nowIso,
        deliveryNote:
          cap?.reason ||
          `Scheduled time reached for ${post.platform}. Download your verified MP4 clip to publish manually.`,
        updatedAt: nowIso,
      };
      schedulesCache.set(updated.id, updated);
      await saveScheduledPost(updated);
    } catch (err) {
      const nowIso = new Date().toISOString();
      const failed: ScheduledPost = {
        ...post,
        status: 'Failed',
        attemptCount: (post.attemptCount || 0) + 1,
        lastAttemptAt: nowIso,
        lastError: err instanceof Error ? err.message : 'Scheduler check failed.',
        updatedAt: nowIso,
      };
      schedulesCache.set(failed.id, failed);
      await saveScheduledPost(failed);
    } finally {
      processingPostIds.delete(post.id);
    }
  }
}

export function initPostingScheduler(): () => void {
  ensureSchedulesLoadedSync();
  void listScheduledPostsAsync().then((durableList) => {
    for (const post of durableList) {
      if (!schedulesCache.has(post.id)) {
        schedulesCache.set(post.id, post);
      }
    }
    void processDueScheduledPosts();
  });

  if (!schedulerInterval) {
    schedulerInterval = setInterval(() => {
      void processDueScheduledPosts();
    }, 10000);
    schedulerInterval.unref();
  }

  return () => {
    if (schedulerInterval) {
      clearInterval(schedulerInterval);
      schedulerInterval = null;
    }
  };
}

export async function listAllScheduledPosts(): Promise<ScheduledPost[]> {
  ensureSchedulesLoadedSync();
  await processDueScheduledPosts();
  return Array.from(schedulesCache.values())
    .sort((a, b) => Date.parse(a.scheduledAtUtc) - Date.parse(b.scheduledAtUtc))
    .map((p) => structuredClone(p));
}

function assertNoDuplicateActiveSchedule(
  clipId: string,
  platform: SocialPlatform,
  scheduledAtUtc: string,
  excludeId?: string
) {
  const targetMs = Date.parse(scheduledAtUtc);
  for (const existing of schedulesCache.values()) {
    if (excludeId && existing.id === excludeId) continue;
    if (existing.status !== 'Scheduled' && existing.status !== 'Publishing') continue;
    if (existing.clipId !== clipId || existing.platform !== platform) continue;
    const existingMs = Date.parse(existing.scheduledAtUtc);
    if (Number.isFinite(existingMs) && Math.abs(existingMs - targetMs) < 60_000) {
      throw new ScheduleValidationError(
        `This clip is already scheduled for ${platform} at that time.`,
        409
      );
    }
  }
}

export interface CreateScheduleInput {
  clipId: string;
  projectId: string;
  clipTitle: string;
  clipThumbnailUrl?: string;
  clipDurationSec?: number;
  clipFileKey?: string;
  sourceId?: string;
  playbackUrl?: string;
  downloadUrl?: string;
  platform: SocialPlatform;
  scheduledDate: string;
  scheduledTime: string;
  timeZone: string;
  caption?: string;
}

function sanitizeSafeUrl(value: unknown, allowDataImage = false): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/')) return trimmed;
  if (allowDataImage && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function createScheduledPost(input: CreateScheduleInput): Promise<ScheduledPost> {
  ensureSchedulesLoadedSync();
  const clipId = typeof input.clipId === 'string' ? input.clipId.trim() : '';
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
  const clipTitle = typeof input.clipTitle === 'string' ? input.clipTitle.trim() : '';

  if (!clipId || !/^[a-zA-Z0-9._-]+$/.test(clipId)) {
    throw new ScheduleValidationError('Select a valid generated clip to schedule.', 400);
  }
  if (!clipTitle) {
    throw new ScheduleValidationError('Clip title is required to schedule a post.', 400);
  }
  if (!isValidSchedulePlatform(input.platform)) {
    throw new ScheduleValidationError('Select a supported destination platform.', 400);
  }

  const scheduledAtUtc = zonedDateTimeToUtcIso(
    input.scheduledDate,
    input.scheduledTime,
    input.timeZone
  );
  if (Date.parse(scheduledAtUtc) <= Date.now()) {
    throw new ScheduleValidationError('Scheduled date and time must be in the future.', 400);
  }

  assertNoDuplicateActiveSchedule(clipId, input.platform, scheduledAtUtc);

  const persistedClip = await loadClipRecord(clipId);
  const clipFileKey =
    (typeof input.clipFileKey === 'string' && /^[a-zA-Z0-9._-]+$/.test(input.clipFileKey)
      ? input.clipFileKey
      : undefined) ||
    persistedClip?.clipFileKey ||
    undefined;
  const playbackUrl =
    sanitizeSafeUrl(input.playbackUrl) || (clipFileKey ? `/api/media/${clipFileKey}` : undefined);
  const downloadUrl =
    sanitizeSafeUrl(input.downloadUrl) ||
    (clipFileKey
      ? `/api/clips/download/${clipFileKey}?clipId=${encodeURIComponent(clipId)}`
      : `/api/clips/by-id/${encodeURIComponent(clipId)}/download`);

  const nowIso = new Date().toISOString();
  const post: ScheduledPost = {
    id: `sched_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
    clipId,
    projectId: projectId || persistedClip?.projectId || 'default',
    clipTitle: clipTitle.slice(0, 160),
    clipThumbnailUrl: sanitizeSafeUrl(input.clipThumbnailUrl, true),
    clipDurationSec: Math.max(4, Math.round(input.clipDurationSec || persistedClip?.durationSec || 30)),
    clipFileKey,
    sourceId: input.sourceId || persistedClip?.sourceId,
    playbackUrl,
    downloadUrl,
    platform: input.platform,
    scheduledDate: input.scheduledDate.trim(),
    scheduledTime: input.scheduledTime.trim(),
    timeZone: input.timeZone.trim(),
    scheduledAtUtc,
    caption: typeof input.caption === 'string' ? input.caption.slice(0, 2200) : undefined,
    status: 'Scheduled',
    dueReached: false,
    manualActionRequired: false,
    attemptCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  schedulesCache.set(post.id, post);
  await saveScheduledPost(post);
  return structuredClone(post);
}

export interface UpdateScheduleInput {
  platform?: SocialPlatform;
  scheduledDate?: string;
  scheduledTime?: string;
  timeZone?: string;
  caption?: string;
}

export async function updateScheduledPost(
  id: string,
  patch: UpdateScheduleInput
): Promise<ScheduledPost> {
  ensureSchedulesLoadedSync();
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new ScheduleValidationError('Invalid schedule ID.', 400);
  }
  const existing = schedulesCache.get(id) || (await loadScheduledPost(id));
  if (!existing) {
    throw new ScheduleValidationError('Scheduled post not found.', 404);
  }
  if (existing.status === 'Cancelled' || existing.status === 'Published' || existing.status === 'Publishing') {
    throw new ScheduleValidationError(
      `Cannot edit a post with status "${existing.status}".`,
      409
    );
  }

  const nextPlatform = patch.platform !== undefined ? patch.platform : existing.platform;
  if (!isValidSchedulePlatform(nextPlatform)) {
    throw new ScheduleValidationError('Unsupported destination platform.', 400);
  }
  const nextDate = patch.scheduledDate !== undefined ? patch.scheduledDate.trim() : existing.scheduledDate;
  const nextTime = patch.scheduledTime !== undefined ? patch.scheduledTime.trim() : existing.scheduledTime;
  const nextTz = patch.timeZone !== undefined ? patch.timeZone.trim() : existing.timeZone;

  const scheduledAtUtc = zonedDateTimeToUtcIso(nextDate, nextTime, nextTz);
  if (Date.parse(scheduledAtUtc) <= Date.now()) {
    throw new ScheduleValidationError('Scheduled date and time must be in the future.', 400);
  }

  assertNoDuplicateActiveSchedule(existing.clipId, nextPlatform, scheduledAtUtc, existing.id);

  const nowIso = new Date().toISOString();
  const updated: ScheduledPost = {
    ...existing,
    platform: nextPlatform,
    scheduledDate: nextDate,
    scheduledTime: nextTime,
    timeZone: nextTz,
    scheduledAtUtc,
    caption: patch.caption !== undefined ? String(patch.caption).slice(0, 2200) : existing.caption,
    status: 'Scheduled',
    dueReached: false,
    manualActionRequired: false,
    deliveryNote: undefined,
    lastError: undefined,
    updatedAt: nowIso,
  };

  schedulesCache.set(updated.id, updated);
  await saveScheduledPost(updated);
  return structuredClone(updated);
}

export async function cancelScheduledPost(id: string): Promise<ScheduledPost> {
  ensureSchedulesLoadedSync();
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new ScheduleValidationError('Invalid schedule ID.', 400);
  }
  const existing = schedulesCache.get(id) || (await loadScheduledPost(id));
  if (!existing) {
    throw new ScheduleValidationError('Scheduled post not found.', 404);
  }
  if (existing.status === 'Published') {
    throw new ScheduleValidationError('Published posts cannot be cancelled.', 409);
  }

  const nowIso = new Date().toISOString();
  const updated: ScheduledPost = {
    ...existing,
    status: 'Cancelled',
    dueReached: false,
    manualActionRequired: false,
    cancelledAt: existing.cancelledAt || nowIso,
    updatedAt: nowIso,
  };

  schedulesCache.set(updated.id, updated);
  await saveScheduledPost(updated);
  return structuredClone(updated);
}
