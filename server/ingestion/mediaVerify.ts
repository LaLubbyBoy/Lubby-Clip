import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import {
  UPLOAD_DIR,
  RENDER_DIR,
  runSubprocessWithKill,
  safeResolveInDir,
  validateSafePublicUrl,
  withFfmpegSlot,
} from './security.ts';

export interface VideoProbeInfo {
  durationSec: number;
  width: number;
  height: number;
  codecName: string;
  fps?: number;
  fpsExpr?: string;
  isVariableFrameRate?: boolean;
  videoTimeBase?: string;
  audioTimeBase?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  audioStreamIndex?: number;
  audioStreamCount?: number;
  audioCodec?: string;
  audioSampleRate?: number;
  audioChannels?: number;
  audioChannelLayout?: string;
  videoDurationSec: number;
  audioDurationSec: number;
  videoStartTimeSec?: number;
  audioStartTimeSec?: number;
  sizeBytes: number;
}

function parseFrameRateFraction(rate?: string): number | undefined {
  if (!rate) return undefined;
  const trimmed = rate.trim();
  if (!trimmed || trimmed === '0/0') return undefined;
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const val = num / den;
      return val > 0 && val <= 240 ? Number(val.toFixed(3)) : undefined;
    }
    return undefined;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 && n <= 240 ? Number(n.toFixed(3)) : undefined;
}

const STANDARD_FPS_RATES: Array<{ val: number; expr: string }> = [
  { val: 23.976, expr: '24000/1001' },
  { val: 24, expr: '24' },
  { val: 25, expr: '25' },
  { val: 29.97, expr: '30000/1001' },
  { val: 30, expr: '30' },
  { val: 50, expr: '50' },
  { val: 59.94, expr: '60000/1001' },
  { val: 60, expr: '60' },
];

export function resolveFpsPlan(params: {
  fps?: number;
  fpsExpr?: string;
  isVariableFrameRate?: boolean;
  videoStartTimeSec?: number;
  audioStartTimeSec?: number;
  rawAvgRate?: string;
  rawRealRate?: string;
}): { fps: number; fpsExpr: string; needsCfrFilter: boolean } {
  const avg = parseFrameRateFraction(params.rawAvgRate);
  const real = parseFrameRateFraction(params.rawRealRate);
  let base = avg ?? params.fps ?? real ?? 30;
  if (!Number.isFinite(base) || base < 10) base = 30;

  let fpsExpr = params.fpsExpr;
  if (base > 60) {
    if (base >= 110) {
      base = 60;
      fpsExpr = '60';
    } else if (base >= 90) {
      base = 50;
      fpsExpr = '50';
    } else {
      base = 60;
      fpsExpr = '60';
    }
  } else if (!fpsExpr) {
    const rawCandidate = (params.rawAvgRate || params.rawRealRate || '').trim();
    if (
      rawCandidate === '24000/1001' ||
      rawCandidate === '30000/1001' ||
      rawCandidate === '60000/1001'
    ) {
      fpsExpr = rawCandidate;
      base = parseFrameRateFraction(rawCandidate) || base;
    } else {
      const matched = STANDARD_FPS_RATES.find((s) => Math.abs(base - s.val) <= 0.015);
      if (matched) {
        base = matched.val;
        fpsExpr = matched.expr;
      } else {
        const rounded = Math.round(base * 100) / 100;
        base = rounded;
        fpsExpr = Number.isInteger(rounded) ? String(rounded) : String(rounded);
      }
    }
  }

  const streamStartOffset = Math.abs(
    (params.videoStartTimeSec || 0) - (params.audioStartTimeSec || 0)
  );
  const needsCfrFilter = Boolean(
    params.isVariableFrameRate ||
      (params.fps && params.fps > 60) ||
      (avg && real && Math.abs(avg - real) > 0.35) ||
      streamStartOffset > 0.04
  );

  return { fps: base, fpsExpr, needsCfrFilter };
}

