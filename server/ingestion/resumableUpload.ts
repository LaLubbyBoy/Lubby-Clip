import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type { ResumableUploadSession } from '../../src/types.ts';
import { readOrCreateSourceMeta, verifyVideoDecodableAndExtractThumb } from './mediaVerify.ts';
import { persistStoredMediaAsset } from './persistence.ts';
import {
  UPLOAD_CHUNKS_DIR,
  UPLOAD_DIR,
  checkDiskSpaceAvailable,
  safeResolveInDir,
} from './security.ts';

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);
const MAX_RESUMABLE_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (safely below nginx 32M limit)
const MIN_CHUNK_SIZE = 512 * 1024; // 512 KB
const MAX_CHUNK_SIZE = 12 * 1024 * 1024; // 12 MB
const SESSION_ID_REGEX = /^up_[a-f0-9]{16,32}$/;

interface StoredChunkSessionMeta {
  uploadId: string;
  fileName: string;
  safeExt: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  fingerprint?: string;
  status: 'in_progress' | 'completed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface CompletedChunkedUploadResult {
  uploadedFileKey: string;
  uploadedStreamUrl: string;
  sourceId: string;
  thumbnailUrl: string;
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  fileName: string;
  fileSize: number;
}

function getSessionDir(uploadId: string): string {
  if (!SESSION_ID_REGEX.test(uploadId)) {
    throw new Error('Invalid upload session ID.');
  }
  const dir = path.resolve(UPLOAD_CHUNKS_DIR, uploadId);
  if (!dir.startsWith(UPLOAD_CHUNKS_DIR + path.sep)) {
    throw new Error('Access denied outside upload chunk directory.');
  }
  return dir;
}

function getSessionMetaPath(sessionDir: string): string {
  return path.join(sessionDir, 'session.json');
}

function getChunkPath(sessionDir: string, chunkIndex: number): string {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error('Invalid chunk index.');
  }
  return path.join(sessionDir, `chunk_${String(chunkIndex).padStart(6, '0')}.part`);
}

async function readSessionMeta(sessionDir: string): Promise<StoredChunkSessionMeta | null> {
  try {
    const raw = await fsp.readFile(getSessionMetaPath(sessionDir), 'utf8');
    return JSON.parse(raw) as StoredChunkSessionMeta;
  } catch {
    return null;
  }
}

