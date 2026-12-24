import { createFebboxSubtitleProvider, isAllowedFebboxSubtitleUrl } from './FebboxSubtitles.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MYSUBS_BASE = 'https://www.mysubs.org/api/v1';
const SW_BASE = 'https://subtitles.website/strapi';
const FETCH_TIMEOUT_MS = 20000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

const PROVIDERS = ['febbox', 'mysubs', 'subtitles-website'];

let febboxProvider = createFebboxSubtitleProvider();
let fetchImpl = (...args) => globalThis.fetch(...args);

export function __clearSubtitleCachesForTests() {
  cache.clear();
}

export function configureSubtitleService({ febboxCookie, fetchImpl: injectedFetch, febboxProvider: injected } = {}) {
  fetchImpl = typeof injectedFetch === 'function' ? injectedFetch : ((...args) => globalThis.fetch(...args));
  if (injected) {
    febboxProvider = injected;
    return febboxProvider;
  }
  // Preserve existing auth mechanism: cookie comes from existing FebBoxApi/session flow.
  febboxProvider = createFebboxSubtitleProvider({ cookie: febboxCookie, fetchImpl });
  return febboxProvider;
}

export function getFebboxSubtitleProvider() {
  return febboxProvider;
}

function now() { return Date.now(); }

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function safeName(value) {
  const name = cleanText(value, 160);
  return name || 'Subtitle';
}

function isSeriesType(type) {
  return type === 'series' || type === 'tv';
}

function normalizeLangCode(input) {
  const raw = cleanText(input, 20).toLowerCase().replace(/_/g, '-');
  if (!raw) return '';
  // Common aliases / BCP-47-ish normalization.
  const map = {
    pb: 'pt-br', 'pt-br': 'pt-br', br: 'pt-br',
    'zh-cn': 'zh-cn', 'zh-hans': 'zh-cn', cn: 'zh-cn',
    'zh-tw': 'zh-tw', 'zh-hant': 'zh-tw',
    he: 'he', iw: 'he', nb: 'no', nn: 'no',
    kr: 'ko', ua: 'uk', cz: 'cs', gr: 'el',
    jp: 'ja', in: 'id'
  };
  if (map[raw]) return map[raw];
  const m = raw.match(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i);
  return m ? raw : '';
}

function langDisplayName(code) {
  const c = normalizeLangCode(code);
  if (!c) return '';
  try {
    if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
      const base = c.split('-')[0];
      const dn = new Intl.DisplayNames(['en'], { type: 'language' });
      const name = dn.of(base);
      if (name && name.toLowerCase() !== base) return name;
    }
  } catch {}
  return c.toUpperCase();
}

function normalizeLang(input, fallbackName) {
  let code = '';
  let name = '';
  let nativeName = '';
  if (typeof input === 'string') {
    code = normalizeLangCode(input);
  } else if (input && typeof input === 'object') {
    code = normalizeLangCode(input.code || input.lang || input.language_code || input.iso || input.id || '');
    name = cleanText(input.name || input.language || input.label || input.english_name || '', 80);
    nativeName = cleanText(input.nativeName || input.native_name || input.local_name || '', 80);
    if (!code && typeof input.language === 'string') code = normalizeLangCode(input.language);
  }
  if (!code) return null;
  if (!name) name = cleanText(fallbackName, 80) || langDisplayName(code);
  const out = { code, name: name || code.toUpperCase() };
  if (nativeName && nativeName !== out.name) out.nativeName = nativeName;
  return out;
}

function episodeMatch(name, season, episode) {
  const n = String(name || '').toLowerCase();
  const s = Number(season), e = Number(episode);
  if (!n || !Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) return false;
  return [
    new RegExp('(?:^|[^a-z0-9])s0*' + s + '[ ._-]*e0*' + e + '(?:$|[^0-9])', 'i'),
    new RegExp('(?:^|[^0-9])' + s + 'x0*' + e + '(?:$|[^0-9])', 'i'),
    new RegExp('(?:^|[^a-z0-9])season\\s*0*' + s + '\\D+episode\\s*0*' + e + '(?:$|[^0-9])', 'i')
  ].some((re) => re.test(n));
}

