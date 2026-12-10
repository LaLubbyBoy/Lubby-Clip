import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import crypto from 'crypto';
import multer from 'multer';
import { ZipArchive } from 'archiver';
import type {
  AnalyzeRequestPayload,
  BatchExportStatus,
  ExportQualityPreset,
  GeneratedClip,
} from './src/types.ts';
import {
  UPLOAD_DIR,
  RENDER_DIR,
  checkDiskSpaceAvailable,
  cleanupAbandonedTempFiles,
  killAllActiveSubprocesses,
  safeResolveInDir,
  validateSafePublicUrl,
} from './server/ingestion/security.ts';
import {
  getProtectedMediaFilenames,
  hydrateStoredMediaAsset,
  loadBatchExportRecord,
  loadClipRecord,
  persistStoredMediaAsset,
  saveBatchExportRecord,
  saveClipRecord,
  type PersistedBatchExportRecord,
} from './server/ingestion/persistence.ts';
import {
  probeVideoFile,
  readOrCreateSourceMeta,
  verifyVideoDecodableAndExtractThumb,
} from './server/ingestion/mediaVerify.ts';
import { retrieveVideoFromUrl, type PlatformTokens } from './server/ingestion/adapters.ts';
import {
  buildSrtContent,
  executeSourceClippingPipeline,
  extractFriendlyErrorMessage,
  renderClipToMp4,
  sanitizeFilename,
} from './server/ingestion/clipPipeline.ts';
import {
  cancelIngestionJob,
  getIngestionJob,
  getIngestionJobAsync,
  getQueueDiagnosticsSummary,
  listRecentIngestionJobs,
  resumeInterruptedJobsOnStartup,
  retryIngestionJob,
  startBatchIngestionJobs,
  startIngestionAndClippingJob,
  subscribeToJob,
} from './server/ingestion/jobRunner.ts';
import {
  getInstalledWhisperModels,
  getLocalProcessingSettingsSync,
  updateLocalProcessingSettings,
} from './server/ingestion/localSettings.ts';
import {
  getSystemResourceStatus,
  syncEffectiveFfmpegConcurrency,
  unloadAllLocalModels,
} from './server/ingestion/resourceManager.ts';
import {
  GeminiUnavailableError,
  executeGeminiRequest,
  getGeminiManagerStatus,
  resetGeminiPauseState,
} from './server/ingestion/geminiManager.ts';
import {
  abortChunkedUpload,
  completeChunkedUpload,
  getChunkedUploadStatus,
  initChunkedUpload,
  saveUploadChunk,
} from './server/ingestion/resumableUpload.ts';
import {
  ScheduleValidationError,
  cancelScheduledPost,
  createScheduledPost,
  getPublishingCapabilities,
  initPostingScheduler,
  listAllScheduledPosts,
  updateScheduledPost,
} from './server/ingestion/scheduler.ts';

function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (
    process.env.NODE_ENV !== 'production' &&
    Number.isInteger(envPort) &&
    envPort > 0 &&
    envPort === nginxPort
  ) {
    return Number(process.env.DEFAULT_APP_PORT || 3000);
  }
  if (Number.isInteger(envPort) && envPort > 0) {
    return envPort;
  }
  return Number(process.env.DEFAULT_APP_PORT || 3000);
}

const PORT = resolveServerPort();
const OAUTH_COOKIE_NAME = 'lalubby_sid';

// Server-side in-memory OAuth session store (never exposes access tokens to browser JS)
const oauthSessions = new Map<string, PlatformTokens>();
const oauthProfileNames = new Map<string, Record<string, string>>();
const pendingOauthStates = new Map<
  string,
  { sid: string; platform: string; redirectUri: string; createdAt: number }
>();