async function writeSessionMeta(sessionDir: string, meta: StoredChunkSessionMeta): Promise<void> {
  meta.updatedAt = new Date().toISOString();
  const metaPath = getSessionMetaPath(sessionDir);
  const tmpPath = `${metaPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
  await fsp.rename(tmpPath, metaPath);
}

async function scanUploadedChunks(
  sessionDir: string,
  meta: StoredChunkSessionMeta
): Promise<{ uploadedChunks: number[]; bytesReceived: number }> {
  const uploadedChunks: number[] = [];
  let bytesReceived = 0;

  for (let i = 0; i < meta.totalChunks; i++) {
    const expectedSize =
      i === meta.totalChunks - 1
        ? meta.fileSize - i * meta.chunkSize
        : meta.chunkSize;
    const chunkPath = getChunkPath(sessionDir, i);
    const stat = await fsp.stat(chunkPath).catch(() => null);
    if (stat && stat.isFile() && stat.size === expectedSize) {
      uploadedChunks.push(i);
      bytesReceived += stat.size;
    }
  }
  return { uploadedChunks, bytesReceived };
}

export async function initChunkedUpload(params: {
  fileName: string;
  fileSize: number;
  mimeType?: string;
  chunkSize?: number;
  fingerprint?: string;
}): Promise<ResumableUploadSession> {
  const cleanName = path.basename(String(params.fileName || '').trim()) || 'video.mp4';
  const ext = path.extname(cleanName).toLowerCase();
  const mimeLower = String(params.mimeType || '').toLowerCase();
  const hasAllowedExt = ALLOWED_VIDEO_EXTENSIONS.has(ext);
  const hasAllowedMime =
    mimeLower.startsWith('video/') ||
    mimeLower === 'application/octet-stream' ||
    mimeLower === '';

  if (!hasAllowedExt && !mimeLower.startsWith('video/')) {
    throw new Error('Please upload a valid video file (MP4, MOV, WEBM, MKV).');
  }
  if (!hasAllowedMime) {
    throw new Error('Unsupported file MIME type. Upload a video file (MP4, MOV, WEBM, MKV).');
  }

  const fileSize = Number(params.fileSize);
  if (!Number.isFinite(fileSize) || fileSize < 1024 || fileSize > MAX_RESUMABLE_FILE_BYTES) {
    throw new Error('Video file size must be between 1 KB and 2 GB.');
  }

  const requestedChunk = Number(params.chunkSize);
  const chunkSize = Number.isFinite(requestedChunk)
    ? Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Math.floor(requestedChunk)))
    : DEFAULT_CHUNK_SIZE;

  const safeExt = hasAllowedExt ? ext : '.mp4';
  const cleanFingerprint = params.fingerprint
    ? String(params.fingerprint).replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 128)
    : undefined;

  // Attempt automatic resume if client provides a matching fingerprint with an active session on disk
  if (cleanFingerprint) {
    try {
      const entries = await fsp.readdir(UPLOAD_CHUNKS_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !SESSION_ID_REGEX.test(entry.name)) continue;
        const candidateDir = path.join(UPLOAD_CHUNKS_DIR, entry.name);
        const existing = await readSessionMeta(candidateDir);
        if (
          existing &&
          existing.status === 'in_progress' &&
          existing.fingerprint === cleanFingerprint &&
          existing.fileSize === fileSize
        ) {
          const { uploadedChunks, bytesReceived } = await scanUploadedChunks(candidateDir, existing);
          return {
            uploadId: existing.uploadId,
            fileName: existing.fileName,
            fileSize: existing.fileSize,
            mimeType: existing.mimeType,
            chunkSize: existing.chunkSize,
            totalChunks: existing.totalChunks,
            uploadedChunks,
            bytesReceived,
            status: existing.status,
            resumed: true,
          };
        }
      }
    } catch {
      // ignore resume scan errors and create fresh session
    }
  }

  const uploadId = `up_${crypto.randomBytes(12).toString('hex')}`;
  const sessionDir = getSessionDir(uploadId);
  await fsp.mkdir(sessionDir, { recursive: true });

  const totalChunks = Math.ceil(fileSize / chunkSize);
  const meta: StoredChunkSessionMeta = {
    uploadId,
    fileName: cleanName,
    safeExt,
    fileSize,
    mimeType: mimeLower || 'video/mp4',
    chunkSize,
    totalChunks,
    fingerprint: cleanFingerprint,
    status: 'in_progress',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await writeSessionMeta(sessionDir, meta);

  return {
    uploadId,
    fileName: meta.fileName,
    fileSize: meta.fileSize,
    mimeType: meta.mimeType,
    chunkSize: meta.chunkSize,
    totalChunks: meta.totalChunks,
    uploadedChunks: [],
    bytesReceived: 0,
    status: 'in_progress',
    resumed: false,
  };
}

export async function getChunkedUploadStatus(
  uploadId: string
): Promise<ResumableUploadSession | null> {
  const sessionDir = getSessionDir(uploadId);
  const meta = await readSessionMeta(sessionDir);
  if (!meta) return null;

  const { uploadedChunks, bytesReceived } = await scanUploadedChunks(sessionDir, meta);
  return {
    uploadId: meta.uploadId,
    fileName: meta.fileName,
    fileSize: meta.fileSize,
    mimeType: meta.mimeType,
    chunkSize: meta.chunkSize,
    totalChunks: meta.totalChunks,
    uploadedChunks,
    bytesReceived,
    status: meta.status,
  };
}

export async function saveUploadChunk(
  uploadId: string,
  chunkIndex: number,
  data: Buffer
): Promise<{
  uploadId: string;
  chunkIndex: number;
  bytesWritten: number;
  uploadedChunksCount: number;
  totalChunks: number;
}> {
  const sessionDir = getSessionDir(uploadId);
  const meta = await readSessionMeta(sessionDir);
  if (!meta) {
    throw new Error('Upload session not found or expired.');
  }
  if (meta.status !== 'in_progress') {
    throw new Error(`Upload session is already ${meta.status}.`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
    throw new Error(`Chunk index ${chunkIndex} is out of range (0..${meta.totalChunks - 1}).`);
  }

  const expectedSize =
    chunkIndex === meta.totalChunks - 1
      ? meta.fileSize - chunkIndex * meta.chunkSize
      : meta.chunkSize;

  if (!Buffer.isBuffer(data) || data.length !== expectedSize) {
    throw new Error(
      `Chunk ${chunkIndex} size mismatch (expected ${expectedSize} bytes, received ${data?.length || 0} bytes).`
    );
  }

  const chunkPath = getChunkPath(sessionDir, chunkIndex);
  const tmpChunkPath = `${chunkPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmpChunkPath, data);
  await fsp.rename(tmpChunkPath, chunkPath);

  meta.updatedAt = new Date().toISOString();
  await writeSessionMeta(sessionDir, meta);

  const { uploadedChunks } = await scanUploadedChunks(sessionDir, meta);
  return {
    uploadId: meta.uploadId,
    chunkIndex,
    bytesWritten: data.length,
    uploadedChunksCount: uploadedChunks.length,
    totalChunks: meta.totalChunks,
  };
}

