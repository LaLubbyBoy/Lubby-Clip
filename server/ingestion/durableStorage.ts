import fsp from 'fs/promises';
import path from 'path';
import { Storage, type Bucket } from '@google-cloud/storage';

function cleanEnv(name: string): string {
  const raw = (process.env[name] || '').trim();
  if (
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
  ) {
    return raw.slice(1, -1).trim();
  }
  return raw;
}

const GCS_BUCKET_NAME = cleanEnv('GCS_BUCKET_NAME');
const GCS_PREFIX = cleanEnv('GCS_PREFIX').replace(/^\/+|\/+$/g, '') || 'lalubby-app';

let cachedBucket: Bucket | null | undefined;

function getBucket(): Bucket | null {
  if (cachedBucket !== undefined) return cachedBucket;
  if (!GCS_BUCKET_NAME) {
    cachedBucket = null;
    return null;
  }
  const storage = new Storage();
  cachedBucket = storage.bucket(GCS_BUCKET_NAME);
  return cachedBucket;
}

export function isDurableStorageEnabled(): boolean {
  return Boolean(GCS_BUCKET_NAME);
}

function buildObjectName(relativePath: string): string {
  const cleanRel = relativePath.replace(/^\/+/, '');
  return GCS_PREFIX ? `${GCS_PREFIX}/${cleanRel}` : cleanRel;
}

export async function uploadFileToDurableStorage(
  category: 'uploads' | 'renders' | 'exports',
  key: string,
  localPath: string,
  contentType?: string
): Promise<boolean> {
  const bucket = getBucket();
  if (!bucket) return false;
  try {
    const objectName = buildObjectName(`${category}/${key}`);
    await bucket.upload(localPath, {
      destination: objectName,
      metadata: contentType ? { contentType } : undefined,
    });
    return true;
  } catch (err) {
    console.warn(`[DurableStorage] Failed uploading ${category}/${key}:`, err);
    return false;
  }
}

export async function hydrateFileFromDurableStorage(
  category: 'uploads' | 'renders' | 'exports',
  key: string,
  localDestPath: string
): Promise<boolean> {
  try {
    const st = await fsp.stat(localDestPath);
    if (st.isFile() && st.size > 0) return true;
  } catch {
    // Not present locally — check GCS
  }

  const bucket = getBucket();
  if (!bucket) return false;

  const objectName = buildObjectName(`${category}/${key}`);
  const file = bucket.file(objectName);
  const tmpPath = `${localDestPath}.${process.pid}.${Date.now()}.dl`;

  try {
    const [exists] = await file.exists();
    if (!exists) return false;
    await fsp.mkdir(path.dirname(localDestPath), { recursive: true });
    await file.download({ destination: tmpPath });
    await fsp.rename(tmpPath, localDestPath);
    return true;
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    console.warn(`[DurableStorage] Failed hydrating ${category}/${key}:`, err);
    return false;
  }
}

export async function saveJsonToDurableStorage(relativePath: string, data: unknown): Promise<void> {
  const bucket = getBucket();
  if (!bucket) return;
  try {
    const file = bucket.file(buildObjectName(relativePath));
    await file.save(JSON.stringify(data), {
      contentType: 'application/json',
      resumable: false,
    });
  } catch (err) {
    console.warn(`[DurableStorage] Failed saving JSON ${relativePath}:`, err);
  }
}

export async function loadJsonFromDurableStorage<T>(relativePath: string): Promise<T | undefined> {
  const bucket = getBucket();
  if (!bucket) return undefined;
  try {
    const file = bucket.file(buildObjectName(relativePath));
    const [exists] = await file.exists();
    if (!exists) return undefined;
    const [buf] = await file.download();
    return JSON.parse(buf.toString('utf8')) as T;
  } catch {
    return undefined;
  }
}
