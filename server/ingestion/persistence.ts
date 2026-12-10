import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type {
  BatchExportStatus,
  GeneratedClip,
  IngestionJobState,
  ScheduledPost,
} from '../../src/types.ts';
import {
  CLIPS_DIR,
  EXPORTS_DIR,
  JOBS_DIR,
  RENDER_DIR,
  SCHEDULES_DIR,
  UPLOAD_DIR,
  safeResolveInDir,
} from './security.ts';
import {
  hydrateFileFromDurableStorage,
  isDurableStorageEnabled,
  loadJsonFromDurableStorage,
  saveJsonToDurableStorage,
  uploadFileToDurableStorage,
} from './durableStorage.ts';

export interface PersistedClipRecord {
  clipId: string;
  jobId?: string;
  projectId: string;
  sourceId: string;
  clipFileKey: string;
  storageDir: 'uploads' | 'renders';
  filename: string;
  mimeType: string;
  fileSizeBytes: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  hasAudio: boolean;
  renderStatus: 'rendered' | 'failed';
  playbackValidationStatus: 'validated' | 'failed';
  createdAt: string;
}

export interface PersistedBatchExportRecord extends BatchExportStatus {
  zipFileKey?: string;
  createdAt: number;
  updatedAt: number;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(data), 'utf8');
  await fsp.rename(tmpPath, filePath);
}

function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function saveJobStateSync(job: IngestionJobState): void {
  try {
    const filePath = safeResolveInDir(JOBS_DIR, `${job.jobId}.json`);
    writeJsonAtomicSync(filePath, job);
    if (isDurableStorageEnabled()) {
      void saveJsonToDurableStorage(`jobs/${job.jobId}.json`, job);
    }
  } catch (err) {
    console.warn('Could not persist job state:', err);
  }
}

export async function saveJobState(job: IngestionJobState): Promise<void> {
  try {
    const filePath = safeResolveInDir(JOBS_DIR, `${job.jobId}.json`);
    await writeJsonAtomic(filePath, job);
    await saveJsonToDurableStorage(`jobs/${job.jobId}.json`, job);
  } catch (err) {
    console.warn('Could not persist job state:', err);
  }
}

export function loadJobStateSync(jobId: string): IngestionJobState | undefined {
  try {
    if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) return undefined;
    const filePath = safeResolveInDir(JOBS_DIR, `${jobId}.json`);
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as IngestionJobState;
  } catch {
    return undefined;
  }
}

export async function loadJobStateAsync(jobId: string): Promise<IngestionJobState | undefined> {
  const local = loadJobStateSync(jobId);
  if (local) return local;
  if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) return undefined;
  const durable = await loadJsonFromDurableStorage<IngestionJobState>(`jobs/${jobId}.json`);
  if (durable) {
    try {
      const filePath = safeResolveInDir(JOBS_DIR, `${jobId}.json`);
      await writeJsonAtomic(filePath, durable);
    } catch {
      // ignore local cache write error
    }
  }
  return durable;
}

export function listPersistedJobsSync(limit = 20): IngestionJobState[] {
  try {
    const entries = fs.readdirSync(JOBS_DIR, { withFileTypes: true });
    const loaded: IngestionJobState[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = fs.readFileSync(path.join(JOBS_DIR, entry.name), 'utf8');
        const parsed = JSON.parse(raw) as IngestionJobState;
        if (parsed && parsed.jobId) loaded.push(parsed);
      } catch {
        // skip corrupted record
      }
    }
    loaded.sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    });
    return loaded.slice(0, limit);
  } catch {
    return [];
  }
}