export async function completeChunkedUpload(
  uploadId: string
): Promise<CompletedChunkedUploadResult> {
  const sessionDir = getSessionDir(uploadId);
  const meta = await readSessionMeta(sessionDir);
  if (!meta) {
    throw new Error('Upload session not found or expired.');
  }
  if (meta.status === 'aborted') {
    throw new Error('Upload session was aborted.');
  }

  const missingChunks: number[] = [];
  for (let i = 0; i < meta.totalChunks; i++) {
    const expectedSize =
      i === meta.totalChunks - 1
        ? meta.fileSize - i * meta.chunkSize
        : meta.chunkSize;
    const chunkPath = getChunkPath(sessionDir, i);
    const stat = await fsp.stat(chunkPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size !== expectedSize) {
      missingChunks.push(i);
    }
  }

  if (missingChunks.length > 0) {
    throw new Error(
      `Upload incomplete: missing ${missingChunks.length} chunk(s) (first missing: #${missingChunks[0]}). Resume upload to continue.`
    );
  }

  const requiredMb = Math.max(512, Math.ceil(meta.fileSize / (1024 * 1024)) + 128);
  await checkDiskSpaceAvailable(UPLOAD_DIR, requiredMb, 'retrieving_source_video');

  const fileKey = `${crypto.randomUUID()}${meta.safeExt}`;
  const assembledPath = safeResolveInDir(UPLOAD_DIR, fileKey);
  const thumbKey = `${path.parse(fileKey).name}.jpg`;
  const thumbPath = safeResolveInDir(UPLOAD_DIR, thumbKey);

  // Assemble all chunks sequentially into final file
  const outStream = fs.createWriteStream(assembledPath);
  let assembledBytes = 0;

  try {
    for (let i = 0; i < meta.totalChunks; i++) {
      const chunkPath = getChunkPath(sessionDir, i);
      const buf = await fsp.readFile(chunkPath);
      assembledBytes += buf.length;
      if (!outStream.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          outStream.once('drain', resolve);
          outStream.once('error', reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      outStream.once('error', reject);
      outStream.end(() => {
        outStream.off('error', reject);
        resolve();
      });
    });

    if (assembledBytes !== meta.fileSize) {
      throw new Error(
        `Assembled file size (${assembledBytes}) did not match expected size (${meta.fileSize}).`
      );
    }

    const { sourceId, probe } = await readOrCreateSourceMeta(fileKey, assembledPath);
    await verifyVideoDecodableAndExtractThumb(assembledPath, thumbPath, probe.durationSec);

    await Promise.all([
      persistStoredMediaAsset('uploads', fileKey, assembledPath, meta.mimeType || 'video/mp4'),
      persistStoredMediaAsset('uploads', thumbKey, thumbPath, 'image/jpeg'),
      persistStoredMediaAsset('uploads', `${fileKey}.meta.json`, `${assembledPath}.meta.json`, 'application/json'),
    ]).catch(() => {});

    meta.status = 'completed';
    await writeSessionMeta(sessionDir, meta).catch(() => {});
    await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});

    return {
      uploadedFileKey: fileKey,
      uploadedStreamUrl: `/api/media/${fileKey}`,
      sourceId,
      thumbnailUrl: `/api/media/${thumbKey}`,
      durationSec: Math.round(probe.durationSec),
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
    };
  } catch (err) {
    outStream.destroy();
    await fsp.unlink(assembledPath).catch(() => {});
    await fsp.unlink(thumbPath).catch(() => {});
    await fsp.unlink(`${assembledPath}.meta.json`).catch(() => {});
    throw err;
  }
}

export async function abortChunkedUpload(uploadId: string): Promise<boolean> {
  const sessionDir = getSessionDir(uploadId);
  const exists = fs.existsSync(sessionDir);
  if (!exists) return false;
  await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  return true;
}
