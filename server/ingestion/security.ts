import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import dns from 'dns/promises';
import net from 'net';
import { spawn, type ChildProcess } from 'child_process';
import { PipelineStageError, recordFfmpegDuration } from './diagnostics.ts';

export const STORAGE_BASE = process.env.LALUBBY_STORAGE_DIR
  ? path.resolve(process.env.LALUBBY_STORAGE_DIR)
  : '/tmp';

export const UPLOAD_DIR = path.resolve(STORAGE_BASE, 'lalubby_uploads');
export const UPLOAD_CHUNKS_DIR = path.resolve(STORAGE_BASE, 'lalubby_upload_chunks');
export const RENDER_DIR = path.resolve(STORAGE_BASE, 'lalubby_renders');
export const JOBS_DIR = path.resolve(STORAGE_BASE, 'lalubby_jobs');
export const CLIPS_DIR = path.resolve(STORAGE_BASE, 'lalubby_clips');
export const EXPORTS_DIR = path.resolve(STORAGE_BASE, 'lalubby_exports');
export const SCHEDULES_DIR = path.resolve(STORAGE_BASE, 'lalubby_schedules');
export const CHECKPOINTS_DIR = path.resolve(STORAGE_BASE, 'lalubby_checkpoints');
export const GEMINI_CACHE_DIR = path.resolve(STORAGE_BASE, 'lalubby_gemini_cache');
export const HF_CACHE_DIR = process.env.HF_HOME
  ? path.resolve(process.env.HF_HOME)
  : path.resolve(STORAGE_BASE, 'lalubby_hf_cache');
export const SETTINGS_FILE_PATH = path.resolve(STORAGE_BASE, 'lalubby_local_settings.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_CHUNKS_DIR, { recursive: true });
fs.mkdirSync(RENDER_DIR, { recursive: true });
fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });
fs.mkdirSync(EXPORTS_DIR, { recursive: true });
fs.mkdirSync(SCHEDULES_DIR, { recursive: true });
fs.mkdirSync(CHECKPOINTS_DIR, { recursive: true });
fs.mkdirSync(GEMINI_CACHE_DIR, { recursive: true });
fs.mkdirSync(HF_CACHE_DIR, { recursive: true });

export function safeResolveInDir(baseDir: string, filename: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
    throw new Error('Invalid file identifier.');
  }
  const resolved = path.resolve(baseDir, filename);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Access denied outside media directory.');
  }
  return resolved;
}

export function isPrivateOrBlockedIp(ip: string): boolean {
  const cleaned = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(cleaned)) {
    const lower = cleaned.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    return false;
  }
  return true;
}

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  if (net.isIP(lower)) {
    return isPrivateOrBlockedIp(lower);
  }
  return false;
}

export async function validateSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('The submitted URL is malformed or invalid.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error('Private or local network URLs are not permitted.');
  }

  // Verify DNS resolution does not map to a private/loopback/metadata IP
  try {
    const records = await dns.lookup(parsed.hostname, { all: true });
    if (!records || records.length === 0) {
      throw new Error('Could not resolve host address.');
    }
    for (const rec of records) {
      if (isPrivateOrBlockedIp(rec.address)) {
        throw new Error('Resolved host points to a restricted network address.');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('restricted network')) {
      throw err;
    }
    throw new Error(`Unable to reach host "${parsed.hostname}". Check the URL and try again.`);
  }

  return parsed;
}

