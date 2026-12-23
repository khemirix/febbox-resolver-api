import { isShareKey } from './validation.js';

const DEFAULT_VALIDATE_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_TV_DIRECTORY_REQUESTS = 12;
const MAX_TV_DIRECTORY_DEPTH = 2;

// Validation results are specific to the requested media type.
const validationCache = new Map();
// Root listings are also cached separately for /api/febbox/files.
const rootFileCache = new Map();

export function clearValidationCache() {
  validationCache.clear();
  rootFileCache.clear();
}

function validationCacheKey(shareKey, mediaType) {
  return `${shareKey}:${mediaType || 'any'}`;
}

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.checkedAt > CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  return entry;
}

function setCache(map, key, value) {
  map.set(key, { ...value, checkedAt: Date.now() });
}

export function getCachedFileList(shareKey, parentId = 0) {
  if (String(parentId ?? 0) !== '0') return null;
  const entry = getCached(rootFileCache, shareKey);
  return entry && entry.ok && Array.isArray(entry.files) ? entry.files : null;
}

function isDirectory(file) {
  return !!file && typeof file === 'object' && Number(file.is_dir) === 1;
}

function fileId(file) {
  const fid = file && file.fid;
  return fid === undefined || fid === null || String(fid).trim() === '' || String(fid) === '0'
    ? null
    : fid;
}

function fileName(file) {
  return String(file && (file.file_name || file.name || file.filename) || '');
}

function isUsableVideoFile(file) {
  return !!file && typeof file === 'object' && !isDirectory(file) && fileId(file) !== null;
}

function isSeasonFolder(name) {
  return /\bseason\s*\d+\b|\bs\d{1,2}\b|\bseries\s*\d+\b/i.test(String(name || ''));
}

function isEpisodeFile(file) {
  const name = fileName(file);
  return /\bs\d{1,2}\s*e\d{1,3}\b|\b\d{1,2}x\d{1,3}\b|\bepisode\s*\d+\b/i.test(name);
}

function makeTimeoutError() {
  const error = new Error('Share validation timed out');
  error.name = 'TimeoutError';
  return error;
}

async function getFileListWithDeadline(febboxApi, shareKey, parentId, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw makeTimeoutError();

  let timer;
  try {
    return await Promise.race([
      febboxApi.getFileList(shareKey, parentId),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(makeTimeoutError()), remaining);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A TV share must contain episode-like files at the root, or video files
 * inside a season folder. Supports a wrapper folder above the season folders.
 */
async function hasTvEpisodes(rootFiles, shareKey, febboxApi, deadline) {
  const state = { directoryRequests: 0 };

  async function inspect(files, depth, parentFolderName = '') {
    const videos = (Array.isArray(files) ? files : []).filter(isUsableVideoFile);

    if (videos.some(isEpisodeFile)) return true;
    if (parentFolderName && isSeasonFolder(parentFolderName) && videos.length > 0) return true;
    if (depth >= MAX_TV_DIRECTORY_DEPTH) return false;

    const folders = (Array.isArray(files) ? files : [])
      .filter((entry) => isDirectory(entry) && fileId(entry) !== null)
      .sort((a, b) => Number(isSeasonFolder(fileName(b))) - Number(isSeasonFolder(fileName(a))));

    for (const folder of folders) {
      if (state.directoryRequests >= MAX_TV_DIRECTORY_REQUESTS) break;
      state.directoryRequests += 1;

      const children = await getFileListWithDeadline(febboxApi, shareKey, fileId(folder), deadline);
      if (!Array.isArray(children) || children.length === 0) continue;

      const childVideos = children.filter(isUsableVideoFile);
      if (isSeasonFolder(fileName(folder)) && childVideos.length > 0) return true;
      if (await inspect(children, depth + 1, fileName(folder))) return true;
    }

    return false;
  }

  return inspect(rootFiles, 0);
}

/**
 * Validate a FebBox share against the requested media type.
 * Movies require a playable root-level file. TV shares require episode-like
 * files or playable videos inside a season folder (including one wrapper level).
 */
export async function validateShareKey(
  shareKey,
  { febboxApi, timeoutMs = DEFAULT_VALIDATE_TIMEOUT_MS, mediaType } = {}
) {
  if (!isShareKey(shareKey)) {
    return { ok: false, shareKey: String(shareKey ?? ''), reason: 'invalid_key' };
  }
  if (!febboxApi || typeof febboxApi.getFileList !== 'function') {
    return { ok: false, shareKey, reason: 'no_validator' };
  }
  if (mediaType && mediaType !== 'movie' && mediaType !== 'tv') {
    return { ok: false, shareKey, reason: 'invalid_media_type' };
  }

  const cacheKey = validationCacheKey(shareKey, mediaType);
  const cached = getCached(validationCache, cacheKey);
  if (cached) {
    return cached.ok
      ? { ok: true, shareKey, files: cached.files, cached: true }
      : { ok: false, shareKey, reason: cached.reason, cached: true };
  }

  const deadline = Date.now() + Math.max(1000, timeoutMs);
  try {
    const files = await getFileListWithDeadline(febboxApi, shareKey, 0, deadline);
    if (!Array.isArray(files) || files.length === 0) {
      const result = { ok: false, shareKey, reason: 'empty_share' };
      setCache(validationCache, cacheKey, result);
      return result;
    }

    let valid = false;
    if (mediaType === 'tv') {
      valid = await hasTvEpisodes(files, shareKey, febboxApi, deadline);
    } else {
      // Keep the historical behavior when mediaType is omitted.
      valid = mediaType === 'movie' || !mediaType
        ? files.some(isUsableVideoFile)
        : false;
    }

    if (!valid) {
      const result = {
        ok: false,
        shareKey,
        reason: mediaType === 'tv' ? 'no_tv_episodes' : 'no_video_files'
      };
      setCache(validationCache, cacheKey, result);
      return result;
    }

    const result = { ok: true, shareKey, files };
    setCache(validationCache, cacheKey, result);
    setCache(rootFileCache, shareKey, { ok: true, files });
    return result;
  } catch (error) {
    const msg = error && error.message ? String(error.message) : String(error);
    const reason = /timeout|aborted/i.test(msg)
      ? 'timeout'
      : /login required|session expired/i.test(msg)
        ? 'auth_required'
        : /invalid file list|no quality list|not found|deleted|forbidden|404/i.test(msg)
          ? 'unavailable'
          : 'error';
    const result = { ok: false, shareKey, reason };
    if (reason === 'unavailable' || reason === 'empty_share' || reason === 'no_video_files' || reason === 'no_tv_episodes') {
      setCache(validationCache, cacheKey, result);
    }
    return result;
  }
}

/**
 * Pick the first media-type-compatible FebBox share from a ranked candidate list.
 */
export async function selectFirstValidShare(
  candidates,
  { febboxApi, timeoutMs, mediaType } = {}
) {
  const seen = new Set();
  for (const candidate of candidates || []) {
    const key = typeof candidate === 'string' ? candidate : (candidate && candidate.shareKey);
    if (!isShareKey(key) || seen.has(key)) continue;
    seen.add(key);
    const result = await validateShareKey(key, { febboxApi, timeoutMs, mediaType });
    if (result.ok) return { ...result, candidate };
  }
  return null;
}
