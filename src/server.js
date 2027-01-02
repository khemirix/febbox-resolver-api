import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import FebboxAPI, { FEBBOX_AUTH_CONFIGURED } from './FebBoxApi.js';
import { getFebboxSessionCookie } from './febbox-auth.js';
import { searchSubtitles, findArabicSubtitle, fetchSubtitleFile, configureSubtitleService } from './SubtitlesAPI.js';
import {
  DEFAULT_SEARCH_SERVICE_URL,
  DEFAULT_SEARCH_TIMEOUT_MS,
  search4getCandidates
} from './search.js';
import { searchFebcloudLibraryFiles, searchSupabaseShares, isSupabaseConfigured } from './supabase.js';
import { selectFirstValidShare, getCachedFileList } from './shareValidation.js';
import {
  isShareKey,
  normalizeTitle,
  normalizeYear,
  parseBoxType,
  parseMediaType,
  parseNumericId
} from './validation.js';

const app = express();
const febboxAPI = new FebboxAPI();

const port = Number(process.env.PORT) || 3000;
const searchServiceUrl = process.env.SEARCH_SERVICE_URL || DEFAULT_SEARCH_SERVICE_URL;
const searchTimeoutMs = readSearchTimeout();

function readSearchTimeout() {
  const value = Number(process.env.SEARCH_TIMEOUT_MS);
  if (!Number.isFinite(value) || value < 1000) return DEFAULT_SEARCH_TIMEOUT_MS;
  return Math.min(value, 60000);
}

app.use(cors());

function nowIso() {
  return new Date().toISOString();
}