function episodeMetadataMatches(item, season, episode) {
  const ep = item && item.episode && typeof item.episode === 'object' ? item.episode : {};
  const hasSeason = ep.season != null && ep.season !== '';
  const hasEpisode = ep.episode != null && ep.episode !== '';
  if (hasSeason && Number(ep.season) !== Number(season)) return false;
  if (hasEpisode && Number(ep.episode) !== Number(episode)) return false;
  if (hasSeason && hasEpisode) return true;
  const labels = [item && item.file && item.file.name, item && item.release, item && item.name,
    item && item.title && (typeof item.title === 'string' ? item.title : item.title.name)].filter(Boolean);
  return episodeMatch(labels.join(' '), season, episode);
}

function subtitleReleaseMatchScore(release, fileName) {
  const norm = (v) => String(v || '').toLowerCase().replace(/\\.(mkv|mp4|avi|mov|webm|srt|vtt)$/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const sub = norm(release), video = norm(fileName);
  if (!sub || !video) return 0;
  let score = 0;
  const sy = sub.match(/\\b(19|20)\\d{2}\\b/), vy = video.match(/\\b(19|20)\\d{2}\\b/);
  if (sy && vy) score += sy[0] === vy[0] ? 25 : -100;
  const sr = sub.match(/\\b(2160p|1080p|720p|480p|4k)\\b/), vr = video.match(/\\b(2160p|1080p|720p|480p|4k)\\b/);
  if (sr && vr) score += sr[0] === vr[0] ? 12 : -4;
  const vt = new Set(video.split(' ').filter((x) => x.length >= 3));
  const shared = new Set(sub.split(' ').filter((x) => x.length >= 3 && vt.has(x)));
  score += Math.min(shared.size, 8) * 3;
  const sg = sub.match(/\\b([a-z0-9]{2,})$/), vg = video.match(/\\b([a-z0-9]{2,})$/);
  if (sg && vg && sg[1] === vg[1]) score += 15;
  return score;
}

function allowedSubtitleUrl(url) {
  const raw = String(url || '').trim();
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  const allowed =
    host === 'mysubs.org' || host === 'www.mysubs.org' ||
    host === 'subtitles.website' || host === 'www.subtitles.website';
  if (!allowed) return null;
  return u.toString();
}

function inferFormat(url, explicit) {
  const u = String(url || '').toLowerCase();
  // URL extension is authoritative (MySubs reports file.format 'srt' even for .vtt).
  if (/\.vtt(\?|$)/.test(u)) return 'vtt';
  if (/\.srt(\?|$)/.test(u)) return 'srt';
  const f = cleanText(explicit, 10).toLowerCase();
  if (f === 'vtt' || f === 'srt') return f;
  return 'srt';
}

function proxyUrl(directUrl) {
  return '/api/subtitles/file?url=' + encodeURIComponent(directUrl);
}

function normalizeResult(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const directUrl = allowedSubtitleUrl(raw.directUrl || raw.download_url || raw.url);
  if (!directUrl) return null;
  const lang = normalizeLang(raw.lang || raw.language || raw.languageCode || defaults.lang, raw.languageName || defaults.languageName);
  if (!lang) return null;
  const provider = cleanText(raw.provider || defaults.provider, 40).toLowerCase();
  if (!provider) return null;
  const format = inferFormat(directUrl, raw.format);
  const name = safeName(raw.name || raw.release || raw.fileName || raw.filename || defaults.name || lang.name);
  const release = cleanText(raw.release || raw.name || raw.filename || '', 200);
  const id = cleanText(raw.id || `${provider}:${lang.code}:${release || name}:${directUrl.split('/').pop() || ''}`, 240);
  return {
    id,
    provider,
    providerLabel: cleanText(raw.providerLabel || defaults.providerLabel || provider, 60),
    name,
    release,
    lang: lang.code,
    languageName: lang.name,
    ...(lang.nativeName ? { nativeName: lang.nativeName } : {}),
    format,
    url: proxyUrl(directUrl),
    matchScore: subtitleReleaseMatchScore(release, defaults.fileName || '')
  };
}

function resultKey(r) {
  // Deduplicate identical files, but keep different releases/languages.
  const u = String(r && r.url || '');
  const m = u.match(/[?&]url=([^&]+)/);
  const direct = m ? decodeURIComponent(m[1]) : u;
  return [r.provider, r.lang, direct].join('|').toLowerCase();
}

function dedupeResults(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item) continue;
    const key = resultKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function languagesFromResults(results, catalog = []) {
  const map = new Map();
  const add = (lang) => {
    if (!lang || !lang.code) return;
    const existing = map.get(lang.code);
    if (!existing) {
      map.set(lang.code, { code: lang.code, name: lang.name || langDisplayName(lang.code), ...(lang.nativeName ? { nativeName: lang.nativeName } : {}), count: lang.count || 0 });
      return;
    }
    if (!existing.name && lang.name) existing.name = lang.name;
    if (!existing.nativeName && lang.nativeName) existing.nativeName = lang.nativeName;
    if (typeof lang.count === 'number') existing.count = lang.count;
  };
  for (const c of catalog) add(c);
  for (const r of results) {
    const existing = map.get(r.lang);
    const lang = { code: r.lang, name: r.languageName || langDisplayName(r.lang), ...(r.nativeName ? { nativeName: r.nativeName } : {}) };
    if (!existing) {
      map.set(r.lang, { ...lang, count: 1 });
    } else {
      existing.count = (existing.count || 0) + 1;
      if (!existing.name) existing.name = lang.name;
      if (!existing.nativeName && lang.nativeName) existing.nativeName = lang.nativeName;
    }
  }
  // Keep only languages that actually have valid results.
  return Array.from(map.values()).filter((l) => l.count > 0).sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
}

async function fetchJson(url, { headers = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl: f = fetchImpl } = {}) {
  const res = await f(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.body = data || text.slice(0, 200);
    throw err;
  }
  return data == null ? {} : data;
}

async function fetchText(url, { headers = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl: f = fetchImpl } = {}) {
  const res = await f(url, {
    headers: { 'User-Agent': UA, Accept: '*/*', ...headers },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return await res.text();
}

// -----------------------------
// FebBox (verified language catalog discovery)
// -----------------------------
// GET https://www.febbox.com/console/opensubtitles?fid=<fid>
// returns JSON {code,msg,data:{html,html2,html3}}. The html3 block contains a
// selectable language catalog as <p class="lang" data-lang="..">Name</p>.
// No working FebBox endpoint was found that returns actual subtitle file URLs
// for a fid/language, so FebBox is used as a discovery signal only; actual
// subtitle files come from MySubs and subtitles.website.

function parseFebboxCatalog(html) {
  const out = [];
  const re = /<p\b[^>]*\bdata-lang="([^"]+)"[^>]*>([^<]*)<\/p>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const lang = normalizeLang({ code: m[1], name: m[2] });
    if (lang) out.push({ code: lang.code, name: lang.name, ...(lang.nativeName ? { nativeName: lang.nativeName } : {}) });
  }
  return out;
}

