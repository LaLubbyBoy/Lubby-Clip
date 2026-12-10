import path from 'path';
import fsp from 'fs/promises';
import crypto from 'crypto';
import type {
  IngestionStageKey,
  SourcePlatform,
  UrlClassification,
} from '../../src/types.ts';
import {
  UPLOAD_DIR,
  checkDiskSpaceAvailable,
  downloadRemoteFileSafely,
  safeFetchPublic,
  safeResolveInDir,
  validateSafePublicUrl,
} from './security.ts';
import {
  downloadHlsStreamToMp4,
  mergeVideoAndAudioStreamsToMp4,
  readOrCreateSourceMeta,
  validateAudioStreamAndAudibility,
  verifyVideoDecodableAndExtractThumb,
} from './mediaVerify.ts';

const MAX_RETRIEVAL_BYTES = 1024 * 1024 * 1024;
const MAX_AUDIO_RETRIEVAL_BYTES = 250 * 1024 * 1024;

function sanitizeUrlForLog(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname.slice(0, 64)}`;
  } catch {
    return '[invalid-url]';
  }
}

function logTikTokDiag(stage: string, details: Record<string, unknown>): void {
  console.log('[TikTokExtraction]', JSON.stringify({ stage, ...details }));
}

export interface PlatformTokens {
  tiktok?: string;
  twitch?: string;
  meta?: string;
}

export interface AdapterRetrievalResult {
  ok: boolean;
  url: string;
  classification: UrlClassification;
  platform: SourcePlatform;
  retrievalMethod: string;
  title: string;
  author: string;
  description: string;
  durationSec: number;
  sourceId?: string;
  uploadedFileKey?: string;
  uploadedStreamUrl?: string;
  thumbnailUrl?: string;
  hasAudio: boolean;
  requiresAuth?: boolean;
  missingCredentials?: string[];
  errorCode?: string;
  errorMessage?: string;
}

export type StageReporter = (
  stage: IngestionStageKey,
  detail: string,
  progressPct?: number
) => void;

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .trim();
}

function extractMetaContent(html: string, keys: string[]): string {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const r1 = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      'i'
    );
    const m1 = html.match(r1);
    if (m1?.[1]) return decodeHtmlEntities(m1[1]);
    const r2 = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      'i'
    );
    const m2 = html.match(r2);
    if (m2?.[1]) return decodeHtmlEntities(m2[1]);
  }
  return '';
}

export function classifyUrl(parsed: URL): {
  classification: UrlClassification;
  platform: SourcePlatform;
} {
  const h = parsed.hostname.toLowerCase();
  const p = parsed.pathname.toLowerCase();

  if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(p)) {
    return { classification: 'direct_video_url', platform: 'Direct Video URL' };
  }
  if (h.includes('tiktok.com')) {
    return { classification: 'social_media_url', platform: 'TikTok' };
  }
  if (h.includes('twitch.tv')) {
    return { classification: 'social_media_url', platform: 'Twitch' };
  }
  if (h.includes('facebook.com') || h.includes('fb.watch')) {
    return { classification: 'social_media_url', platform: 'Facebook' };
  }
  if (h.includes('instagram.com')) {
    return { classification: 'social_media_url', platform: 'Instagram' };
  }
  if (h.includes('twitter.com') || h.includes('x.com')) {
    return { classification: 'social_media_url', platform: 'X' };
  }
  if (h.includes('vimeo.com')) {
    return { classification: 'social_media_url', platform: 'Vimeo' };
  }
  return { classification: 'webpage_url', platform: 'Webpage' };
}

export async function finalizeVerifiedVideo(params: {
  fileKey: string;
  filePath: string;
  url: string;
  classification: UrlClassification;
  platform: SourcePlatform;
  retrievalMethod: string;
  title: string;
  author: string;
  description: string;
  signal?: AbortSignal;
  onStage?: StageReporter;
}): Promise<AdapterRetrievalResult> {
  params.onStage?.('verifying_video', 'Verifying video frames, duration, audio track, and codec integrity...');
  try {
    const { sourceId, probe } = await readOrCreateSourceMeta(params.fileKey, params.filePath, params.signal);
    const thumbKey = `${path.parse(params.fileKey).name}.jpg`;
    const thumbPath = safeResolveInDir(UPLOAD_DIR, thumbKey);
    await verifyVideoDecodableAndExtractThumb(params.filePath, thumbPath, probe.durationSec, params.signal);

    return {
      ok: true,
      url: params.url,
      classification: params.classification,
      platform: params.platform,
      retrievalMethod: params.retrievalMethod,
      title: params.title || `${params.platform} Video`,
      author: params.author,
      description: params.description,
      durationSec: Math.round(probe.durationSec),
      sourceId,
      uploadedFileKey: params.fileKey,
      uploadedStreamUrl: `/api/media/${params.fileKey}`,
      thumbnailUrl: `/api/media/${thumbKey}`,
      hasAudio: probe.hasAudio,
    };
  } catch (err) {
    await fsp.unlink(params.filePath).catch(() => {});
    return {
      ok: false,
      url: params.url,
      classification: params.classification,
      platform: params.platform,
      retrievalMethod: params.retrievalMethod,
      title: params.title || `${params.platform} Video`,
      author: params.author,
      description: params.description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'UNDECODABLE_VIDEO',
      errorMessage:
        err instanceof Error
          ? err.message
          : 'Retrieved file failed video frame decoding or FFprobe verification.',
    };
  }
}

export async function retrieveDirectStreamFile(params: {
  streamUrl: string;
  pageUrl: string;
  classification: UrlClassification;
  platform: SourcePlatform;
  retrievalMethod: string;
  title: string;
  author: string;
  description: string;
  extHint?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStage?: StageReporter;
}): Promise<AdapterRetrievalResult> {
  const safeExt = ['.mp4', '.mov', '.webm', '.m4v'].includes((params.extHint || '').toLowerCase())
    ? (params.extHint as string).toLowerCase()
    : '.mp4';
  const fileKey = `${crypto.randomUUID()}${safeExt}`;
  const filePath = safeResolveInDir(UPLOAD_DIR, fileKey);

  await checkDiskSpaceAvailable(UPLOAD_DIR, 512, 'retrieving_source_video');
  params.onStage?.('retrieving_source_video', `Downloading real source video stream via ${params.retrievalMethod}...`);
  const dl = await downloadRemoteFileSafely(
    params.streamUrl,
    filePath,
    MAX_RETRIEVAL_BYTES,
    params.headers,
    params.timeoutMs ?? 300000,
    params.signal
  );

  if (!dl.ok) {
    return {
      ok: false,
      url: params.pageUrl,
      classification: params.classification,
      platform: params.platform,
      retrievalMethod: params.retrievalMethod,
      title: params.title,
      author: params.author,
      description: params.description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'DOWNLOAD_FAILED',
      errorMessage: dl.error || 'Could not download source video stream.',
    };
  }

  return finalizeVerifiedVideo({
    fileKey,
    filePath,
    url: params.pageUrl,
    classification: params.classification,
    platform: params.platform,
    retrievalMethod: params.retrievalMethod,
    title: params.title,
    author: params.author,
    description: params.description,
    signal: params.signal,
    onStage: params.onStage,
  });
}

// 1. Direct Video URL Adapter (.mp4, .mov, .webm)
async function directVideoAdapter(
  parsed: URL,
  onStage?: StageReporter,
  signal?: AbortSignal
): Promise<AdapterRetrievalResult> {
  const ext = path.extname(parsed.pathname).toLowerCase() || '.mp4';
  const slug = path.basename(parsed.pathname, ext) || parsed.hostname;
  onStage?.('accessing_video', `Connecting to direct video URL (${ext.toUpperCase()})...`);
  return retrieveDirectStreamFile({
    streamUrl: parsed.toString(),
    pageUrl: parsed.toString(),
    classification: 'direct_video_url',
    platform: 'Direct Video URL',
    retrievalMethod: `Direct HTTP Video (${ext.toUpperCase()})`,
    title: decodeURIComponent(slug).replace(/[_-]+/g, ' ').slice(0, 80),
    author: parsed.hostname,
    description: '',
    extHint: ext,
    signal,
    onStage,
  });
}

interface TikTokBitrateAudioEntry {
  Bitrate?: number;
  AudioQuality?: number;
  AudioDataSize?: string | number;
  CodecType?: string;
  Format?: string;
  AudioFormat?: string;
  MediaType?: string;
  UrlList?: {
    MainUrl?: string;
    BackupUrl?: string;
    FallbackUrl?: string;
  };
}

interface TikTokBitrateEntry {
  Bitrate?: number;
  CodecType?: string;
  GearName?: string;
  PlayAddr?: {
    UrlList?: string[];
    DataSize?: string | number;
    Width?: number;
    Height?: number;
  };
}

interface TikTokItemStruct {
  id?: string;
  desc?: string;
  privateItem?: boolean;
  imagePost?: unknown;
  author?: { uniqueId?: string; nickname?: string };
  music?: {
    id?: string;
    playUrl?: string;
    title?: string;
    original?: boolean;
    duration?: number;
  };
  video?: {
    duration?: number;
    playAddr?: string;
    downloadAddr?: string;
    PlayAddrStruct?: {
      UrlList?: string[];
      DataSize?: string | number;
      Width?: number;
      Height?: number;
    };
    bitrateInfo?: TikTokBitrateEntry[];
    bitrateAudioInfo?: TikTokBitrateAudioEntry[];
  };
}

interface TikTokVideoCandidate {
  url: string;
  label: string;
  isAdaptiveVideoOnly: boolean;
  gearName?: string;
  codecType?: string;
  expectedSizeBytes?: number;
}

interface TikTokAudioCandidate {
  url: string;
  label: string;
  extHint: '.m4a' | '.mp3' | '.mp4';
  expectedSizeBytes?: number;
}

function extractTikTokItemFromHtml(html: string): {
  item: TikTokItemStruct | null;
  statusCode?: number;
  statusMsg?: string;
  hydrationSource?: string;
} {
  const universalMatch = html.match(
    /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
  );
  if (universalMatch?.[1]) {
    try {
      const data = JSON.parse(universalMatch[1]) as {
        __DEFAULT_SCOPE__?: {
          'webapp.video-detail'?: {
            statusCode?: number;
            statusMsg?: string;
            itemInfo?: { itemStruct?: TikTokItemStruct };
          };
        };
      };
      const detail = data?.__DEFAULT_SCOPE__?.['webapp.video-detail'];
      if (detail) {
        return {
          item: detail.itemInfo?.itemStruct || null,
          statusCode: detail.statusCode,
          statusMsg: detail.statusMsg,
          hydrationSource: '__UNIVERSAL_DATA_FOR_REHYDRATION__',
        };
      }
    } catch {
      // fall through to SIGI_STATE
    }
  }

  const sigiMatch = html.match(/<script id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/);
  if (sigiMatch?.[1]) {
    try {
      const sigi = JSON.parse(sigiMatch[1]) as {
        ItemModule?: Record<string, TikTokItemStruct>;
      };
      const firstItem = Object.values(sigi.ItemModule || {})[0] || null;
      if (firstItem) {
        return { item: firstItem, hydrationSource: 'SIGI_STATE' };
      }
    } catch {
      // ignore parse failure
    }
  }

  return { item: null };
}

function sortDirectCdnUrlsFirst(urls: string[]): string[] {
  const cdnDirect: string[] = [];
  const playEndpoint: string[] = [];
  for (const u of urls) {
    if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) continue;
    if (/\/aweme\/v1\/play\//i.test(u)) {
      playEndpoint.push(u);
    } else {
      cdnDirect.push(u);
    }
  }
  return [...cdnDirect, ...playEndpoint];
}

function collectTikTokVideoCandidates(video?: TikTokItemStruct['video']): TikTokVideoCandidate[] {
  if (!video) return [];

  const muxedList: TikTokVideoCandidate[] = [];
  const adaptiveList: TikTokVideoCandidate[] = [];
  const primarySize = Number(video.PlayAddrStruct?.DataSize || 0) || undefined;

  if (video.playAddr) {
    muxedList.push({
      url: video.playAddr,
      label: 'video.playAddr',
      isAdaptiveVideoOnly: false,
      codecType: 'h264',
      expectedSizeBytes: primarySize,
    });
  }
  if (video.downloadAddr) {
    muxedList.push({
      url: video.downloadAddr,
      label: 'video.downloadAddr',
      isAdaptiveVideoOnly: false,
      codecType: 'h264',
    });
  }
  if (Array.isArray(video.PlayAddrStruct?.UrlList)) {
    for (const u of sortDirectCdnUrlsFirst(video.PlayAddrStruct.UrlList)) {
      muxedList.push({
        url: u,
        label: 'PlayAddrStruct',
        isAdaptiveVideoOnly: false,
        codecType: 'h264',
        expectedSizeBytes: primarySize,
      });
    }
  }

  if (Array.isArray(video.bitrateInfo)) {
    for (const b of video.bitrateInfo) {
      const urls = Array.isArray(b?.PlayAddr?.UrlList)
        ? sortDirectCdnUrlsFirst(b.PlayAddr.UrlList)
        : [];
      const gearName = b?.GearName || '';
      const isAdapt = /^adapt_/i.test(gearName);
      const sizeBytes = Number(b?.PlayAddr?.DataSize || 0) || undefined;
      for (const u of urls) {
        const entry: TikTokVideoCandidate = {
          url: u,
          label: `bitrateInfo(${gearName || b.CodecType || 'variant'})`,
          isAdaptiveVideoOnly: isAdapt,
          gearName,
          codecType: b?.CodecType,
          expectedSizeBytes: sizeBytes,
        };
        if (isAdapt) {
          adaptiveList.push(entry);
        } else {
          muxedList.push(entry);
        }
      }
    }
  }

  const combined = [...muxedList, ...adaptiveList];
  const unique: TikTokVideoCandidate[] = [];
  const seen = new Set<string>();
  for (const c of combined) {
    if (/^https?:\/\//i.test(c.url) && !seen.has(c.url)) {
      seen.add(c.url);
      unique.push(c);
    }
  }
  return unique;
}

function collectTikTokCandidateUrls(video?: TikTokItemStruct['video']): string[] {
  return collectTikTokVideoCandidates(video).map((c) => c.url);
}

function collectTikTokAudioCandidates(item?: TikTokItemStruct | null): TikTokAudioCandidate[] {
  if (!item) return [];
  const out: TikTokAudioCandidate[] = [];
  const seen = new Set<string>();

  const dashAudios = Array.isArray(item.video?.bitrateAudioInfo)
    ? [...item.video!.bitrateAudioInfo].sort((a, b) => (b.Bitrate || 0) - (a.Bitrate || 0))
    : [];

  for (const entry of dashAudios) {
    const rawUrls = [
      entry?.UrlList?.MainUrl,
      entry?.UrlList?.BackupUrl,
      entry?.UrlList?.FallbackUrl,
    ].filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u));
    const orderedUrls = sortDirectCdnUrlsFirst(rawUrls);
    const sizeBytes = Number(entry?.AudioDataSize || 0) || undefined;
    const kbps = entry?.Bitrate ? `${Math.round(entry.Bitrate / 1000)}kbps` : 'aac';
    for (const u of orderedUrls) {
      if (!seen.has(u)) {
        seen.add(u);
        out.push({
          url: u,
          label: `bitrateAudioInfo(${kbps} ${entry.AudioFormat || entry.Format || 'dash'})`,
          extHint: '.m4a',
          expectedSizeBytes: sizeBytes,
        });
      }
    }
  }

  const musicUrl = item.music?.playUrl;
  if (typeof musicUrl === 'string' && /^https?:\/\//i.test(musicUrl) && !seen.has(musicUrl)) {
    seen.add(musicUrl);
    out.push({
      url: musicUrl,
      label: 'music.playUrl',
      extHint: '.mp3',
    });
  }

  return out;
}

// 2. TikTok Adapter (Web Hydration Stream + Separate DASH Audio Merge + Canonical Fallback)
async function tiktokAdapter(
  parsed: URL,
  tokens: PlatformTokens,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', 'Querying TikTok video metadata & stream endpoint...');

  let title = '';
  let author = '';
  let description = '';
  let cookieHeader = '';
  let resolvedUrl = parsed.toString();

  const videoIdMatch = parsed.pathname.match(/\/(?:video|v|photo)\/(\d+)/);
  let videoId = videoIdMatch?.[1] || parsed.searchParams.get('item_id') || '';

  logTikTokDiag('url_recognized', {
    url: sanitizeUrlForLog(parsed.toString()),
    videoId: videoId || null,
  });

  // Public TikTok oEmbed resolves short links (vm/vt/t/) and attribution reliably
  try {
    const oembedResp = await fetch(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(parsed.toString())}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (oembedResp.ok) {
      const oembed = (await oembedResp.json()) as {
        title?: string;
        author_name?: string;
        author_unique_id?: string;
        embed_product_id?: string;
      };
      if (oembed.title && !title) title = oembed.title;
      if (oembed.author_name) author = oembed.author_name;
      if (!videoId && oembed.embed_product_id && /^\d+$/.test(oembed.embed_product_id)) {
        videoId = oembed.embed_product_id;
      }
    }
  } catch {
    // ignore oEmbed errors
  }

  // Optional TikTok OAuth API v2 metadata enrichment if user connected TikTok OAuth
  if (tokens.tiktok && videoId) {
    try {
      const apiResp = await fetch(
        'https://open.tiktokapis.com/v2/video/query/?fields=id,title,video_description,duration',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokens.tiktok}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filters: { video_ids: [videoId] } }),
          signal: AbortSignal.timeout(6000),
        }
      );
      if (apiResp.ok) {
        const apiJson = (await apiResp.json()) as {
          data?: { videos?: Array<{ title?: string; video_description?: string }> };
        };
        const vid = apiJson?.data?.videos?.[0];
        if (vid?.title) title = vid.title;
        if (vid?.video_description) description = vid.video_description;
      }
    } catch {
      // fall through to public stream resolution
    }
  }

  let extractedItem: TikTokItemStruct | null = null;
  let detailStatusCode: number | undefined;
  let detailStatusMsg: string | undefined;
  let hydrationSource: string | undefined;

  const tryFetchTikTokPage = async (
    targetUrl: string,
    extraHeaders?: Record<string, string>
  ) => {
    const { response, finalUrl, cookieHeader: jarCookies } = await safeFetchPublic(targetUrl, {
      timeoutMs: 12000,
      headers: extraHeaders,
    });
    if (jarCookies) cookieHeader = jarCookies;
    resolvedUrl = finalUrl.toString();
    const finalIdMatch = finalUrl.pathname.match(/\/(?:video|v|photo)\/(\d+)/);
    if (!videoId && finalIdMatch?.[1]) {
      videoId = finalIdMatch[1];
    }
    const html = await response.text();
    return extractTikTokItemFromHtml(html);
  };

  try {
    const firstPass = await tryFetchTikTokPage(parsed.toString());
    extractedItem = firstPass.item;
    detailStatusCode = firstPass.statusCode;
    detailStatusMsg = firstPass.statusMsg;
    hydrationSource = firstPass.hydrationSource;

    // Retry via canonical /@/video/{id} with warmed cookies if initial URL lacked video data
    if ((!extractedItem || collectTikTokCandidateUrls(extractedItem.video).length === 0) && videoId) {
      const canonicalUrl = `https://www.tiktok.com/@/video/${videoId}`;
      const secondPass = await tryFetchTikTokPage(
        canonicalUrl,
        cookieHeader ? { Cookie: cookieHeader } : undefined
      );
      if (secondPass.item) {
        extractedItem = secondPass.item;
        detailStatusCode = secondPass.statusCode;
        detailStatusMsg = secondPass.statusMsg;
        hydrationSource = secondPass.hydrationSource;
      }
    }

    // Third pass: mobile Safari UA fallback if desktop SSR still withheld stream URLs
    if (
      !extractedItem?.privateItem &&
      !extractedItem?.imagePost &&
      collectTikTokCandidateUrls(extractedItem?.video).length === 0 &&
      videoId
    ) {
      const mobilePass = await tryFetchTikTokPage(`https://www.tiktok.com/@/video/${videoId}`, {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      });
      if (mobilePass.item && collectTikTokCandidateUrls(mobilePass.item.video).length > 0) {
        extractedItem = mobilePass.item;
        detailStatusCode = mobilePass.statusCode;
        detailStatusMsg = mobilePass.statusMsg;
        hydrationSource = `${mobilePass.hydrationSource || 'HTML'}:mobileUA`;
      }
    }
  } catch (err) {
    logTikTokDiag('page_fetch_failed', {
      videoId,
      error: err instanceof Error ? err.message : 'Failed to access TikTok page',
    });
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'TikTok',
      retrievalMethod: 'TikTok Adapter',
      title: title || 'TikTok Video',
      author,
      description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'NETWORK_ERROR',
      errorMessage:
        err instanceof Error ? err.message : 'Failed to access TikTok video page.',
    };
  }

  if (extractedItem) {
    if (extractedItem.desc && !title) title = extractedItem.desc.slice(0, 90);
    if (extractedItem.desc && !description) description = extractedItem.desc;
    if (extractedItem.author?.nickname || extractedItem.author?.uniqueId) {
      author = extractedItem.author.nickname || extractedItem.author.uniqueId || author;
    }

    if (extractedItem.privateItem) {
      return {
        ok: false,
        url: resolvedUrl,
        classification: 'social_media_url',
        platform: 'TikTok',
        retrievalMethod: 'TikTok Public Web Adapter',
        title: title || 'Private TikTok Video',
        author,
        description,
        durationSec: 0,
        hasAudio: false,
        requiresAuth: true,
        errorCode: 'PRIVATE_VIDEO',
        errorMessage:
          'This TikTok video is marked private by its creator and cannot be retrieved publicly. Upload the video file directly instead.',
      };
    }

    if (extractedItem.imagePost || /\/photo\/\d+/i.test(resolvedUrl)) {
      return {
        ok: false,
        url: resolvedUrl,
        classification: 'social_media_url',
        platform: 'TikTok',
        retrievalMethod: 'TikTok Public Web Adapter',
        title: title || 'TikTok Photo Post',
        author,
        description,
        durationSec: 0,
        hasAudio: false,
        errorCode: 'UNSUPPORTED_MEDIA_TYPE',
        errorMessage:
          'This TikTok link is a photo/slideshow post rather than a playable video stream. Paste a TikTok video link or upload an MP4 directly.',
      };
    }
  }

  const videoCandidates = collectTikTokVideoCandidates(extractedItem?.video);
  const audioCandidates = collectTikTokAudioCandidates(extractedItem);

  logTikTokDiag('representations_parsed', {
    videoId: videoId || extractedItem?.id || null,
    hydrationSource: hydrationSource || null,
    durationSec: extractedItem?.video?.duration || null,
    muxedCandidates: videoCandidates
      .filter((c) => !c.isAdaptiveVideoOnly)
      .map((c) => ({
        label: c.label,
        host: sanitizeUrlForLog(c.url),
        sizeMB: c.expectedSizeBytes ? Math.round(c.expectedSizeBytes / (1024 * 1024)) : null,
      })),
    adaptiveCandidates: videoCandidates
      .filter((c) => c.isAdaptiveVideoOnly)
      .map((c) => ({
        label: c.label,
        codec: c.codecType,
        host: sanitizeUrlForLog(c.url),
        sizeMB: c.expectedSizeBytes ? Math.round(c.expectedSizeBytes / (1024 * 1024)) : null,
      })),
    separateAudioCandidates: audioCandidates.map((a) => ({
      label: a.label,
      host: sanitizeUrlForLog(a.url),
      sizeMB: a.expectedSizeBytes ? Math.round(a.expectedSizeBytes / (1024 * 1024)) : null,
    })),
  });

  if (videoCandidates.length === 0) {
    const missingCreds =
      !process.env.TIKTOK_CLIENT_KEY || !process.env.TIKTOK_CLIENT_SECRET
        ? ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET']
        : undefined;
    const statusHint =
      detailStatusCode && detailStatusCode !== 0
        ? ` (TikTok status ${detailStatusCode}${detailStatusMsg ? `: ${detailStatusMsg}` : ''})`
        : '';
    return {
      ok: false,
      url: resolvedUrl,
      classification: 'social_media_url',
      platform: 'TikTok',
      retrievalMethod: 'TikTok Adapter',
      title: title || 'TikTok Video',
      author,
      description,
      durationSec: 0,
      hasAudio: false,
      requiresAuth: true,
      missingCredentials: missingCreds,
      errorCode: 'TIKTOK_STREAM_UNAVAILABLE',
      errorMessage: `TikTok did not expose a playable video stream for this link${statusHint} — it may be private, deleted, region-restricted, age-gated, or protected by anti-bot verification. Upload the MP4 video file directly instead.`,
    };
  }

  const reqHeaders: Record<string, string> = {
    Referer: 'https://www.tiktok.com/',
    Origin: 'https://www.tiktok.com',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };

  let lastDownloadFailure: AdapterRetrievalResult | null = null;
  let silentFallback: AdapterRetrievalResult | null = null;
  const candidateErrors: string[] = [];
  const hasSeparateAudioMetadata =
    audioCandidates.length > 0 || Boolean(extractedItem?.music?.title);

  // Try muxed streams first; only check adaptive streams if muxed failed or lacked audio, and stop checking more adaptive video-only streams once we already have one valid adaptive video stream + separate audio URLs ready to merge.
  for (const cand of videoCandidates) {
    if (cand.isAdaptiveVideoOnly && silentFallback && audioCandidates.length > 0) {
      break;
    }

    const result = await retrieveDirectStreamFile({
      streamUrl: cand.url,
      pageUrl: resolvedUrl,
      classification: 'social_media_url',
      platform: 'TikTok',
      retrievalMethod: 'TikTok Authorized Web Stream',
      title: title || 'TikTok Video',
      author,
      description,
      extHint: '.mp4',
      headers: reqHeaders,
      timeoutMs: 360000,
      onStage,
    });

    if (result.ok) {
      if (result.hasAudio && result.uploadedFileKey) {
        const verifiedPath = safeResolveInDir(UPLOAD_DIR, result.uploadedFileKey);
        try {
          const { probe } = await readOrCreateSourceMeta(result.uploadedFileKey, verifiedPath);
          const audioCheck = await validateAudioStreamAndAudibility(
            verifiedPath,
            probe.audioStreamIndex ?? 0
          );
          logTikTokDiag('combined_stream_verified', {
            videoId,
            selectedCandidate: cand.label,
            host: sanitizeUrlForLog(cand.url),
            videoCodec: probe.codecName,
            audioCodec: probe.audioCodec,
            audioSampleRate: probe.audioSampleRate,
            audioChannels: probe.audioChannels,
            videoDurationSec: probe.videoDurationSec,
            audioDurationSec: probe.audioDurationSec,
            audioMeanVolumeDb: audioCheck.meanVolumeDb,
            audioIsAudible: audioCheck.isAudible,
          });
        } catch (auditErr) {
          logTikTokDiag('combined_audio_decode_warning', {
            videoId,
            selectedCandidate: cand.label,
            error: auditErr instanceof Error ? auditErr.message : 'audio verify failed',
          });
        }

        if (silentFallback?.uploadedFileKey) {
          await fsp
            .unlink(safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey))
            .catch(() => {});
        }
        return result;
      }

      logTikTokDiag('candidate_video_only', {
        videoId,
        candidate: cand.label,
        host: sanitizeUrlForLog(cand.url),
        durationSec: result.durationSec,
      });

      if (!silentFallback) {
        silentFallback = result;
      } else if (result.uploadedFileKey) {
        await fsp
          .unlink(safeResolveInDir(UPLOAD_DIR, result.uploadedFileKey))
          .catch(() => {});
      }
    } else {
      const msg = `${cand.label}: ${result.errorMessage || 'download failed'}`;
      candidateErrors.push(msg);
      logTikTokDiag('candidate_failed', {
        videoId,
        candidate: cand.label,
        host: sanitizeUrlForLog(cand.url),
        error: result.errorMessage,
      });
      lastDownloadFailure = result;
    }
  }

  // If only a video-only DASH/stream could be retrieved, download separate audio (bitrateAudioInfo first, then music.playUrl) and merge cleanly via FFmpeg.
  const audioErrors: string[] = [];
  if (silentFallback?.uploadedFileKey && audioCandidates.length > 0) {
    const videoPath = safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey);
    for (const audioCand of audioCandidates) {
      const audioTempPath = safeResolveInDir(
        UPLOAD_DIR,
        `${crypto.randomUUID()}${audioCand.extHint}`
      );
      const mergedKey = `${crypto.randomUUID()}.mp4`;
      const mergedPath = safeResolveInDir(UPLOAD_DIR, mergedKey);

      try {
        onStage?.(
          'retrieving_source_video',
          `Retrieving separate TikTok audio stream (${audioCand.label})...`
        );
        let audioDl = await downloadRemoteFileSafely(
          audioCand.url,
          audioTempPath,
          MAX_AUDIO_RETRIEVAL_BYTES,
          reqHeaders,
          180000
        );
        if (!audioDl.ok) {
          audioDl = await downloadRemoteFileSafely(
            audioCand.url,
            audioTempPath,
            MAX_AUDIO_RETRIEVAL_BYTES,
            undefined,
            180000
          );
        }

        if (!audioDl.ok) {
          const reason = `${audioCand.label}: ${audioDl.error || 'audio download failed'}`;
          audioErrors.push(reason);
          logTikTokDiag('separate_audio_download_failed', {
            videoId,
            audioCandidate: audioCand.label,
            host: sanitizeUrlForLog(audioCand.url),
            error: audioDl.error,
          });
          continue;
        }

        logTikTokDiag('separate_audio_downloaded', {
          videoId,
          audioCandidate: audioCand.label,
          bytesWritten: audioDl.bytesWritten,
          contentType: audioDl.contentType,
        });

        onStage?.('retrieving_source_video', 'Merging TikTok video and audio streams via FFmpeg...');
        await mergeVideoAndAudioStreamsToMp4(videoPath, audioTempPath, mergedPath);

        const mergedRes = await finalizeVerifiedVideo({
          fileKey: mergedKey,
          filePath: mergedPath,
          url: resolvedUrl,
          classification: 'social_media_url',
          platform: 'TikTok',
          retrievalMethod: `TikTok Merged Video + ${audioCand.label}`,
          title: title || 'TikTok Video',
          author,
          description,
          onStage,
        });

        if (mergedRes.ok && mergedRes.hasAudio && mergedRes.uploadedFileKey) {
          const { probe } = await readOrCreateSourceMeta(mergedRes.uploadedFileKey, mergedPath);
          const audioCheck = await validateAudioStreamAndAudibility(
            mergedPath,
            probe.audioStreamIndex ?? 0
          );
          logTikTokDiag('merged_stream_verified', {
            videoId,
            audioCandidate: audioCand.label,
            videoCodec: probe.codecName,
            audioCodec: probe.audioCodec,
            audioSampleRate: probe.audioSampleRate,
            audioChannels: probe.audioChannels,
            videoDurationSec: probe.videoDurationSec,
            audioDurationSec: probe.audioDurationSec,
            audioMeanVolumeDb: audioCheck.meanVolumeDb,
            audioIsAudible: audioCheck.isAudible,
          });
          await fsp.unlink(videoPath).catch(() => {});
          await fsp.unlink(audioTempPath).catch(() => {});
          return mergedRes;
        }
      } catch (mergeErr) {
        const reason = `${audioCand.label}: ${mergeErr instanceof Error ? mergeErr.message : 'FFmpeg merge failed'}`;
        audioErrors.push(reason);
        logTikTokDiag('separate_audio_merge_failed', {
          videoId,
          audioCandidate: audioCand.label,
          error: reason,
        });
        await fsp.unlink(mergedPath).catch(() => {});
      } finally {
        await fsp.unlink(audioTempPath).catch(() => {});
      }
    }
  }

  if (silentFallback) {
    if (!hasSeparateAudioMetadata) {
      logTikTokDiag('silent_source_accepted', {
        videoId,
        note: 'Post contains no separate music/audio metadata; returning genuine silent video.',
      });
      return silentFallback;
    }
    if (silentFallback.uploadedFileKey) {
      await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey)).catch(() => {});
    }
    const detailReason =
      audioErrors[0] || candidateErrors[0] || 'Audio stream could not be retrieved or merged.';
    logTikTokDiag('audio_retrieval_failed_final', {
      videoId,
      detailReason,
      audioErrorCount: audioErrors.length,
    });
    return {
      ok: false,
      url: resolvedUrl,
      classification: 'social_media_url',
      platform: 'TikTok',
      retrievalMethod: 'TikTok Adapter',
      title: title || 'TikTok Video',
      author,
      description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'TIKTOK_AUDIO_UNAVAILABLE',
      errorMessage: `TikTok audio retrieval failed (${detailReason}). Try again or upload the MP4 directly if TikTok restricts stream access.`,
    };
  }

  return (
    lastDownloadFailure || {
      ok: false,
      url: resolvedUrl,
      classification: 'social_media_url',
      platform: 'TikTok',
      retrievalMethod: 'TikTok Adapter',
      title: title || 'TikTok Video',
      author,
      description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'DOWNLOAD_FAILED',
      errorMessage: 'Failed to download TikTok video stream. Upload the MP4 directly instead.',
    }
  );
}

