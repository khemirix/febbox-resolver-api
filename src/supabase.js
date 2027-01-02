/**
 * Server-side Supabase lookup for matched FebBox shares.
 *
 * Uses Supabase REST API with a server-side key (service role preferred).
 * Reads the FEBCloud file index first, then the legacy movies + febbox_shares catalog.
 * Never logs or exposes credentials.
 */

import { normalizeTitleForMatch, normalizeYear } from './validation.js';

const DEFAULT_TIMEOUT_MS = 8000;

function readEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string') return '';
  return value.trim();
}

export function getSupabaseConfig() {
  const url = readEnv('SUPABASE_URL');
  // Priority: new secret key, then legacy service role key, then generic/anon fallbacks.
  const key =
    readEnv('SUPABASE_SECRET_KEY') ||
    readEnv('SUPABASE_SERVICE_ROLE_KEY') ||
    readEnv('SUPABASE_KEY') ||
    readEnv('SUPABASE_ANON_KEY');
  return { url, key };
}

function getConfig() {
  return getSupabaseConfig();
}

export function isSupabaseSecretApiKey(key) {
  return typeof key === 'string' && key.trim().startsWith('sb_secret_');
}

export function buildSupabaseAuthHeaders(key) {
  const headers = {
    apikey: key,
    Accept: 'application/json'
  };
  // New sb_secret_ keys are not legacy JWTs; do not send Authorization Bearer for them.
  if (!isSupabaseSecretApiKey(key)) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

export function isSupabaseConfigured() {
  const { url, key } = getConfig();
  return Boolean(url && key);
}

function timeoutMs() {
  const v = Number(process.env.SUPABASE_TIMEOUT_MS);
  if (Number.isFinite(v) && v >= 500) return Math.min(v, 30000);
  return DEFAULT_TIMEOUT_MS;
}

function safeErrorField(value, maxLen = 300) {
  if (value === undefined || value === null) return null;
  let text;
  if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (!text) return null;
  if (text.length > maxLen) return text.slice(0, maxLen) + '...';
  return text;
}

export async function readSupabaseErrorDetails(resp) {
  const status = resp && typeof resp.status === 'number' ? resp.status : 0;
  let rawText = '';
  try {
    rawText = await resp.text();
  } catch {
    rawText = '';
  }

  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  return {
    status,
    code: safeErrorField(body ? body.code : null, 80),
    message: safeErrorField(body ? body.message : null),
    hint: safeErrorField(body ? body.hint : null),
    details: safeErrorField(body ? body.details : null),
    raw: body ? null : safeErrorField(rawText, 200)
  };
}

export function formatSupabaseHttpError(details) {
  const d = details && typeof details === 'object' ? details : {};
  const status = typeof d.status === 'number' ? d.status : 0;
  const parts = [`Supabase HTTP ${status}`];
  if (d.code) parts.push(`code=${d.code}`);
  if (d.message) parts.push(`message=${d.message}`);
  if (d.hint) parts.push(`hint=${d.hint}`);
  if (d.details) parts.push(`details=${d.details}`);
  if (!d.code && !d.message && !d.hint && !d.details && d.raw) parts.push(`body=${d.raw}`);
  return parts.join('; ');
}

async function restGet(path) {
  const { url, key } = getConfig();
  if (!url || !key) throw new Error('Supabase not configured');
  const endpoint = `${url.replace(/\/$/, '')}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const resp = await globalThis.fetch(endpoint, {
      method: 'GET',
      headers: buildSupabaseAuthHeaders(key),
      signal: controller.signal
    });
    if (!resp.ok) {
      const errorDetails = await readSupabaseErrorDetails(resp);
      const error = new Error(formatSupabaseHttpError(errorDetails));
      error.status = errorDetails.status;
      error.supabase = errorDetails;
      throw error;
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeMediaType(mediaType) {
  const t = String(mediaType ?? '').trim().toLowerCase();
  if (t === 'movie') return 'movie';
  if (t === 'tv' || t === 'series' || t === 'show') return 'tv';
  return null;
}

/**
 * Search the FEBCloud index by exact TMDB ID and media type.
 * Returns indexed file metadata in deterministic playback order.
 */
export async function searchFebcloudLibraryFiles({ tmdbId, mediaType, season, episode }) {
  if (!isSupabaseConfigured()) return { configured: false, files: [] };
  const id = String(tmdbId ?? '').trim();
  const mt = normalizeMediaType(mediaType);
  if (!/^\d+$/.test(id) || BigInt(id) <= 0n || !mt) return { configured: true, files: [] };
  const filters = [`tmdb_id=eq.${encodeURIComponent(id)}`, `media_type=eq.${encodeURIComponent(mt)}`];
  if (mt === 'tv' && Number.isInteger(Number(season)) && Number(season) > 0) filters.push(`season_number=eq.${Number(season)}`);
  if (mt === 'tv' && Number.isInteger(Number(episode)) && Number(episode) > 0) filters.push(`episode_number=eq.${Number(episode)}`);
  const path = `/rest/v1/febcloud_library_files?select=tmdb_id,media_type,title,year,share_key,folder_id,file_id,file_name,file_size,season_number,episode_number,library_type,scanned_at&${filters.join('&')}&order=season_number.asc.nullsfirst,episode_number.asc.nullsfirst,scanned_at.desc&limit=100`;
  const rows = await restGet(path);
  if (!Array.isArray(rows)) return { configured: true, files: [] };
  const seen = new Set();
  const files = [];
  for (const row of rows) {
    if (!row || typeof row.share_key !== 'string' || !row.share_key.trim()) continue;
    const fileId = String(row.file_id ?? '');
    if (!/^\d+$/.test(fileId) || BigInt(fileId) <= 0n) continue;
    const key = row.share_key.trim() + ':' + fileId;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({ ...row, share_key: row.share_key.trim() });
  }
  return { configured: true, files };
}
/**
 * Search Supabase for FebBox share keys matching a title/year/type.
 * Returns an array of candidate share keys (strings) in preference order.
 * Returns [] on no match. Throws on hard config/HTTP errors so caller can
 * distinguish "no match" from "supabase unavailable" if desired; caller
 * should treat errors as fallback-to-4get.
 */
export async function searchSupabaseShares({ title, year, mediaType }) {
  if (!isSupabaseConfigured()) return { configured: false, keys: [] };

  const normTitle = normalizeTitleForMatch(title);
  const cleanYear = normalizeYear(year);
  const mt = normalizeMediaType(mediaType);

  if (!normTitle) return { configured: true, keys: [] };

  // Build movie query. Always filter by normalized_title and media_type when known.
  // Year is used as a strong filter when provided.
  const attempts = [];
  if (cleanYear) {
    attempts.push({ year: cleanYear, withYear: true });
    // Fallback: some rows may lack year; try without year but only accept exact title+type.
    attempts.push({ year: null, withYear: false });
  } else {
    attempts.push({ year: null, withYear: false });
  }

  const seenMovieIds = new Set();
  const candidateKeys = [];
  const seenKeys = new Set();

  for (const attempt of attempts) {
    const filters = [`normalized_title=eq.${encodeURIComponent(normTitle)}`];
    if (mt) filters.push(`media_type=eq.${encodeURIComponent(mt)}`);
    if (attempt.year) filters.push(`year=eq.${encodeURIComponent(attempt.year)}`);
    const path = `/rest/v1/movies?select=id,tmdb_id,media_type,title,year&${filters.join('&')}&limit=10`;
    const movies = await restGet(path);
    if (!Array.isArray(movies) || movies.length === 0) continue;

    // Ambiguity guard: if no year constraint was applied, only accept a unique match.
    if (!attempt.withYear && movies.length > 1) {
      continue;
    }

    for (const movie of movies) {
      if (!movie || movie.id == null) continue;
      // When falling back to no-year after a year was requested, only accept
      // a movie that has no year recorded or the same year (conservative).
      if (attempt.year == null && cleanYear && movie.year != null && String(movie.year) !== cleanYear) {
        continue;
      }
      if (seenMovieIds.has(movie.id)) continue;
      seenMovieIds.add(movie.id);

      const shares = await restGet(
        `/rest/v1/febbox_shares?select=share_key,movie_id,id&movie_id=eq.${encodeURIComponent(String(movie.id))}&order=id.asc&limit=20`
      );
      if (!Array.isArray(shares)) continue;
      for (const share of shares) {
        const key = share && typeof share.share_key === 'string' ? share.share_key.trim() : '';
        if (!key) continue;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        candidateKeys.push(key);
      }
    }

    // If we got candidates from the year-filtered pass, don't loosen.
    if (candidateKeys.length > 0) break;
  }

  return { configured: true, keys: candidateKeys };
}
