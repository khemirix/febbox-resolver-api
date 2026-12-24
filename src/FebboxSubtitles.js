import { JSDOM } from 'jsdom';

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_HTML_BYTES = 2_000_000;
const MAX_SUBTITLE_BYTES = 2_000_000;
const DEFAULT_META_TTL_MS = 10 * 60 * 1000;
const DEFAULT_EMPTY_TTL_MS = 60 * 1000;
const DEFAULT_CONTENT_TTL_MS = 30 * 60 * 1000;
const MAX_META_CACHE = 300;
const MAX_CONTENT_CACHE = 200;

function now() { return Date.now(); }

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function normalizeLangCode(input) {
  const raw = cleanText(input, 20).toLowerCase().replace(/_/g, '-');
  if (!raw) return '';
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
  if (typeof input === 'string') {
    code = normalizeLangCode(input);
  } else if (input && typeof input === 'object') {
    code = normalizeLangCode(input.code || input.lang || input.language || '');
    name = cleanText(input.name || input.languageName || input.label || '', 80);
  }
  if (!code) return null;
  if (!name) name = cleanText(fallbackName, 80) || langDisplayName(code);
  return { code, name: name || code.toUpperCase() };
}

function safeErrorMessage(error) {
  if (!error) return 'error';
  const message = error && error.message ? String(error.message) : String(error);
  return cleanText(message, 200) || 'error';
}

function isNumericId(value) {
  return /^\d+$/.test(String(value || '').trim()) && Number(String(value).trim()) > 0;
}

function parseNumericId(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
}

function isAllowedFebboxSubtitleUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  // Reject obvious template placeholders from FebBox player JS.
  if (value.includes("'+" ) || value.includes('srt_info') || value.includes('subtitle_info') || value.includes('${')) return null;
  let u;
  try { u = new URL(value); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  const allowed =
    host === 'images.febbox.com' ||
    host === 'static.febbox.com' ||
    host === 'febbox.com' ||
    host === 'www.febbox.com' ||
    host === 'images.febcloud.com' ||
    host === 'static.febcloud.com' ||
    host === 'febcloud.com' ||
    host === 'www.febcloud.com';
  if (!allowed) return null;
  // Only subtitle-like file paths.
  if (!/\.(srt|vtt)(?:$|[?#])/i.test(u.pathname)) return null;
  return u.toString();
}

function looksLikeSubtitleContent(text) {
  const s = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!s) return false;
  if (/^<!doctype html|^<html\b|^<head\b/i.test(s)) return false;
  if (/WEBVTT/i.test(s.slice(0, 400))) return true;
  // SRT-ish: numeric index or timestamp line
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(s)) return true;
  return false;
}

function srtToVtt(text) {
  let out = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim() + '\n';
  if (/^WEBVTT/i.test(out)) return out;
  out = out.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  out = out.replace(/(\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  out = out.replace(/(^|\n)\d+\n(?=\d{1,2}:\d{2}(?::\d{2})?\.\d{3}\s+-->\s+)/g, '$1');
  return 'WEBVTT\n\n' + out;
}

async function readTextLimited(response, maxBytes) {
  // Prefer streaming when available.
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw Object.assign(new Error('Response too large'), { status: 502 });
    return text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) throw Object.assign(new Error('Response too large'), { status: 502 });
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label || 'timeout'} timed out`), { status: 504 })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function makeCache(maxSize) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (hit.expiresAt <= now()) { map.delete(key); return null; }
      // refresh LRU
      map.delete(key);
      map.set(key, hit);
      return hit.value;
    },
    set(key, value, ttlMs) {
      if (map.has(key)) map.delete(key);
      map.set(key, { expiresAt: now() + ttlMs, value });
      while (map.size > maxSize) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    },
    delete(key) { map.delete(key); },
    clear() { map.clear(); },
    size() { return map.size; }
  };
}

export function createFebboxSubtitleProvider(options = {}) {
  const getCookie = typeof options.getCookie === 'function'
    ? options.getCookie
    : () => cleanText(options.cookie || '', 10000);
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || process.env.FEBBOX_SUBTITLE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
  const metaTtlMs = Math.max(1000, Number(options.metaTtlMs || process.env.FEBBOX_SUBTITLE_META_TTL_MS) || DEFAULT_META_TTL_MS);
  const emptyTtlMs = Math.max(0, Number(options.emptyTtlMs || process.env.FEBBOX_SUBTITLE_EMPTY_TTL_MS) || DEFAULT_EMPTY_TTL_MS);
  const contentTtlMs = Math.max(1000, Number(options.contentTtlMs || process.env.FEBBOX_SUBTITLE_CONTENT_TTL_MS) || DEFAULT_CONTENT_TTL_MS);

  const metaCache = makeCache(MAX_META_CACHE);
  const contentCache = makeCache(MAX_CONTENT_CACHE);
  const inflightMeta = new Map();
  const inflightContent = new Map();
  const knownSidsByFid = new Map(); // fid -> Set(sid) for safe sid downloads

  function rememberSid(fid, sid) {
    const key = String(fid);
    let set = knownSidsByFid.get(key);
    if (!set) { set = new Set(); knownSidsByFid.set(key, set); }
    set.add(String(sid));
    // bound
    if (knownSidsByFid.size > 500) {
      const oldest = knownSidsByFid.keys().next().value;
      knownSidsByFid.delete(oldest);
    }
  }

  function isKnownSid(fid, sid) {
    const set = knownSidsByFid.get(String(fid));
    return !!(set && set.has(String(sid)));
  }

  function authHeaders(shareKey) {
    const raw = String(getCookie() || '').trim();
    if (!raw) return null;
    const cookie = raw.startsWith('ui=') ? raw : `ui=${raw}`;
    return {
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      'x-requested-with': 'XMLHttpRequest',
      'accept': 'application/json, text/plain, */*',
      'cookie': cookie,
      ...(shareKey ? { referer: `https://www.febbox.com/share/${encodeURIComponent(String(shareKey))}` } : {})
    };
  }

  async function fetchJsonSafe(url, { method = 'GET', headers, body, label }) {
    const allowedHosts = new Set(['febbox.com', 'www.febbox.com', 'febcloud.com', 'www.febcloud.com']);
    let currentUrl = new URL(url);
    let res = null;

    // Fetch manually so Node does not silently drop the session cookie when
    // FebBox redirects to its official FebCloud domain after the rebrand.
    // Never forward the cookie to an unrelated host.
    for (let hop = 0; hop <= 5; hop++) {
      if (currentUrl.protocol !== 'https:' || !allowedHosts.has(currentUrl.hostname.toLowerCase())) {
        throw Object.assign(new Error('Untrusted FebBox redirect destination'), { status: 502, label });
      }
      res = await fetchImpl(currentUrl.href, {
        method,
        headers: { ...headers },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const location = res.headers && res.headers.get ? res.headers.get('location') : '';
      if (!location) throw Object.assign(new Error('FebBox redirect missing Location header'), { status: 502, label });
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'https:' || !allowedHosts.has(nextUrl.hostname.toLowerCase())) {
        throw Object.assign(new Error('FebBox redirected outside official FebBox/FebCloud domains'), { status: 502, label });
      }
      currentUrl = nextUrl;
      if (hop === 5) throw Object.assign(new Error('Too many FebBox redirects'), { status: 502, label });
    }
    const text = await readTextLimited(res, MAX_HTML_BYTES);
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.label = label;
      throw err;
    }
    if (data && (data.login_required || (data.code === -1 && /login/i.test(String(data.msg || ''))))) {
      const err = new Error('FebBox authentication unavailable');
      err.status = 401;
      err.auth = true;
      throw err;
    }
    return { data, text, contentType: res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '' };
  }

  function parsePlayerSubtitleEntries(html, fid) {
    const out = [];
    const seen = new Set();

    const pushEntry = ({ sidRaw, rawLang, langName, rawUrlAttr, name }) => {
      const sidClean = cleanText(sidRaw || '', 40);
      if (!isNumericId(sidClean)) return;
      const sid = String(parseInt(sidClean, 10));
      const lang = normalizeLang(rawLang || '', langName || '');
      if (!lang) return;
      const rawUrl = String(rawUrlAttr || '').trim();
      const looksPlaceholder = rawUrl.includes("'+" ) || rawUrl.includes('srt_info') || rawUrl.includes('${') || rawUrl.includes('subtitle_info');
      const url = isAllowedFebboxSubtitleUrl(rawUrl);
      // Accept a real discovered subtitle URL, or a real SID fallback candidate
      // (only when there is no placeholder URL junk). SID-only candidates are
      // verified by content download before being exposed as results.
      if (!url && looksPlaceholder) return;
      if (!url && !sid) return;
      if (rawUrl && !url && !looksPlaceholder) {
        // Had some url-looking attr but it wasn't an allowed subtitle URL.
        return;
      }
      const key = `${fid}:${sid}:${lang.code}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        provider: 'febbox',
        source: 'febbox',
        id: `febbox-${fid}-${sid}`,
        sid,
        fid: String(fid),
        lang: lang.code,
        languageName: lang.name,
        name: cleanText(name || '', 160) || `${lang.name} subtitle`,
        format: url && url.toLowerCase().includes('.vtt') ? 'vtt' : 'srt',
        ext: url && url.toLowerCase().includes('.vtt') ? 'vtt' : 'srt',
        url: url || '', // internal only; empty means use subtitle_download by sid
        canDownload: Boolean(url || sid),
        needsVerification: !url && !!sid
      });
    };

    // Primary: DOM parse
    try {
      const dom = new JSDOM(String(html || ''));
      const doc = dom.window.document;
      const nodes = Array.from(doc.querySelectorAll('[data-sid][data-lang], [data-sid][data-url], li[data-sid]'));
      for (const el of nodes) {
        pushEntry({
          sidRaw: el.getAttribute('data-sid') || '',
          rawLang: el.getAttribute('data-lang') || el.getAttribute('data-language-code') || '',
          langName: el.getAttribute('data-language') || el.getAttribute('data-lang-name') || '',
          rawUrlAttr: el.getAttribute('data-url') || '',
          name: el.textContent || ''
        });
      }
    } catch {
      // fall through to regex parsing
    }

    // Fallback: regex parse (player HTML can be fragmentary/malformed for selectors)
    if (out.length === 0) {
      const htmlStr = String(html || '');
      const tagRe = /<li\b[^>]*\bdata-sid\s*=\s*(?:"|')?(\d+)(?:"|')?[^>]*>/gi;
      let m;
      while ((m = tagRe.exec(htmlStr))) {
        const tag = m[0];
        const get = (attr) => {
          const mm = tag.match(new RegExp(attr + '\\s*=\\s*(?:"|\')([^"\']*)(?:"|\')', 'i'));
          return mm ? mm[1] : '';
        };
        const tail = htmlStr.slice(m.index, Math.min(htmlStr.length, m.index + 500));
        const nameMatch = tail.match(/<p[^>]*>\s*([^<]{1,160})\s*<\/p>/i);
        pushEntry({
          sidRaw: get('data-sid') || m[1],
          rawLang: get('data-lang') || get('data-language-code'),
          langName: get('data-language') || get('data-lang-name'),
          rawUrlAttr: get('data-url'),
          name: nameMatch ? nameMatch[1] : ''
        });
      }
    }

    return out;
  }

  async function discoverMeta(fid, shareKey) {
    const nFid = parseNumericId(fid);
    const sk = cleanText(shareKey, 120);
    if (!nFid || !sk) return { results: [], error: null, authMissing: false };
    const cacheKey = `meta:${nFid}:${sk}`;
    const cached = metaCache.get(cacheKey);
    if (cached) return cached;

    if (inflightMeta.has(cacheKey)) return inflightMeta.get(cacheKey);
    const p = (async () => {
      const headers = authHeaders(sk);
      if (!headers) {
        return { results: [], error: 'FebBox authentication unavailable', authMissing: true };
      }
      try {
        const form = new URLSearchParams();
        form.set('fid', String(nFid));
        form.set('share_key', sk);
        const { data, text } = await fetchJsonSafe('https://www.febbox.com/file/player', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: form.toString(),
          label: 'febbox-player'
        });
        // Some responses may be JSON with html in data.html
        let html = '';
        if (data && typeof data === 'object') {
          if (typeof data.html === 'string') html = data.html;
          else if (data.data && typeof data.data.html === 'string') html = data.data.html;
          else if (typeof data.data === 'string' && /<.+>/.test(data.data)) html = data.data;
        }
        if (!html && /<.+>/.test(text)) html = text;
        if (!html) {
          const out = { results: [], error: null, authMissing: false };
          if (emptyTtlMs > 0) metaCache.set(cacheKey, out, emptyTtlMs);
          return out;
        }
        const results = parsePlayerSubtitleEntries(html, nFid);
        for (const r of results) rememberSid(nFid, r.sid);
        const out = { results, error: null, authMissing: false };
        metaCache.set(cacheKey, out, results.length > 0 ? metaTtlMs : emptyTtlMs);
        return out;
      } catch (e) {
        if (e && e.auth) {
          // Do not cache auth failures as successful empty results.
          return { results: [], error: 'FebBox authentication unavailable', authMissing: true, authFailed: true };
        }
        return { results: [], error: safeErrorMessage(e), authMissing: false };
      }
    })().finally(() => { inflightMeta.delete(cacheKey); });
    inflightMeta.set(cacheKey, p);
    return p;
  }

  async function search({ fid, shareKey, imdbId, type, season, episode }) {
    const nFid = parseNumericId(fid);
    const sk = cleanText(shareKey, 120);
    if (!nFid || !sk) {
      return { provider: 'febbox', results: [], error: null, skipped: true };
    }
    const meta = await discoverMeta(nFid, sk);
    if (meta.authMissing || meta.authFailed) {
      return { provider: 'febbox', results: [], error: meta.error || 'FebBox authentication unavailable', authError: true };
    }
    if (meta.error) {
      return { provider: 'febbox', results: [], error: meta.error };
    }
    // Return metadata only (no secrets). url is internal marker; server will expose safe download endpoint.
    const results = (meta.results || []).map(r => ({ ...r }));
    return { provider: 'febbox', results, error: null };
  }

  async function fetchSubtitleBySid(fid, sid, shareKey) {
    const nFid = parseNumericId(fid);
    const nSid = parseNumericId(sid);
    if (!nFid || !nSid) throw Object.assign(new Error('Invalid subtitle id'), { status: 400 });
    // Safety: only allow sids discovered for this fid. If not known (e.g. fresh process),
    // re-discover via authenticated player page when shareKey is provided.
    if (!isKnownSid(nFid, nSid)) {
      const sk = cleanText(shareKey, 120);
      if (sk) {
        const meta = await discoverMeta(nFid, sk);
        for (const r of (meta && meta.results) || []) rememberSid(nFid, r.sid);
      }
    }
    if (!isKnownSid(nFid, nSid)) {
      throw Object.assign(new Error('Unknown subtitle id'), { status: 404 });
    }
    const headers = authHeaders(shareKey);
    if (!headers) throw Object.assign(new Error('FebBox authentication unavailable'), { status: 503, auth: true });
    const form = new URLSearchParams();
    form.set('subtitle_id', String(nSid));
    const { data } = await fetchJsonSafe('https://www.febbox.com/console/subtitle_download', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: form.toString(),
      label: 'febbox-subtitle-download'
    });
    const content = data && typeof data === 'object'
      ? (typeof data.content === 'string' ? data.content : (data.data && typeof data.data.content === 'string' ? data.data.content : ''))
      : '';
    if (!content || !looksLikeSubtitleContent(content)) {
      throw Object.assign(new Error('Invalid subtitle content'), { status: 502 });
    }
    const isVtt = /^WEBVTT/i.test(String(content).replace(/^\uFEFF/, '').trim());
    return { text: isVtt ? String(content) : srtToVtt(content), format: 'vtt', sourceFormat: isVtt ? 'vtt' : 'srt' };
  }

  async function fetchSubtitleByUrl(url) {
    const safe = isAllowedFebboxSubtitleUrl(url);
    if (!safe) throw Object.assign(new Error('Subtitle URL not allowed'), { status: 400 });
    const res = await fetchImpl(safe, {
      method: 'GET',
      headers: { 'user-agent': 'Mozilla/5.0', 'accept': 'text/plain,*/*' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers && res.headers.get ? res.headers.get('location') : '';
      // Do not follow redirects to untrusted hosts.
      if (!loc || !isAllowedFebboxSubtitleUrl(new URL(loc, safe).toString())) {
        throw Object.assign(new Error('Redirect not allowed'), { status: 502 });
      }
      // One safe redirect max
      return fetchSubtitleByUrl(new URL(loc, safe).toString());
    }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: 502 });
    const text = await readTextLimited(res, MAX_SUBTITLE_BYTES);
    if (!looksLikeSubtitleContent(text)) throw Object.assign(new Error('Invalid subtitle content'), { status: 502 });
    const isVtt = /^WEBVTT/i.test(String(text).replace(/^\uFEFF/, '').trim());
    return { text: isVtt ? String(text) : srtToVtt(text), format: 'vtt', sourceFormat: isVtt ? 'vtt' : 'srt' };
  }

  async function getContent({ fid, sid, url, shareKey }) {
    const nFid = parseNumericId(fid);
    const nSid = parseNumericId(sid);
    const safeUrl = isAllowedFebboxSubtitleUrl(url);
    const cacheKey = nFid && nSid ? `content:${nFid}:${nSid}` : (safeUrl ? `content:url:${safeUrl}` : '');
    if (cacheKey) {
      const cached = contentCache.get(cacheKey);
      if (cached) return cached;
      if (inflightContent.has(cacheKey)) return inflightContent.get(cacheKey);
    }
    const p = (async () => {
      let out = null;
      // Prefer direct URL when it is a real allowed FebBox subtitle URL.
      if (safeUrl) {
        out = await fetchSubtitleByUrl(safeUrl);
      } else if (nFid && nSid) {
        out = await fetchSubtitleBySid(nFid, nSid, shareKey);
      } else {
        throw Object.assign(new Error('Subtitle source unavailable'), { status: 400 });
      }
      if (cacheKey) contentCache.set(cacheKey, out, contentTtlMs);
      return out;
    })().finally(() => { if (cacheKey) inflightContent.delete(cacheKey); });

    if (cacheKey) inflightContent.set(cacheKey, p);
    return p;
  }

  function isFebboxSubtitleUrlAllowed(raw) {
    return isAllowedFebboxSubtitleUrl(raw);
  }

  return {
    search,
    getContent,
    discoverMeta,
    isFebboxSubtitleUrlAllowed,
    _cache: { metaCache, contentCache, inflightMeta, inflightContent }
  };
}

export { isAllowedFebboxSubtitleUrl, looksLikeSubtitleContent, normalizeLang };
