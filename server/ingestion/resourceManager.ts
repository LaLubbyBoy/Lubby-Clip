import fs from 'fs';
import os from 'os';
import type { SystemResourceStatus } from '../../src/types.ts';
import {
  AsyncSemaphore,
  configureFfmpegConcurrency,
  getFfmpegSlotMetrics,
} from './security.ts';
import { getLocalProcessingSettingsSync } from './localSettings.ts';

interface LoadedModelHandle {
  name: string;
  dispose: () => Promise<void>;
  loadedAt: number;
}

const whisperSemaphore = new AsyncSemaphore(1);
const visionSemaphore = new AsyncSemaphore(1);

const loadedModels: Partial<Record<'whisper' | 'vision', LoadedModelHandle>> = {};

export function readMemInfoAvailableMb(): {
  totalRamMb: number;
  freeRamMb: number;
  availableRamMb: number;
} {
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
  let availableRamMb = freeRamMb;
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = raw.match(/^MemAvailable:\s*(\d+)\s*kB/m);
    if (match?.[1]) {
      availableRamMb = Math.round(Number(match[1]) / 1024);
    }
  } catch {
    // non-Linux fallback uses os.freemem
  }
  return { totalRamMb, freeRamMb, availableRamMb };
}

export function syncEffectiveFfmpegConcurrency(): number {
  const settings = getLocalProcessingSettingsSync();
  const { availableRamMb } = readMemInfoAvailableMb();
  let effective = settings.processingConcurrency;
  if (availableRamMb < 850) {
    effective = 1;
  } else if (availableRamMb < 1450) {
    effective = Math.min(effective, 2);
  }
  configureFfmpegConcurrency(effective);
  return effective;
}

export async function withWhisperSlot<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  syncEffectiveFfmpegConcurrency();
  const release = await whisperSemaphore.acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function withVisionSlot<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  syncEffectiveFfmpegConcurrency();
  const release = await visionSemaphore.acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

export function registerLoadedLocalModel(
  kind: 'whisper' | 'vision',
  name: string,
  dispose: () => Promise<void>
): void {
  loadedModels[kind] = {
    name,
    dispose,
    loadedAt: Date.now(),
  };
}

export function clearLoadedLocalModel(kind: 'whisper' | 'vision'): void {
  delete loadedModels[kind];
}

/**
 * Ensures we never accumulate multiple large AI models in memory unnecessarily.
 * When switching between Whisper & Vision (or when free RAM drops below budget),
 * gracefully disposes the dormant model first.
 */
export async function ensureRamForModel(
  kind: 'whisper' | 'vision',
  minPreferredAvailableMb = 1600
): Promise<void> {
  const otherKind: 'whisper' | 'vision' = kind === 'whisper' ? 'vision' : 'whisper';
  const otherHandle = loadedModels[otherKind];
  const { availableRamMb } = readMemInfoAvailableMb();

  if (otherHandle && (availableRamMb < minPreferredAvailableMb || availableRamMb < 2200)) {
    delete loadedModels[otherKind];
    try {
      await otherHandle.dispose();
    } catch {
      // ignore disposal cleanup error
    }
    if (typeof globalThis.gc === 'function') {
      try {
        globalThis.gc();
      } catch {
        // ignore
      }
    }
  }
}

export async function unloadAllLocalModels(): Promise<{ unloaded: string[] }> {
  const unloaded: string[] = [];
  for (const kind of ['whisper', 'vision'] as const) {
    const handle = loadedModels[kind];
    if (handle) {
      delete loadedModels[kind];
      unloaded.push(handle.name);
      try {
        await handle.dispose();
      } catch {
        // ignore
      }
    }
  }
  return { unloaded };
}

export function getSystemResourceStatus(): SystemResourceStatus {
  const mem = readMemInfoAvailableMb();
  const ffmpeg = getFfmpegSlotMetrics();
  return {
    totalRamMb: mem.totalRamMb,
    freeRamMb: mem.freeRamMb,
    availableRamMb: mem.availableRamMb,
    processRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    cpuCount: Math.max(1, os.cpus()?.length || 1),
    activeFfmpegEncode: ffmpeg.activeEncode,
    activeFfmpegProbe: ffmpeg.activeProbe,
    maxFfmpegEncode: ffmpeg.maxEncode,
    maxFfmpegProbe: ffmpeg.maxProbe,
    activeWhisperJobs: whisperSemaphore.getActiveCount(),
    activeVisionJobs: visionSemaphore.getActiveCount(),
    loadedWhisperModel: loadedModels.whisper?.name || null,
    loadedVisionModel: loadedModels.vision?.name || null,
  };
}