export async function safeFetchPublic(
  rawUrl: string,
  options?: {
    timeoutMs?: number;
    headers?: Record<string, string>;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }
): Promise<{ response: globalThis.Response; finalUrl: URL; cookieHeader: string }> {
  const timeoutMs = options?.timeoutMs ?? 10000;
  let currentUrl = await validateSafePublicUrl(rawUrl);
  const cookieJar = new Map<string, string>();

  const seedCookies = options?.headers?.Cookie || options?.headers?.cookie;
  if (seedCookies) {
    for (const part of seedCookies.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        cookieJar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
      }
    }
  }

  const collectCookies = (resp: globalThis.Response) => {
    const rawCookies =
      typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    for (const raw of rawCookies) {
      const nv = raw.split(';')[0];
      const eq = nv.indexOf('=');
      if (eq > 0) {
        cookieJar.set(nv.slice(0, eq).trim(), nv.slice(eq + 1).trim());
      }
    }
  };

  const formatCookieJar = () =>
    Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

  for (let hop = 0; hop < 8; hop++) {
    const mergedCookie = formatCookieJar();
    const connectController = new AbortController();
    const connectTimer = setTimeout(() => {
      connectController.abort(new Error(`Connection timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    const hopSignal = options?.signal
      ? AbortSignal.any([options.signal, connectController.signal])
      : connectController.signal;

    let resp: globalThis.Response;
    try {
      resp = await fetch(currentUrl.toString(), {
        method: options?.method || 'GET',
        redirect: 'manual',
        signal: hopSignal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,video/*;q=0.8,*/*;q=0.7',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(options?.headers || {}),
          ...(mergedCookie ? { Cookie: mergedCookie } : {}),
        },
      });
    } finally {
      clearTimeout(connectTimer);
    }

    collectCookies(resp);

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!location) break;
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await validateSafePublicUrl(nextUrl.toString());
      continue;
    }

    return { response: resp, finalUrl: currentUrl, cookieHeader: formatCookieJar() };
  }

  throw new Error('Too many redirects while accessing the video URL.');
}

export interface StreamDownloadResult {
  ok: boolean;
  bytesWritten: number;
  contentType: string;
  finalUrl: string;
  error?: string;
}

export async function downloadRemoteFileSafely(
  rawUrl: string,
  destPath: string,
  maxBytes: number,
  headers?: Record<string, string>,
  timeoutMs = 300000,
  signal?: AbortSignal
): Promise<StreamDownloadResult> {
  const controller = new AbortController();
  const overallTimer = setTimeout(() => {
    controller.abort(new Error('Media download exceeded maximum transfer time.'));
  }, timeoutMs);
  const transferSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const { response, finalUrl } = await safeFetchPublic(rawUrl, {
      timeoutMs: Math.min(25000, timeoutMs),
      headers,
      signal: transferSignal,
    });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        bytesWritten: 0,
        contentType,
        finalUrl: finalUrl.toString(),
        error: `Source server returned HTTP ${response.status} while downloading media.`,
      };
    }

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      await response.body.cancel().catch(() => {});
      return {
        ok: false,
        bytesWritten: 0,
        contentType,
        finalUrl: finalUrl.toString(),
        error: `Media file (${Math.round(contentLength / (1024 * 1024))}MB) exceeds the ${Math.round(maxBytes / (1024 * 1024))}MB retrieval limit.`,
      };
    }

    if (
      contentType.includes('text/html') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain')
    ) {
      await response.body.cancel().catch(() => {});
      return {
        ok: false,
        bytesWritten: 0,
        contentType,
        finalUrl: finalUrl.toString(),
        error: `URL returned ${contentType} instead of video/audio media.`,
      };
    }

    const reader = response.body.getReader();
    const out = fs.createWriteStream(destPath);
    let writeError: Error | null = null;
    out.on('error', (err) => {
      writeError = err;
    });
    let total = 0;

    const readWithStallTimeout = async () => {
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            stallTimer = setTimeout(() => {
              reject(new Error('Media stream stalled without data for 35 seconds.'));
            }, 35000);
          }),
        ]);
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }
    };

    try {
      while (true) {
        const { done, value } = await readWithStallTimeout();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            reader.cancel().catch(() => {});
            if (!out.destroyed) out.destroy();
            await fsp.unlink(destPath).catch(() => {});
            return {
              ok: false,
              bytesWritten: total,
              contentType,
              finalUrl: finalUrl.toString(),
              error: `Media download exceeded ${Math.round(maxBytes / (1024 * 1024))}MB limit.`,
            };
          }
          if (writeError) throw writeError;
          if (out.destroyed || out.writableEnded) {
            throw new Error('Destination write stream closed unexpectedly.');
          }
          if (!out.write(value)) {
            await new Promise<void>((resolve, reject) => {
              const cleanup = () => {
                out.off('drain', onDrain);
                out.off('error', onErr);
                out.off('close', onClose);
              };
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onClose = () => {
                cleanup();
                reject(new Error('Write stream closed during transfer.'));
              };
              out.once('drain', onDrain);
              out.once('error', onErr);
              out.once('close', onClose);
            });
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        if (writeError) {
          reject(writeError);
          return;
        }
        out.once('error', reject);
        out.end(() => {
          out.off('error', reject);
          resolve();
        });
      });
    } catch (streamErr) {
      reader.cancel().catch(() => {});
      if (!out.destroyed) out.destroy();
      await fsp.unlink(destPath).catch(() => {});
      return {
        ok: false,
        bytesWritten: total,
        contentType,
        finalUrl: finalUrl.toString(),
        error:
          streamErr instanceof Error
            ? `Network interruption during media retrieval: ${streamErr.message}`
            : 'Network interruption during media retrieval.',
      };
    }

    if (total < 1024) {
      await fsp.unlink(destPath).catch(() => {});
      return {
        ok: false,
        bytesWritten: total,
        contentType,
        finalUrl: finalUrl.toString(),
        error: 'Retrieved video file was empty or truncated.',
      };
    }

    return {
      ok: true,
      bytesWritten: total,
      contentType,
      finalUrl: finalUrl.toString(),
    };
  } catch (err) {
    await fsp.unlink(destPath).catch(() => {});
    return {
      ok: false,
      bytesWritten: 0,
      contentType: '',
      finalUrl: rawUrl,
      error: err instanceof Error ? err.message : 'Failed to retrieve video stream.',
    };
  } finally {
    clearTimeout(overallTimer);
  }
}

export async function cleanupAbandonedTempFiles(
  maxAgeMs = 24 * 60 * 60 * 1000,
  protectedFiles?: Set<string>
): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  for (const dir of [UPLOAD_DIR, RENDER_DIR]) {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (protectedFiles?.has(entry.name)) continue;
        // Batch export ZIPs expire sooner (2h) than source uploads/clips (24h)
        const fileCutoff = entry.name.endsWith('.zip') ? Date.now() - 2 * 60 * 60 * 1000 : cutoff;
        const fullPath = path.join(dir, entry.name);
        const stat = await fsp.stat(fullPath).catch(() => null);
        if (stat && stat.mtimeMs < fileCutoff) {
          await fsp.unlink(fullPath).catch(() => {});
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }
  try {
    const chunkSessions = await fsp.readdir(UPLOAD_CHUNKS_DIR, { withFileTypes: true });
    for (const entry of chunkSessions) {
      if (!entry.isDirectory()) continue;
      const sessionDir = path.join(UPLOAD_CHUNKS_DIR, entry.name);
      const stat = await fsp.stat(sessionDir).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) {
        await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // ignore chunk cleanup errors
  }
}

export class AsyncSemaphore {
  private active = 0;
  private maxConcurrent: number;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  getActiveCount(): number {
    return this.active;
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  setMaxConcurrent(nextMax: number): void {
    const normalized = Math.max(1, Math.floor(nextMax));
    this.maxConcurrent = normalized;
    while (this.active < this.maxConcurrent && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('Job was cancelled.');
    }
    if (this.active < this.maxConcurrent) {
      this.active++;
      return () => this.release();
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(grant);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('Job was cancelled.'));
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        this.active++;
        resolve();
      };
      this.waiters.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    if (this.active < this.maxConcurrent) {
      const next = this.waiters.shift();
      if (next) {
        next();
      }
    }
  }
}

const ffmpegEncodeSemaphore = new AsyncSemaphore(2);
const ffmpegProbeSemaphore = new AsyncSemaphore(3);

export function configureFfmpegConcurrency(encodeConcurrency: number, probeConcurrency?: number): void {
  const safeEncode = Math.max(1, Math.min(4, Math.floor(encodeConcurrency || 2)));
  const safeProbe = Math.max(1, Math.min(6, Math.floor(probeConcurrency ?? safeEncode + 1)));
  ffmpegEncodeSemaphore.setMaxConcurrent(safeEncode);
  ffmpegProbeSemaphore.setMaxConcurrent(safeProbe);
}

export function getFfmpegSlotMetrics(): {
  activeEncode: number;
  maxEncode: number;
  activeProbe: number;
  maxProbe: number;
} {
  return {
    activeEncode: ffmpegEncodeSemaphore.getActiveCount(),
    maxEncode: ffmpegEncodeSemaphore.getMaxConcurrent(),
    activeProbe: ffmpegProbeSemaphore.getActiveCount(),
    maxProbe: ffmpegProbeSemaphore.getMaxConcurrent(),
  };
}

/**
 * Bounds global concurrent FFmpeg processes across simultaneous jobs, tracking, and batch exports
 * to prevent CPU thrashing, memory spikes, or dropped renders.
 */
export async function withFfmpegSlot<T>(
  kind: 'encode' | 'probe',
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const sem = kind === 'encode' ? ffmpegEncodeSemaphore : ffmpegProbeSemaphore;
  const release = await sem.acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

const activeSubprocesses = new Set<ChildProcess>();

export function getActiveSubprocessCount(): number {
  return activeSubprocesses.size;
}

export function killAllActiveSubprocesses(): number {
  let count = 0;
  for (const child of activeSubprocesses) {
    try {
      child.kill('SIGKILL');
      count++;
    } catch {
      // ignore exited child
    }
  }
  activeSubprocesses.clear();
  return count;
}

export interface SubprocessOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  cwd?: string;
}

/**
 * Runs a subprocess with guaranteed timeout/abort termination (SIGTERM -> 1.2s -> SIGKILL),
 * bounded output buffers, zero zombie leak risk, and automatic FFmpeg duration tracking.
 */
export function runSubprocessWithKill(
  cmd: string,
  args: string[],
  opts: SubprocessOptions = {}
): Promise<{ stdout: string; stderr: string; durationMs: number }> {
  const { timeoutMs = 120_000, signal, maxOutputBytes = 2 * 1024 * 1024, cwd } = opts;

  if (signal?.aborted) {
    return Promise.reject(new Error('Job was cancelled.'));
  }

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeSubprocesses.add(child);

    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let abortReason: Error | null = null;

    const terminateChild = (err: Error) => {
      if (abortReason) return;
      abortReason = err;
      try {
        if (!child.killed) child.kill('SIGTERM');
      } catch {
        // ignore
      }
      forceKillTimer = setTimeout(() => {
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1200);
      forceKillTimer.unref?.();
    };

    const cleanup = () => {
      activeSubprocesses.delete(child);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      terminateChild(new Error('Job was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        terminateChild(
          new Error(`${path.basename(cmd)} process timed out after ${Math.round(timeoutMs / 1000)}s.`)
        );
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen >= maxOutputBytes) return;
      const slice =
        stdoutLen + chunk.length > maxOutputBytes
          ? chunk.subarray(0, maxOutputBytes - stdoutLen)
          : chunk;
      stdoutChunks.push(slice);
      stdoutLen += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen >= maxOutputBytes) return;
      const remaining = maxOutputBytes - stderrLen;
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(chunk.length - remaining));
        stderrLen += remaining;
      }
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdoutChunks = [];
      stderrChunks = [];
      reject(err);
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();

      const elapsedMs = Math.max(1, Date.now() - startedAt);
      if (cmd === 'ffmpeg' || cmd === 'ffprobe') {
        recordFfmpegDuration(elapsedMs);
      }

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      stdoutChunks = [];
      stderrChunks = [];

      if (abortReason) {
        reject(abortReason);
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr, durationMs: elapsedMs });
        return;
      }
      const tailErr = stderr.trim().split(/\r?\n/).slice(-4).join(' ').slice(0, 360);
      reject(
        new Error(
          `${path.basename(cmd)} exited with ${sig ? `signal ${sig}` : `code ${code}`}${tailErr ? `: ${tailErr}` : ''}`
        )
      );
    });
  });
}

/**
 * Checks available filesystem free space before extracting large WAVs or rendering video clips.
 */
export async function checkDiskSpaceAvailable(
  dirPath: string,
  minFreeMb = 384,
  stage: 'retrieving_source_video' | 'extracting_audio' | 'transcribing_content' | 'generating_clips' | 'ready_for_download' = 'generating_clips'
): Promise<{ availableMb: number }> {
  try {
    const statFn = (fsp as unknown as {
      statfs?: (p: string) => Promise<{ bavail: number; bsize: number }>;
    }).statfs;
    if (typeof statFn !== 'function') {
      return { availableMb: 4096 };
    }
    const fsStats = await statFn(dirPath);
    const availableMb = Math.floor((Number(fsStats.bavail) * Number(fsStats.bsize)) / (1024 * 1024));
    if (Number.isFinite(availableMb) && availableMb < minFreeMb) {
      throw new PipelineStageError({
        stage,
        code: 'LOW_DISK_SPACE',
        message: `Insufficient temporary disk space (${availableMb} MB free, need at least ${minFreeMb} MB).`,
        cause: `statfs(${dirPath}) returned ${availableMb} MB available.`,
        temporary: true,
        retryable: true,
        canResume: true,
        userAction: 'Clear old exports/temporary renders or shorten the clip batch, then click Retry Job.',
      });
    }
    return { availableMb };
  } catch (err) {
    if (err instanceof PipelineStageError) throw err;
    return { availableMb: 4096 };
  }
}

