import type { ResumableUploadSession } from '../types';

export interface UploadedSourceMetadata {
  uploadedFileKey: string;
  uploadedStreamUrl: string;
  sourceId: string;
  thumbnailUrl: string;
  durationSec: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
  fileName: string;
  fileSize?: number;
}

const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB per chunk (well below nginx 32M limit)
const SESSION_KEY_PREFIX = 'lalubby_resumable_upload_';

function getFileFingerprint(file: File): string {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
  return `${safeName}:${file.size}:${file.lastModified}`;
}

export function findPendingResumableUpload(file: File): string | null {
  try {
    const key = SESSION_KEY_PREFIX + getFileFingerprint(file);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function savePendingResumableUpload(file: File, uploadId: string): void {
  try {
    const key = SESSION_KEY_PREFIX + getFileFingerprint(file);
    sessionStorage.setItem(key, uploadId);
  } catch {
    // ignore storage errors
  }
}

export function clearPendingResumableUpload(file: File): void {
  try {
    const key = SESSION_KEY_PREFIX + getFileFingerprint(file);
    sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function isTransientChunkError(status: number | null, message: string): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 408) {
    return true;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('aborted')
  );
}

async function uploadSingleChunkWithRetry(
  uploadId: string,
  chunkIndex: number,
  blob: Blob,
  signal?: AbortSignal
): Promise<void> {
  const maxAttempts = 4;
  let lastErr: Error = new Error(`Failed to upload chunk #${chunkIndex + 1}.`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new Error('Upload cancelled.');
    }

    try {
      const resp = await fetch(
        `/api/upload/chunk/${encodeURIComponent(uploadId)}/${chunkIndex}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: blob,
          signal,
        }
      );

      if (resp.ok) {
        return;
      }

      const errPayload = (await resp.json().catch(() => ({}))) as { error?: string };
      const msg = errPayload.error || `Upload chunk #${chunkIndex + 1} failed (HTTP ${resp.status}).`;
      lastErr = new Error(msg);

      if (!isTransientChunkError(resp.status, msg) || attempt === maxAttempts) {
        throw lastErr;
      }
    } catch (err) {
      if (signal?.aborted) {
        throw new Error('Upload cancelled.');
      }
      const msg = err instanceof Error ? err.message : 'Network interruption while uploading chunk.';
      lastErr = new Error(msg);
      if (!isTransientChunkError(null, msg) || attempt === maxAttempts) {
        throw lastErr;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
  }

  throw lastErr;
}

export async function uploadVideoFileResumable(
  file: File,
  options?: {
    onProgress?: (pct: number, detail: string) => void;
    signal?: AbortSignal;
  }
): Promise<UploadedSourceMetadata> {
  const fingerprint = getFileFingerprint(file);
  const existingUploadId = findPendingResumableUpload(file);

  let session: ResumableUploadSession | null = null;

  if (existingUploadId) {
    try {
      const stResp = await fetch(`/api/upload/status/${encodeURIComponent(existingUploadId)}`, {
        signal: options?.signal,
      });
      if (stResp.ok) {
        const candidate = (await stResp.json()) as ResumableUploadSession;
        if (candidate.status === 'in_progress' && candidate.fileSize === file.size) {
          session = { ...candidate, resumed: true };
        }
      }
    } catch {
      // fall through to init
    }
  }

  if (!session) {
    const initResp = await fetch('/api/upload/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'video/mp4',
        chunkSize: DEFAULT_CHUNK_SIZE,
        fingerprint,
      }),
      signal: options?.signal,
    });

    const initData = (await initResp.json().catch(() => ({}))) as ResumableUploadSession & {
      error?: string;
    };
    if (!initResp.ok || !initData.uploadId) {
      throw new Error(initData.error || `Failed to start upload (HTTP ${initResp.status}).`);
    }
    session = initData;
  }

  savePendingResumableUpload(file, session.uploadId);

  const uploadedSet = new Set<number>(session.uploadedChunks || []);
  let completedBytes = uploadedSet.size > 0 ? session.bytesReceived : 0;

  if (session.resumed && uploadedSet.size > 0) {
    const initPct = Math.min(94, Math.round((completedBytes / file.size) * 95));
    options?.onProgress?.(
      initPct,
      `Resuming upload (${uploadedSet.size}/${session.totalChunks} chunks already uploaded)...`
    );
  }

  for (let i = 0; i < session.totalChunks; i++) {
    if (options?.signal?.aborted) {
      throw new Error('Upload cancelled.');
    }
    if (uploadedSet.has(i)) {
      continue;
    }

    const start = i * session.chunkSize;
    const end = Math.min(file.size, start + session.chunkSize);
    const slice = file.slice(start, end);

    await uploadSingleChunkWithRetry(session.uploadId, i, slice, options?.signal);

    completedBytes += slice.size;
    const pct = Math.min(95, Math.max(1, Math.round((completedBytes / file.size) * 95)));
    const mbDone = (completedBytes / (1024 * 1024)).toFixed(1);
    const mbTotal = (file.size / (1024 * 1024)).toFixed(1);
    options?.onProgress?.(pct, `Uploading ${mbDone} MB / ${mbTotal} MB (${pct}%)...`);
  }

  options?.onProgress?.(97, 'Assembling video and verifying audio & frames...');

  const completeResp = await fetch(
    `/api/upload/complete/${encodeURIComponent(session.uploadId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: options?.signal,
    }
  );

  const completeData = (await completeResp.json().catch(() => ({}))) as UploadedSourceMetadata & {
    error?: string;
  };

  if (!completeResp.ok || !completeData.uploadedFileKey || !completeData.sourceId) {
    throw new Error(
      completeData.error || `Failed to verify uploaded video (HTTP ${completeResp.status}).`
    );
  }

  clearPendingResumableUpload(file);
  options?.onProgress?.(100, 'Upload verified and ready for clipping.');
  return completeData;
}
