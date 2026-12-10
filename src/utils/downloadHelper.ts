export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function classifyHttpOrNetworkError(status: number | null, serverMessage?: string): string {
  if (serverMessage && serverMessage.trim()) {
    return serverMessage.trim();
  }
  if (status === null) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 'No internet connection detected. Reconnect and retry the download.';
    }
    return 'Network connection error while contacting the server. Check your connection and retry.';
  }
  if (status === 400 || status === 422) {
    return 'Invalid download request or clip parameters. Refresh and try again.';
  }
  if (status === 404) {
    return 'Requested video file was not found on the server.';
  }
  if (status === 409) {
    return 'File is still being prepared on the server. Please wait a moment and try again.';
  }
  if (status === 410) {
    return 'File or download link has expired on server storage. Re-clip or regenerate the export.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return `Server is temporarily unavailable (HTTP ${status}). Please wait a moment and retry.`;
  }
  return `Server error while downloading file (HTTP ${status}).`;
}

async function parseErrorResponse(resp: Response): Promise<string> {
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    if (data?.error) return data.error;
  } else {
    const txt = (await resp.text().catch(() => '')).trim();
    if (txt && !txt.startsWith('<')) {
      return txt.slice(0, 240);
    }
  }
  return classifyHttpOrNetworkError(resp.status);
}

function parseContentRangeTotal(headerValue: string | null): {
  start: number;
  end: number;
  total: number;
} | null {
  if (!headerValue) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerValue.trim());
  if (!match) return null;
  const start = parseInt(match[1], 10);
  const end = parseInt(match[2], 10);
  const total = match[3] === '*' ? end + 1 : parseInt(match[3], 10);
  if (Number.isNaN(start) || Number.isNaN(end) || Number.isNaN(total)) return null;
  return { start, end, total };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

async function fetchChunkWithRetry(
  url: string,
  rangeHeader?: string,
  maxAttempts = 4
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'GET',
        headers: rangeHeader ? { Range: rangeHeader } : undefined,
      });
      if (resp.ok || resp.status === 206) {
        return resp;
      }
      if (!isRetryableStatus(resp.status) || attempt === maxAttempts - 1) {
        const msg = await parseErrorResponse(resp);
        throw new Error(msg);
      }
      lastErr = new Error(classifyHttpOrNetworkError(resp.status));
    } catch (err) {
      if (err instanceof TypeError) {
        lastErr = new Error(classifyHttpOrNetworkError(null));
      } else {
        lastErr = err;
      }
      // Do not retry non-retryable application errors (400/404/410/422/500)
      if (
        err instanceof Error &&
        !(err instanceof TypeError) &&
        !err.message.includes('Failed to fetch') &&
        !err.message.includes('NetworkError') &&
        !err.message.includes('temporarily unavailable') &&
        !err.message.includes('HTTP 502') &&
        !err.message.includes('HTTP 503') &&
        !err.message.includes('HTTP 504') &&
        !err.message.includes('network')
      ) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(classifyHttpOrNetworkError(null));
}

/**
 * Downloads a binary asset (MP4 clip or ZIP archive) using 4 MB HTTP Range chunks
 * directly from chunk 0 so it never triggers reverse-proxy single-response size caps
 * (such as Cloud Run's 32 MiB HTTP/1.1 limit) or depends on HEAD Content-Length headers.
 */
export async function fetchBinaryWithRangeSupport(
  url: string,
  mimeType: string,
  onByteProgress?: (loaded: number, total: number) => void
): Promise<Blob> {
  if (!url || url.startsWith('blob:')) {
    throw new Error('Cannot download directly from a temporary browser URL. Re-prepare the file from the server.');
  }
  const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks safely stay well below proxy caps

  const firstResp = await fetchChunkWithRetry(url, `bytes=0-${CHUNK_SIZE - 1}`);

  if (firstResp.status === 200) {
    const ct = (firstResp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json') || ct.includes('text/html')) {
      const msg = await parseErrorResponse(firstResp);
      throw new Error(msg);
    }
    const blob = await firstResp.blob();
    onByteProgress?.(blob.size, blob.size);
    return blob.type ? blob : new Blob([blob], { type: mimeType });
  }

  const parsedRange = parseContentRangeTotal(firstResp.headers.get('content-range'));
  const firstBuf = await firstResp.arrayBuffer();
  const totalBytes = parsedRange?.total || Number(firstResp.headers.get('content-length') || 0);

  if (!totalBytes || firstBuf.byteLength >= totalBytes) {
    onByteProgress?.(firstBuf.byteLength, firstBuf.byteLength);
    return new Blob([firstBuf], { type: mimeType });
  }

  const parts: ArrayBuffer[] = [firstBuf];
  let offset = firstBuf.byteLength;
  onByteProgress?.(offset, totalBytes);

  while (offset < totalBytes) {
    const end = Math.min(totalBytes - 1, offset + CHUNK_SIZE - 1);
    const partResp = await fetchChunkWithRetry(url, `bytes=${offset}-${end}`);
    if (partResp.status === 200) {
      // Server ignored Range on follow-up; treat full body carefully
      const fullBuf = await partResp.arrayBuffer();
      onByteProgress?.(fullBuf.byteLength, fullBuf.byteLength);
      return new Blob([fullBuf], { type: mimeType });
    }
    const chunkBuf = await partResp.arrayBuffer();
    if (chunkBuf.byteLength === 0) break;
    parts.push(chunkBuf);
    offset += chunkBuf.byteLength;
    onByteProgress?.(offset, totalBytes);
  }

  return new Blob(parts, { type: mimeType });
}