// 3. Twitch Adapter (Public Clips MP4 & Public VODs HLS via Twitch GQL, plus OAuth support)
async function twitchAdapter(
  parsed: URL,
  tokens: PlatformTokens,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', 'Querying Twitch playback access token...');

  const isClipDomain = parsed.hostname.toLowerCase().includes('clips.twitch.tv');
  const clipSlugMatch = isClipDomain
    ? parsed.pathname.match(/^\/([a-zA-Z0-9_-]+)/)
    : parsed.pathname.match(/\/clip\/([a-zA-Z0-9_-]+)/);
  const vodMatch = parsed.pathname.match(/\/videos\/(\d+)/);

  const clientId = process.env.TWITCH_CLIENT_ID || 'kimne78kx3ncx6brgo4mv6wki5h1ko';
  const gqlHeaders: Record<string, string> = {
    'Client-Id': clientId,
    'Content-Type': 'application/json',
    ...(tokens.twitch ? { Authorization: `OAuth ${tokens.twitch}` } : {}),
  };

  if (clipSlugMatch?.[1]) {
    const slug = clipSlugMatch[1];
    try {
      const resp = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: gqlHeaders,
        body: JSON.stringify({
          query: `query($slug: ID!) {
            clip(slug: $slug) {
              slug
              title
              durationSeconds
              broadcaster { displayName }
              playbackAccessToken(params: { platform: "web", playerType: "embed" }) { signature value }
              videoQualities { quality sourceURL }
            }
          }`,
          variables: { slug },
        }),
        signal: AbortSignal.timeout(8000),
      });
      const json = (await resp.json()) as {
        data?: {
          clip?: {
            slug?: string;
            title?: string;
            broadcaster?: { displayName?: string };
            playbackAccessToken?: { signature?: string; value?: string };
            videoQualities?: Array<{ quality?: string; sourceURL?: string }>;
          } | null;
        };
      };
      const clip = json?.data?.clip;
      if (!clip) {
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Twitch',
          retrievalMethod: 'Twitch Clip API',
          title: `Twitch Clip ${slug}`,
          author: '',
          description: '',
          durationSec: 0,
          hasAudio: false,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Twitch clip was not found or has been removed.',
        };
      }
      const q = clip.videoQualities?.[0];
      const tok = clip.playbackAccessToken;
      if (!q?.sourceURL || !tok?.signature || !tok?.value) {
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Twitch',
          retrievalMethod: 'Twitch Clip API',
          title: clip.title || `Twitch Clip ${slug}`,
          author: clip.broadcaster?.displayName || '',
          description: '',
          durationSec: 0,
          hasAudio: false,
          requiresAuth: true,
          errorCode: 'TWITCH_CLIP_RESTRICTED',
          errorMessage:
            'Twitch did not authorize playback for this clip. Upload the video file directly instead.',
        };
      }

      const signedMp4 = `${q.sourceURL}?sig=${encodeURIComponent(tok.signature)}&token=${encodeURIComponent(tok.value)}`;
      return retrieveDirectStreamFile({
        streamUrl: signedMp4,
        pageUrl: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Twitch',
        retrievalMethod: 'Twitch Clip Signed MP4',
        title: clip.title || `Twitch Clip ${slug}`,
        author: clip.broadcaster?.displayName || '',
        description: '',
        extHint: '.mp4',
        onStage,
      });
    } catch (err) {
      return {
        ok: false,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Twitch',
        retrievalMethod: 'Twitch Clip API',
        title: `Twitch Clip ${slug}`,
        author: '',
        description: '',
        durationSec: 0,
        hasAudio: false,
        errorCode: 'NETWORK_ERROR',
        errorMessage: err instanceof Error ? err.message : 'Failed to access Twitch clip.',
      };
    }
  }

  if (vodMatch?.[1]) {
    const vodId = vodMatch[1];
    try {
      const resp = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: gqlHeaders,
        body: JSON.stringify({
          query: `query($vodID: ID!) {
            videoPlaybackAccessToken(id: $vodID, params: { platform: "web", playerBackend: "mediaplayer", playerType: "embed" }) { value signature }
            video(id: $vodID) { title description lengthSeconds owner { displayName } }
          }`,
          variables: { vodID: vodId },
        }),
        signal: AbortSignal.timeout(8000),
      });
      const json = (await resp.json()) as {
        data?: {
          videoPlaybackAccessToken?: { value?: string; signature?: string } | null;
          video?: {
            title?: string;
            description?: string;
            lengthSeconds?: number;
            owner?: { displayName?: string };
          } | null;
        };
      };
      const video = json?.data?.video;
      const tok = json?.data?.videoPlaybackAccessToken;
      if (!video) {
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Twitch',
          retrievalMethod: 'Twitch VOD API',
          title: `Twitch VOD ${vodId}`,
          author: '',
          description: '',
          durationSec: 0,
          hasAudio: false,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Twitch VOD was not found, expired, or was deleted.',
        };
      }
      if (!tok?.value || !tok?.signature) {
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Twitch',
          retrievalMethod: 'Twitch VOD API',
          title: video.title || `Twitch VOD ${vodId}`,
          author: video.owner?.displayName || '',
          description: video.description || '',
          durationSec: 0,
          hasAudio: false,
          requiresAuth: true,
          errorCode: 'SUBSCRIBER_ONLY',
          errorMessage:
            'This Twitch VOD requires subscriber authentication or account sign-in to access playback.',
        };
      }

      const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?allow_source=true&sig=${encodeURIComponent(tok.signature)}&token=${encodeURIComponent(tok.value)}`;
      const { response: mResp } = await safeFetchPublic(usherUrl, { timeoutMs: 8000 });
      if (!mResp.ok) {
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Twitch',
          retrievalMethod: 'Twitch VOD HLS',
          title: video.title || `Twitch VOD ${vodId}`,
          author: video.owner?.displayName || '',
          description: video.description || '',
          durationSec: 0,
          hasAudio: false,
          requiresAuth: mResp.status === 401 || mResp.status === 403,
          errorCode: 'TWITCH_STREAM_RESTRICTED',
          errorMessage:
            mResp.status === 403
              ? 'This Twitch VOD is subscriber-only or restricted. Connect an authorized Twitch account or upload the video directly.'
              : `Twitch stream server returned HTTP ${mResp.status}.`,
        };
      }

      const fileKey = `${crypto.randomUUID()}.mp4`;
      const filePath = safeResolveInDir(UPLOAD_DIR, fileKey);
      onStage?.('retrieving_source_video', 'Retrieving Twitch VOD stream segments via FFmpeg...');
      await downloadHlsStreamToMp4(usherUrl, filePath, 1800, 'https://www.twitch.tv/');

      return finalizeVerifiedVideo({
        fileKey,
        filePath,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Twitch',
        retrievalMethod: 'Twitch VOD Authorized HLS Stream',
        title: video.title || `Twitch VOD ${vodId}`,
        author: video.owner?.displayName || '',
        description: video.description || '',
        onStage,
      });
    } catch (err) {
      return {
        ok: false,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Twitch',
        retrievalMethod: 'Twitch VOD Adapter',
        title: `Twitch VOD ${vodId}`,
        author: '',
        description: '',
        durationSec: 0,
        hasAudio: false,
        errorCode: 'TWITCH_RETRIEVAL_ERROR',
        errorMessage:
          err instanceof Error ? err.message : 'Failed to retrieve Twitch VOD stream.',
      };
    }
  }

  return {
    ok: false,
    url: parsed.toString(),
    classification: 'social_media_url',
    platform: 'Twitch',
    retrievalMethod: 'Twitch Adapter',
    title: 'Twitch Link',
    author: '',
    description: '',
    durationSec: 0,
    hasAudio: false,
    errorCode: 'UNSUPPORTED_TWITCH_URL',
    errorMessage:
      'Please paste a specific Twitch VOD link (twitch.tv/videos/<id>) or Twitch Clip link (clips.twitch.tv/<slug>).',
  };
}

// 4. X (Twitter) Adapter (Official X API v2 Bearer Token OR Twitter Syndication API)
async function xAdapter(
  parsed: URL,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', 'Querying X (Twitter) post media metadata...');
  const statusMatch = parsed.pathname.match(/\/status\/(\d+)/);
  if (!statusMatch?.[1]) {
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'X',
      retrievalMethod: 'X Adapter',
      title: 'X Post',
      author: '',
      description: '',
      durationSec: 0,
      hasAudio: false,
      errorCode: 'INVALID_X_POST_URL',
      errorMessage: 'Paste a direct X/Twitter post URL containing /status/<id>.',
    };
  }

  const tweetId = statusMatch[1];
  let title = '';
  let author = '';
  let description = '';
  let mp4Url = '';
  let retrievalMethod = 'X Syndication API';

  // Option A: Official X API v2 if X_BEARER_TOKEN is configured
  if (process.env.X_BEARER_TOKEN) {
    try {
      const apiResp = await fetch(
        `https://api.twitter.com/2/tweets/${tweetId}?expansions=attachments.media_keys,author_id&media.fields=variants,type&tweet.fields=text&user.fields=name,username`,
        {
          headers: { Authorization: `Bearer ${process.env.X_BEARER_TOKEN}` },
          signal: AbortSignal.timeout(6000),
        }
      );
      if (apiResp.ok) {
        const apiJson = (await apiResp.json()) as {
          data?: { text?: string };
          includes?: {
            users?: Array<{ name?: string; username?: string }>;
            media?: Array<{
              type?: string;
              variants?: Array<{ content_type?: string; bit_rate?: number; url?: string }>;
            }>;
          };
        };
        if (apiJson.data?.text) {
          description = apiJson.data.text;
          title = apiJson.data.text.slice(0, 90);
        }
        const u = apiJson.includes?.users?.[0];
        if (u) author = u.name || u.username || '';
        const videoMedia = apiJson.includes?.media?.find((m) => m.type === 'video' || m.type === 'animated_gif');
        const mp4s = (videoMedia?.variants || [])
          .filter((v) => v.content_type === 'video/mp4' && v.url)
          .sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0));
        if (mp4s[0]?.url) {
          mp4Url = mp4s[0].url;
          retrievalMethod = 'Official X API v2';
        }
      }
    } catch {
      // fall through to syndication
    }
  }

  const mp4Candidates: string[] = [];
  let hlsUrl = '';
  let mediaType: string = 'video';

  if (mp4Url) mp4Candidates.push(mp4Url);

  // Option B: Public Twitter Syndication API
  if (mp4Candidates.length === 0) {
    try {
      const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
      const synResp = await fetch(
        `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${token}`,
        {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(7000),
        }
      );
      if (synResp.ok) {
        const synJson = (await synResp.json()) as {
          text?: string;
          user?: { name?: string; screen_name?: string };
          mediaDetails?: Array<{
            type?: string;
            video_info?: {
              variants?: Array<{ content_type?: string; bitrate?: number; url?: string }>;
            };
          }>;
          video?: {
            variants?: Array<{ type?: string; src?: string }>;
          };
        };
        if (synJson.text) {
          description = synJson.text;
          title = synJson.text.replace(/https?:\/\/t\.co\/\S+/g, '').trim().slice(0, 90) || `X Video ${tweetId}`;
        }
        if (synJson.user) {
          author = synJson.user.name || synJson.user.screen_name || '';
        }
        const matchedMedia = synJson.mediaDetails?.find((m) => m.video_info?.variants?.length);
        if (matchedMedia?.type) {
          mediaType = matchedMedia.type;
        }
        const variants = matchedMedia?.video_info?.variants || [];
        const mp4Variants = variants
          .filter((v) => v.content_type === 'video/mp4' && v.url)
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        for (const v of mp4Variants) {
          if (v.url) mp4Candidates.push(v.url);
        }
        const hlsVariant = variants.find(
          (v) => (v.content_type || '').toLowerCase().includes('mpegurl') && v.url
        );
        if (hlsVariant?.url) hlsUrl = hlsVariant.url;
        if (mp4Candidates.length === 0 && synJson.video?.variants?.length) {
          for (const v of synJson.video.variants) {
            if (v.type === 'video/mp4' && v.src) mp4Candidates.push(v.src);
            if (!hlsUrl && (v.type || '').toLowerCase().includes('mpegurl') && v.src) hlsUrl = v.src;
          }
        }
      }
    } catch {
      // handled below
    }
  }

  let silentFallback: AdapterRetrievalResult | null = null;
  for (const candUrl of mp4Candidates) {
    const res = await retrieveDirectStreamFile({
      streamUrl: candUrl,
      pageUrl: parsed.toString(),
      classification: 'social_media_url',
      platform: 'X',
      retrievalMethod,
      title: title || `X Video ${tweetId}`,
      author,
      description,
      extHint: '.mp4',
      onStage,
    });
    if (res.ok) {
      if (res.hasAudio) {
        if (silentFallback?.uploadedFileKey) {
          await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey)).catch(() => {});
        }
        return res;
      }
      if (!silentFallback) silentFallback = res;
      else if (res.uploadedFileKey) {
        await fsp.unlink(safeResolveInDir(UPLOAD_DIR, res.uploadedFileKey)).catch(() => {});
      }
    }
  }

  if (hlsUrl) {
    const fileKey = `${crypto.randomUUID()}.mp4`;
    const filePath = safeResolveInDir(UPLOAD_DIR, fileKey);
    try {
      onStage?.('retrieving_source_video', 'Retrieving X HLS video/audio stream via FFmpeg...');
      await downloadHlsStreamToMp4(hlsUrl, filePath, 1800, 'https://x.com/');
      const hlsRes = await finalizeVerifiedVideo({
        fileKey,
        filePath,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'X',
        retrievalMethod: 'X HLS Stream',
        title: title || `X Video ${tweetId}`,
        author,
        description,
        onStage,
      });
      if (hlsRes.ok && (hlsRes.hasAudio || (mediaType === 'animated_gif' && !silentFallback))) {
        if (silentFallback?.uploadedFileKey) {
          await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey)).catch(() => {});
        }
        return hlsRes;
      }
      if (!hlsRes.hasAudio && hlsRes.uploadedFileKey) {
        await fsp.unlink(safeResolveInDir(UPLOAD_DIR, hlsRes.uploadedFileKey)).catch(() => {});
      }
    } catch {
      await fsp.unlink(filePath).catch(() => {});
    }
  }

  if (silentFallback) {
    if (mediaType === 'animated_gif') {
      return silentFallback;
    }
    if (silentFallback.uploadedFileKey) {
      await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentFallback.uploadedFileKey)).catch(() => {});
    }
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'X',
      retrievalMethod,
      title: title || `X Video ${tweetId}`,
      author,
      description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'X_AUDIO_UNAVAILABLE',
      errorMessage:
        'X (Twitter) returned a video-only variant without its audio track. Upload the MP4 directly instead so original audio is preserved.',
    };
  }

  return {
    ok: false,
    url: parsed.toString(),
    classification: 'social_media_url',
    platform: 'X',
    retrievalMethod,
    title: title || `X Post ${tweetId}`,
    author,
    description,
    durationSec: 0,
    hasAudio: false,
    requiresAuth: !process.env.X_BEARER_TOKEN,
    missingCredentials: !process.env.X_BEARER_TOKEN ? ['X_BEARER_TOKEN'] : undefined,
    errorCode: 'X_VIDEO_UNAVAILABLE',
    errorMessage:
      'Could not retrieve a video from this X/Twitter post (it may contain no video, be private/deleted, age-gated, or require X_BEARER_TOKEN API credentials).',
  };
}