export async function fetchFebboxSubtitleCatalog({ fid, shareKey, cookie } = {}) {
  // Kept for compatibility/diagnostics only. This is NOT a real subtitle source.
  if (!Number.isFinite(Number(fid)) || Number(fid) <= 0) {
    return { source: 'febbox', available: false, languages: [], error: null };
  }
  const fidNum = Math.trunc(Number(fid));
  const base = 'https://www.febbox.com/console/opensubtitles?fid=' + encodeURIComponent(String(fidNum));
  // Use existing FebBox session mechanism (passed in by server from FebBoxApi), not env.
  const auth = String(cookie || '').trim();
  const headers = {
    'x-requested-with': 'XMLHttpRequest',
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    ...(auth ? { cookie: auth.startsWith('ui=') ? auth : `ui=${auth}` } : {}),
    ...(shareKey ? { referer: `https://www.febbox.com/share/${encodeURIComponent(String(shareKey))}` } : {})
  };
  try {
    const data = await fetchJson(base, { headers, timeoutMs: FETCH_TIMEOUT_MS });
    if (data && (data.login_required || data.code === -1) && !data.data) {
      return { source: 'febbox', available: false, languages: [], error: cleanText(data.msg || 'FebBox subtitle catalog unavailable', 120) };
    }
    const html3 = data && data.data && typeof data.data.html3 === 'string' ? data.data.html3 : '';
    const languages = parseFebboxCatalog(html3);
    return { source: 'febbox', available: languages.length > 0, languages, error: null };
  } catch (e) {
    return { source: 'febbox', available: false, languages: [], error: safeErrorMessage(e) };
  }
}