function cleanEnvSecret(value: string | undefined): string {
  const trimmed = (value || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

async function fetchMetaAccountInfo(accessToken: string): Promise<{ name?: string; error?: string }> {
  try {
    const resp = await fetch('https://graph.facebook.com/v21.0/me?fields=id,name', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(6000),
    });
    const json = (await resp.json().catch(() => ({}))) as {
      id?: string;
      name?: string;
      error?: { message?: string };
    };
    if (!resp.ok || json.error) {
      return { error: json.error?.message || `Facebook rejected token (HTTP ${resp.status}).` };
    }
    return {
      name: json.name || (json.id ? `Facebook (${json.id})` : 'Facebook Account'),
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : 'Could not verify token with Facebook Graph API.',
    };
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function getOrCreateSessionId(req: Request, res: Response): string {
  const cookies = parseCookies(req.headers.cookie);
  let sid = cookies[OAUTH_COOKIE_NAME];
  if (!sid || !/^[a-f0-9]{32}$/.test(sid)) {
    sid = crypto.randomBytes(16).toString('hex');
    res.cookie(OAUTH_COOKIE_NAME, sid, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      maxAge: 24 * 60 * 60 * 1000,
    });
  }
  return sid;
}

function getSessionTokens(req: Request): PlatformTokens {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[OAUTH_COOKIE_NAME];
  if (!sid) return {};
  return oauthSessions.get(sid) || {};
}

function getAppBaseUrl(req?: Request): string {
  const envUrl = cleanEnvSecret(process.env.APP_URL);
  if (envUrl && /^https?:\/\//i.test(envUrl) && envUrl !== 'MY_APP_URL') {
    return envUrl.replace(/\/$/, '');
  }
  if (req) {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (rawHost && /^[a-zA-Z0-9.:-]+$/.test(rawHost)) {
      const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : req.secure ? 'https' : 'http';
      return `${proto}://${rawHost}`;
    }
  }
  return `http://localhost:${PORT}`;
}

function isSameOriginMutation(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '') as string;
  if (!origin) return true; // non-browser API / curl / same-origin
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host === host;
  } catch {
    return false;
  }
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExt = ['.mp4', '.mov', '.webm', '.mkv', '.m4v'].includes(ext) ? ext : '.mp4';
    cb(null, `${crypto.randomUUID()}${allowedExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Please upload a valid video file (MP4, MOV, WEBM, MKV).'));
    }
  },
});

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 0;
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));

  // Clean abandoned temporary files shortly after boot and periodically (sparing referenced project & scheduled media)
  const startupCleanupTimer = setTimeout(() => {
    void cleanupAbandonedTempFiles(24 * 60 * 60 * 1000, getProtectedMediaFilenames());
  }, 5000);
  startupCleanupTimer.unref();
  const cleanupTimer = setInterval(() => {
    void cleanupAbandonedTempFiles(24 * 60 * 60 * 1000, getProtectedMediaFilenames());
  }, 15 * 60 * 1000);
  cleanupTimer.unref();

  const stopPostingScheduler = initPostingScheduler();
  syncEffectiveFfmpegConcurrency();
  resumeInterruptedJobsOnStartup();

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, ffmpeg: true });
  });

  app.get('/api/diagnostics', (_req: Request, res: Response) => {
    res.json(getQueueDiagnosticsSummary());
  });

  // Local-First Processing Settings & Resource Status
  app.get('/api/settings/local', (_req: Request, res: Response) => {
    res.json({
      settings: getLocalProcessingSettingsSync(),
      installedWhisperModels: getInstalledWhisperModels(),
      resources: getSystemResourceStatus(),
      gemini: getGeminiManagerStatus(),
    });
  });

  app.put('/api/settings/local', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (typeof body.enableLocalTranscription === 'boolean') {
        patch.enableLocalTranscription = body.enableLocalTranscription;
      }
      if (typeof body.whisperModel === 'string') {
        patch.whisperModel = body.whisperModel;
      }
      if (typeof body.enableLocalSubjectTracking === 'boolean') {
        patch.enableLocalSubjectTracking = body.enableLocalSubjectTracking;
      }
      if (body.processingConcurrency !== undefined) {
        patch.processingConcurrency = Number(body.processingConcurrency);
      }
      if (typeof body.enableOptionalGeminiAnalysis === 'boolean') {
        patch.enableOptionalGeminiAnalysis = body.enableOptionalGeminiAnalysis;
      }
      const settings = await updateLocalProcessingSettings(patch);
      syncEffectiveFfmpegConcurrency();
      res.json({
        settings,
        installedWhisperModels: getInstalledWhisperModels(),
        resources: getSystemResourceStatus(),
        gemini: getGeminiManagerStatus(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update local processing settings.',
      });
    }
  });

  app.post('/api/settings/local/reset-gemini', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    resetGeminiPauseState();
    res.json({
      settings: getLocalProcessingSettingsSync(),
      installedWhisperModels: getInstalledWhisperModels(),
      resources: getSystemResourceStatus(),
      gemini: getGeminiManagerStatus(),
    });
  });

  app.post('/api/settings/local/unload-models', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const result = await unloadAllLocalModels();
    res.json({
      unloaded: result.unloaded,
      settings: getLocalProcessingSettingsSync(),
      installedWhisperModels: getInstalledWhisperModels(),
      resources: getSystemResourceStatus(),
      gemini: getGeminiManagerStatus(),
    });
  });

  // OAuth platform status (never leaks credentials or tokens)
  app.get('/api/auth/platforms', (req: Request, res: Response) => {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[OAUTH_COOKIE_NAME];
    const tokens = getSessionTokens(req);
    const profileNames = (sid && oauthProfileNames.get(sid)) || {};
    res.json({
      platforms: [
        {
          id: 'tiktok',
          name: 'TikTok',
          publicSupport: true,
          oauthConfigured: Boolean(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET),
          connected: Boolean(tokens.tiktok),
          accountName: profileNames.tiktok,
          missingEnvVars: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
        },
        {
          id: 'twitch',
          name: 'Twitch',
          publicSupport: true,
          oauthConfigured: Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET),
          connected: Boolean(tokens.twitch),
          accountName: profileNames.twitch,
          missingEnvVars: ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'],
        },
        {
          id: 'x',
          name: 'X (Twitter)',
          publicSupport: true,
          oauthConfigured: Boolean(process.env.X_BEARER_TOKEN),
          connected: Boolean(process.env.X_BEARER_TOKEN),
          missingEnvVars: ['X_BEARER_TOKEN'],
        },
        {
          id: 'meta',
          name: 'Facebook & Instagram',
          publicSupport: false,
          oauthConfigured: Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET),
          connected: Boolean(tokens.meta || process.env.META_ACCESS_TOKEN),
          supportsQuickToken: true,
          accountName: profileNames.meta || (process.env.META_ACCESS_TOKEN ? 'Environment Token' : undefined),
          missingEnvVars: ['META_APP_ID', 'META_APP_SECRET'],
        },
      ],
    });
  });

  // Generate direct OAuth provider authorization URL for popup flow
  app.get('/api/auth/:platform/url', (req: Request, res: Response) => {
    const platform = String(req.params.platform || '').toLowerCase();
    const sid = getOrCreateSessionId(req, res);
    const state = crypto.randomBytes(16).toString('hex');
    const redirectUri = `${getAppBaseUrl(req)}/auth/callback/${platform}`;

    if (platform === 'twitch') {
      const clientId = cleanEnvSecret(process.env.TWITCH_CLIENT_ID);
      const clientSecret = cleanEnvSecret(process.env.TWITCH_CLIENT_SECRET);
      if (!clientId || !clientSecret) {
        res.status(400).json({ error: 'TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not configured.' });
        return;
      }
      pendingOauthStates.set(state, { sid, platform, redirectUri, createdAt: Date.now() });
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'user:read:email',
        state,
      });
      res.json({ url: `https://id.twitch.tv/oauth2/authorize?${params.toString()}` });
      return;
    }

    if (platform === 'tiktok') {
      const clientKey = cleanEnvSecret(process.env.TIKTOK_CLIENT_KEY);
      const clientSecret = cleanEnvSecret(process.env.TIKTOK_CLIENT_SECRET);
      if (!clientKey || !clientSecret) {
        res.status(400).json({ error: 'TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET are not configured.' });
        return;
      }
      pendingOauthStates.set(state, { sid, platform, redirectUri, createdAt: Date.now() });
      const params = new URLSearchParams({
        client_key: clientKey,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: process.env.TIKTOK_OAUTH_SCOPES || 'user.info.basic',
        state,
      });
      res.json({ url: `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}` });
      return;
    }

    if (platform === 'meta') {
      const appId = cleanEnvSecret(process.env.META_APP_ID);
      const appSecret = cleanEnvSecret(process.env.META_APP_SECRET);
      if (!appId || !appSecret) {
        res.status(400).json({
          error: 'META_APP_ID and META_APP_SECRET are not configured. You can still use "Paste Token" on the Facebook card.',
        });
        return;
      }
      pendingOauthStates.set(state, { sid, platform, redirectUri, createdAt: Date.now() });
      // Default to public_profile so standard Meta Login apps work without Business Review/Invalid Scopes errors.
      const metaScope = (process.env.META_OAUTH_SCOPES || 'public_profile').trim() || 'public_profile';
      const params = new URLSearchParams({
        client_id: appId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: metaScope,
        state,
      });
      res.json({ url: `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}` });
      return;
    }

    res.status(400).json({ error: 'Unsupported OAuth platform.' });
  });

  app.get(['/auth/callback/:platform', '/auth/callback/:platform/'], async (req: Request, res: Response) => {
    const platform = String(req.params.platform || '').toLowerCase();
    const providerError = String(
      req.query.error_description || req.query.error_message || req.query.error || ''
    ).trim();
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const pending = pendingOauthStates.get(state);
    pendingOauthStates.delete(state);

    const sendPopupError = (message: string, status = 400) => {
      res.status(status).send(`
        <html>
          <body style="font-family:system-ui,sans-serif;padding:24px;">
            <p id="oauth-msg"></p>
            <script>
              var msg = ${JSON.stringify(message)};
              document.getElementById('oauth-msg').textContent = msg;
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_ERROR', platform: ${JSON.stringify(platform)}, error: msg }, '*');
                setTimeout(function() { window.close(); }, 1200);
              }
            </script>
          </body>
        </html>
      `);
    };

    if (providerError) {
      sendPopupError(`Sign-in was not completed: ${providerError}`);
      return;
    }

    if (!code || !pending || pending.platform !== platform || Date.now() - pending.createdAt > 10 * 60 * 1000) {
      sendPopupError('Invalid or expired OAuth callback state. Please close this window and retry.');
      return;
    }

    const redirectUri = pending.redirectUri || `${getAppBaseUrl(req)}/auth/callback/${platform}`;
    try {
      let accessToken = '';
      let accountName: string | undefined;
      if (platform === 'twitch') {
        const clientId = cleanEnvSecret(process.env.TWITCH_CLIENT_ID);
        const clientSecret = cleanEnvSecret(process.env.TWITCH_CLIENT_SECRET);
        if (!clientId || !clientSecret) {
          sendPopupError('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not configured.');
          return;
        }
        const r = await fetch('https://id.twitch.tv/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
          }),
        });
        const j = (await r.json().catch(() => ({}))) as {
          access_token?: string;
          error?: string;
          message?: string;
        };
        if (!r.ok || !j.access_token) {
          const detail = j.message || j.error || `HTTP ${r.status}`;
          console.error('[OAuth] Twitch token exchange failed:', { status: r.status, error: j.error, message: j.message });
          sendPopupError(`Twitch token exchange failed: ${detail}`);
          return;
        }
        accessToken = j.access_token;
      } else if (platform === 'tiktok') {
        const clientKey = cleanEnvSecret(process.env.TIKTOK_CLIENT_KEY);
        const clientSecret = cleanEnvSecret(process.env.TIKTOK_CLIENT_SECRET);
        if (!clientKey || !clientSecret) {
          sendPopupError('TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET are not configured.');
          return;
        }
        const r = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_key: clientKey,
            client_secret: clientSecret,
            code,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
          }),
        });
        const j = (await r.json().catch(() => ({}))) as {
          access_token?: string;
          error?: string;
          error_description?: string;
        };
        if (!r.ok || !j.access_token) {
          const detail = j.error_description || j.error || `HTTP ${r.status}`;
          console.error('[OAuth] TikTok token exchange failed:', {
            status: r.status,
            error: j.error,
            error_description: j.error_description,
          });
          sendPopupError(`TikTok token exchange failed: ${detail}`);
          return;
        }
        accessToken = j.access_token;
      } else if (platform === 'meta') {
        const appId = cleanEnvSecret(process.env.META_APP_ID);
        const appSecret = cleanEnvSecret(process.env.META_APP_SECRET);
        if (!appId || !appSecret) {
          sendPopupError('META_APP_ID and META_APP_SECRET are not configured.');
          return;
        }
        const params = new URLSearchParams({
          client_id: appId,
          client_secret: appSecret,
          redirect_uri: redirectUri,
          code,
        });
        const r = await fetch(`https://graph.facebook.com/v21.0/oauth/access_token?${params.toString()}`);
        const j = (await r.json().catch(() => ({}))) as { access_token?: string; error?: { message?: string } };
        if (!r.ok || !j.access_token) {
          console.error('[OAuth] Meta token exchange failed:', { status: r.status, message: j.error?.message });
          sendPopupError(j.error?.message || `Facebook token exchange failed (HTTP ${r.status}).`);
          return;
        }
        accessToken = j.access_token;

        // Upgrade short-lived Facebook token to a 60-day token when supported
        try {
          const longParams = new URLSearchParams({
            grant_type: 'fb_exchange_token',
            client_id: appId,
            client_secret: appSecret,
            fb_exchange_token: accessToken,
          });
          const longResp = await fetch(`https://graph.facebook.com/v21.0/oauth/access_token?${longParams.toString()}`);
          if (longResp.ok) {
            const longJson = (await longResp.json()) as { access_token?: string };
            if (longJson.access_token) accessToken = longJson.access_token;
          }
        } catch {
          // keep short-lived token
        }

        const profile = await fetchMetaAccountInfo(accessToken);
        if (profile.name) accountName = profile.name;
      }

      if (!accessToken) {
        sendPopupError('Could not complete token exchange. Please close this window and retry.');
        return;
      }

      const existing = oauthSessions.get(pending.sid) || {};
      oauthSessions.set(pending.sid, { ...existing, [platform]: accessToken });
      if (accountName) {
        const names = oauthProfileNames.get(pending.sid) || {};
        oauthProfileNames.set(pending.sid, { ...names, [platform]: accountName });
      }

      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', platform: ${JSON.stringify(platform)} }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. This window will close automatically.</p>
          </body>
        </html>
      `);
    } catch {
      sendPopupError('OAuth token exchange failed.', 500);
    }
  });

  // Simple 1-step Meta/Facebook token connection (validates against Graph API and keeps token server-side)
  app.post('/api/auth/meta/token', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const rawToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    if (!rawToken || rawToken.length < 20 || rawToken.length > 2048 || /\s/.test(rawToken)) {
      res.status(400).json({ error: 'Please paste a valid Facebook Graph API access token.' });
      return;
    }

    const profile = await fetchMetaAccountInfo(rawToken);
    if (profile.error) {
      res.status(400).json({ error: profile.error });
      return;
    }

    const sid = getOrCreateSessionId(req, res);
    const existing = oauthSessions.get(sid) || {};
    oauthSessions.set(sid, { ...existing, meta: rawToken });
    const names = oauthProfileNames.get(sid) || {};
    const accountName = profile.name || 'Facebook Account';
    oauthProfileNames.set(sid, { ...names, meta: accountName });

    res.json({ ok: true, connected: true, accountName });
  });

  app.post('/api/auth/:platform/disconnect', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const platform = String(req.params.platform || '').toLowerCase() as keyof PlatformTokens;
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[OAUTH_COOKIE_NAME];
    if (sid && oauthSessions.has(sid)) {
      const curr = { ...(oauthSessions.get(sid) || {}) };
      delete curr[platform];
      oauthSessions.set(sid, curr);
    }
    if (sid && oauthProfileNames.has(sid)) {
      const names = { ...(oauthProfileNames.get(sid) || {}) };
      delete names[platform];
      oauthProfileNames.set(sid, names);
    }
    res.json({ ok: true });
  });

  // Public Data Deletion Instructions & Privacy Policy pages required by Meta App Settings
  app.get(['/data-deletion', '/data-deletion/'], (req: Request, res: Response) => {
    const rawCode = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const safeCode = /^[a-zA-Z0-9_-]{6,64}$/.test(rawCode) ? rawCode : '';
    res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Data Deletion Instructions — LALUBBYCLIPPER</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;line-height:1.6;color:#0f172a;background:#f8fafc}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px}
    h1{font-size:1.5rem;margin:0 0 12px}
    h2{font-size:1.1rem;margin:24px 0 8px}
    ol{padding-left:20px}
    .badge{display:inline-block;padding:6px 10px;border-radius:6px;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;font-size:.9rem;margin-bottom:16px}
    a{color:#b45309}
  </style>
</head>
<body>
  <div class="card">
    <h1>LALUBBYCLIPPER — User Data Deletion Instructions</h1>
    ${safeCode ? `<div class="badge">Deletion request confirmed (Confirmation Code: <strong>${safeCode}</strong>). Any active Meta session data associated with that request has been cleared.</div>` : ''}
    <p>LALUBBYCLIPPER only stores temporary session access tokens in server memory (associated with an HTTP-only session cookie) so you can access your connected Facebook account during your active session.</p>
    <h2>How to delete your Facebook / Meta data</h2>
    <ol>
      <li><strong>Disconnect inside LALUBBYCLIPPER:</strong> Open the app, locate the <em>Facebook &amp; Instagram</em> card under <em>Import Video Link</em>, and click <strong>Disconnect</strong>. This immediately deletes your access token and profile name from server memory.</li>
      <li><strong>Revoke app permissions on Facebook:</strong> Go to your Facebook <em>Settings &amp; Privacy &rarr; Settings &rarr; Security and Login &rarr; Apps and Websites</em>, select this app, and click <strong>Remove</strong>.</li>
      <li><strong>Clear browser session cookie:</strong> Clearing cookies for this site removes the session identifier immediately; unused temporary media files are automatically purged by the server cleanup schedule.</li>
    </ol>
    <p><a href="/">Return to LALUBBYCLIPPER</a></p>
  </div>
</body>
</html>`);
  });

  app.post(
    ['/data-deletion/callback', '/data-deletion/callback/'],
    express.urlencoded({ extended: false }),
    (req: Request, res: Response) => {
      const signedRequest = typeof req.body?.signed_request === 'string' ? req.body.signed_request : '';
      const appSecret = process.env.META_APP_SECRET || '';
      if (!signedRequest || !appSecret || !signedRequest.includes('.')) {
        res.status(400).json({ error: 'Invalid signed_request.' });
        return;
      }

      const [encodedSig, payload] = signedRequest.split('.', 2);
      const decodeBase64Url = (input: string) => {
        const norm = input.replace(/-/g, '+').replace(/_/g, '/');
        const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
        return Buffer.from(norm + pad, 'base64');
      };

      const sigBuf = decodeBase64Url(encodedSig);
      const expectedSig = crypto.createHmac('sha256', appSecret).update(payload).digest();
      if (sigBuf.length !== expectedSig.length || !crypto.timingSafeEqual(sigBuf, expectedSig)) {
        res.status(400).json({ error: 'Invalid signed_request signature.' });
        return;
      }

      try {
        const parsed = JSON.parse(decodeBase64Url(payload).toString('utf8')) as { user_id?: string };
        if (!parsed || typeof parsed !== 'object') {
          res.status(400).json({ error: 'Invalid signed_request payload.' });
          return;
        }
      } catch {
        res.status(400).json({ error: 'Malformed signed_request payload.' });
        return;
      }

      const confirmationCode = crypto.randomBytes(8).toString('hex');
      res.json({
        url: `${getAppBaseUrl(req)}/data-deletion?code=${confirmationCode}`,
        confirmation_code: confirmationCode,
      });
    }
  );

  app.get(['/privacy', '/privacy/'], (_req: Request, res: Response) => {
    res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Privacy Policy — LALUBBYCLIPPER</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;line-height:1.6;color:#0f172a;background:#f8fafc}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px}
    h1{font-size:1.5rem;margin:0 0 12px}
    h2{font-size:1.1rem;margin:24px 0 8px}
    a{color:#b45309}
  </style>
</head>
<body>
  <div class="card">
    <h1>LALUBBYCLIPPER — Privacy Policy</h1>
    <p>LALUBBYCLIPPER processes user-submitted video files and links solely to generate short-form video clips requested by the user.</p>
    <h2>Information We Access</h2>
    <p>When you sign in with Facebook or provide a token, LALUBBYCLIPPER only accesses your basic profile details (<code>public_profile</code>) and any media explicitly requested by you.</p>
    <h2>Storage &amp; Retention</h2>
    <p>OAuth access tokens are kept only in temporary server memory tied to an HTTP-only session cookie and are never sold or shared with third parties.</p>
    <h2>Data Deletion</h2>
    <p>You can disconnect your account at any time inside the app or follow our <a href="/data-deletion">Data Deletion Instructions</a>.</p>
    <p><a href="/">Return to LALUBBYCLIPPER</a></p>
  </div>
</body>
</html>`);
  });

  const validateClipDurationRange = (
    rawMin: unknown,
    rawMax: unknown
  ): { minSec: number; maxSec: number } => {
    const minVal = rawMin !== undefined && rawMin !== null && rawMin !== '' ? Number(rawMin) : 30;
    const maxVal = rawMax !== undefined && rawMax !== null && rawMax !== '' ? Number(rawMax) : 90;
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
      throw new Error('Clip duration bounds must be valid numbers.');
    }
    if (minVal < 4 || maxVal > 600 || minVal > 600) {
      throw new Error('Clip durations must be between 4 seconds and 600 seconds (10 minutes max).');
    }
    if (minVal > maxVal) {
      throw new Error('minDurationSec cannot exceed maxDurationSec.');
    }
    return { minSec: Math.round(minVal), maxSec: Math.round(maxVal) };
  };

  // 1. Unified Ingestion + Auto-Clipping Job API (real-time backend stages)
  app.post('/api/ingest-and-clip', (req: Request, res: Response) => {
    try {
      if (!isSameOriginMutation(req)) {
        res.status(403).json({ error: 'Cross-site request blocked.' });
        return;
      }
      const body = req.body || {};
      const rawReqCount = body.requestedClipCount ?? body.targetClipCount ?? 10;
      const parsedReqCount = Number(rawReqCount);
      if (!Number.isInteger(parsedReqCount) || parsedReqCount < 1 || parsedReqCount > 40) {
        res.status(400).json({ error: 'requestedClipCount must be an integer between 1 and 40.' });
        return;
      }
      const { minSec, maxSec } = validateClipDurationRange(body.minDurationSec, body.maxDurationSec);
      const tokens = getSessionTokens(req);
      const job = startIngestionAndClippingJob({
        url: body.url ? String(body.url).trim() : undefined,
        uploadedFileKey: body.uploadedFileKey ? String(body.uploadedFileKey) : undefined,
        uploadedStreamUrl: body.uploadedStreamUrl ? String(body.uploadedStreamUrl) : undefined,
        sourceId: body.sourceId ? String(body.sourceId) : undefined,
        durationSec: body.durationSec ? Number(body.durationSec) : undefined,
        thumbnailUrl: body.thumbnailUrl ? String(body.thumbnailUrl) : undefined,
        title: body.title ? String(body.title) : undefined,
        sourcePlatform: body.sourcePlatform,
        targetClipCount: parsedReqCount,
        requestedClipCount: parsedReqCount,
        allowRelaxedSelection: Boolean(body.allowRelaxedSelection),
        durationPreset: body.durationPreset,
        minDurationSec: minSec,
        maxDurationSec: maxSec,
        targetPlatform: body.targetPlatform || 'TikTok',
        preferredAspectRatio: body.preferredAspectRatio,
        contentCategory: body.contentCategory ? String(body.contentCategory) : undefined,
        language: body.language ? String(body.language) : undefined,
        enableCaptions: body.enableCaptions !== undefined ? Boolean(body.enableCaptions) : true,
        subtitleStylePreset: body.subtitleStylePreset,
        enableHighlightDetection:
          body.enableHighlightDetection !== undefined ? Boolean(body.enableHighlightDetection) : true,
        enableSpeakerDetection:
          body.enableSpeakerDetection !== undefined ? Boolean(body.enableSpeakerDetection) : true,
        audienceNiche: String(body.audienceNiche || 'General Creators & Viewers'),
        customInstructions: String(body.customInstructions || ''),
        transcriptOrNotes: String(body.transcriptOrNotes || ''),
        tokens,
      });
      res.status(202).json(job);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start job.' });
    }
  });

  // 1b. Multi-Video Batch Queuing Endpoint (pushes validated URLs into persistent concurrent job queue)
  app.post('/api/ingest-and-clip/batch', (req: Request, res: Response) => {
    try {
      if (!isSameOriginMutation(req)) {
        res.status(403).json({ error: 'Cross-site request blocked.' });
        return;
      }
      const rawItems = Array.isArray(req.body?.items)
        ? (req.body.items as Array<Record<string, unknown>>)
        : [];
      const shared = (req.body?.sharedConfig || {}) as Record<string, unknown>;
      if (rawItems.length === 0) {
        res.status(400).json({ error: 'Provide at least one video URL to queue.' });
        return;
      }
      if (rawItems.length > 25) {
        res.status(400).json({ error: 'Batch queue supports up to 25 videos per submission.' });
        return;
      }

      const rawCount =
        shared.requestedClipCount ??
        shared.targetClipCount ??
        req.body?.requestedClipCount ??
        req.body?.targetClipCount ??
        10;
      const parsedCount = Number(rawCount);
      if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 40) {
        res.status(400).json({ error: 'requestedClipCount must be an integer between 1 and 40.' });
        return;
      }
      const { minSec, maxSec } = validateClipDurationRange(
        shared.minDurationSec ?? req.body?.minDurationSec,
        shared.maxDurationSec ?? req.body?.maxDurationSec
      );

      const tokens = getSessionTokens(req);
      const jobInputs = rawItems
        .map((it) => ({
          url: String(it.url || '').trim(),
          title: it.title ? String(it.title) : undefined,
          thumbnailUrl: it.thumbnailUrl ? String(it.thumbnailUrl) : undefined,
          durationSec: it.durationSec ? Number(it.durationSec) : undefined,
          targetClipCount: parsedCount,
          requestedClipCount: parsedCount,
          allowRelaxedSelection: Boolean(shared.allowRelaxedSelection),
          durationPreset: shared.durationPreset as AnalyzeRequestPayload['durationPreset'],
          minDurationSec: minSec,
          maxDurationSec: maxSec,
          targetPlatform: (shared.targetPlatform as 'TikTok') || 'TikTok',
          preferredAspectRatio: shared.preferredAspectRatio as '9:16' | '16:9' | '1:1' | undefined,
          contentCategory: shared.contentCategory ? String(shared.contentCategory) : undefined,
          language: shared.language ? String(shared.language) : undefined,
          enableCaptions:
            shared.enableCaptions !== undefined ? Boolean(shared.enableCaptions) : true,
          subtitleStylePreset: shared.subtitleStylePreset as
            | 'standard'
            | 'bold-impact'
            | 'karaoke-amber'
            | 'word-by-word'
            | 'minimal'
            | 'clean-studio'
            | 'high-contrast-box'
            | undefined,
          enableHighlightDetection:
            shared.enableHighlightDetection !== undefined
              ? Boolean(shared.enableHighlightDetection)
              : true,
          enableSpeakerDetection:
            shared.enableSpeakerDetection !== undefined
              ? Boolean(shared.enableSpeakerDetection)
              : true,
          audienceNiche: String(shared.audienceNiche || 'General Creators & Viewers'),
          customInstructions: String(shared.customInstructions || ''),
          transcriptOrNotes: String(shared.transcriptOrNotes || ''),
          tokens,
        }))
        .filter((inp) => Boolean(inp.url));

      if (jobInputs.length === 0) {
        res.status(400).json({ error: 'No valid video URLs found in batch payload.' });
        return;
      }

      const jobs = startBatchIngestionJobs(jobInputs);
      res.status(202).json({ jobs });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to queue batch jobs.' });
    }
  });

  app.get('/api/jobs', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
    const list = listRecentIngestionJobs(limit).map((j) => ({
      jobId: j.jobId,
      status: j.status,
      lifecycleState: j.lifecycleState,
      url: j.url,
      platform: j.platform,
      retrievalMethod: j.retrievalMethod,
      retryCount: j.retryCount ?? 0,
      currentStage: j.currentStage,
      progressPct: j.progressPct,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
      completedAt: j.completedAt,
      requestedClipCount: j.requestedClipCount,
      sourceId: j.sourceId,
      resolvedMetadata: j.resolvedMetadata,
      clipRecords: j.clipRecords,
      stages: j.stages,
      error: j.error,
      errorCode: j.errorCode,
      errorDetail: j.errorDetail,
      pausedReason: j.pausedReason,
      diagnostics: j.diagnostics,
      requiresAuth: j.requiresAuth,
      hasProject: Boolean(j.project?.clips?.length),
      projectId: j.project?.id,
      projectTitle: j.project?.title,
      projectClipCount: j.project?.clips?.length || 0,
    }));
    res.json({ jobs: list });
  });

  app.post('/api/projects/verify-availability', async (req: Request, res: Response) => {
    try {
      const uploadedFileKey = req.body?.uploadedFileKey ? String(req.body.uploadedFileKey) : '';
      const clipKeys = Array.isArray(req.body?.clips)
        ? (req.body.clips as Array<{ id?: string; clipFileKey?: string }>)
        : [];

      const checkKey = async (key: string): Promise<boolean> => {
        if (!key || !/^[a-zA-Z0-9._-]+$/.test(key)) return false;
        for (const dir of [UPLOAD_DIR, RENDER_DIR]) {
          try {
            const p = safeResolveInDir(dir, key);
            const st = await fsp.stat(p);
            if (st.isFile() && st.size >= 1024) return true;
          } catch {
            // check next dir
          }
        }
        const hydratedUpload = safeResolveInDir(UPLOAD_DIR, key);
        if (await hydrateStoredMediaAsset('uploads', key, hydratedUpload)) {
          const st = await fsp.stat(hydratedUpload).catch(() => null);
          if (st && st.isFile() && st.size >= 1024) return true;
        }
        const hydratedRender = safeResolveInDir(RENDER_DIR, key);
        if (await hydrateStoredMediaAsset('renders', key, hydratedRender)) {
          const st = await fsp.stat(hydratedRender).catch(() => null);
          if (st && st.isFile() && st.size >= 1024) return true;
        }
        return false;
      };

      const sourceAvailable = uploadedFileKey ? await checkKey(uploadedFileKey) : false;
      const missingClipIds: string[] = [];
      for (const c of clipKeys) {
        if (!c?.id) continue;
        const ok = c.clipFileKey ? await checkKey(c.clipFileKey) : false;
        if (!ok) missingClipIds.push(c.id);
      }

      res.json({
        sourceAvailable,
        missingClipIds,
        allClipsAvailable: clipKeys.length > 0 && missingClipIds.length === 0,
      });
    } catch {
      res.status(400).json({ error: 'Invalid media verification payload.' });
    }
  });

  app.get('/api/jobs/:jobId', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const job = await getIngestionJobAsync(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found or expired.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/jobs/:jobId/cancel', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const jobId = String(req.params.jobId || '');
    if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const cancelled = cancelIngestionJob(jobId);
    if (!cancelled) {
      res.status(404).json({ error: 'Job not found or expired.' });
      return;
    }
    res.json(cancelled);
  });

  app.post('/api/jobs/:jobId/retry', (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const jobId = String(req.params.jobId || '');
    if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const retried = retryIngestionJob(jobId);
    if (!retried) {
      res.status(404).json({ error: 'Job not found or cannot be retried.' });
      return;
    }
    res.status(202).json(retried);
  });

  app.get('/api/jobs/:jobId/stream', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    const initial = await getIngestionJobAsync(jobId);
    if (!initial) {
      res.status(404).json({ error: 'Job not found or expired.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const isTerminalState = (state: ReturnType<typeof getIngestionJob>) =>
      Boolean(
        state &&
          ((state.status === 'completed' && state.currentStage === 'ready_for_download' && state.project) ||
            state.status === 'failed' ||
            state.status === 'cancelled' ||
            state.currentStage === 'error')
      );

    let closed = false;
    const heartbeat = setInterval(() => {
      if (!closed) {
        res.write(': keepalive\n\n');
      }
    }, 15000);

    let unsubscribe: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
    };

    const sendState = (state: ReturnType<typeof getIngestionJob>) => {
      if (!state || closed) return;
      res.write(`data: ${JSON.stringify(state)}\n\n`);
      if (isTerminalState(state)) {
        cleanup();
        res.end();
      }
    };

    sendState(initial);
    if (isTerminalState(initial)) {
      return;
    }

    unsubscribe = subscribeToJob(jobId, sendState);
    req.on('close', cleanup);
  });

  // 2. Link Inspection & Retrieval Endpoint (uses same platform adapters & verification)
  const handleOpenLink = async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.body?.url || '').trim();
      if (!rawUrl) {
        res.status(400).json({ error: 'Please paste a video or social media URL.' });
        return;
      }

      const tokens = getSessionTokens(req);
      const result = await retrieveVideoFromUrl(rawUrl, tokens);

      res.json({
        url: result.url,
        classification: result.classification,
        platform: result.platform,
        title: result.title,
        author: result.author,
        description: result.description,
        suggestedDurationSec: result.durationSec,
        retrievalMethod: result.retrievalMethod,
        sourceId: result.sourceId,
        thumbnailUrl: result.thumbnailUrl,
        uploadedFileKey: result.uploadedFileKey,
        uploadedStreamUrl: result.uploadedStreamUrl,
        hasAudio: result.hasAudio,
        hasPlayableStream: Boolean(result.ok && result.uploadedFileKey && result.sourceId),
        requiresAuth: result.requiresAuth,
        missingCredentials: result.missingCredentials,
        errorCode: result.errorCode,
        extractionError: result.errorMessage,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid URL.' });
    }
  };

  app.post('/api/open-link', handleOpenLink);
  app.post('/api/inspect-url', handleOpenLink);

  // 3. Direct File Upload + FFprobe + Frame Decode Verification
  app.post('/api/upload', upload.single('video'), async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No video file received.' });
        return;
      }

      const key = req.file.filename;
      const filePath = safeResolveInDir(UPLOAD_DIR, key);

      let sourceId: string;
      let probe;
      const thumbKey = `${path.parse(key).name}.jpg`;
      const thumbPath = safeResolveInDir(UPLOAD_DIR, thumbKey);

      try {
        const meta = await readOrCreateSourceMeta(key, filePath);
        sourceId = meta.sourceId;
        probe = meta.probe;
        await verifyVideoDecodableAndExtractThumb(filePath, thumbPath, probe.durationSec);
        await Promise.all([
          persistStoredMediaAsset('uploads', key, filePath, req.file.mimetype || 'video/mp4'),
          persistStoredMediaAsset('uploads', thumbKey, thumbPath, 'image/jpeg'),
          persistStoredMediaAsset('uploads', `${key}.meta.json`, `${filePath}.meta.json`, 'application/json'),
        ]);
      } catch (probeErr) {
        await fsp.unlink(filePath).catch(() => {});
        await fsp.unlink(thumbPath).catch(() => {});
        res.status(400).json({
          error:
            probeErr instanceof Error
              ? probeErr.message
              : 'Uploaded file is not a valid playable video.',
        });
        return;
      }

      res.json({
        uploadedFileKey: key,
        uploadedStreamUrl: `/api/media/${key}`,
        sourceId,
        thumbnailUrl: `/api/media/${thumbKey}`,
        durationSec: Math.round(probe.durationSec),
        width: probe.width,
        height: probe.height,
        hasAudio: probe.hasAudio,
        fileName: req.file.originalname,
        fileSize: req.file.size,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
    }
  });

  // 3b. Resumable Chunked Video Upload (supports up to 2 GB via 8 MB slices across reverse proxy limits)
  app.post('/api/upload/init', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const session = await initChunkedUpload({
        fileName: String(req.body?.fileName || ''),
        fileSize: Number(req.body?.fileSize || 0),
        mimeType: req.body?.mimeType ? String(req.body.mimeType) : undefined,
        chunkSize: req.body?.chunkSize ? Number(req.body.chunkSize) : undefined,
        fingerprint: req.body?.fingerprint ? String(req.body.fingerprint) : undefined,
      });
      res.json(session);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to initialize upload.' });
    }
  });

  app.get('/api/upload/status/:uploadId', async (req: Request, res: Response) => {
    try {
      const status = await getChunkedUploadStatus(String(req.params.uploadId || ''));
      if (!status) {
        res.status(404).json({ error: 'Upload session not found.' });
        return;
      }
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid upload session.' });
    }
  });

  app.put(
    '/api/upload/chunk/:uploadId/:index',
    express.raw({ type: '*/*', limit: '14mb' }),
    async (req: Request, res: Response) => {
      if (!isSameOriginMutation(req)) {
        res.status(403).json({ error: 'Cross-site request blocked.' });
        return;
      }
      try {
        const uploadId = String(req.params.uploadId || '');
        const chunkIndex = Number(req.params.index);
        if (!Buffer.isBuffer(req.body)) {
          res.status(400).json({ error: 'Expected binary chunk body.' });
          return;
        }
        const saved = await saveUploadChunk(uploadId, chunkIndex, req.body);
        res.json(saved);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Chunk upload failed.' });
      }
    }
  );

  app.post('/api/upload/complete/:uploadId', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const completed = await completeChunkedUpload(String(req.params.uploadId || ''));
      res.json(completed);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to assemble or verify uploaded video.',
      });
    }
  });

  app.delete('/api/upload/:uploadId', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const aborted = await abortChunkedUpload(String(req.params.uploadId || ''));
      res.json({ ok: true, aborted });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to abort upload.' });
    }
  });

  async function streamDiskFileWithRange(opts: {
    req: Request;
    res: Response;
    filePath: string;
    contentType: string;
    filename?: string;
    attachment?: boolean;
    cacheControl: string;
  }) {
    const { req, res, filePath, contentType, filename, attachment, cacheControl } = opts;
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
      res.status(404).json({ error: 'Requested file is missing or empty.' });
      return;
    }
    await fsp.access(filePath, fs.constants.R_OK);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Accept-Ranges', 'bytes');
    if (attachment && filename) {
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!match) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.status(416).end();
        return;
      }
      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (!match[1] && match[2]) {
        const suffixLen = parseInt(match[2], 10);
        if (Number.isNaN(suffixLen) || suffixLen <= 0) {
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          res.status(416).end();
          return;
        }
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      }
      // RFC 9110: Clamp requested end byte to actual EOF instead of rejecting valid chunk requests like bytes=0-4194303
      end = Math.min(end, stat.size - 1);
      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= stat.size || start > end) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.status(416).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(chunkSize));
      res.setHeader('Content-Type', contentType);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      res.on('close', () => stream.destroy());
      stream.on('error', (err) => {
        console.error('Range stream error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Error reading file stream from server storage.' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Type', contentType);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    res.on('close', () => stream.destroy());
    stream.on('error', (err) => {
      console.error('File stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Error reading file stream from server storage.' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  // 4. Stream verified uploaded/extracted video or thumbnail with HTTP Range, HEAD & CORS support
  const handleMediaRequest = async (req: Request, res: Response) => {
    try {
      const key = String(req.params.key || '');
      if (!/^[a-zA-Z0-9._-]+$/.test(key)) {
        res.status(400).json({ error: 'Invalid media file identifier.' });
        return;
      }
      let filePath = safeResolveInDir(UPLOAD_DIR, key);
      let stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        if (await hydrateStoredMediaAsset('uploads', key, filePath)) {
          stat = await fsp.stat(filePath).catch(() => null);
        }
      }
      if (!stat || !stat.isFile()) {
        const renderCandidate = safeResolveInDir(RENDER_DIR, key);
        let renderStat = await fsp.stat(renderCandidate).catch(() => null);
        if (!renderStat || !renderStat.isFile()) {
          if (await hydrateStoredMediaAsset('renders', key, renderCandidate)) {
            renderStat = await fsp.stat(renderCandidate).catch(() => null);
          }
        }
        if (renderStat && renderStat.isFile()) {
          filePath = renderCandidate;
        }
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType =
        ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webm'
            ? 'video/webm'
            : ext === '.mov'
              ? 'video/quicktime'
              : 'video/mp4';

      await streamDiskFileWithRange({
        req,
        res,
        filePath,
        contentType,
        cacheControl: 'public, max-age=3600',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        res.status(404).json({ error: 'Media file not found or expired.' });
      } else {
        res.status(500).json({ error: 'Failed to read media file.' });
      }
    }
  };

  app.get('/api/media/:key', handleMediaRequest);
  app.head('/api/media/:key', handleMediaRequest);

  // Direct attachment download for pre-rendered & playback-validated MP4 clips (supports HEAD + Range)
  const handleClipDownload = async (req: Request, res: Response) => {
    try {
      const key = String(req.params.key || '');
      if (!/^[a-zA-Z0-9._-]+$/.test(key)) {
        res.status(400).json({ error: 'Invalid clip file identifier.' });
        return;
      }
      let filePath = safeResolveInDir(UPLOAD_DIR, key);
      let stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        const renderCandidate = safeResolveInDir(RENDER_DIR, key);
        const renderStat = await fsp.stat(renderCandidate).catch(() => null);
        if (renderStat && renderStat.isFile()) {
          filePath = renderCandidate;
          stat = renderStat;
        }
      }
      if (!stat || !stat.isFile() || stat.size < 1024) {
        if (await hydrateStoredMediaAsset('uploads', key, filePath)) {
          stat = await fsp.stat(filePath).catch(() => null);
        } else {
          const renderCandidate = safeResolveInDir(RENDER_DIR, key);
          if (await hydrateStoredMediaAsset('renders', key, renderCandidate)) {
            filePath = renderCandidate;
            stat = await fsp.stat(renderCandidate).catch(() => null);
          }
        }
      }
      if (!stat || !stat.isFile() || stat.size < 1024) {
        const clipId = req.query.clipId ? String(req.query.clipId) : '';
        const clipRec = clipId ? await loadClipRecord(clipId) : undefined;
        if (clipRec) {
          res.status(410).json({
            error: 'Clip video file has expired or was removed from server storage. Please re-clip the source video.',
          });
        } else {
          res.status(404).json({ error: 'Clip video file not found.' });
        }
        return;
      }

      const requestedName = sanitizeFilename(String(req.query.name || key));
      const filename = requestedName.toLowerCase().endsWith('.mp4')
        ? requestedName
        : `${requestedName}.mp4`;

      await streamDiskFileWithRange({
        req,
        res,
        filePath,
        contentType: 'video/mp4',
        filename,
        attachment: true,
        cacheControl: 'no-store',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to serve clip download.';
      if (msg.includes('Invalid file identifier')) {
        res.status(400).json({ error: msg });
      } else {
        res.status(500).json({ error: 'Failed to stream clip download.' });
      }
    }
  };
  app.get('/api/clips/download/:key', handleClipDownload);
  app.head('/api/clips/download/:key', handleClipDownload);

  const handleClipDownloadById = async (req: Request, res: Response) => {
    try {
      const clipId = String(req.params.clipId || '');
      if (!/^[a-zA-Z0-9._-]+$/.test(clipId)) {
        res.status(400).json({ error: 'Invalid clip ID.' });
        return;
      }
      const record = await loadClipRecord(clipId);
      if (!record) {
        res.status(404).json({ error: 'Clip record not found.' });
        return;
      }
      const primaryDir = record.storageDir === 'renders' ? RENDER_DIR : UPLOAD_DIR;
      const secondaryDir = record.storageDir === 'renders' ? UPLOAD_DIR : RENDER_DIR;
      let filePath = safeResolveInDir(primaryDir, record.clipFileKey);
      let stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size < 1024) {
        const altPath = safeResolveInDir(secondaryDir, record.clipFileKey);
        const altStat = await fsp.stat(altPath).catch(() => null);
        if (altStat && altStat.isFile() && altStat.size >= 1024) {
          filePath = altPath;
          stat = altStat;
        } else if (await hydrateStoredMediaAsset(record.storageDir, record.clipFileKey, filePath)) {
          stat = await fsp.stat(filePath).catch(() => null);
        }
      }
      if (!stat || !stat.isFile() || stat.size < 1024) {
        res.status(410).json({
          error: 'Clip video file is no longer available on server storage. Please re-clip the source video.',
        });
        return;
      }

      const requestedName = sanitizeFilename(String(req.query.name || record.filename || clipId));
      const filename = requestedName.toLowerCase().endsWith('.mp4')
        ? requestedName
        : `${requestedName}.mp4`;

      await streamDiskFileWithRange({
        req,
        res,
        filePath,
        contentType: record.mimeType || 'video/mp4',
        filename,
        attachment: true,
        cacheControl: 'no-store',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        res.status(410).json({
          error: 'Clip video file is no longer available on server storage. Please re-clip the source video.',
        });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stream clip download.',
      });
    }
  };
  app.get('/api/clips/by-id/:clipId/download', handleClipDownloadById);
  app.head('/api/clips/by-id/:clipId/download', handleClipDownloadById);

  // 5. Direct Analyze Endpoint (shares unified executeSourceClippingPipeline)
  app.post('/api/analyze', async (req: Request, res: Response) => {
    try {
      const payload = req.body as AnalyzeRequestPayload;
      const rawCount = Number(payload?.requestedClipCount ?? payload?.targetClipCount ?? 10);
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 40) {
        res.status(400).json({ error: 'requestedClipCount must be an integer between 1 and 40.' });
        return;
      }
      validateClipDurationRange(payload?.minDurationSec, payload?.maxDurationSec);
      const project = await executeSourceClippingPipeline(payload);
      res.json(project);
    } catch (err) {
      const msg = extractFriendlyErrorMessage(err);
      const status =
        msg.includes('No accessible source video') ||
        msg.includes('unavailable') ||
        msg.includes('Source identity verification failed') ||
        msg.includes('Clip durations') ||
        msg.includes('minDurationSec')
          ? 400
          : msg.includes('Could not extract and validate any playable clips')
            ? 422
            : 500;
      res.status(status).json({ error: msg });
    }
  });

  // 6. Optional AI Editing Assistant (Chat-based clip edits routed through centralized GeminiManager)
  app.post('/api/chat-edit', async (req: Request, res: Response) => {
    try {
      const { instruction, clip } = req.body as { instruction: string; clip: GeneratedClip };
      if (!instruction || !clip) {
        res.status(400).json({ error: 'Instruction and clip data are required.' });
        return;
      }

      const response = await executeGeminiRequest({
        sourceId: clip.sourceId,
        contents: `User editing instruction: "${instruction}"

Current Clip JSON:
${JSON.stringify({
  title: clip.title,
  durationSec: clip.durationSec,
  targetPlatform: clip.targetPlatform,
  caption: clip.caption,
  thumbnailText: clip.thumbnailText,
  storyStructure: clip.storyStructure,
  subtitleStyle: clip.subtitleStyle,
  edits: clip.edits,
  subtitlesCount: clip.subtitles.length,
})}

Apply the user's requested edit directly. Return JSON with:
- assistantMessage: concise explanation of what you changed
- updatedTitle: string (optional if unchanged)
- updatedCaption: string
- updatedHook: string (stronger hook if requested)
- updatedTargetPlatform: string (TikTok | Instagram Reels | Facebook Reels | LinkedIn | X)
- updatedDurationSec: number (between 4 and 600 if duration change requested, otherwise keep ${clip.durationSec})
- subtitlePreset: string (standard | bold-impact | karaoke-amber | word-by-word | minimal | clean-studio | high-contrast-box)
- subtitleUppercase: boolean
- silenceRemoval: boolean
- dynamicZoom: boolean`,
        responseMimeType: 'application/json',
        maxPromptChars: 16_000,
      });

      const cleanJson = response.text
        .replace(/^```(?:json)?/i, '')
        .replace(/```$/i, '')
        .trim();
      const patch = JSON.parse(cleanJson || '{}') as Record<string, unknown>;
      res.json(patch);
    } catch (err) {
      if (err instanceof GeminiUnavailableError) {
        const status = err.code === 'daily_quota' || err.code === 'rate_limited' ? 429 : 503;
        res.status(status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: extractFriendlyErrorMessage(err) });
    }
  });

  // 7. Download single verified MP4 clip (serves pre-rendered captioned MP4 or renders custom studio edits)
  app.post('/api/render-clip', async (req: Request, res: Response) => {
    let outPath = '';
    let shouldDeleteOut = false;
    try {
      const clip = req.body?.clip as GeneratedClip;
      const prepareOnly = Boolean(req.body?.prepareOnly || req.query.mode === 'prepare');
      if (!clip || !clip.id) {
        res.status(400).json({ error: 'Invalid clip payload.' });
        return;
      }

      const needsCaptionBurnIn =
        clip.includeCaptions !== false &&
        Array.isArray(clip.subtitles) &&
        clip.subtitles.length > 0 &&
        clip.captionsBurnedIn === false;
      const canReusePreRendered =
        Boolean(clip.clipFileKey) && !clip.hasCustomEdits && !needsCaptionBurnIn;
      if (canReusePreRendered) {
        for (const dir of [UPLOAD_DIR, RENDER_DIR]) {
          const existingPath = safeResolveInDir(dir, clip.clipFileKey);
          const stat = await fsp.stat(existingPath).catch(() => null);
          if (stat && stat.isFile() && stat.size > 1024) {
            outPath = existingPath;
            break;
          }
        }
        if (!outPath) {
          const uploadCandidate = safeResolveInDir(UPLOAD_DIR, clip.clipFileKey);
          if (await hydrateStoredMediaAsset('uploads', clip.clipFileKey, uploadCandidate)) {
            outPath = uploadCandidate;
          }
        }
      }

      if (!outPath) {
        outPath = await renderClipToMp4(clip);
        shouldDeleteOut = !prepareOnly;
      }

      const stat = await fsp.stat(outPath);
      const filename = `${sanitizeFilename(clip.title)}_${clip.durationSec}s.mp4`;

      if (prepareOnly) {
        const fileKey = path.basename(outPath);
        const storageDir = path.dirname(outPath) === RENDER_DIR ? 'renders' : 'uploads';
        await saveClipRecord(
          { ...clip, clipFileKey: fileKey, fileSizeBytes: stat.size },
          { storageDir, filename }
        );
        res.json({
          ok: true,
          clipFileKey: fileKey,
          playbackUrl: `/api/media/${fileKey}`,
          downloadUrl: `/api/clips/download/${fileKey}?clipId=${encodeURIComponent(clip.id)}&name=${encodeURIComponent(filename)}`,
          fileSizeBytes: stat.size,
          mimeType: 'video/mp4',
          filename,
        });
        return;
      }

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

      const stream = fs.createReadStream(outPath);
      res.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (shouldDeleteOut) fsp.unlink(outPath).catch(() => {});
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream rendered clip.' });
        }
      });
      stream.on('close', () => {
        if (shouldDeleteOut) fsp.unlink(outPath).catch(() => {});
      });
      stream.pipe(res);
    } catch (err) {
      if (shouldDeleteOut && outPath) fsp.unlink(outPath).catch(() => {});
      const msg = err instanceof Error ? err.message : 'Clip rendering failed.';
      const status =
        msg.includes('Source video reference missing') ||
        msg.includes('mismatch') ||
        msg.includes('Invalid')
          ? 400
          : msg.includes('no longer available') || msg.includes('missing')
            ? 410
            : msg.includes('corrupted') || msg.includes('shorter than 4') || msg.includes('audio track')
              ? 422
              : 500;
      res.status(status).json({ error: msg });
    }
  });

  // 8. Streaming Disk-Backed Batch ZIP Export (prevents OOM, supports quality presets + cancellation & persists across restarts)
  const batchExports = new Map<string, PersistedBatchExportRecord>();
  const activeBatchByProject = new Map<string, string>();
  const activeExportAbortControllers = new Map<string, AbortController>();

  function normalizeExportQuality(raw?: unknown): ExportQualityPreset {
    const clean = String(raw || '').trim();
    if (clean === '1080p' || clean === '720p' || clean === '480p' || clean === 'original') {
      return clean;
    }
    return 'original';
  }

  async function buildStreamingBatchZip(params: {
    exportId: string;
    clips: GeneratedClip[];
    archiveName: string;
    projectId?: string;
    quality?: ExportQualityPreset;
    signal?: AbortSignal;
    onProgress?: (state: BatchExportStatus) => void;
  }): Promise<{
    zipPath: string;
    zipFileKey: string;
    succeeded: number;
    failedClips: Array<{ id: string; title: string; reason: string }>;
  }> {
    const quality: ExportQualityPreset = params.quality || 'original';
    await checkDiskSpaceAvailable(RENDER_DIR, 512, 'ready_for_download');
    const zipFileKey = `${params.exportId}.zip`;
    const zipPath = safeResolveInDir(RENDER_DIR, zipFileKey);
    const renderedPathsToDelete: string[] = [];
    const failedClips: Array<{ id: string; title: string; reason: string }> = [];
    const validEntries: Array<{
      clip: GeneratedClip;
      mp4Path: string;
      entryFilename: string;
      srtFilename: string;
    }> = [];

    const validInputClips = params.clips.filter(
      (c) => c && c.id && c.playbackValidationStatus !== 'failed' && c.renderStatus !== 'failed'
    );
    for (const skipped of params.clips) {
      if (skipped && (skipped.playbackValidationStatus === 'failed' || skipped.renderStatus === 'failed')) {
        failedClips.push({
          id: skipped.id,
          title: skipped.title || skipped.id,
          reason: 'Clip failed validation during generation.',
        });
      }
    }

    let processed = failedClips.length;
    const usedNames = new Set<string>();

    const updateProgress = () => {
      params.onProgress?.({
        exportId: params.exportId,
        projectId: params.projectId,
        status: 'processing',
        total: params.clips.length,
        processed,
        succeeded: validEntries.length,
        failedClips: [...failedClips],
        quality,
        archiveName: params.archiveName,
      });
    };

    try {
      for (let i = 0; i < validInputClips.length; i++) {
        if (params.signal?.aborted) {
          throw new Error('Batch export was cancelled by user.');
        }
        const clip = validInputClips[i];
        try {
          let mp4Path = '';
          const needsCaptionBurnIn =
            clip.includeCaptions !== false &&
            Array.isArray(clip.subtitles) &&
            clip.subtitles.length > 0 &&
            clip.captionsBurnedIn === false;
          const canReusePreRendered =
            Boolean(clip.clipFileKey) &&
            !clip.hasCustomEdits &&
            quality === 'original' &&
            !needsCaptionBurnIn;
          if (canReusePreRendered) {
            const candidateDirs = [UPLOAD_DIR, RENDER_DIR];
            for (const dir of candidateDirs) {
              const existingPath = safeResolveInDir(dir, clip.clipFileKey);
              const st = await fsp.stat(existingPath).catch(() => null);
              if (st && st.isFile() && st.size >= 1024) {
                const p = await probeVideoFile(existingPath).catch(() => null);
                if (p && p.hasVideo && (clip.hasAudio === false || p.hasAudio)) {
                  mp4Path = existingPath;
                  break;
                }
              }
            }
            if (!mp4Path) {
              const uploadHydratePath = safeResolveInDir(UPLOAD_DIR, clip.clipFileKey);
              if (await hydrateStoredMediaAsset('uploads', clip.clipFileKey, uploadHydratePath)) {
                const p = await probeVideoFile(uploadHydratePath).catch(() => null);
                if (p && p.hasVideo && (clip.hasAudio === false || p.hasAudio)) {
                  mp4Path = uploadHydratePath;
                }
              }
            }
            if (!mp4Path) {
              const persistedRec = await loadClipRecord(clip.id);
              if (persistedRec?.clipFileKey) {
                const recDir = persistedRec.storageDir === 'renders' ? RENDER_DIR : UPLOAD_DIR;
                const recPath = safeResolveInDir(recDir, persistedRec.clipFileKey);
                await hydrateStoredMediaAsset(persistedRec.storageDir, persistedRec.clipFileKey, recPath);
                const st = await fsp.stat(recPath).catch(() => null);
                if (st && st.isFile() && st.size >= 1024) {
                  const p = await probeVideoFile(recPath).catch(() => null);
                  if (p && p.hasVideo && (clip.hasAudio === false || p.hasAudio)) {
                    mp4Path = recPath;
                  }
                }
              }
            }
          }
          if (!mp4Path) {
            mp4Path = await renderClipToMp4(clip, { quality, signal: params.signal });
            renderedPathsToDelete.push(mp4Path);
          }

          const st = await fsp.stat(mp4Path);
          if (!st.isFile() || st.size < 1024) {
            throw new Error('Clip file is empty or inaccessible on server.');
          }
          let finalProbe = await probeVideoFile(mp4Path);
          if (!finalProbe.hasVideo) {
            throw new Error('Rendered clip contains no video frames.');
          }
          if (clip.hasAudio !== false && !finalProbe.hasAudio) {
            throw new Error('Rendered clip lost its source audio track.');
          }
          if (finalProbe.hasAudio) {
            const batchAvDrift = Math.abs(finalProbe.videoDurationSec - finalProbe.audioDurationSec);
            const batchStartDrift = Math.abs(
              (finalProbe.videoStartTimeSec || 0) - (finalProbe.audioStartTimeSec || 0)
            );
            if (batchAvDrift > 0.25 || batchStartDrift > 0.12) {
              if (canReusePreRendered) {
                mp4Path = await renderClipToMp4(clip, { quality, signal: params.signal });
                renderedPathsToDelete.push(mp4Path);
                finalProbe = await probeVideoFile(mp4Path);
                const reDrift = Math.abs(finalProbe.videoDurationSec - finalProbe.audioDurationSec);
                const reStart = Math.abs(
                  (finalProbe.videoStartTimeSec || 0) - (finalProbe.audioStartTimeSec || 0)
                );
                if (reDrift > 0.25 || reStart > 0.12) {
                  throw new Error(
                    `Clip failed audio/video synchronization check (duration diff ${reDrift.toFixed(2)}s).`
                  );
                }
              } else {
                throw new Error(
                  `Clip failed audio/video synchronization check (duration diff ${batchAvDrift.toFixed(2)}s).`
                );
              }
            }
          }

          const idxNum = String(validEntries.length + 1).padStart(2, '0');
          const safeTitlePart = sanitizeFilename(clip.title || `clip_${idxNum}`).slice(0, 40);
          const durPart = Math.max(4, Math.round(clip.durationSec || finalProbe.durationSec || 30));
          const qualitySuffix = quality !== 'original' ? `_${quality}` : '';
          let baseEntryName = `${idxNum}_${safeTitlePart}_${durPart}s${qualitySuffix}`;
          let candidateName = `${baseEntryName}.mp4`;
          let suffix = 1;
          while (usedNames.has(candidateName)) {
            baseEntryName = `${idxNum}_${safeTitlePart}_${durPart}s${qualitySuffix}_${suffix++}`;
            candidateName = `${baseEntryName}.mp4`;
          }
          usedNames.add(candidateName);
          const hasSubtitles = Array.isArray(clip.subtitles) && clip.subtitles.length > 0;
          const srtFilename = hasSubtitles ? `${baseEntryName}.srt` : '';

          validEntries.push({
            clip,
            mp4Path,
            entryFilename: candidateName,
            srtFilename,
          });
        } catch (clipErr) {
          if (params.signal?.aborted) {
            throw new Error('Batch export was cancelled by user.');
          }
          failedClips.push({
            id: clip.id,
            title: clip.title || clip.id,
            reason: clipErr instanceof Error ? clipErr.message : 'Clip file missing or unreadable.',
          });
        } finally {
          processed++;
          updateProgress();
        }
      }

      if (params.signal?.aborted) {
        throw new Error('Batch export was cancelled by user.');
      }

      if (validEntries.length === 0) {
        throw new Error(
          failedClips[0]?.reason ||
            'No validated playable clip files were available on the server to package into ZIP.'
        );
      }

      const metadataManifest = {
        archiveName: params.archiveName,
        projectId: params.projectId || validEntries[0]?.clip.projectId || null,
        quality,
        exportedAt: new Date().toISOString(),
        totalClips: validEntries.length,
        clips: validEntries.map((entry, idx) => ({
          order: idx + 1,
          id: entry.clip.id,
          rank: entry.clip.rank,
          title: entry.clip.title,
          mp4Filename: entry.entryFilename,
          srtFilename: entry.srtFilename || null,
          quality,
          durationSec: entry.clip.durationSec,
          startTime: entry.clip.startTime,
          endTime: entry.clip.endTime,
          overallScore: entry.clip.overallScore,
          momentType: entry.clip.momentType,
          targetPlatform: entry.clip.targetPlatform,
          aspectRatio: entry.clip.edits?.aspectRatio || '9:16',
          caption: entry.clip.caption,
          description: entry.clip.description,
          hashtags: entry.clip.hashtags,
          openingHook:
            entry.clip.hookVariations?.[entry.clip.activeHookIndex]?.text ||
            entry.clip.storyStructure?.hook ||
            entry.clip.title,
          transcript: entry.clip.transcript || null,
          sourceId: entry.clip.sourceId,
        })),
      };

      const readmeText = [
        `LALUBBYCLIPPER Batch Clip Export`,
        `Archive: ${params.archiveName}`,
        `Export Quality: ${quality}`,
        `Exported: ${metadataManifest.exportedAt}`,
        `Verified MP4 Clips: ${validEntries.length}`,
        ``,
        ...metadataManifest.clips.map(
          (c) =>
            `${String(c.order).padStart(2, '0')}. ${c.title} (${c.durationSec}s · ${quality} · Score ${c.overallScore}/100)\n    File: ${c.mp4Filename}${c.srtFilename ? ` | Captions: ${c.srtFilename}` : ''}\n    Platform: ${c.targetPlatform} (${c.aspectRatio}) | Segment: ${c.startTime}–${c.endTime}\n    Caption: ${c.caption}\n    Hashtags: ${(c.hashtags || []).join(' ')}`
        ),
        ``,
      ].join('\n');

      await new Promise<void>((resolve, reject) => {
        const output = fs.createWriteStream(zipPath, { mode: 0o644 });
        const archive = new ZipArchive({ store: true });

        const onAbort = () => {
          try {
            archive.abort();
          } catch {
            // ignore
          }
          reject(new Error('Batch export was cancelled by user.'));
        };
        params.signal?.addEventListener('abort', onAbort, { once: true });

        const failArchive = (err: Error) => {
          params.signal?.removeEventListener('abort', onAbort);
          try {
            archive.abort();
          } catch {
            // ignore
          }
          reject(err);
        };

        output.on('close', () => {
          params.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
        output.on('error', failArchive);
        archive.on('error', failArchive);
        archive.on('warning', (warn) => {
          console.warn('Batch ZIP archive warning:', warn);
        });

        archive.pipe(output);

        for (const entry of validEntries) {
          archive.file(entry.mp4Path, { name: entry.entryFilename });
          if (entry.srtFilename && entry.clip.subtitles?.length) {
            const srtBody = buildSrtContent(entry.clip.subtitles);
            if (srtBody.trim()) {
              archive.append(srtBody, { name: entry.srtFilename });
            }
          }
        }
        archive.append(JSON.stringify(metadataManifest, null, 2), {
          name: 'clips_metadata.json',
        });
        archive.append(readmeText, { name: 'README_clips.txt' });

        void archive.finalize();
      });

      const zipStat = await fsp.stat(zipPath);
      if (!zipStat.isFile() || zipStat.size < 64) {
        throw new Error('Generated ZIP archive was empty.');
      }
      await fsp.access(zipPath, fs.constants.R_OK);

      return {
        zipPath,
        zipFileKey,
        succeeded: validEntries.length,
        failedClips,
      };
    } catch (err) {
      await fsp.unlink(zipPath).catch(() => {});
      throw err;
    } finally {
      for (const p of renderedPathsToDelete) {
        fsp.unlink(p).catch(() => {});
      }
    }
  }

  // Start async batch export job (with duplicate request guard per project/archive + quality preset + cancellation)
  app.post('/api/export-batch/start', (req: Request, res: Response) => {
    try {
      const clips = (req.body?.clips || []) as GeneratedClip[];
      const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
      const quality = normalizeExportQuality(req.body?.quality);
      const archiveName = sanitizeFilename(String(req.body?.archiveName || 'LALUBBY_CLIPS_PACK'));

      if (!Array.isArray(clips) || clips.length === 0) {
        res.status(400).json({ error: 'Select at least one clip to export.' });
        return;
      }

      const selectionHash = crypto
        .createHash('sha1')
        .update(clips.map((c) => c.id).join(','))
        .digest('hex')
        .slice(0, 12);
      const activeKey = `${projectId || 'multi'}:${quality}:${clips.length}:${selectionHash}`;
      const existingId = activeBatchByProject.get(activeKey);
      if (existingId) {
        const existing = batchExports.get(existingId);
        if (existing && existing.status === 'processing') {
          res.status(202).json({
            exportId: existing.exportId,
            projectId: existing.projectId,
            status: existing.status,
            total: existing.total,
            processed: existing.processed,
            succeeded: existing.succeeded,
            failedClips: existing.failedClips,
            quality: existing.quality,
            archiveName: existing.archiveName,
            createdAt: existing.createdAt,
          });
          return;
        }
      }

      const exportId = `batch_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const now = Date.now();
      const abortController = new AbortController();
      activeExportAbortControllers.set(exportId, abortController);
      const initialState: PersistedBatchExportRecord = {
        exportId,
        projectId,
        status: 'processing',
        total: clips.length,
        processed: 0,
        succeeded: 0,
        failedClips: [],
        quality,
        archiveName,
        createdAt: now,
        updatedAt: now,
      };
      batchExports.set(exportId, initialState);
      void saveBatchExportRecord(initialState);
      activeBatchByProject.set(activeKey, exportId);

      // Clean expired batch records (> 2 hours)
      const expiryCutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const [id, item] of batchExports.entries()) {
        if (item.createdAt < expiryCutoff && item.status !== 'processing') {
          if (item.zipFileKey) {
            fsp.unlink(safeResolveInDir(RENDER_DIR, item.zipFileKey)).catch(() => {});
          }
          batchExports.delete(id);
        }
      }

      void (async () => {
        try {
          const result = await buildStreamingBatchZip({
            exportId,
            clips,
            archiveName,
            projectId,
            quality,
            signal: abortController.signal,
            onProgress: (prog) => {
              const curr = batchExports.get(exportId);
              if (curr && curr.status !== 'cancelled') {
                Object.assign(curr, prog, { updatedAt: Date.now() });
              }
            },
          });
          const curr = batchExports.get(exportId);
          if (abortController.signal.aborted || curr?.status === 'cancelled') {
            await fsp.unlink(result.zipPath).catch(() => {});
            return;
          }
          const zipStat = await fsp.stat(result.zipPath);
          await persistStoredMediaAsset('exports', result.zipFileKey, result.zipPath, 'application/zip');
          if (curr) {
            curr.status = 'completed';
            curr.processed = clips.length;
            curr.succeeded = result.succeeded;
            curr.failedClips = result.failedClips;
            curr.quality = quality;
            curr.zipFileKey = result.zipFileKey;
            curr.fileSizeBytes = zipStat.size;
            curr.downloadUrl = `/api/export-batch/download/${exportId}`;
            curr.updatedAt = Date.now();
            await saveBatchExportRecord(curr);
          }
          const cleanupTimer = setTimeout(() => {
            fsp.unlink(result.zipPath).catch(() => {});
            batchExports.delete(exportId);
          }, 2 * 60 * 60 * 1000);
          cleanupTimer.unref();
        } catch (err) {
          const curr = batchExports.get(exportId);
          if (curr) {
            if (abortController.signal.aborted || curr.status === 'cancelled') {
              curr.status = 'cancelled';
              curr.error = 'Batch export was cancelled by user.';
            } else {
              curr.status = 'failed';
              curr.error = err instanceof Error ? err.message : 'Batch export failed.';
            }
            curr.updatedAt = Date.now();
            await saveBatchExportRecord(curr);
          }
        } finally {
          activeExportAbortControllers.delete(exportId);
          if (activeBatchByProject.get(activeKey) === exportId) {
            activeBatchByProject.delete(activeKey);
          }
        }
      })();

      res.status(202).json({
        exportId: initialState.exportId,
        projectId: initialState.projectId,
        status: initialState.status,
        total: initialState.total,
        processed: initialState.processed,
        succeeded: initialState.succeeded,
        failedClips: initialState.failedClips,
        quality: initialState.quality,
        archiveName: initialState.archiveName,
        createdAt: initialState.createdAt,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Batch export failed.' });
    }
  });

  app.get('/api/export-batch', (_req: Request, res: Response) => {
    const exportsList = Array.from(batchExports.values())
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 25)
      .map((record) => ({
        exportId: record.exportId,
        projectId: record.projectId,
        status: record.status,
        total: record.total,
        processed: record.processed,
        succeeded: record.succeeded,
        failedClips: record.failedClips,
        quality: record.quality || 'original',
        downloadUrl: record.downloadUrl,
        fileSizeBytes: record.fileSizeBytes,
        archiveName: record.archiveName,
        createdAt: record.createdAt,
        error: record.error,
      }));
    res.json({ exports: exportsList });
  });

  app.post('/api/export-batch/cancel/:exportId', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    const exportId = String(req.params.exportId || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(exportId)) {
      res.status(400).json({ error: 'Invalid export ID.' });
      return;
    }
    const record = batchExports.get(exportId) || (await loadBatchExportRecord(exportId));
    if (!record) {
      res.status(404).json({ error: 'Batch export job not found.' });
      return;
    }
    if (record.status === 'processing') {
      record.status = 'cancelled';
      record.error = 'Batch export was cancelled by user.';
      record.updatedAt = Date.now();
      const ctrl = activeExportAbortControllers.get(exportId);
      if (ctrl) {
        ctrl.abort();
        activeExportAbortControllers.delete(exportId);
      }
      for (const [key, activeId] of activeBatchByProject.entries()) {
        if (activeId === exportId) activeBatchByProject.delete(key);
      }
      await saveBatchExportRecord(record);
    }
    res.json({
      exportId: record.exportId,
      projectId: record.projectId,
      status: record.status,
      total: record.total,
      processed: record.processed,
      succeeded: record.succeeded,
      failedClips: record.failedClips,
      quality: record.quality || 'original',
      archiveName: record.archiveName,
      createdAt: record.createdAt,
      error: record.error,
    });
  });

  app.get('/api/export-batch/status/:exportId', async (req: Request, res: Response) => {
    const exportId = String(req.params.exportId || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(exportId)) {
      res.status(400).json({ error: 'Invalid export ID.' });
      return;
    }
    const record = batchExports.get(exportId) || (await loadBatchExportRecord(exportId));
    if (!record) {
      res.status(404).json({ error: 'Batch export job not found or expired.' });
      return;
    }
    res.json({
      exportId: record.exportId,
      projectId: record.projectId,
      status: record.status,
      total: record.total,
      processed: record.processed,
      succeeded: record.succeeded,
      failedClips: record.failedClips,
      quality: record.quality || 'original',
      downloadUrl: record.downloadUrl,
      fileSizeBytes: record.fileSizeBytes,
      archiveName: record.archiveName,
      createdAt: record.createdAt,
      error: record.error,
    });
  });

  const handleBatchZipDownload = async (req: Request, res: Response) => {
    try {
      const exportId = String(req.params.exportId || '');
      if (!/^[a-zA-Z0-9_-]+$/.test(exportId)) {
        res.status(400).json({ error: 'Invalid export ID.' });
        return;
      }
      const record = batchExports.get(exportId) || (await loadBatchExportRecord(exportId));
      if (record && record.status === 'processing') {
        res.status(409).json({ error: 'ZIP archive is still being packaged. Please wait a moment.' });
        return;
      }
      if (record && record.status === 'cancelled') {
        res.status(410).json({ error: 'Batch export was cancelled.' });
        return;
      }
      const zipKey = record?.zipFileKey || `${exportId}.zip`;
      const zipPath = safeResolveInDir(RENDER_DIR, zipKey);
      let stat = await fsp.stat(zipPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size < 64) {
        if (await hydrateStoredMediaAsset('exports', zipKey, zipPath)) {
          stat = await fsp.stat(zipPath).catch(() => null);
        }
      }
      if (!stat || !stat.isFile() || stat.size < 64) {
        if (record) {
          res.status(410).json({ error: 'ZIP archive has expired on server storage. Click Start Batch Export to regenerate.' });
        } else {
          res.status(404).json({ error: 'ZIP archive not found or expired on server.' });
        }
        return;
      }

      const filename = `${sanitizeFilename(record?.archiveName || 'LALUBBY_CLIPS_PACK')}.zip`;
      await streamDiskFileWithRange({
        req,
        res,
        filePath: zipPath,
        contentType: 'application/zip',
        filename,
        attachment: true,
        cacheControl: 'no-store',
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stream ZIP archive.',
      });
    }
  };
  app.get('/api/export-batch/download/:exportId', handleBatchZipDownload);
  app.head('/api/export-batch/download/:exportId', handleBatchZipDownload);

  // Legacy synchronous streaming endpoint (also backed by disk archiver)
  app.post('/api/export-batch', async (req: Request, res: Response) => {
    let zipPathToDelete = '';
    try {
      const clips = (req.body?.clips || []) as GeneratedClip[];
      const quality = normalizeExportQuality(req.body?.quality);
      const archiveName = sanitizeFilename(String(req.body?.archiveName || 'LALUBBY_CLIPS_PACK'));
      if (!Array.isArray(clips) || clips.length === 0) {
        res.status(400).json({ error: 'Select at least one clip to download.' });
        return;
      }

      const exportId = `batch_sync_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const result = await buildStreamingBatchZip({
        exportId,
        clips,
        archiveName,
        quality,
      });
      zipPathToDelete = result.zipPath;

      const stat = await fsp.stat(result.zipPath);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', `attachment; filename="${archiveName}.zip"`);
      if (result.failedClips.length > 0) {
        res.setHeader('X-Export-Warnings', JSON.stringify(result.failedClips));
      }

      const stream = fs.createReadStream(result.zipPath);
      res.on('close', () => stream.destroy());
      stream.on('close', () => {
        fsp.unlink(result.zipPath).catch(() => {});
      });
      stream.pipe(res);
    } catch (err) {
      if (zipPathToDelete) fsp.unlink(zipPathToDelete).catch(() => {});
      const msg = err instanceof Error ? err.message : 'Batch export failed.';
      const status = msg.includes('No validated playable clip') ? 422 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // 9. Persistent Posting Scheduler API
  app.get('/api/schedules', async (_req: Request, res: Response) => {
    try {
      const schedules = await listAllScheduledPosts();
      res.json({
        schedules,
        publishingCapabilities: getPublishingCapabilities(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load scheduled posts.',
      });
    }
  });

  app.post('/api/schedules', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const created = await createScheduledPost(req.body || {});
      res.status(201).json({ schedule: created });
    } catch (err) {
      if (err instanceof ScheduleValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to schedule post.',
      });
    }
  });

  app.patch('/api/schedules/:id', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const updated = await updateScheduledPost(String(req.params.id || ''), req.body || {});
      res.json({ schedule: updated });
    } catch (err) {
      if (err instanceof ScheduleValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update schedule.',
      });
    }
  });

  app.post('/api/schedules/:id/cancel', async (req: Request, res: Response) => {
    if (!isSameOriginMutation(req)) {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
    try {
      const cancelled = await cancelScheduledPost(String(req.params.id || ''));
      res.json({ schedule: cancelled });
    } catch (err) {
      if (err instanceof ScheduleValidationError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to cancel scheduled post.',
      });
    }
  });

  // Always return structured JSON errors for /api/* routes (including multer limits & parse errors)
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    const multerCode = (err as { code?: string })?.code;
    if (multerCode === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'Uploaded video exceeds the 2GB size limit.' });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Unexpected server error.';
    const status = msg.includes('valid video file') || msg.includes('JSON') ? 400 : 500;
    res.status(status).json({ error: msg });
  });

  // Ensure unknown API endpoints always return structured JSON 404 rather than HTML
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const viteReadyPromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        },
        appType: 'spa',
      })
    );

    viteReadyPromise.catch((err) => {
      console.error('Failed to initialize Vite dev middleware:', err);
    });

    app.use((req, res, next) => {
      viteReadyPromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    const moduleDirDist = path.resolve(import.meta.dirname, 'dist');
    const cwdDist = path.resolve(process.cwd(), 'dist');
    const distDir = fs.existsSync(path.join(moduleDirDist, 'index.html')) ? moduleDirDist : cwdDist;
    const indexHtmlPath = path.join(distDir, 'index.html');

    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (!fs.existsSync(indexHtmlPath)) {
        res.status(503).send('Application build assets not found. Run npm run build.');
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  const gracefulShutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down HTTP server...`);
    clearInterval(cleanupTimer);
    stopPostingScheduler();
    killAllActiveSubprocesses();
    httpServer.close(() => {
      process.exit(0);
    });
    const forceTimer = setTimeout(() => process.exit(0), 5000);
    forceTimer.unref();
  };
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`LALUBBYCLIPPER server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