// 5. Vimeo Adapter (Official Player Config - rejects DRM explicitly)
async function vimeoAdapter(
  parsed: URL,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', 'Inspecting Vimeo player configuration & stream permissions...');
  const idMatch = parsed.pathname.match(/\/(\d+)/);
  if (!idMatch?.[1]) {
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'Vimeo',
      retrievalMethod: 'Vimeo Config Adapter',
      title: 'Vimeo Link',
      author: '',
      description: '',
      durationSec: 0,
      hasAudio: false,
      errorCode: 'INVALID_VIMEO_URL',
      errorMessage: 'Could not find a Vimeo video ID in that URL.',
    };
  }

  const videoId = idMatch[1];
  try {
    const resp = await fetch(`https://player.vimeo.com/video/${videoId}/config`, {
      headers: {
        Referer: `https://vimeo.com/${videoId}`,
        'User-Agent': 'Mozilla/5.0',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok) {
      return {
        ok: false,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Vimeo',
        retrievalMethod: 'Vimeo Config Adapter',
        title: `Vimeo ${videoId}`,
        author: '',
        description: '',
        durationSec: 0,
        hasAudio: false,
        requiresAuth: resp.status === 401 || resp.status === 403,
        errorCode: 'VIMEO_ACCESS_RESTRICTED',
        errorMessage:
          'This Vimeo video is private, password-protected, or domain-restricted. Upload the video file directly instead.',
      };
    }

    const cfg = (await resp.json()) as {
      video?: { title?: string; owner?: { name?: string } };
      request?: {
        files?: {
          progressive?: Array<{ url?: string; width?: number }>;
          hls?: { default_cdn?: string; cdns?: Record<string, { url?: string }> };
        };
      };
    };

    const title = cfg.video?.title || `Vimeo ${videoId}`;
    const author = cfg.video?.owner?.name || '';
    const progressive = (cfg.request?.files?.progressive || []).sort(
      (a, b) => (b.width || 0) - (a.width || 0)
    );
    const hls = cfg.request?.files?.hls;
    const cdn = hls?.default_cdn || Object.keys(hls?.cdns || {})[0];
    const hlsUrl = cdn ? hls?.cdns?.[cdn]?.url : '';
    let silentProgressive: AdapterRetrievalResult | null = null;

    for (const prog of progressive) {
      if (!prog?.url) continue;
      const progRes = await retrieveDirectStreamFile({
        streamUrl: prog.url,
        pageUrl: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Vimeo',
        retrievalMethod: 'Vimeo Progressive MP4',
        title,
        author,
        description: '',
        extHint: '.mp4',
        onStage,
      });
      if (progRes.ok && progRes.hasAudio) {
        if (silentProgressive?.uploadedFileKey) {
          await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentProgressive.uploadedFileKey)).catch(() => {});
        }
        return progRes;
      }
      if (progRes.ok && !silentProgressive) {
        silentProgressive = progRes;
      } else if (progRes.ok && progRes.uploadedFileKey) {
        await fsp.unlink(safeResolveInDir(UPLOAD_DIR, progRes.uploadedFileKey)).catch(() => {});
      }
    }

    if (hlsUrl) {
      if (hlsUrl.includes('/drm/') || hlsUrl.includes('cbcs')) {
        if (silentProgressive) return silentProgressive;
        return {
          ok: false,
          url: parsed.toString(),
          classification: 'social_media_url',
          platform: 'Vimeo',
          retrievalMethod: 'Vimeo Config Adapter',
          title,
          author,
          description: '',
          durationSec: 0,
          hasAudio: false,
          errorCode: 'DRM_PROTECTED',
          errorMessage:
            'This Vimeo video stream uses DRM encryption (CBCS) and cannot be extracted without authorization. Upload the video file directly instead.',
        };
      }
      const fileKey = `${crypto.randomUUID()}.mp4`;
      const filePath = safeResolveInDir(UPLOAD_DIR, fileKey);
      onStage?.('retrieving_source_video', 'Retrieving Vimeo HLS video & audio stream via FFmpeg...');
      await downloadHlsStreamToMp4(hlsUrl, filePath, 1800, 'https://vimeo.com/');
      const hlsRes = await finalizeVerifiedVideo({
        fileKey,
        filePath,
        url: parsed.toString(),
        classification: 'social_media_url',
        platform: 'Vimeo',
        retrievalMethod: 'Vimeo Non-DRM HLS Stream',
        title,
        author,
        description: '',
        onStage,
      });
      if (hlsRes.ok) {
        if (silentProgressive?.uploadedFileKey) {
          await fsp.unlink(safeResolveInDir(UPLOAD_DIR, silentProgressive.uploadedFileKey)).catch(() => {});
        }
        return hlsRes;
      }
    }

    if (silentProgressive) return silentProgressive;

    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'Vimeo',
      retrievalMethod: 'Vimeo Config Adapter',
      title,
      author,
      description: '',
      durationSec: 0,
      hasAudio: false,
      errorCode: 'VIMEO_NO_STREAM',
      errorMessage: 'Vimeo did not expose an accessible MP4 or non-DRM stream for this video.',
    };
  } catch (err) {
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'social_media_url',
      platform: 'Vimeo',
      retrievalMethod: 'Vimeo Config Adapter',
      title: `Vimeo ${videoId}`,
      author: '',
      description: '',
      durationSec: 0,
      hasAudio: false,
      errorCode: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Failed to access Vimeo.',
    };
  }
}

