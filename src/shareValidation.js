import { isShareKey } from './validation.js';

const DEFAULT_VALIDATE_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 5 * 60 * 1000;

// shareKey -> { ok: boolean, files?: Array, checkedAt: number }
const validationCache = new Map();

export function clearValidationCache() {
  validationCache.clear();
}

function getCached(shareKey) {
  const entry = validationCache.get(shareKey);
  if (!entry) return null;
  if (Date.now() - entry.checkedAt > CACHE_TTL_MS) {
    validationCache.delete(shareKey);
    return null;
  }
  return entry;
}

function setCache(shareKey, value) {
  validationCache.set(shareKey, { ...value, checkedAt: Date.now() });
}

export function getCachedFileList(shareKey, parentId = 0) {
  // Only reuse cached root listing (parentId 0) from validation.
  const pid = String(parentId ?? 0);
  if (pid !== '0') return null;
  const entry = getCached(shareKey);
  if (!entry || !entry.ok || !Array.isArray(entry.files)) return null;
  return entry.files;
}

function isUsableVideoFile(file) {
  if (!file || typeof file !== 'object') return false;
  // Directories are not playable video files.
  if (Number(file.is_dir) === 1) return false;
  const fid = file.fid;
  if (fid === undefined || fid === null || String(fid).trim() === '' || String(fid) === '0') return false;
  // Accept non-directory entries with a fid. FebBox shares are video-oriented;
  // this matches the existing live-flow selection heuristic.
  return true;
}

/**
 * Validate a FebBox share key by confirming FebBox recognizes it and returns
 * a file listing containing at least one usable video file.
 *
 * Returns { ok: true, shareKey, files } or { ok: false, shareKey, reason }.
 * Never throws for invalid shares; throws only for unexpected programmer errors.
 */
export async function validateShareKey(shareKey, { febboxApi, timeoutMs = DEFAULT_VALIDATE_TIMEOUT_MS } = {}) {
  if (!isShareKey(shareKey)) {
    return { ok: false, shareKey: String(shareKey ?? ''), reason: 'invalid_key' };
  }
  if (!febboxApi || typeof febboxApi.getFileList !== 'function') {
    return { ok: false, shareKey, reason: 'no_validator' };
  }

  const cached = getCached(shareKey);
  if (cached) {
    return cached.ok
      ? { ok: true, shareKey, files: cached.files, cached: true }
      : { ok: false, shareKey, reason: cached.reason, cached: true };
  }

  try {
    // getFileList already enforces a timeout via FebBoxApi; we also guard here.
    const files = await Promise.race([
      febboxApi.getFileList(shareKey, 0),
      new Promise((_, reject) => setTimeout(() => {
        const err = new Error('Share validation timed out');
        err.name = 'TimeoutError';
        reject(err);
      }, Math.max(1000, timeoutMs)))
    ]);

    if (!Array.isArray(files) || files.length === 0) {
      const result = { ok: false, shareKey, reason: 'empty_share' };
      setCache(shareKey, result);
      return result;
    }

    const hasVideo = files.some(isUsableVideoFile);
    if (!hasVideo) {
      const result = { ok: false, shareKey, reason: 'no_video_files' };
      setCache(shareKey, result);
      return result;
    }

    const result = { ok: true, shareKey, files };
    setCache(shareKey, result);
    return result;
  } catch (error) {
    const msg = error && error.message ? String(error.message) : String(error);
    // Classify but don't cache transient upstream errors aggressively? 
    // Cache negative results briefly to avoid hammering broken shares within same flow.
    const reason = /timeout|aborted/i.test(msg)
      ? 'timeout'
      : /login required|session expired/i.test(msg)
        ? 'auth_required'
        : /invalid file list|no quality list|not found|deleted|forbidden|404/i.test(msg)
          ? 'unavailable'
          : 'error';
    const result = { ok: false, shareKey, reason };
    // Cache only definitive invalid-share outcomes; do not cache transient timeouts/auth/upstream errors.
    if (reason === 'unavailable' || reason === 'empty_share' || reason === 'no_video_files') {
      setCache(shareKey, result);
    }
    return result;
  }
}

/**
 * Pick the first valid share key from an ordered list. Dedupes keys.
 */
export async function selectFirstValidShare(candidates, { febboxApi, timeoutMs } = {}) {
  const seen = new Set();
  for (const candidate of candidates || []) {
    const key = typeof candidate === 'string' ? candidate : (candidate && candidate.shareKey);
    if (!isShareKey(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await validateShareKey(key, { febboxApi, timeoutMs });
    if (result.ok) {
      return { ...result, candidate };
    }
  }
  return null;
}