// -----------------------------
// MySubs (verified, no key)
// -----------------------------
async function searchMySubs({ imdbId, isSeries, season, episode, fileName }) {
  // Query once without a language filter. Languages are discovered from the
  // real subtitle metadata returned, never from a hardcoded/filtered list.
  const url = new URL(`${MYSUBS_BASE}/titles/${encodeURIComponent(imdbId)}/subtitles`);
  if (isSeries && season && episode) {
    url.searchParams.set('season', String(season));
    url.searchParams.set('episode', String(episode));
  }

  const items = [];
  const json = await fetchJson(url.toString(), { fetchImpl });
  const arr = Array.isArray(json.data) ? json.data : [];
  for (const it of arr) items.push(it);

  const results = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isSeries && season && episode) {
      if (!episodeMetadataMatches(item, season, episode)) continue;
    }
    const lang = normalizeLang(item.language || item.lang);
    if (!lang) continue;
    const file = item.file && typeof item.file === 'object' ? item.file : {};
    const urls = item.urls && typeof item.urls === 'object' ? item.urls : {};
    const direct = urls.vtt || urls.srt || urls.download;
    const r = normalizeResult({
      id: `mysubs:${item.id || ''}:${lang.code}`,
      provider: 'mysubs',
      providerLabel: 'MySubs',
      name: file.name || (item.title && item.title.name) || lang.name,
      release: file.name || '',
      lang,
      format: inferFormat(direct, file.format),
      directUrl: direct
    }, { fileName });
    if (r) results.push(r);
  }
  return results;
}

// -----------------------------
// subtitles.website (verified, no key)
// -----------------------------
async function searchSubtitlesWebsite({ imdbId, isSeries, season, episode, fileName }) {
  // Single unfiltered query; languages come from the returned metadata.
  const url = new URL(`${SW_BASE}/api/search/subtitles`);
  url.searchParams.set('imdb', imdbId);
  if (isSeries && season && episode) {
    url.searchParams.set('season', String(season));
    url.searchParams.set('episode', String(episode));
  }
  const items = [];
  const json = await fetchJson(url.toString(), { fetchImpl });
  const arr = Array.isArray(json.data) ? json.data : (Array.isArray(json.subtitles) ? json.subtitles : []);
  for (const it of arr) items.push(it);

  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isSeries && season && episode) {
      const label = [item.release, item.name, item.film_title].filter(Boolean).join(' ');
      if (!episodeMatch(label, season, episode)) continue;
    }
    const lang = normalizeLang(item.language || item.lang);
    if (!lang) continue;
    const direct = typeof item.download_url === 'string'
      ? (item.download_url.startsWith('http') ? item.download_url : (SW_BASE + item.download_url))
      : null;
    const r = normalizeResult({
      id: `sw:${item.id || ''}:${lang.code}`,
      provider: 'subtitles-website',
      providerLabel: 'subtitles.website',
      name: item.release || item.film_title || lang.name,
      release: item.release || '',
      lang,
      format: inferFormat(direct, item.format),
      directUrl: direct
    }, { fileName });
    if (r) out.push(r);
  }
  return out;
}


function safeErrorMessage(error) {
  if (!error) return 'error';
  const message = error && error.message ? String(error.message) : String(error);
  return cleanText(message, 200) || 'error';
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'timeout'} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now()) { cache.delete(key); return null; }
  return hit.value;
}

function cacheSet(key, value, ttlMs) {
  cache.set(key, { expiresAt: now() + ttlMs, value });
}