export async function probeVideoFile(
  filePath: string,
  signal?: AbortSignal
): Promise<VideoProbeInfo> {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile() || stat.size < 1024) {
    throw new Error('Retrieved file is empty or unreadable.');
  }

  let stdout = '';
  try {
    const res = await runSubprocessWithKill(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration,size:stream=index,codec_type,codec_name,width,height,duration,start_time,time_base,r_frame_rate,avg_frame_rate,sample_rate,channels,channel_layout:disposition=default',
        '-of',
        'json',
        filePath,
      ],
      { timeoutMs: 20_000, signal }
    );
    stdout = res.stdout;
  } catch (err) {
    if (err instanceof Error && err.message.includes('cancelled')) throw err;
    throw new Error('Video file is corrupted or in an unsupported container format.');
  }

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; size?: string };
    streams?: Array<{
      index?: number;
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      duration?: string;
      start_time?: string;
      time_base?: string;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      sample_rate?: string;
      channels?: number;
      channel_layout?: string;
      disposition?: { default?: number };
    }>;
  };

  const streams = parsed.streams || [];
  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && Number(s.width) > 0 && Number(s.height) > 0
  );
  const audioStreams = streams.filter(
    (s) => s.codec_type === 'audio' && (Number(s.channels || 0) > 0 || Boolean(s.codec_name))
  );

  // Prefer default-disposition audio stream with channels > 0, falling back to first valid audio track
  let audioStreamIndex = 0;
  let audioStream = audioStreams[0];
  if (audioStreams.length > 1) {
    const bestIdx = audioStreams.findIndex(
      (s) => (s.disposition?.default === 1 || Number(s.channels || 0) > 0) && Boolean(s.codec_name)
    );
    if (bestIdx >= 0) {
      audioStreamIndex = bestIdx;
      audioStream = audioStreams[bestIdx];
    }
  }

  if (!videoStream) {
    throw new Error('Retrieved file does not contain a valid video frame stream.');
  }

  const formatDur = Number(parsed.format?.duration || 0);
  const videoDur = Number(videoStream.duration || formatDur || 0);
  const audioDur = audioStream ? Number(audioStream.duration || formatDur || 0) : 0;
  const durationSec = Math.max(formatDur, videoDur);

  const avgFps = parseFrameRateFraction(videoStream.avg_frame_rate);
  const realFps = parseFrameRateFraction(videoStream.r_frame_rate);
  const isVariableFrameRate =
    Boolean(avgFps && realFps && Math.abs(avgFps - realFps) > 0.35) ||
    Boolean(realFps && realFps >= 90 && (!avgFps || avgFps < 65));

  const videoStartTimeSec = Number.isFinite(Number(videoStream.start_time))
    ? Number(videoStream.start_time)
    : 0;
  const audioStartTimeSec = audioStream && Number.isFinite(Number(audioStream.start_time))
    ? Number(audioStream.start_time)
    : 0;

  const fpsPlan = resolveFpsPlan({
    fps: avgFps || realFps,
    isVariableFrameRate,
    videoStartTimeSec,
    audioStartTimeSec,
    rawAvgRate: videoStream.avg_frame_rate,
    rawRealRate: videoStream.r_frame_rate,
  });

  if (!Number.isFinite(durationSec) || durationSec < 4) {
    throw new Error('Video duration is invalid, unreadable, or shorter than 4 seconds.');
  }

  return {
    durationSec,
    width: Number(videoStream.width),
    height: Number(videoStream.height),
    codecName: String(videoStream.codec_name || 'unknown'),
    fps: fpsPlan.fps,
    fpsExpr: fpsPlan.fpsExpr,
    isVariableFrameRate,
    videoTimeBase: videoStream.time_base ? String(videoStream.time_base) : undefined,
    audioTimeBase: audioStream?.time_base ? String(audioStream.time_base) : undefined,
    hasVideo: true,
    hasAudio: Boolean(audioStream),
    audioStreamIndex: audioStream ? audioStreamIndex : undefined,
    audioStreamCount: audioStreams.length,
    audioCodec: audioStream?.codec_name ? String(audioStream.codec_name) : undefined,
    audioSampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : undefined,
    audioChannels: audioStream?.channels ? Number(audioStream.channels) : undefined,
    audioChannelLayout: audioStream?.channel_layout ? String(audioStream.channel_layout) : undefined,
    videoDurationSec: videoDur || durationSec,
    audioDurationSec: audioDur,
    videoStartTimeSec,
    audioStartTimeSec,
    sizeBytes: stat.size,
  };
}

