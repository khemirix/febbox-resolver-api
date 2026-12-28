import { normalizeTitle, normalizeTitleForMatch, normalizeYear, isShareKey } from './validation.js';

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
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) return null;
  return key;
}

function searchText(item, field) {
  return normalizeTitleForMatch(item && item[field] ? String(item[field]) : '');
}

function mediaTypeMismatch(item, mediaType) {
  if (mediaType !== 'movie' && mediaType !== 'tv') return false;
  const title = searchText(item, 'title');
  const description = searchText(item, 'description');
  const movie = /\b(movie|film)\b/.test(title);
  const television = /\b(tv series|television series|season|seasons|episode|episodes)\b/.test(`${title} ${description}`);

  if (mediaType === 'tv') return movie;
  return television && !movie;
}

function candidateScore(item, title, mediaType) {
  const wanted = normalizeTitleForMatch(title);
  const resultTitle = searchText(item, 'title');
  const description = searchText(item, 'description');
  let score = 0;

  if (resultTitle === wanted) score += 150;
  else if (resultTitle.startsWith(wanted)) score += 125;
  else if (resultTitle.includes(wanted)) score += 30;

  const wantedTokens = wanted.split(' ').filter(Boolean);
  const titleTokens = new Set(resultTitle.split(' ').filter(Boolean));
  score += wantedTokens.filter((token) => titleTokens.has(token)).length * 3;

  if (mediaType === 'tv') {
    if (/\b(season|seasons|episode|episodes|tv series|television series)\b/.test(description)) score += 45;
  } else if (mediaType === 'movie') {
    if (/\b(movie|film)\b/.test(`${resultTitle} ${description}`)) score += 25;
  }

  return score;
}

async function fetchSearchResults({ title, year, serviceUrl, timeoutMs }) {
  const endpoint = new URL(String(serviceUrl).replace(/\/+$/, '') + '/api/v1/web');
  endpoint.searchParams.set('s', buildSearchQuery(title, year));
  endpoint.searchParams.set('scraper', 'startpage');

  let response;
  try {
    response = await globalThis.fetch(endpoint, {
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
  return data.web;
}

/**
 * Extract candidate shares, keep the search result metadata, reject clear
 * media-type mismatches and rank exact title matches ahead of related titles.
 */
export async function search4getCandidates({
  title,
  year,
  mediaType,
  serviceUrl = DEFAULT_SEARCH_SERVICE_URL,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  maxResults = DEFAULT_MAX_RESULTS
}) {
  const web = await fetchSearchResults({ title, year, serviceUrl, timeoutMs });
  const seen = new Set();
  const candidates = [];
  const limit = Math.max(1, Math.min(Number(maxResults) || DEFAULT_MAX_RESULTS, 20));

  for (const item of web.slice(0, limit)) {
    const key = extractShareKey(item && item.url);
    if (!key || !isShareKey(key) || seen.has(key)) continue;
    seen.add(key);
    if (mediaTypeMismatch(item, mediaType)) continue;

    candidates.push({
      shareKey: key,
      resultTitle: item && item.title ? String(item.title) : '',
      resultDescription: item && item.description ? String(item.description) : '',
      resultUrl: item && item.url ? String(item.url) : '',
      score: candidateScore(item, title, mediaType)
    });
  }

  // Stable sorting keeps provider order when candidate scores are identical.
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Backward-compatible helper: returns the first ranked FebBox candidate.
 */
export async function findShareKey({
  title,
  year,
  mediaType,
  serviceUrl = DEFAULT_SEARCH_SERVICE_URL,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS
}) {
  const candidates = await search4getCandidates({
    title, year, mediaType, serviceUrl, timeoutMs, maxResults: DEFAULT_MAX_RESULTS
  });

  if (!candidates.length) {
    const error = new Error('No FebBox share found for this title');
    error.status = 404;
    throw error;
  }
  return candidates[0];
}