const PROVIDER_HANDLERS = {
  mysubs: searchMySubs,
  'subtitles-website': searchSubtitlesWebsite,
};

async function runProvider(name, ctx) {
  const started = now();
  const handler = PROVIDER_HANDLERS[name];
  if (!handler) {
    return { name, status: 'skipped', results: [], error: null, skipped: 'unknown', ms: 0 };
  }
  try {
    const results = await withTimeout(handler(ctx), FETCH_TIMEOUT_MS + 1000, name);
    return { name, status: 'ok', results: Array.isArray(results) ? results : [], error: null, skipped: null, ms: now() - started };
  } catch (e) {
    return { name, status: 'error', results: [], error: safeErrorMessage(e), skipped: null, ms: now() - started };
  }
}

function pickProviders(requested) {
  const req = cleanText(requested, 40).toLowerCase();
  // Only the two working integrations may be selected explicitly; every
  // other value (including 'auto', 'all', 'febbox', unknown or removed
  // provider names) resolves to automatic fallback across both providers.
  if (PROVIDERS.includes(req)) return [req];
  return PROVIDERS.slice();
}

function normalizeFebboxResult(raw, shareKey) {
  if (!raw || typeof raw !== 'object') return null;
  const fid = String(raw.fid || '').trim();
  const sid = String(raw.sid || '').trim();
  if (!/^\d+$/.test(fid) || !/^\d+$/.test(sid)) return null;
  const lang = normalizeLang(raw.lang || raw.language || raw, raw.languageName || raw.langName);
  if (!lang) return null;
  const format = String(raw.format || raw.ext || 'srt').toLowerCase() === 'vtt' ? 'vtt' : 'srt';
  // Expose a safe server-mediated download URL (no cookie, no arbitrary URL fetch).
  const params = new URLSearchParams({ provider: 'febbox', fid, sid });
  const sk = cleanText(shareKey || '', 120);
  if (sk) params.set('shareKey', sk);
  const url = `/api/subtitles/file?${params.toString()}`;
  return {
    id: cleanText(raw.id || `febbox-${fid}-${sid}`, 120),
    provider: 'febbox',
    lang: lang.code,
    languageName: cleanText(raw.languageName || lang.name || lang.code.toUpperCase(), 80),
    name: safeName(raw.name || `${lang.name} subtitle`),
    format,
    ext: format,
    url,
    fid,
    sid,
    originalFormat: format
  };
}