// 6. Facebook & Instagram Meta Adapter (Graph API OAuth or Public Stream Metadata)
async function metaAdapter(
  parsed: URL,
  platform: 'Facebook' | 'Instagram',
  tokens: PlatformTokens,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', `Inspecting ${platform} video permissions & Meta access...`);
  let title = `${platform} Video`;
  let author = '';
  let description = '';
  let streamUrl = '';

  const metaToken = tokens.meta || process.env.META_ACCESS_TOKEN;

  // Option A: Official Meta Graph API if user connected Meta OAuth or configured META_ACCESS_TOKEN
  if (metaToken && platform === 'Facebook') {
    const fbIdMatch =
      parsed.searchParams.get('v') ||
      parsed.pathname.match(/\/videos\/(\d+)/)?.[1] ||
      parsed.pathname.match(/\/reel\/(\d+)/)?.[1];
    if (fbIdMatch) {
      try {
        const gResp = await fetch(
          `https://graph.facebook.com/v21.0/${fbIdMatch}?fields=title,description,source,from`,
          {
            headers: { Authorization: `Bearer ${metaToken}` },
            signal: AbortSignal.timeout(6000),
          }
        );
        if (gResp.ok) {
          const gJson = (await gResp.json()) as {
            title?: string;
            description?: string;
            source?: string;
            from?: { name?: string };
          };
          if (gJson.title) title = gJson.title;
          if (gJson.description) description = gJson.description;
          if (gJson.from?.name) author = gJson.from.name;
          if (gJson.source) streamUrl = gJson.source;
        }
      } catch {
        // continue to public check
      }
    }
  }

  // Option B: Check public Open Graph & embedded video metadata
  if (!streamUrl) {
    try {
      const { response, finalUrl } = await safeFetchPublic(parsed.toString(), {
        timeoutMs: 8000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      if (ct.startsWith('video/')) {
        streamUrl = finalUrl.toString();
      } else if (response.ok && ct.includes('text/html')) {
        const html = (await response.text()).slice(0, 500000);
        const ogTitle = extractMetaContent(html, ['og:title', 'twitter:title']);
        if (ogTitle) title = ogTitle;
        const ogDesc = extractMetaContent(html, ['og:description', 'description']);
        if (ogDesc) description = ogDesc;
        const ogVideo = extractMetaContent(html, [
          'og:video:secure_url',
          'og:video:url',
          'og:video',
        ]);
        const jsonUrlMatch = html.match(
          /"(?:browser_native_hd_url|playable_url_quality_hd|hd_src|browser_native_sd_url|playable_url|sd_src|video_url)"\s*:\s*"(https?:[^"]+)"/i
        );
        const rawJsonCandidate = jsonUrlMatch?.[1]
          ? decodeHtmlEntities(
              jsonUrlMatch[1]
                .replace(/\\\//g, '/')
                .replace(/\\u0025/gi, '%')
                .replace(/\\u0026/gi, '&')
            )
          : '';
        const candidate = ogVideo || rawJsonCandidate;
        if (candidate) {
          try {
            const resolved = new URL(candidate, finalUrl);
            await validateSafePublicUrl(resolved.toString());
            streamUrl = resolved.toString();
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // handled below
    }
  }

  if (streamUrl) {
    return retrieveDirectStreamFile({
      streamUrl,
      pageUrl: parsed.toString(),
      classification: 'social_media_url',
      platform,
      retrievalMethod: metaToken ? `Meta Graph API (${platform})` : `${platform} Public Video Stream`,
      title,
      author,
      description,
      extHint: '.mp4',
      onStage,
    });
  }

  const hasMetaCreds = Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET);
  return {
    ok: false,
    url: parsed.toString(),
    classification: 'social_media_url',
    platform,
    retrievalMethod: `${platform} Adapter`,
    title,
    author,
    description,
    durationSec: 0,
    hasAudio: false,
    requiresAuth: true,
    missingCredentials: hasMetaCreds ? undefined : ['META_APP_ID', 'META_APP_SECRET'],
    errorCode: 'META_AUTH_REQUIRED',
    errorMessage:
      `${platform} requires an authenticated Meta Graph API session and blocks unauthenticated automated video downloads. ` +
      (hasMetaCreds
        ? 'Connect your Meta account or upload the MP4 file directly.'
        : 'Meta OAuth credentials (META_APP_ID / META_APP_SECRET) are not configured. Upload the video file directly instead.'),
  };
}

// 8. Ordinary Webpage Adapter (discovers <video>/<source>/og:video, or reports NO_VIDEO_IN_WEBPAGE)
async function webpageAdapter(
  parsed: URL,
  onStage?: StageReporter
): Promise<AdapterRetrievalResult> {
  onStage?.('accessing_video', 'Inspecting webpage headers & embedded video elements...');
  try {
    const { response, finalUrl } = await safeFetchPublic(parsed.toString(), { timeoutMs: 10000 });
    const ct = (response.headers.get('content-type') || '').toLowerCase();

    // Server returned raw video MIME type despite URL not having .mp4/.mov/.webm suffix
    if (ct.startsWith('video/')) {
      const ext = ct.includes('webm') ? '.webm' : ct.includes('quicktime') ? '.mov' : '.mp4';
      return retrieveDirectStreamFile({
        streamUrl: finalUrl.toString(),
        pageUrl: parsed.toString(),
        classification: 'direct_video_url',
        platform: 'Direct Video URL',
        retrievalMethod: `Direct HTTP Video (${ct})`,
        title: path.basename(finalUrl.pathname) || finalUrl.hostname,
        author: finalUrl.hostname,
        description: '',
        extHint: ext,
        onStage,
      });
    }

    if (!response.ok || (!ct.includes('text/html') && !ct.includes('application/xhtml'))) {
      return {
        ok: false,
        url: finalUrl.toString(),
        classification: 'webpage_url',
        platform: 'Webpage',
        retrievalMethod: 'Webpage Video Scanner',
        title: finalUrl.hostname,
        author: finalUrl.hostname,
        description: '',
        durationSec: 0,
        hasAudio: false,
        errorCode: 'NO_VIDEO_IN_WEBPAGE',
        errorMessage: `URL returned HTTP ${response.status} (${ct || 'unknown content'}) and no playable video stream.`,
      };
    }

    const html = (await response.text()).slice(0, 400000);
    let title = extractMetaContent(html, ['og:title', 'twitter:title']);
    if (!title) {
      const t = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (t?.[1]) title = decodeHtmlEntities(t[1]);
    }
    const description = extractMetaContent(html, ['og:description', 'description', 'twitter:description']);

    const ogVideo = extractMetaContent(html, [
      'og:video:secure_url',
      'og:video:url',
      'og:video',
      'twitter:player:stream',
    ]);
    const jsonLdMatch = html.match(/"contentUrl"\s*:\s*"(https?:\/\/[^"]+)"/i);
    const videoTagMatch = html.match(/<(?:video|source)[^>]+src=["']([^"']+)["']/i);
    const candidates = [
      ogVideo,
      jsonLdMatch?.[1] || '',
      videoTagMatch?.[1] || '',
    ].filter(Boolean);

    for (const rawCand of candidates) {
      try {
        const resolved = new URL(decodeHtmlEntities(rawCand), finalUrl);
        await validateSafePublicUrl(resolved.toString());
        if (/\.m3u8(\?|$)/i.test(resolved.pathname)) {
          const fileKey = `${crypto.randomUUID()}.mp4`;
          const filePath = safeResolveInDir(UPLOAD_DIR, fileKey);
          await downloadHlsStreamToMp4(resolved.toString(), filePath, 1800, finalUrl.toString());
          const hlsResult = await finalizeVerifiedVideo({
            fileKey,
            filePath,
            url: finalUrl.toString(),
            classification: 'webpage_url',
            platform: 'Webpage',
            retrievalMethod: 'Webpage Embedded HLS Stream',
            title: title || finalUrl.hostname,
            author: finalUrl.hostname,
            description,
            onStage,
          });
          if (hlsResult.ok) return hlsResult;
        } else if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(resolved.pathname) || rawCand === videoTagMatch?.[1]) {
          const ext = path.extname(resolved.pathname).toLowerCase() || '.mp4';
          const directResult = await retrieveDirectStreamFile({
            streamUrl: resolved.toString(),
            pageUrl: finalUrl.toString(),
            classification: 'webpage_url',
            platform: 'Webpage',
            retrievalMethod: 'Webpage Embedded Video Stream',
            title: title || finalUrl.hostname,
            author: finalUrl.hostname,
            description,
            extHint: ext,
            onStage,
          });
          if (directResult.ok) return directResult;
        }
      } catch {
        // skip invalid or blocked candidate
      }
    }

    return {
      ok: false,
      url: finalUrl.toString(),
      classification: 'webpage_url',
      platform: 'Webpage',
      retrievalMethod: 'Webpage Video Scanner',
      title: title || finalUrl.hostname,
      author: finalUrl.hostname,
      description,
      durationSec: 0,
      hasAudio: false,
      errorCode: 'NO_VIDEO_IN_WEBPAGE',
      errorMessage:
        'This webpage does not contain an accessible video file (.mp4, .mov, .webm). Paste a video URL or upload your video directly.',
    };
  } catch (err) {
    return {
      ok: false,
      url: parsed.toString(),
      classification: 'webpage_url',
      platform: 'Webpage',
      retrievalMethod: 'Webpage Video Scanner',
      title: parsed.hostname,
      author: parsed.hostname,
      description: '',
      durationSec: 0,
      hasAudio: false,
      errorCode: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Failed to inspect webpage URL.',
    };
  }
}

export async function retrieveVideoFromUrl(
  rawUrl: string,
  tokens: PlatformTokens = {},
  onStage?: StageReporter,
  signal?: AbortSignal
): Promise<AdapterRetrievalResult> {
  onStage?.('validating_link', 'Validating URL syntax, protocol, and network safety...');
  const parsed = await validateSafePublicUrl(rawUrl);

  const { classification, platform } = classifyUrl(parsed);
  onStage?.('identifying_platform', `Identified ${platform} (${classification.replace(/_/g, ' ')})`);

  if (classification === 'direct_video_url') {
    return directVideoAdapter(parsed, onStage, signal);
  }
  if (platform === 'TikTok') {
    return tiktokAdapter(parsed, tokens, onStage);
  }
  if (platform === 'Twitch') {
    return twitchAdapter(parsed, tokens, onStage);
  }
  if (platform === 'X') {
    return xAdapter(parsed, onStage);
  }
  if (platform === 'Vimeo') {
    return vimeoAdapter(parsed, onStage);
  }
  if (platform === 'Facebook' || platform === 'Instagram') {
    return metaAdapter(parsed, platform, tokens, onStage);
  }
  return webpageAdapter(parsed, onStage);
}