export async function saveClipRecord(
  clip: GeneratedClip,
  options?: { jobId?: string; storageDir?: 'uploads' | 'renders'; filename?: string }
): Promise<void> {
  if (!clip.id || !clip.clipFileKey) return;
  try {
    const dir = options?.storageDir === 'renders' ? RENDER_DIR : UPLOAD_DIR;
    const filePath = safeResolveInDir(dir, clip.clipFileKey);
    const stat = await fsp.stat(filePath).catch(() => null);
    const record: PersistedClipRecord = {
      clipId: clip.id,
      jobId: options?.jobId,
      projectId: clip.projectId,
      sourceId: clip.sourceId,
      clipFileKey: clip.clipFileKey,
      storageDir: options?.storageDir || 'uploads',
      filename:
        options?.filename ||
        `${clip.title.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) || 'clip'}_${clip.durationSec}s.mp4`,
      mimeType: clip.mimeType || 'video/mp4',
      fileSizeBytes: clip.fileSizeBytes || stat?.size || 0,
      startSec: clip.startSec,
      endSec: clip.endSec,
      durationSec: clip.durationSec,
      hasAudio: clip.hasAudio,
      renderStatus: clip.renderStatus || 'rendered',
      playbackValidationStatus: clip.playbackValidationStatus || 'validated',
      createdAt: new Date().toISOString(),
    };
    const recPath = safeResolveInDir(CLIPS_DIR, `${clip.id}.json`);
    await writeJsonAtomic(recPath, record);
    await saveJsonToDurableStorage(`clips/${clip.id}.json`, record);
    if (stat && stat.isFile() && stat.size >= 1024) {
      await uploadFileToDurableStorage(record.storageDir, record.clipFileKey, filePath, record.mimeType);
    }
  } catch (err) {
    console.warn('Could not persist clip record:', err);
  }
}

export async function loadClipRecord(clipId: string): Promise<PersistedClipRecord | undefined> {
  try {
    if (!/^[a-zA-Z0-9._-]+$/.test(clipId)) return undefined;
    const recPath = safeResolveInDir(CLIPS_DIR, `${clipId}.json`);
    const raw = await fsp.readFile(recPath, 'utf8').catch(() => '');
    if (raw) return JSON.parse(raw) as PersistedClipRecord;
    const durable = await loadJsonFromDurableStorage<PersistedClipRecord>(`clips/${clipId}.json`);
    if (durable) {
      await writeJsonAtomic(recPath, durable).catch(() => {});
    }
    return durable;
  } catch {
    return undefined;
  }
}

export async function saveBatchExportRecord(record: PersistedBatchExportRecord): Promise<void> {
  try {
    const recPath = safeResolveInDir(EXPORTS_DIR, `${record.exportId}.json`);
    await writeJsonAtomic(recPath, record);
    await saveJsonToDurableStorage(`exports/${record.exportId}.json`, record);
  } catch (err) {
    console.warn('Could not persist batch export record:', err);
  }
}

export async function loadBatchExportRecord(
  exportId: string
): Promise<PersistedBatchExportRecord | undefined> {
  try {
    if (!/^[a-zA-Z0-9._-]+$/.test(exportId)) return undefined;
    const recPath = safeResolveInDir(EXPORTS_DIR, `${exportId}.json`);
    const raw = await fsp.readFile(recPath, 'utf8').catch(() => '');
    if (raw) return JSON.parse(raw) as PersistedBatchExportRecord;
    const durable = await loadJsonFromDurableStorage<PersistedBatchExportRecord>(`exports/${exportId}.json`);
    if (durable) {
      await writeJsonAtomic(recPath, durable).catch(() => {});
    }
    return durable;
  } catch {
    return undefined;
  }
}

export async function hydrateStoredMediaAsset(
  dir: 'uploads' | 'renders' | 'exports',
  key: string,
  localPath: string
): Promise<boolean> {
  return hydrateFileFromDurableStorage(dir, key, localPath);
}

export async function persistStoredMediaAsset(
  dir: 'uploads' | 'renders' | 'exports',
  key: string,
  localPath: string,
  contentType?: string
): Promise<boolean> {
  return uploadFileToDurableStorage(dir, key, localPath, contentType);
}