export async function searchSubtitles({ imdbId, type, season, episode, fid, shareKey, fileName, provider } = {}) {
  const isSeries = isSeriesType(type);
  const s = season == null || season === '' ? undefined : Number(season);
  const e = episode == null || episode === '' ? undefined : Number(episode);
  const hasEpisodeContext = Number.isFinite(s) && Number.isFinite(e) && s > 0 && e > 0;
  const providers = pickProviders(provider);
  const cacheProvider = providers.length === 1 ? providers[0] : 'auto';
  const fidNorm = Number.isFinite(Number(fid)) && Number(fid) > 0 ? String(Math.trunc(Number(fid))) : '';
  const shareKeyNorm = cleanText(shareKey || '', 120);
  const hasFebboxContext = Boolean(fidNorm && shareKeyNorm);
  const hasValidImdb = /^tt\d+$/.test(String(imdbId || ''));

  // FebBox is tied to the actual selected file (fid + shareKey), so it can
  // discover player subtitles without IMDb. IMDb is required only for the
  // external catalog providers.
  if (!hasValidImdb && !(providers.includes('febbox') && hasFebboxContext)) {
    return { results: [], languages: [], errors: [{ source: 'input', message: 'A valid IMDb id or FebBox file context is required' }], subtitle: null };
  }
  // External TV subtitle providers need season/episode metadata. FebBox does
  // not: the selected fid already identifies the exact episode.
  if (isSeries && !hasEpisodeContext && !(providers.includes('febbox') && hasFebboxContext)) {
    return { results: [], languages: [], errors: [{ source: 'input', message: 'Missing season/episode for series' }], subtitle: null };
  }

  const useExternalProviders = hasValidImdb && (!isSeries || hasEpisodeContext);
  const cacheKey = JSON.stringify({
    v: 4,
    imdbId: hasValidImdb ? String(imdbId) : '',
    type: isSeries ? 'series' : 'movie',
    s: isSeries ? (hasEpisodeContext ? s : '') : '',
    e: isSeries ? (hasEpisodeContext ? e : '') : '',
    fid: fidNorm,
    shareKey: shareKeyNorm,
    fileName: cleanText(fileName || '', 300),
    provider: cacheProvider
  });
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const errors = [];
  let results = [];
  let febboxMeta = { available: false, resultCount: 0, authError: false };

  // 1) FebBox first (real provider). Only when fid+shareKey available.
  if (providers.includes('febbox')) {
    if (fidNorm && cleanText(shareKey || '', 120)) {
      try {
        const fb = await withTimeout(
          febboxProvider.search({ fid: fidNorm, shareKey: shareKeyNorm, imdbId: hasValidImdb ? imdbId : null, type: isSeries ? 'series' : 'movie', season: s, episode: e }),
          FETCH_TIMEOUT_MS,
          'febbox'
        );
        const fbResults = Array.isArray(fb && fb.results) ? fb.results : [];
        // Verify SID-only candidates by fetching real subtitle content (bounded). Never expose unverified entries.
        const verified = [];
        for (const r of fbResults) {
          if (r && r.url) { verified.push(r); continue; }
          if (!r || !r.sid) continue;
          try {
            const content = await withTimeout(
              febboxProvider.getContent({ fid: r.fid, sid: r.sid, shareKey: shareKeyNorm, url: '' }),
              FETCH_TIMEOUT_MS,
              'febbox-subtitle'
            );
            if (content && content.text) verified.push(r);
          } catch {
            // unverifiable/invalid -> skip
          }
        }
        const normalizedFb = verified.map((r) => normalizeFebboxResult(r, shareKeyNorm)).filter(Boolean);
        if (normalizedFb.length > 0) {
          results = results.concat(normalizedFb);
          febboxMeta = { available: true, resultCount: normalizedFb.length, authError: false };
        } else {
          febboxMeta = { available: false, resultCount: 0, authError: !!(fb && fb.authError) };
          if (fb && fb.error) errors.push({ source: 'febbox', message: cleanText(fb.error, 200) });
        }
      } catch (err) {
        errors.push({ source: 'febbox', message: safeErrorMessage(err) });
      }
    } else {
      // No fid/shareKey: cannot discover real FebBox subtitles; skip silently.
      febboxMeta = { available: false, resultCount: 0, authError: false, skipped: true };
    }
  }

  // 2) External providers (always attempted unless a single-provider non-febbox was requested).
  const externalProviders = useExternalProviders ? providers.filter((p) => p !== 'febbox') : [];
  if (externalProviders.length > 0) {
    const ctx = { imdbId, isSeries, season: s, episode: e, fileName: cleanText(fileName || '', 300), signalLangs: [] };
    const settled = await Promise.all(externalProviders.map((name) => runProvider(name, ctx)));
    for (const r of settled) {
      if (r.status === 'error' && r.error) errors.push({ source: r.name, message: r.error });
      if (r.status === 'skipped' && r.skipped && r.skipped !== 'unknown') {
        errors.push({ source: r.name, message: r.skipped });
      }
      if (Array.isArray(r.results) && r.results.length) results = results.concat(r.results);
    }
  }

  // FebBox results are already normalized; external are normalized by handlers.
  const normalized = dedupeResults(results.filter(Boolean));
  const languages = languagesFromResults(normalized, []);

  const value = {
    results: normalized,
    languages,
    errors,
    subtitle: normalized[0] || null,
    meta: {
      febbox: febboxMeta
    }
  };

  const ttl = normalized.length > 0 ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS;
  cacheSet(cacheKey, value, ttl);
  return value;
}

