import { normalizeTitle, normalizeYear } from './validation.js';

export const DEFAULT_SEARCH_SERVICE_URL = 'https://febbox-search-searxng.onrender.com';
export const DEFAULT_SEARCH_TIMEOUT_MS = 18000;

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

export async function findShareKey({
  title,
  year,
  serviceUrl = DEFAULT_SEARCH_SERVICE_URL,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS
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

  if (!data.web.length) {
    const error = new Error('No FebBox share found for this title');
    error.status = 404;
    throw error;
  }

  const first = data.web[0];
  const shareKey = extractShareKey(first && first.url);
  if (!shareKey) {
    const error = new Error('The first search result is not a valid FebBox share link');
    error.status = 404;
    throw error;
  }

  return {
    shareKey,
    resultTitle: first && first.title ? String(first.title) : ''
  };
}