export interface AudioValidationResult {
  decodable: boolean;
  meanVolumeDb?: number;
  maxVolumeDb?: number;
  isAudible: boolean;
}

async function runWindowVolumeDetect(
  filePath: string,
  audioStreamIndex: number,
  seekSec?: number,
  windowSec?: number,
  timeoutMs = 60_000,
  signal?: AbortSignal
): Promise<AudioValidationResult> {
  const inputArgs: string[] = [
    '-hide_banner',
    '-v',
    'info',
    ...(typeof seekSec === 'number' && seekSec > 0 ? ['-ss', seekSec.toFixed(2)] : []),
    '-i',
    filePath,
    ...(typeof windowSec === 'number' && windowSec > 0 ? ['-t', windowSec.toFixed(2)] : []),
    '-map',
    `0:a:${audioStreamIndex}`,
    '-vn',
    '-af',
    'volumedetect',
    '-f',
    'null',
    '-',
  ];
  const { stderr } = await withFfmpegSlot(
    'probe',
    () => runSubprocessWithKill('ffmpeg', inputArgs, { timeoutMs, signal }),
    signal
  );
  const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+|[-+]?inf)\s*dB/i);
  const maxMatch = stderr.match(/max_volume:\s*([-\d.]+|[-+]?inf)\s*dB/i);
  const rawMean = meanMatch ? Number(meanMatch[1]) : undefined;
  const rawMax = maxMatch ? Number(maxMatch[1]) : undefined;
  const meanVolumeDb = typeof rawMean === 'number' && Number.isFinite(rawMean) ? rawMean : undefined;
  const maxVolumeDb = typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : undefined;
  const isAudible =
    maxMatch?.[1]?.toLowerCase().includes('inf')
      ? false
      : typeof maxVolumeDb === 'number'
        ? maxVolumeDb > -75
        : true;
  return {
    decodable: true,
    meanVolumeDb,
    maxVolumeDb,
    isAudible,
  };
}

/**
 * Verifies an audio stream is decodable and inspects volume levels via FFmpeg volumedetect.
 * For long videos (>90s), samples 3 distributed 15s windows instead of decoding all 60 minutes at once.
 */
export async function validateAudioStreamAndAudibility(
  filePath: string,
  audioStreamIndex = 0,
  durationSec?: number,
  signal?: AbortSignal
): Promise<AudioValidationResult> {
  try {
    if (signal?.aborted) throw new Error('Job was cancelled.');
    if (typeof durationSec === 'number' && durationSec > 90) {
      const sampleWindows = [
        0,
        Math.max(0, Math.round(durationSec * 0.45)),
        Math.max(0, Math.round(durationSec - 20)),
      ];
      let bestCheck: AudioValidationResult | null = null;
      for (const offset of sampleWindows) {
        const check = await runWindowVolumeDetect(
          filePath,
          audioStreamIndex,
          offset,
          15,
          30_000,
          signal
        );
        if (!bestCheck || (check.maxVolumeDb ?? -100) > (bestCheck.maxVolumeDb ?? -100)) {
          bestCheck = check;
        }
        if (check.isAudible) {
          return check;
        }
      }
      if (bestCheck) return bestCheck;
    }

    const timeoutMs = Math.min(120_000, Math.max(35_000, Math.round((durationSec || 60) * 600)));
    return await runWindowVolumeDetect(filePath, audioStreamIndex, undefined, undefined, timeoutMs, signal);
  } catch (err) {
    if (err instanceof Error && err.message.includes('cancelled')) throw err;
    throw new Error('Clip audio stream failed decode verification.');
  }
}