export async function findArabicSubtitle({ imdbId, type, season, episode }) {
  // Backward-compat wrapper (deprecated): returns first Arabic result if present.
  const data = await searchSubtitles({ imdbId, type, season, episode, provider: 'auto' });
  const ar = (data.results || []).find((r) => r && r.lang === 'ar');
  return ar || null;
}

function decodeSubtitleBuffer(buffer) {
  const bytes = Buffer.from(buffer || []);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, bytes.length - ((bytes.length - 2) % 2)));
    for (let i = 0; i < body.length; i += 2) {
      const value = body[i]; body[i] = body[i + 1]; body[i + 1] = value;
    }
    return body.toString('utf16le');
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch {
    // Common legacy encoding for Arabic subtitle files.
    try { return new TextDecoder('windows-1256').decode(bytes); }
    catch { return bytes.toString('utf8'); }
  }
}

function srtToVtt(text) {
  let out = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim() + '\n';
  if (/^WEBVTT/i.test(out)) return out;
  out = out.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  out = out.replace(/(\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  // Remove numeric cue indexes on their own line (WEBVTT allows cues without them).
  out = out.replace(/(^|\n)\d+\n(?=\d{1,2}:\d{2}(?::\d{2})?\.\d{3}\s+-->\s+)/g, '$1');
  return 'WEBVTT\n\n' + out;
}

function isAllowedSubtitleDownloadUrl(raw) {
  const u = allowedSubtitleUrl(raw);
  if (!u) return null;
  // Block localhost/private-looking hosts just in case (defense in depth).
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  } catch { return null; }
  return u;
}

export async function fetchSubtitleFile(source) {
  // New safe path: FebBox subtitle by fid+sid (server-mediated, no arbitrary URL).
  if (source && typeof source === 'object' && String(source.provider || '').toLowerCase() === 'febbox') {
    const fid = source.fid;
    const sid = source.sid;
    const shareKey = source.shareKey;
    const url = source.url;
    const out = await febboxProvider.getContent({ fid, sid, shareKey, url });
    return { vtt: out.text, contentType: 'text/vtt; charset=utf-8', sourceFormat: out.sourceFormat || 'srt' };
  }

  const directUrl = typeof source === 'string' ? source : (source && source.url);
  const safeUrl = isAllowedSubtitleDownloadUrl(directUrl);
  if (!safeUrl) {
    const err = new Error('Invalid subtitle URL');
    err.status = 400;
    throw err;
  }
  const res = await fetchImpl(safeUrl, {
    headers: { 'User-Agent': UA, Accept: 'text/vtt,text/plain,*/*' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'manual'
  });
  if (res.status >= 300 && res.status < 400) {
    const err = new Error('Subtitle redirect not allowed');
    err.status = 502;
    throw err;
  }
  if (!res.ok) {
    const err = new Error('Subtitle file unavailable');
    err.status = 502;
    throw err;
  }
  let text = '';
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2_000_000) {
      const err = new Error('Subtitle file too large');
      err.status = 502;
      throw err;
    }
    text = decodeSubtitleBuffer(buf);
  } else {
    text = String(await res.text());
    if (Buffer.byteLength(text, 'utf8') > 2_000_000) {
      const err = new Error('Subtitle file too large');
      err.status = 502;
      throw err;
    }
  }
  text = text.replace(/^\uFEFF/, '');
  const contentType = (res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '').toLowerCase();
  if (contentType.includes('text/html') || text.trim().startsWith('<!DOCTYPE html') || text.trim().startsWith('<html')) {
    const err = new Error('Downloaded content is not a subtitle file');
    err.status = 502;
    throw err;
  }
  const looksVtt = /^WEBVTT/i.test(text.trim()) || /\.vtt(\?|$)/i.test(safeUrl) || contentType.includes('text/vtt');
  const vtt = looksVtt && /^WEBVTT/i.test(text.trim()) ? text : srtToVtt(text);
  return { vtt, contentType: 'text/vtt; charset=utf-8' };
}

export { normalizeLang, normalizeResult, dedupeResults, languagesFromResults, episodeMatch, parseFebboxCatalog, srtToVtt, isAllowedSubtitleDownloadUrl, decodeSubtitleBuffer };
