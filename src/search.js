import { normalizeTitle, normalizeYear, isShareKey } from './validation.js';

export const DEFAULT_SEARCH_SERVICE_URL = 'https://febbox-search-searxng.onrender.com';
export const DEFAULT_SEARCH_TIMEOUT_MS = 18000;
export const DEFAULT_MAX_RESULTS = 5;

export function buildSearchQuery(title, year) {
  const cleanTitle = normalizeTitle(title);
  const cleanYear = normalizeYear(year);
  return cleanYear
    ? `site:febbox.com/share/ "${cleanTitle}" "${cleanYear}"`
    : `site:febbox.com/share/ "${cleanTitle}"`;
}

export function extractShareKey(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const hostname = url.hostname.toLowerCase();
  if (hostname !== 'febbox.com' && hostname !== 'www.febbox.com') return null;
  if (!url.pathname.startsWith('/share/')) return null;

  const key = url.pathname.slice('/share/'.length);
  // Keep strict key validation (defense-in-depth; also normalizes what we accept).
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) return null;

  return key;
}

/**
 * Query 4get and return up to `maxResults` candidate share keys extracted from
 * the first `maxResults` web results. Preserves result order, dedupes keys,
 * ignores invalid/malformed/unrelated URLs.
 */
export async function search4getCandidates({
  title,
  year,
  serviceUrl = DEFAULT_SEARCH_SERVICE_URL,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  maxResults = DEFAULT_MAX_RESULTS
}) {
  const endpoint = new URL(String(serviceUrl).replace(/\/+$/, '') + '/api/v1/web');
  endpoint.searchParams.set('s', buildSearchQuery(title, year));
  endpoint.searchParams.set('scraper', 'startpage');

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const wrapped = new Error(timedOut ? 'Search backend timed out' : 'Search backend unavailable');
    wrapped.status = timedOut ? 504 : 502;
    throw wrapped;
  }

  if (!response.ok) {
    const error = new Error(`Search backend returned HTTP ${response.status}`);
    error.status = 502;
    throw error;
  }

  let data;
  try {
    data = await response.json();
  } catch {
    const error = new Error('Search backend returned invalid JSON');
    error.status = 502;
    throw error;
  }

  if (!data || data.status !== 'ok' || !Array.isArray(data.web)) {
    const error = new Error('Search backend returned an error');
    error.status = 502;
    throw error;
  }

  const seen = new Set();
  const candidates = [];
  const limit = Math.max(1, Math.min(Number(maxResults) || DEFAULT_MAX_RESULTS, 20));
  for (const item of data.web.slice(0, limit)) {
    const key = extractShareKey(item && item.url);
    if (!key) continue;
    if (!isShareKey(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      shareKey: key,
      resultTitle: item && item.title ? String(item.title) : ''
    });
  }

  return candidates;
}

/**
 * Backward-compatible helper: returns the first valid FebBox share key from 4get.
 * (Now inspects up to 5 results and returns the first extracted valid key.
 * Share validation is handled by the caller / resolveShareKey.)
 */
export async function findShareKey({
  title,
  year,
  serviceUrl = DEFAULT_SEARCH_SERVICE_URL,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS
}) {
  const candidates = await search4getCandidates({ title, year, serviceUrl, timeoutMs, maxResults: DEFAULT_MAX_RESULTS });

  if (!candidates.length) {
    const error = new Error('No FebBox share found for this title');
    error.status = 404;
    throw error;
  }

  return candidates[0];
}