function newRequestId() {
  try {
    return randomUUID();
  } catch {
    return `req_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  }
}

function logEvent(level, event, fields = {}) {
  const payload = { ts: nowIso(), level, event, ...fields };
  const line = JSON.stringify(payload);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function safeErrorMessage(error) {
  if (!error) return 'error';
  const message = error && error.message ? String(error.message) : String(error);
  return message.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500) || 'error';
}

// Structured request logging for every completed HTTP request (Render logs only).
// Registered before routes/OPTIONS handling so all requests are captured.
app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  req.requestId = newRequestId();
  let logged = false;

  const logCompletion = (eventName) => {
    if (logged) return;
    logged = true;
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const status = res.statusCode || 0;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
    // Log only safe request metadata (no query params, headers, cookies, auth, or body).
    const rawPath = (typeof req.path === 'string' && req.path) ? req.path : (typeof req.url === 'string' ? req.url.split('?')[0] : '');
    logEvent(level, eventName, {
      requestId: req.requestId,
      method: req.method,
      path: rawPath || '/',
      status,
      durationMs: Math.round(durationMs * 1000) / 1000
    });
  };

  res.on('finish', () => logCompletion('http_request'));
  res.on('close', () => {
    if (!res.writableFinished) logCompletion('http_request_aborted');
  });

  next();
});

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

function sendError(res, error) {
  const status = error && error.status ? error.status : 500;
  res.status(status).json({ error: (error && error.message) || 'Unknown error' });
}

app.get('/', (req, res) => {
  res.send('FebBox resolver API is working!');
});

app.get('/api/health', async (req, res) => {
  try {
    res.json({ ok: true, febboxAuthConfigured: await FEBBOX_AUTH_CONFIGURED() });
  } catch {
    res.json({ ok: true, febboxAuthConfigured: false });
  }
});

app.get('/api/search', async (req, res) => {
  const media = parseMediaType(req.query.type);
  if (!media) {
    return res.status(400).json({ error: "Invalid or missing 'type'; expected 'movie' or 'tv'" });
  }

  const title = normalizeTitle(req.query.title);
  if (!title) {
    return res.status(400).json({ error: "Invalid or missing 'title'" });
  }

  const year = normalizeYear(req.query.year);
  const tmdbId = req.query.tmdb_id == null || String(req.query.tmdb_id).trim() === '' ? '' : String(req.query.tmdb_id).trim();
  if (tmdbId && (!/^\d+$/.test(tmdbId) || BigInt(tmdbId) <= 0n)) return res.status(400).json({ error: "Invalid 'tmdb_id'" });
  const season = req.query.season == null ? null : Number(req.query.season);
  const episode = req.query.episode == null ? null : Number(req.query.episode);
  const startedAt = Date.now();
  const deadlineMs = startedAt + searchTimeoutMs;

  function remainingMs() {
    return Math.max(0, deadlineMs - Date.now());
  }

  // Server-side diagnostics only (never returned to clients).
  const diag = {
    requestId: req.requestId,
    source: 'none',
    febcloudAttempted: false,
    febcloudConfigured: isSupabaseConfigured(),
    febcloudStatus: null,
    febcloudErrorMessage: null,
    febcloudCandidateCount: 0,
    febcloudSelected: false,
    supabaseAttempted: false,
    supabaseConfigured: isSupabaseConfigured(),
    supabaseStatus: null,
    supabaseErrorCode: null,
    supabaseErrorMessage: null,
    supabaseCandidateCount: 0,
    supabaseSelected: false,
    fourgetAttempted: false,
    fourgetFallbackUsed: false,
    fourgetYearFallbackUsed: false,
    fourgetCandidateCount: 0,
    fourgetStatus: null,
    fourgetErrorMessage: null,
    fourgetSelected: false,
    resultCount: 0
  };

  const logSearchResult = (extra = {}) => {
    logEvent('info', 'search_result', {
      ...diag,
      ...extra,
      durationMs: Date.now() - startedAt
    });
  };

  try {
    // 1) FEBCloud indexed files first (requires the caller's TMDB ID).
    // No match or an index error falls through to the existing Supabase and 4get logic.
    if (tmdbId && diag.febcloudConfigured) {
      diag.febcloudAttempted = true;
      try {
        const indexed = await searchFebcloudLibraryFiles({ tmdbId, mediaType: media.type, season, episode });
        const files = Array.isArray(indexed.files) ? indexed.files : [];
        diag.febcloudCandidateCount = files.length;
        if (files.length > 0 && isShareKey(files[0].share_key)) {
          const file = files[0];
          diag.source = 'febcloud_library_files';
          diag.febcloudStatus = 200;
          diag.febcloudSelected = true;
          diag.resultCount = 1;
          logSearchResult();
          return res.json({ list: [{
            id: file.share_key,
            mid: file.share_key,
            title: file.title || title,
            year: file.year == null ? (year || '') : String(file.year),
            box_type: media.boxType,
            fid: String(file.file_id),
            file_name: file.file_name || '',
            file_size: file.file_size == null ? 0 : Number(file.file_size),
            season_number: file.season_number == null ? null : Number(file.season_number),
            episode_number: file.episode_number == null ? null : Number(file.episode_number)
          }] });
        }
        diag.febcloudStatus = 200;
      } catch (err) {
        diag.febcloudStatus = err && typeof err.status === 'number' ? err.status : null;
        diag.febcloudErrorMessage = safeErrorMessage(err);
        logEvent('warn', 'search_febcloud_error', { requestId: req.requestId, status: diag.febcloudStatus, message: diag.febcloudErrorMessage });
      }
    }

    // 2) Existing Supabase lookup (movies + febbox_shares), unchanged.
    if (diag.supabaseConfigured) {
      diag.supabaseAttempted = true;
      try {
        const db = await searchSupabaseShares({ title, year, mediaType: media.type });
        const dbKeys = Array.isArray(db.keys) ? db.keys : [];
        diag.supabaseCandidateCount = dbKeys.length;
        if (dbKeys.length > 0) {
          const valid = await selectFirstValidShare(dbKeys, {
            febboxApi: febboxAPI,
            mediaType: media.type,
            timeoutMs: Math.min(15000, Math.max(2000, remainingMs()))
          });
          if (valid) {
            diag.source = 'supabase';
            diag.supabaseStatus = 200;
            diag.supabaseSelected = true;
            diag.resultCount = 1;
            logSearchResult();
            return res.json({
              list: [
                {
                  id: valid.shareKey,
                  mid: valid.shareKey,
                  title,
                  year: year || '',
                  box_type: media.boxType
                }
              ]
            });
          }
          // Supabase had candidates but none validated; fall back to 4get.
          diag.supabaseStatus = 200;
        } else {
          // Supabase queried successfully but returned no match.
          diag.supabaseStatus = 200;
        }
      } catch (err) {
        // Supabase unavailable/timeout/error -> fall through to 4get.
        // Log only safe diagnostic fields (status/code/message/hint/details) from Supabase response.
        // Never log API keys, Authorization headers, or secret values.
        const status = err && typeof err.status === 'number' ? err.status : null;
        diag.supabaseStatus = status;
        diag.supabaseErrorCode = err && err.supabase && err.supabase.code ? String(err.supabase.code) : null;
        diag.supabaseErrorMessage = safeErrorMessage(err);
        logEvent('warn', 'search_supabase_error', {
          requestId: req.requestId,
          status,
          code: diag.supabaseErrorCode,
          message: diag.supabaseErrorMessage
        });
        console.warn('[search] supabase lookup failed, falling back to 4get:', diag.supabaseErrorMessage);
      }
    }

    // 3) Existing 4get fallback: inspect first 5 results, validate each, return first valid.
    diag.fourgetAttempted = true;
    diag.fourgetFallbackUsed = true;
    if (remainingMs() < 1000) {
      const err = new Error('Search timed out');
      err.status = 504;
      diag.fourgetStatus = 504;
      diag.fourgetErrorMessage = err.message;
      logSearchResult();
      throw err;
    }

    let candidates;
    try {
      candidates = await search4getCandidates({
        title,
        year,
        mediaType: media.type,
        serviceUrl: process.env.SEARCH_SERVICE_URL || searchServiceUrl,
        timeoutMs: Math.min(searchTimeoutMs, Math.max(1000, remainingMs())),
        maxResults: 5
      });
      diag.fourgetCandidateCount = Array.isArray(candidates) ? candidates.length : 0;
      diag.fourgetStatus = 200;
    } catch (err) {
      diag.fourgetStatus = err && typeof err.status === 'number' ? err.status : 502;
      diag.fourgetErrorMessage = safeErrorMessage(err);
      logSearchResult();
      throw err;
    }

    let valid = candidates.length ? await selectFirstValidShare(candidates, {
      febboxApi: febboxAPI,
      mediaType: media.type,
      timeoutMs: Math.min(15000, Math.max(2000, remainingMs()))
    }) : null;

    // If a year-qualified search (or its shares) produced no valid result,
    // repeat once without the year before returning 404.
    if (!valid && year && remainingMs() > 1000) {
      diag.fourgetYearFallbackUsed = true;
      const fallbackCandidates = await search4getCandidates({
        title,
        year: '',
        mediaType: media.type,
        serviceUrl: process.env.SEARCH_SERVICE_URL || searchServiceUrl,
        timeoutMs: Math.min(searchTimeoutMs, Math.max(1000, remainingMs())),
        maxResults: 5
      });
      diag.fourgetCandidateCount += fallbackCandidates.length;
      if (fallbackCandidates.length) {
        valid = await selectFirstValidShare(fallbackCandidates, {
          febboxApi: febboxAPI,
          mediaType: media.type,
          timeoutMs: Math.min(15000, Math.max(2000, remainingMs()))
        });
      }
    }

    if (!valid) {
      const error = new Error('No valid FebBox share found for this title');
      error.status = 404;
      diag.fourgetStatus = 404;
      logSearchResult();
      throw error;
    }

    diag.source = '4get';
    diag.fourgetSelected = true;
    diag.resultCount = 1;
    logSearchResult();

    return res.json({
      list: [
        {
          id: valid.shareKey,
          mid: valid.shareKey,
          title,
          year: year || '',
          box_type: media.boxType
        }
      ]
    });
  } catch (error) {
    // If we somehow throw before logging (e.g. unexpected), emit a safe diagnostic.
    if (!diag.fourgetAttempted && !diag.supabaseAttempted) {
      // invalid-input cases return earlier; nothing to do
    } else if (diag.resultCount === 0 && diag.fourgetAttempted && diag.fourgetErrorMessage && !res.headersSent) {
      // already logged
    }
    sendError(res, error);
  }
});

app.get('/api/febbox/id', (req, res) => {
  const { id, type } = req.query;

  if (!isShareKey(id)) {
    return res.status(400).json({ error: "Invalid or missing 'id' share key" });
  }

  if (!parseBoxType(type)) {
    return res.status(400).json({ error: "Invalid or missing 'type'; expected '1' or '2'" });
  }

  res.json({ febBoxId: id });
});

app.get('/api/febbox/files', async (req, res) => {
  const { shareKey } = req.query;

  if (!isShareKey(shareKey)) {
    return res.status(400).json({ error: "Invalid or missing 'shareKey'" });
  }

  const parentId = parseNumericId(req.query.parent_id ?? 0);
  if (parentId === null) {
    return res.status(400).json({ error: "Invalid 'parent_id'" });
  }

  try {
    // Reuse validation file-list response for root lookups to avoid duplicate FebBox calls.
    const cached = getCachedFileList(shareKey, parentId);
    const files = cached || await febboxAPI.getFileList(shareKey, parentId);
    res.json(files);
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/febbox/links', async (req, res) => {
  const { shareKey } = req.query;

  if (!isShareKey(shareKey)) {
    return res.status(400).json({ error: "Invalid or missing 'shareKey'" });
  }

  const fid = parseNumericId(req.query.fid, { allowZero: false });
  if (fid === null) {
    return res.status(400).json({ error: "Invalid or missing 'fid'" });
  }

  // Safe diagnostics only; never read or expose the cookie value in the response.
  const cookieHeader = await getFebboxSessionCookie();
  const cookiePresent = Boolean(cookieHeader);
  const cookieStartsWithUi = Boolean(cookieHeader && String(cookieHeader).startsWith('ui='));

  try {
    const links = await febboxAPI.getLinks(shareKey, fid);
    res.json(links);
  } catch (error) {
    const upstreamHttpStatus = Number.isInteger(error.upstreamHttpStatus)
      ? error.upstreamHttpStatus
      : null;
    const febboxCode = typeof error.upstreamCode !== 'undefined'
      ? String(error.upstreamCode)
      : null;
    const errorMessage = error.message || 'unknown error';
    const redirectHops = Array.isArray(error.redirectChain)
      ? error.redirectChain.map((hop) => `${hop.status} ${hop.from}->${hop.to}`).join(',')
      : '';
    const upstreamDetails = [
      upstreamHttpStatus !== null ? `Upstream HTTP status: ${upstreamHttpStatus}` : 'Upstream HTTP status: unavailable',
      error.upstreamHost ? `Final upstream host: ${String(error.upstreamHost).slice(0, 120)}` : null,
      redirectHops ? `Redirects: ${redirectHops.slice(0, 240)}` : null,
      febboxCode !== null ? `FebBox response code: ${febboxCode}` : null,
      typeof error.upstreamLoginRequired === 'boolean' ? `login_required: ${error.upstreamLoginRequired}` : null
    ].filter(Boolean).join('; ');
    const diagnosticError = new Error(
      `FebBox links request failed: ${errorMessage}. ` +
      `Cookie present: ${cookiePresent}, starts with "ui=": ${cookieStartsWithUi}. ` +
      `${upstreamDetails}.`
    );
    // Keep our API's auth classification separate from FebBox's actual HTTP status.
    diagnosticError.status = error.status || upstreamHttpStatus || 502;
    sendError(res, diagnosticError);
  }
});

app.get('/api/subtitles/search', async (req, res) => {
  const { imdb, type, season, episode, fid, shareKey, fileName, provider } = req.query;
  const requestedProvider = String(provider || 'auto').trim().toLowerCase();
  const safeProvider = (requestedProvider === 'mysubs' || requestedProvider === 'subtitles-website' || requestedProvider === 'febbox')
    ? requestedProvider
    : 'auto';
  const startedAt = Date.now();
  try {
    configureSubtitleService({ febboxCookie: await getFebboxSessionCookie() });
    const data = await searchSubtitles({
      imdbId: imdb,
      type,
      season,
      episode,
      fid,
      shareKey,
      fileName,
      provider: safeProvider
    });
    // Backward-compatible: keep `subtitle` (first/best result) while adding
    // the full multilingual payload the KTV client needs.
    logEvent('info', 'subtitles_search', {
      requestId: req.requestId,
      provider: safeProvider,
      imdbPresent: /^tt\d+$/.test(String(imdb || '')),
      type: type === 'series' || type === 'tv' ? 'series' : 'movie',
      hasSeasonEpisode: !!(season && episode),
      fidPresent: Number.isFinite(Number(fid)) && Number(fid) > 0,
      resultCount: Array.isArray(data.results) ? data.results.length : 0,
      languageCount: Array.isArray(data.languages) ? data.languages.length : 0,
      errorCount: Array.isArray(data.errors) ? data.errors.length : 0,
      durationMs: Date.now() - startedAt
    });
    res.json({
      subtitle: data.subtitle || null,
      results: Array.isArray(data.results) ? data.results : [],
      languages: Array.isArray(data.languages) ? data.languages : [],
      errors: Array.isArray(data.errors) ? data.errors : []
    });
  } catch (error) {
    logEvent('warn', 'subtitles_search_error', {
      requestId: req.requestId,
      message: safeErrorMessage(error),
      durationMs: Date.now() - startedAt
    });
    sendError(res, error);
  }
});

app.get('/api/subtitles/file', async (req, res) => {
  try {
    configureSubtitleService({ febboxCookie: await getFebboxSessionCookie() });
    const provider = String(req.query.provider || '').trim().toLowerCase();
    // FebBox: server-mediated by fid+sid only. Never accept arbitrary FebBox URLs or cookies.
    if (provider === 'febbox') {
      const fid = req.query.fid ? Number(req.query.fid) : undefined;
      const sid = req.query.sid ? Number(req.query.sid) : undefined;
      const shareKey = req.query.shareKey ? String(req.query.shareKey).trim() : undefined;
      if (!Number.isFinite(fid) || fid <= 0 || !Number.isFinite(sid) || sid <= 0) {
        return res.status(400).json({ error: 'Invalid subtitle request' });
      }
      const out = await fetchSubtitleFile({ provider: 'febbox', fid, sid, shareKey });
      res.set('Content-Type', out.contentType || 'text/vtt; charset=utf-8');
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Cache-Control', 'public, max-age=1800');
      return res.status(200).send(out.vtt);
    }

    const url = String(req.query.url || '').trim();
    if (!url) return res.status(400).json({ error: 'Missing url parameter' });
    const out = await fetchSubtitleFile(url);
    res.set('Content-Type', out.contentType || 'text/vtt; charset=utf-8');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(out.vtt);
  } catch (error) {
    sendError(res, error);
  }
});

const isDirectRun =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  app.listen(port, '0.0.0.0', () => {
    console.log(`FebBox resolver API listening on 0.0.0.0:${port}`);
  });
}

export { app, febboxAPI };
export default app;