export async function saveScheduledPost(post: ScheduledPost): Promise<void> {
  try {
    if (!post.id || !/^[a-zA-Z0-9._-]+$/.test(post.id)) {
      throw new Error('Invalid schedule identifier.');
    }
    const recPath = safeResolveInDir(SCHEDULES_DIR, `${post.id}.json`);
    await writeJsonAtomic(recPath, post);
    await saveJsonToDurableStorage(`schedules/${post.id}.json`, post);
    const listIds = listScheduledPostsSync().map((s) => s.id);
    if (!listIds.includes(post.id)) listIds.push(post.id);
    await saveJsonToDurableStorage('schedules/_index.json', listIds);
  } catch (err) {
    console.warn('Could not persist scheduled post:', err);
  }
}

export async function loadScheduledPost(id: string): Promise<ScheduledPost | undefined> {
  try {
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) return undefined;
    const recPath = safeResolveInDir(SCHEDULES_DIR, `${id}.json`);
    const raw = await fsp.readFile(recPath, 'utf8').catch(() => '');
    if (raw) return JSON.parse(raw) as ScheduledPost;
    const durable = await loadJsonFromDurableStorage<ScheduledPost>(`schedules/${id}.json`);
    if (durable) {
      await writeJsonAtomic(recPath, durable).catch(() => {});
    }
    return durable;
  } catch {
    return undefined;
  }
}

export function listScheduledPostsSync(): ScheduledPost[] {
  try {
    const entries = fs.readdirSync(SCHEDULES_DIR, { withFileTypes: true });
    const loaded: ScheduledPost[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = fs.readFileSync(path.join(SCHEDULES_DIR, entry.name), 'utf8');
        const parsed = JSON.parse(raw) as ScheduledPost;
        if (parsed && parsed.id) loaded.push(parsed);
      } catch {
        // skip corrupted schedule record
      }
    }
    return loaded.sort((a, b) => Date.parse(a.scheduledAtUtc) - Date.parse(b.scheduledAtUtc));
  } catch {
    return [];
  }
}

export async function listScheduledPostsAsync(): Promise<ScheduledPost[]> {
  const local = listScheduledPostsSync();
  const byId = new Map<string, ScheduledPost>(local.map((p) => [p.id, p]));
  if (isDurableStorageEnabled()) {
    const index = await loadJsonFromDurableStorage<string[]>('schedules/_index.json');
    if (Array.isArray(index)) {
      for (const id of index) {
        if (typeof id === 'string' && !byId.has(id)) {
          const restored = await loadScheduledPost(id);
          if (restored) byId.set(restored.id, restored);
        }
      }
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(a.scheduledAtUtc) - Date.parse(b.scheduledAtUtc)
  );
}

export function getProtectedMediaFilenames(): Set<string> {
  const protectedFiles = new Set<string>();
  const recentCutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    const jobs = listPersistedJobsSync(100);
    for (const j of jobs) {
      const updatedMs = Date.parse(j.updatedAt || j.createdAt || '') || Date.now();
      const isActive = j.status === 'queued' || j.status === 'processing';
      if (isActive || updatedMs > recentCutoff) {
        if (j.sourceMeta?.uploadedFileKey) {
          protectedFiles.add(j.sourceMeta.uploadedFileKey);
          protectedFiles.add(`${j.sourceMeta.uploadedFileKey}.meta.json`);
        }
        if (j.project?.uploadedFileKey) {
          protectedFiles.add(j.project.uploadedFileKey);
          protectedFiles.add(`${j.project.uploadedFileKey}.meta.json`);
        }
        for (const c of j.project?.clips || []) {
          if (c.clipFileKey) {
            protectedFiles.add(c.clipFileKey);
            protectedFiles.add(`${path.parse(c.clipFileKey).name}.jpg`);
          }
          if (c.uploadedFileKey) {
            protectedFiles.add(c.uploadedFileKey);
          }
        }
      }
    }
    const schedules = listScheduledPostsSync();
    for (const s of schedules) {
      if (s.status === 'Scheduled' || s.status === 'Publishing') {
        if (s.clipFileKey) {
          protectedFiles.add(s.clipFileKey);
          protectedFiles.add(`${path.parse(s.clipFileKey).name}.jpg`);
        }
      }
    }
  } catch {
    // ignore scan errors
  }
  return protectedFiles;
}