/**
 * For multi-track containers, inspects audio tracks to pick the first audible track.
 */
export async function findAudibleAudioStreamIndex(
  filePath: string,
  audioStreamCount: number,
  preferredIndex = 0,
  durationSec?: number,
  signal?: AbortSignal
): Promise<{ audioStreamIndex: number; check: AudioValidationResult }> {
  const candidates = [preferredIndex];
  for (let i = 0; i < Math.min(audioStreamCount, 6); i++) {
    if (i !== preferredIndex) candidates.push(i);
  }
  let firstDecodable: { audioStreamIndex: number; check: AudioValidationResult } | null = null;
  for (const idx of candidates) {
    if (signal?.aborted) throw new Error('Job was cancelled.');
    try {
      const check = await validateAudioStreamAndAudibility(filePath, idx, durationSec, signal);
      if (!firstDecodable) {
        firstDecodable = { audioStreamIndex: idx, check };
      }
      if (check.isAudible) {
        return { audioStreamIndex: idx, check };
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('cancelled')) throw err;
      // try next audio track
    }
  }
  if (firstDecodable) return firstDecodable;
  throw new Error('No decodable audio track found in source video.');
}

/**
 * Verifies the video can actually be decoded into real pixel frames (catches un-decodable / corrupt files).
 */
export async function verifyVideoDecodableAndExtractThumb(
  videoPath: string,
  outThumbPath: string,
  durationSec: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) throw new Error('Job was cancelled.');
  const seekSec = Math.min(1, Math.max(0, Math.floor(durationSec / 4)));
  try {
    await runSubprocessWithKill(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-ss',
        String(seekSec),
        '-i',
        videoPath,
        '-vframes',
        '1',
        '-f',
        'image2',
        '-q:v',
        '3',
        outThumbPath,
      ],
      { timeoutMs: 20_000, signal }
    );
    const thumbStat = await fsp.stat(outThumbPath).catch(() => null);
    if (!thumbStat || thumbStat.size < 200) {
      throw new Error('Failed to decode visual frames from the video.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('cancelled')) throw err;
    throw new Error('The retrieved video stream could not be decoded into visual frames.');
  }
}

/**
 * Verifies both initial and tail frames of a rendered clip decode cleanly without bitstream errors.
 */
export async function verifyVideoEndpointsDecodable(
  videoPath: string,
  durationSec: number,
  signal?: AbortSignal
): Promise<void> {
  try {
    await runSubprocessWithKill(
      'ffmpeg',
      ['-v', 'error', '-i', videoPath, '-map', '0:v:0', '-vframes', '2', '-f', 'null', '-'],
      { timeoutMs: 20_000, signal }
    );
    if (durationSec > 1.5) {
      const tailSeek = Math.max(0.1, durationSec - 0.5);
      await runSubprocessWithKill(
        'ffmpeg',
        [
          '-v',
          'error',
          '-ss',
          tailSeek.toFixed(3),
          '-i',
          videoPath,
          '-map',
          '0:v:0',
          '-vframes',
          '1',
          '-f',
          'null',
          '-',
        ],
        { timeoutMs: 20_000, signal }
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('cancelled')) throw err;
    throw new Error('Rendered clip video frames failed playback decode verification.');
  }
}

export async function computeFileSourceId(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(`src-${hash.digest('hex').slice(0, 16)}`));
    stream.on('error', reject);
  });
}

