import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type {
  LocalProcessingSettings,
  LocalWhisperModelId,
} from '../../src/types.ts';
import {
  HF_CACHE_DIR,
  SETTINGS_FILE_PATH,
  configureFfmpegConcurrency,
} from './security.ts';

export interface WhisperModelDescriptor {
  id: LocalWhisperModelId;
  label: string;
  approxDownloadMb: number;
  minRamMb: number;
  speedNote: string;
  installed: boolean;
}

export const WHISPER_MODEL_CATALOG: Array<Omit<WhisperModelDescriptor, 'installed'>> = [
  {
    id: 'Xenova/whisper-tiny',
    label: 'Whisper Tiny (q8, Multilingual)',
    approxDownloadMb: 42,
    minRamMb: 450,
    speedNote: 'Fastest · Lowest RAM',
  },
  {
    id: 'Xenova/whisper-base',
    label: 'Whisper Base (q8, Multilingual)',
    approxDownloadMb: 78,
    minRamMb: 750,
    speedNote: 'Balanced accuracy & speed (Recommended)',
  },
  {
    id: 'Xenova/whisper-small',
    label: 'Whisper Small (q8, Multilingual)',
    approxDownloadMb: 250,
    minRamMb: 1400,
    speedNote: 'Higher accuracy · Needs more RAM',
  },
];

export const DEFAULT_LOCAL_PROCESSING_SETTINGS: LocalProcessingSettings = {
  enableLocalTranscription: true,
  whisperModel: 'Xenova/whisper-base',
  enableLocalSubjectTracking: true,
  processingConcurrency: 2,
  enableOptionalGeminiAnalysis: true,
};

let cachedSettings: LocalProcessingSettings | null = null;

export function normalizeWhisperModelId(raw: unknown): LocalWhisperModelId {
  const s = String(raw || '').trim();
  if (s === 'Xenova/whisper-tiny' || s === 'Xenova/whisper-base' || s === 'Xenova/whisper-small') {
    return s;
  }
  return DEFAULT_LOCAL_PROCESSING_SETTINGS.whisperModel;
}

export function normalizeLocalSettings(
  input: Partial<LocalProcessingSettings> | null | undefined
): LocalProcessingSettings {
  const concurrencyRaw = Number(input?.processingConcurrency);
  const processingConcurrency = Number.isFinite(concurrencyRaw)
    ? Math.max(1, Math.min(4, Math.round(concurrencyRaw)))
    : DEFAULT_LOCAL_PROCESSING_SETTINGS.processingConcurrency;

  return {
    enableLocalTranscription:
      typeof input?.enableLocalTranscription === 'boolean'
        ? input.enableLocalTranscription
        : DEFAULT_LOCAL_PROCESSING_SETTINGS.enableLocalTranscription,
    whisperModel: normalizeWhisperModelId(input?.whisperModel),
    enableLocalSubjectTracking:
      typeof input?.enableLocalSubjectTracking === 'boolean'
        ? input.enableLocalSubjectTracking
        : DEFAULT_LOCAL_PROCESSING_SETTINGS.enableLocalSubjectTracking,
    processingConcurrency,
    enableOptionalGeminiAnalysis:
      typeof input?.enableOptionalGeminiAnalysis === 'boolean'
        ? input.enableOptionalGeminiAnalysis
        : DEFAULT_LOCAL_PROCESSING_SETTINGS.enableOptionalGeminiAnalysis,
    updatedAt: typeof input?.updatedAt === 'string' ? input.updatedAt : new Date().toISOString(),
  };
}

export function getLocalProcessingSettingsSync(): LocalProcessingSettings {
  if (cachedSettings) {
    return { ...cachedSettings };
  }
  try {
    if (fs.existsSync(SETTINGS_FILE_PATH)) {
      const raw = fs.readFileSync(SETTINGS_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalProcessingSettings>;
      cachedSettings = normalizeLocalSettings(parsed);
      configureFfmpegConcurrency(cachedSettings.processingConcurrency);
      return { ...cachedSettings };
    }
  } catch {
    // fall back to defaults
  }
  cachedSettings = { ...DEFAULT_LOCAL_PROCESSING_SETTINGS, updatedAt: new Date().toISOString() };
  configureFfmpegConcurrency(cachedSettings.processingConcurrency);
  return { ...cachedSettings };
}

export async function updateLocalProcessingSettings(
  patch: Partial<LocalProcessingSettings>
): Promise<LocalProcessingSettings> {
  const current = getLocalProcessingSettingsSync();
  const next = normalizeLocalSettings({
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  });
  cachedSettings = next;
  configureFfmpegConcurrency(next.processingConcurrency);
  const tmpPath = `${SETTINGS_FILE_PATH}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
  await fsp.rename(tmpPath, SETTINGS_FILE_PATH);
  return { ...next };
}

export function isModelCachedLocally(modelId: string): boolean {
  try {
    const clean = modelId.replace(/^\/+/, '');
    const candidates = [
      path.resolve(HF_CACHE_DIR, clean),
      path.resolve(HF_CACHE_DIR, `models--${clean.replace(/\//g, '--')}`),
    ];
    for (const modelDir of candidates) {
      if (!fs.existsSync(modelDir)) continue;
      const onnxDir = path.join(modelDir, 'onnx');
      if (fs.existsSync(onnxDir)) {
        const files = fs.readdirSync(onnxDir);
        if (files.some((f) => f.endsWith('.onnx'))) return true;
      }
      const rootFiles = fs.readdirSync(modelDir);
      if (rootFiles.some((f) => f === 'config.json' || f.endsWith('.onnx') || f === 'snapshots')) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function getInstalledWhisperModels(): WhisperModelDescriptor[] {
  return WHISPER_MODEL_CATALOG.map((item) => ({
    ...item,
    installed: isModelCachedLocally(item.id),
  }));
}