export async function readOrCreateSourceMeta(
  fileKey: string,
  filePath: string,
  signal?: AbortSignal
): Promise<{ sourceId: string; probe: VideoProbeInfo }> {
  const metaPath = safeResolveInDir(UPLOAD_DIR, `${fileKey}.meta.json`);
  try {
    const raw = await fsp.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as { sourceId?: string; probe?: VideoProbeInfo };
    if (
      parsed.sourceId &&
      parsed.probe?.hasVideo &&
      (!parsed.probe.hasAudio ||
        (Boolean(parsed.probe.audioCodec) && typeof parsed.probe.audioStreamIndex === 'number'))
    ) {
      return { sourceId: parsed.sourceId, probe: parsed.probe };
    }
  } catch {
    // compute fresh metadata
  }
  const probe = await probeVideoFile(filePath, signal);
  const sourceId = await computeFileSourceId(filePath);
  await fsp.writeFile(metaPath, JSON.stringify({ sourceId, probe }), 'utf8');
  return { sourceId, probe };
}

export async function mergeVideoAndAudioStreamsToMp4(
  videoPath: string,
  audioPath: string,
  outMp4Path: string
): Promise<void> {
  let sourceVideoCodec = '';
  try {
    const vp = await probeVideoFile(videoPath);
    sourceVideoCodec = vp.codecName.toLowerCase();
  } catch {
    // allow FFmpeg to inspect directly
  }

  const canCopyVideoCodec = sourceVideoCodec === 'h264' || sourceVideoCodec === 'hevc';
  const copyArgs = [
    '-y',
    '-fflags',
    '+discardcorrupt',
    '-i',
    videoPath,
    '-i',
    audioPath,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-af',
    'aresample=first_pts=0',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-avoid_negative_ts',
    'make_zero',
    '-shortest',
    '-movflags',
    '+faststart',
    outMp4Path,
  ];
  const transcodeArgs = [
    '-y',
    '-fflags',
    '+discardcorrupt',
    '-i',
    videoPath,
    '-i',
    audioPath,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-af',
    'aresample=first_pts=0',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-avoid_negative_ts',
    'make_zero',
    '-shortest',
    '-movflags',
    '+faststart',
    outMp4Path,
  ];

  if (canCopyVideoCodec) {
    try {
      await withFfmpegSlot('encode', () => runSubprocessWithKill('ffmpeg', copyArgs, { timeoutMs: 240_000 }));
    } catch {
      await withFfmpegSlot('encode', () => runSubprocessWithKill('ffmpeg', transcodeArgs, { timeoutMs: 300_000 }));
    }
  } else {
    await withFfmpegSlot('encode', () => runSubprocessWithKill('ffmpeg', transcodeArgs, { timeoutMs: 300_000 }));
  }

  const mergedProbe = await probeVideoFile(outMp4Path);
  if (!mergedProbe.hasAudio) {
    throw new Error('Merged MP4 output is missing its audio track.');
  }
  if (mergedProbe.audioDurationSec > 0 && mergedProbe.videoDurationSec > 0) {
    const syncDriftSec = Math.abs(mergedProbe.videoDurationSec - mergedProbe.audioDurationSec);
    const startDriftSec = Math.abs(
      (mergedProbe.videoStartTimeSec || 0) - (mergedProbe.audioStartTimeSec || 0)
    );
    if (syncDriftSec > Math.max(0.75, mergedProbe.durationSec * 0.04) || startDriftSec > 0.25) {
      throw new Error(
        `Merged MP4 audio/video sync drift too large (duration diff ${syncDriftSec.toFixed(2)}s, start diff ${startDriftSec.toFixed(2)}s).`
      );
    }
  }
  const mergedAudioCheck = await validateAudioStreamAndAudibility(
    outMp4Path,
    mergedProbe.audioStreamIndex ?? 0,
    mergedProbe.durationSec
  );
  if (!mergedAudioCheck.decodable) {
    throw new Error('Merged MP4 audio stream failed decode verification.');
  }
}

export async function downloadHlsStreamToMp4(
  m3u8Url: string,
  outMp4Path: string,
  maxDurationSec = 3600,
  refererHeader?: string,
  signal?: AbortSignal
): Promise<void> {
  await validateSafePublicUrl(m3u8Url);
  const headerArg = refererHeader
    ? `Referer: ${refererHeader}\r\nUser-Agent: Mozilla/5.0\r\n`
    : 'User-Agent: Mozilla/5.0\r\n';

  // Detect whether the HLS manifest advertises any audio streams (including separate EXT-X-MEDIA audio)
  let hlsHasAudio = false;
  try {
    const { stdout } = await runSubprocessWithKill(
      'ffprobe',
      ['-v', 'error', '-headers', headerArg, '-show_entries', 'stream=codec_type', '-of', 'json', m3u8Url],
      { timeoutMs: 15_000, signal }
    );
    const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string }> };
    hlsHasAudio = Boolean((parsed.streams || []).some((s) => s.codec_type === 'audio'));
  } catch {
    try {
      const m3u8Text = await (
        await fetch(m3u8Url, {
          headers: refererHeader ? { Referer: refererHeader } : undefined,
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
        })
      ).text();
      if (/TYPE=AUDIO/i.test(m3u8Text)) {
        hlsHasAudio = true;
      }
    } catch {
      // proceed with optional audio mapping
    }
  }

  const audioMapArgs = hlsHasAudio ? ['-map', '0:v:0', '-map', '0:a:0'] : ['-map', '0:v:0', '-map', '0:a?'];
  const args = [
    '-y',
    '-headers',
    headerArg,
    '-i',
    m3u8Url,
    '-t',
    String(maxDurationSec),
    ...audioMapArgs,
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    outMp4Path,
  ];
  try {
    await withFfmpegSlot('encode', () => runSubprocessWithKill('ffmpeg', args, { timeoutMs: 120_000, signal }), signal);
    const p = await probeVideoFile(outMp4Path, signal);
    if (hlsHasAudio && !p.hasAudio) {
      throw new Error('HLS copy output dropped audio stream.');
    }
    if (p.hasAudio) {
      await validateAudioStreamAndAudibility(outMp4Path, p.audioStreamIndex ?? 0, p.durationSec, signal);
    }
  } catch (copyErr) {
    if (signal?.aborted) throw copyErr;
    const fallbackOut = path.resolve(RENDER_DIR, `${crypto.randomUUID()}.mp4`);
    try {
      await withFfmpegSlot(
        'encode',
        () =>
          runSubprocessWithKill(
            'ffmpeg',
            [
              '-y',
              '-headers',
              headerArg,
              '-i',
              m3u8Url,
              '-t',
              String(Math.min(maxDurationSec, 1800)),
              ...(hlsHasAudio ? ['-map', '0:v:0', '-map', '0:a:0'] : ['-map', '0:v:0', '-map', '0:a?']),
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '23',
              '-pix_fmt',
              'yuv420p',
              '-c:a',
              'aac',
              '-b:a',
              '192k',
              '-ar',
              '48000',
              '-ac',
              '2',
              '-movflags',
              '+faststart',
              fallbackOut,
            ],
            { timeoutMs: 150_000, signal }
          ),
        signal
      );
      const p = await probeVideoFile(fallbackOut, signal);
      if (hlsHasAudio && !p.hasAudio) {
        throw new Error('HLS stream contained audio but output lost audio track.');
      }
      await fsp.rename(fallbackOut, outMp4Path);
    } catch (transErr) {
      await fsp.unlink(fallbackOut).catch(() => {});
      await fsp.unlink(outMp4Path).catch(() => {});
      if (signal?.aborted) throw transErr;
      throw new Error('Could not retrieve or decode HLS video/audio stream.');
    }
  }
}
