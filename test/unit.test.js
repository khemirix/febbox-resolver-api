import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import app, { febboxAPI } from '../src/server.js';
import FebboxAPI from '../src/FebBoxApi.js';
import {
  normalizeLang, normalizeResult, dedupeResults, languagesFromResults,
  episodeMatch, parseFebboxCatalog, srtToVtt, isAllowedSubtitleDownloadUrl, searchSubtitles, decodeSubtitleBuffer
} from '../src/SubtitlesAPI.js';
import { buildSearchQuery, extractShareKey, findShareKey, search4getCandidates } from '../src/search.js';
import { clearValidationCache } from '../src/shareValidation.js';
import { buildSupabaseAuthHeaders, formatSupabaseHttpError, isSupabaseSecretApiKey, readSupabaseErrorDetails, searchFebcloudLibraryFiles, searchSupabaseShares } from '../src/supabase.js';
import { isAllowedFebboxSubtitleUrl } from '../src/FebboxSubtitles.js';
import {
  isShareKey,
  normalizeTitle,
  normalizeTitleForMatch,
  normalizeYear,
  parseMediaType,
  parseNumericId
} from '../src/validation.js';

let server;
let base;
const realFetch = globalThis.fetch;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
});

beforeEach(() => {
  clearValidationCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  // restore febboxAPI methods if a test stubbed them
  if (febboxAPI.__originalGetFileList) {
    febboxAPI.getFileList = febboxAPI.__originalGetFileList;
    delete febboxAPI.__originalGetFileList;
  }
  delete process.env.FEBBOX_SESSION_COOKIE;
});

async function getJson(path) {
  const response = await fetch(base + path);
  const body = await response.json();
  return { status: response.status, body };
}

function stubFebboxFileList(fn) {
  if (!febboxAPI.__originalGetFileList) febboxAPI.__originalGetFileList = febboxAPI.getFileList;
  febboxAPI.getFileList = fn;
}

async function withFakeSearch(bodyOrHandler, fn) {
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (typeof bodyOrHandler === 'function') {
      return bodyOrHandler(req, res, u);
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(bodyOrHandler));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    return await fn(`http://127.0.0.1:${fake.address().port}`);
  } finally {
    fake.close();
  }
}

function mockSupabaseFetch(handler) {
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) {
      return realFetch(url, opts);
    }
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      return handler(new URL(u), opts);
    }
    return realFetch(url, opts);
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

async function captureLogs(fn) {
  const entries = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error
  };
  const push = (level, args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    entries.push({ level, text, parsed });
  };
  console.log = (...args) => push('log', args);
  console.warn = (...args) => push('warn', args);
  console.error = (...args) => push('error', args);
  try {
    const result = await fn(entries);
    return { result, entries };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function findLog(entries, event, level) {
  return entries.find((e) => {
    if (!e.parsed || e.parsed.event !== event) return false;
    if (!level) return true;
    // accept either console method name ('log'/'warn'/'error') or payload level ('info'/'warn'/'error')
    return e.level === level || e.parsed.level === level || (level === 'info' && e.level === 'log');
  });
}

function sampleMovieRow(overrides = {}) {
  return {
    id: 1177,
    tmdb_id: 39254,
    media_type: 'movie',
    title: 'Real Steel',
    year: 2011,
    ...overrides
  };
}

test('builds the Startpage query with and without a year', () => {
  assert.equal(
    buildSearchQuery('Ratatouille', '2007'),
    'site:febbox.com/share/ "Ratatouille" "2007"'
  );
  assert.equal(
    buildSearchQuery('Ratatouille', 'N/A'),
    'site:febbox.com/share/ "Ratatouille"'
  );
});

test('extracts only exact FebBox share URLs', () => {
  assert.equal(extractShareKey('https://www.febbox.com/share/1EKH32V6'), '1EKH32V6');
  assert.equal(extractShareKey('https://febbox.com/share/abc_123-XYZ'), 'abc_123-XYZ');
  assert.equal(extractShareKey('http://www.febbox.com/share/8Hap3VbQ'), '8Hap3VbQ');

  assert.equal(extractShareKey('https://evil.example/share/1EKH32V6'), null);
  assert.equal(extractShareKey('https://evil.febbox.com/share/1EKH32V6'), null);
  assert.equal(extractShareKey('https://febbox.com.evil/share/1EKH32V6'), null);
  assert.equal(extractShareKey('https://www.febbox.com@evil.com/share/1EKH32V6'), null);
  assert.equal(extractShareKey('https://www.febbox.com/file/1EKH32V6'), null);
  assert.equal(extractShareKey('https://www.febbox.com/share/'), null);
  assert.equal(extractShareKey('https://www.febbox.com/share/a/b'), null);
  assert.equal(extractShareKey('javascript:alert(1)'), null);
  assert.equal(extractShareKey(''), null);
});

test('validates helper inputs', () => {
  assert.equal(isShareKey('1EKH32V6'), true);
  assert.equal(isShareKey('bad key'), false);
  assert.equal(normalizeTitle('  Ratatouille "2007"\n'), 'Ratatouille 2007');
  assert.equal(normalizeYear('2007'), '2007');
  assert.equal(normalizeYear('N/A'), '');
  assert.deepEqual(parseMediaType('movie'), { type: 'movie', boxType: 1 });
  assert.deepEqual(parseMediaType('tv'), { type: 'tv', boxType: 2 });
  assert.equal(parseMediaType('all'), null);
  assert.equal(parseNumericId('0'), '0');
  assert.equal(parseNumericId('0', { allowZero: false }), null);
  assert.equal(parseNumericId('12x'), null);
  assert.equal(normalizeTitleForMatch("  Spider-Man: Homecoming (2017)  "), 'spider man homecoming 2017');
});

test('GET /api/health keeps the old response shape', async () => {
  const { status, body } = await getJson('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(typeof body.febboxAuthConfigured, 'boolean');
});

test('GET /api/febbox/id returns the share key unchanged', async () => {
  const { status, body } = await getJson('/api/febbox/id?id=1EKH32V6&type=1');
  assert.equal(status, 200);
  assert.deepEqual(body, { febBoxId: '1EKH32V6' });
});

test('GET /api/febbox/id rejects bad input', async () => {
  const badKey = await getJson('/api/febbox/id?id=bad%20key&type=1');
  assert.equal(badKey.status, 400);
  assert.ok(badKey.body.error);

  const badType = await getJson('/api/febbox/id?id=1EKH32V6&type=3');
  assert.equal(badType.status, 400);
  assert.ok(badType.body.error);
});

test('GET /api/search rejects bad input before calling 4get', async () => {
  const noType = await getJson('/api/search?title=Ratatouille&year=2007');
  assert.equal(noType.status, 400);

  const noTitle = await getJson('/api/search?type=movie&title=%20%20&year=2007');
  assert.equal(noTitle.status, 400);

  const badType = await getJson('/api/search?type=all&title=Ratatouille&year=2007');
  assert.equal(badType.status, 400);
});

test('GET /api/febbox/files and links validate input before calling FebBox', async () => {
  const badKey = await getJson('/api/febbox/files?shareKey=bad%20key&parent_id=0');
  assert.equal(badKey.status, 400);

  const badParent = await getJson('/api/febbox/files?shareKey=1EKH32V6&parent_id=abc');
  assert.equal(badParent.status, 400);

  const badFid = await getJson('/api/febbox/links?shareKey=1EKH32V6&fid=abc');
  assert.equal(badFid.status, 400);
});

// --- 4get candidate extraction ---

test('search4getCandidates inspects first 5 results, skips invalid/dupes, preserves order', async () => {
  await withFakeSearch(
    {
      status: 'ok',
      web: [
        { url: 'https://evil.example/share/BADKEY' },
        { url: 'https://www.febbox.com/share/GOODKEY1' },
        { url: 'https://www.febbox.com/share/GOODKEY1' }, // duplicate
        { url: 'not-a-url' },
        { url: 'https://www.febbox.com/share/GOODKEY2' },
        { url: 'https://www.febbox.com/share/GOODKEY3' } // 6th, should be ignored
      ]
    },
    async (serviceUrl) => {
      const candidates = await search4getCandidates({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000, maxResults: 5 });
      assert.deepEqual(candidates.map((c) => c.shareKey), ['GOODKEY1', 'GOODKEY2']);
    }
  );
});

test('findShareKey returns first extracted valid key from 4get results (skips invalid leading results)', async () => {
  await withFakeSearch(
    {
      status: 'ok',
      web: [
        { url: 'https://evil.example/share/BADKEY' },
        { url: 'https://www.febbox.com/share/GOODKEY1' }
      ]
    },
    async (serviceUrl) => {
      const found = await findShareKey({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000 });
      assert.equal(found.shareKey, 'GOODKEY1');
    }
  );
});

test('findShareKey rejects when no valid FebBox share URL is found in results', async () => {
  await withFakeSearch(
    {
      status: 'ok',
      web: [
        { url: 'https://evil.example/share/BADKEY' },
        { url: 'https://www.febbox.com/file/NOPE' }
      ]
    },
    async (serviceUrl) => {
      await assert.rejects(
        () => findShareKey({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000 }),
        (error) => error.status === 404
      );
    }
  );
});

test('findShareKey accepts a valid web[0] and rejects empty results', async () => {
  await withFakeSearch(
    { status: 'ok', web: [{ url: 'https://www.febbox.com/share/GOODKEY1' }] },
    async (serviceUrl) => {
      const found = await findShareKey({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000 });
      assert.equal(found.shareKey, 'GOODKEY1');
    }
  );

  await withFakeSearch({ status: 'ok', web: [] }, async (serviceUrl) => {
    await assert.rejects(
      () => findShareKey({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000 }),
      (error) => error.status === 404
    );
  });
});

test('findShareKey maps a 4get error status to 502', async () => {
  await withFakeSearch({ status: 'captcha required' }, async (serviceUrl) => {
    await assert.rejects(
      () => findShareKey({ title: 'Test', year: '2000', serviceUrl, timeoutMs: 5000 }),
      (error) => error.status === 502
    );
  });
});

// --- Supabase lookup (mocked) ---

test('buildSupabaseAuthHeaders uses apikey only for sb_secret_ keys', () => {
  const headers = buildSupabaseAuthHeaders('sb_secret_test_value');
  assert.deepEqual(headers, {
    apikey: 'sb_secret_test_value',
    Accept: 'application/json'
  });
  assert.equal('Authorization' in headers, false);
  assert.equal(isSupabaseSecretApiKey('sb_secret_test_value'), true);
});

test('buildSupabaseAuthHeaders preserves Bearer for legacy JWT keys', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy.test';
  const headers = buildSupabaseAuthHeaders(jwt);
  assert.deepEqual(headers, {
    apikey: jwt,
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/json'
  });
  assert.equal(isSupabaseSecretApiKey(jwt), false);
});

test('searchFebcloudLibraryFiles queries exact TMDB ID and media type and returns indexed file metadata', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  mockSupabaseFetch((url) => {
    assert.equal(url.pathname, '/rest/v1/febcloud_library_files');
    assert.equal(url.searchParams.get('tmdb_id'), 'eq.39254');
    assert.equal(url.searchParams.get('media_type'), 'eq.tv');
    assert.equal(url.searchParams.get('season_number'), 'eq.2');
    assert.equal(url.searchParams.get('episode_number'), 'eq.4');
    return jsonResponse([{ tmdb_id: 39254, media_type: 'tv', title: 'Example Show', year: 2020, share_key: 'INDEXKEY1', file_id: 445566, file_name: 'Example.Show.S02E04.mkv', season_number: 2, episode_number: 4 }]);
  });
  const result = await searchFebcloudLibraryFiles({ tmdbId: '39254', mediaType: 'tv', season: 2, episode: 4 });
  assert.equal(result.configured, true);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].share_key, 'INDEXKEY1');
  assert.equal(result.files[0].file_id, 445566);
});

test('searchFebcloudLibraryFiles returns no rows for invalid TMDB IDs without querying Supabase', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let calls = 0;
  mockSupabaseFetch(() => { calls++; return jsonResponse([]); });
  const result = await searchFebcloudLibraryFiles({ tmdbId: 'not-a-number', mediaType: 'movie' });
  assert.deepEqual(result, { configured: true, files: [] });
  assert.equal(calls, 0);
});

test('GET /api/search checks FEBCloud indexed files before legacy Supabase and 4get', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let tableCalls = 0;
  let legacyCalls = 0;
  let fourGetCalls = 0;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.pathname === '/rest/v1/febcloud_library_files') {
      tableCalls++;
      assert.equal(u.searchParams.get('tmdb_id'), 'eq.39254');
      assert.equal(u.searchParams.get('media_type'), 'eq.movie');
      return jsonResponse([{ tmdb_id: 39254, media_type: 'movie', title: 'Real Steel', year: 2011, share_key: 'INDEXKEY1', file_id: 778899, file_name: 'Real.Steel.2011.1080p.mkv' }]);
    }
    if (u.pathname === '/rest/v1/movies' || u.pathname === '/rest/v1/febbox_shares') { legacyCalls++; return jsonResponse([]); }
    if (u.origin.startsWith('http://127.0.0.1')) return realFetch(url, opts);
    if (u.href.includes('/api/v1/web')) { fourGetCalls++; return jsonResponse({ status: 'ok', web: [] }); }
    return realFetch(url, opts);
  };
  const result = await getJson('/api/search?type=movie&title=Real%20Steel&year=2011&tmdb_id=39254');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.list[0], { id: 'INDEXKEY1', mid: 'INDEXKEY1', title: 'Real Steel', year: '2011', box_type: 1, fid: '778899', file_name: 'Real.Steel.2011.1080p.mkv', file_size: 0, season_number: null, episode_number: null });
  assert.equal(tableCalls, 1);
  assert.equal(legacyCalls, 0);
  assert.equal(fourGetCalls, 0);
});
test('searchSupabaseShares returns [] when not configured', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  const res = await searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' });
  assert.deepEqual(res, { configured: false, keys: [] });
});

test('searchSupabaseShares prefers SUPABASE_SECRET_KEY and omits Authorization for sb_secret_ keys', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_new_key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'legacy-jwt-should-not-be-used';
  mockSupabaseFetch((url, opts) => {
    assert.equal(opts.headers.apikey, 'sb_secret_new_key');
    assert.equal(('Authorization' in opts.headers), false);
    if (url.pathname === '/rest/v1/movies') return jsonResponse([sampleMovieRow()]);
    if (url.pathname === '/rest/v1/febbox_shares') return jsonResponse([{ share_key: 'hRXqUnLm', movie_id: 1177, id: 1176 }]);
    return jsonResponse([], 404);
  });

  const res = await searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' });
  assert.deepEqual(res, { configured: true, keys: ['hRXqUnLm'] });
});

test('searchSupabaseShares sends apikey + Authorization Bearer for legacy JWT keys', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy.test';
  mockSupabaseFetch((url, opts) => {
    assert.equal(opts.headers.apikey, 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy.test');
    assert.equal(opts.headers.Authorization, 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy.test');
    if (url.pathname === '/rest/v1/movies') return jsonResponse([sampleMovieRow()]);
    if (url.pathname === '/rest/v1/febbox_shares') return jsonResponse([{ share_key: 'hRXqUnLm', movie_id: 1177, id: 1176 }]);
    return jsonResponse([], 404);
  });

  const res = await searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' });
  assert.deepEqual(res, { configured: true, keys: ['hRXqUnLm'] });
});

test('searchSupabaseShares finds movie by normalized title+year+type and returns share keys', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  mockSupabaseFetch((url) => {
    if (url.pathname === '/rest/v1/movies') {
      assert.equal(url.searchParams.get('normalized_title'), 'eq.real steel');
      assert.equal(url.searchParams.get('media_type'), 'eq.movie');
      assert.equal(url.searchParams.get('year'), 'eq.2011');
      return jsonResponse([sampleMovieRow()]);
    }
    if (url.pathname === '/rest/v1/febbox_shares') {
      assert.equal(url.searchParams.get('movie_id'), 'eq.1177');
      return jsonResponse([
        { share_key: 'hRXqUnLm', movie_id: 1177, id: 1176 },
        { share_key: 'SECONDKEY', movie_id: 1177, id: 1177 }
      ]);
    }
    return jsonResponse([]);
  });
  const res = await searchSupabaseShares({ title: 'Real  Steel!!', year: '2011', mediaType: 'movie' });
  assert.equal(res.configured, true);
  assert.deepEqual(res.keys, ['hRXqUnLm', 'SECONDKEY']);
});

test('searchSupabaseShares respects media type (tv vs movie)', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  mockSupabaseFetch((url) => {
    if (url.pathname === '/rest/v1/movies') {
      assert.equal(url.searchParams.get('media_type'), 'eq.tv');
      return jsonResponse([]);
    }
    return jsonResponse([]);
  });
  const res = await searchSupabaseShares({ title: 'Some Show', year: '2020', mediaType: 'tv' });
  assert.deepEqual(res.keys, []);
});
test('readSupabaseErrorDetails parses PostgREST JSON error body (403)', async () => {
  const resp = new Response(JSON.stringify({
    code: '42501',
    message: 'permission denied for table movies',
    details: null,
    hint: null
  }), { status: 403, headers: { 'content-type': 'application/json' } });

  const details = await readSupabaseErrorDetails(resp);
  assert.deepEqual(details, {
    status: 403,
    code: '42501',
    message: 'permission denied for table movies',
    details: null,
    hint: null,
    raw: null
  });
  assert.equal(
    formatSupabaseHttpError(details),
    'Supabase HTTP 403; code=42501; message=permission denied for table movies'
  );
});

test('searchSupabaseShares surfaces HTTP 403 PostgREST details (no secrets)', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-key';
  mockSupabaseFetch((url) => {
    if (url.pathname === '/rest/v1/movies') {
      return jsonResponse({
        code: '42501',
        message: 'permission denied for table movies',
        details: null,
        hint: 'Check RLS policies'
      }, 403);
    }
    return jsonResponse([]);
  });

  await assert.rejects(
    () => searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' }),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.supabase.code, '42501');
      assert.equal(error.supabase.message, 'permission denied for table movies');
      assert.equal(error.supabase.hint, 'Check RLS policies');
      assert.match(error.message, /Supabase HTTP 403/);
      assert.match(error.message, /code=42501/);
      assert.match(error.message, /permission denied for table movies/);
      assert.match(error.message, /hint=Check RLS policies/);
      assert.doesNotMatch(error.message, /test-secret-key/);
      assert.doesNotMatch(error.message, /Bearer/);
      return true;
    }
  );
});

test('searchSupabaseShares surfaces HTTP 401 auth details', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-key';
  mockSupabaseFetch((url) => {
    if (url.pathname === '/rest/v1/movies') {
      return jsonResponse({ message: 'Invalid API key', hint: 'Double check your Supabase `anon` or `service_role` API key.' }, 401);
    }
    return jsonResponse([]);
  });

  await assert.rejects(
    () => searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' }),
    (error) => {
      assert.equal(error.status, 401);
      assert.match(error.message, /Supabase HTTP 401/);
      assert.match(error.message, /Invalid API key/);
      assert.doesNotMatch(error.message, /test-secret-key/);
      return true;
    }
  );
});

test('searchSupabaseShares returns share keys on HTTP 200 success', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  mockSupabaseFetch((url) => {
    if (url.pathname === '/rest/v1/movies') {
      return jsonResponse([sampleMovieRow()]);
    }
    if (url.pathname === '/rest/v1/febbox_shares') {
      return jsonResponse([{ share_key: 'hRXqUnLm', movie_id: 1177, id: 1176 }]);
    }
    return jsonResponse([], 404);
  });

  const res = await searchSupabaseShares({ title: 'Real Steel', year: '2011', mediaType: 'movie' });
  assert.deepEqual(res, { configured: true, keys: ['hRXqUnLm'] });
});

test('GET /api/search falls back to 4get when Supabase returns HTTP 403 and logs safe details', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-key';
  let fourGetCalls = 0;

  stubFebboxFileList(async () => [{ fid: 1, is_dir: 0, file_name: 'Movie.mp4' }]);

  const { result, entries } = await captureLogs(async () => {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
        return jsonResponse({
          code: '42501',
          message: 'permission denied for table movies',
          details: null,
          hint: null
        }, 403);
      }
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
      if (u.includes('/api/v1/web')) {
        fourGetCalls++;
        return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/FALLBACK1' }] });
      }
      return realFetch(url, opts);
    };

    return await getJson('/api/search?type=movie&title=Real%20Steel&year=2011');
  });

  const { status, body } = result;
  assert.equal(status, 200);
  assert.deepEqual(body, {
    list: [{ id: 'FALLBACK1', mid: 'FALLBACK1', title: 'Real Steel', year: '2011', box_type: 1 }]
  });
  assert.equal(fourGetCalls, 1);

  const joined = entries.map((e) => e.text).join('\n');
  assert.match(joined, /\[search\] supabase lookup failed, falling back to 4get:/);
  assert.match(joined, /Supabase HTTP 403/);
  assert.match(joined, /code=42501/);
  assert.match(joined, /permission denied for table movies/);
  assert.doesNotMatch(joined, /test-secret-key/);
  assert.doesNotMatch(joined, /Bearer /);
  assert.doesNotMatch(joined, /apikey/);

  const searchLog = findLog(entries, 'search_result', 'info');
  assert.ok(searchLog && searchLog.parsed, 'missing search_result log');
  assert.equal(searchLog.parsed.source, '4get');
  assert.equal(searchLog.parsed.supabaseAttempted, true);
  assert.equal(searchLog.parsed.supabaseStatus, 403);
  assert.equal(searchLog.parsed.supabaseErrorCode, '42501');
  assert.match(String(searchLog.parsed.supabaseErrorMessage), /Supabase HTTP 403/);
  assert.equal(searchLog.parsed.fourgetAttempted, true);
  assert.equal(searchLog.parsed.fourgetFallbackUsed, true);
  assert.equal(searchLog.parsed.fourgetSelected, true);
  assert.equal(searchLog.parsed.resultCount, 1);
  assert.equal(typeof searchLog.parsed.durationMs, 'number');

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed, 'missing http_request log');
  assert.equal(reqLog.parsed.method, 'GET');
  assert.equal(reqLog.parsed.path, '/api/search');
  assert.equal(reqLog.parsed.status, 200);
  assert.equal(typeof reqLog.parsed.requestId, 'string');
});


// --- /api/search route integration (Supabase + 4get + FebBox validation) ---

test('GET /api/search: Supabase valid share -> 4get NOT called, returns share (logs source=supabase)', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let fourGetCalls = 0;
  let febboxCalls = 0;

  stubFebboxFileList(async (shareKey) => {
    febboxCalls++;
    assert.equal(shareKey, 'DBKEY111');
    return [{ fid: 100, is_dir: 0, file_name: 'Real.Steel.2011.mkv' }];
  });

  const { result, entries } = await captureLogs(async () => {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
        const p = new URL(u);
        if (p.pathname === '/rest/v1/movies') return jsonResponse([sampleMovieRow()]);
        if (p.pathname === '/rest/v1/febbox_shares') return jsonResponse([{ share_key: 'DBKEY111', movie_id: 1177, id: 1 }]);
        return jsonResponse([]);
      }
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
      if (u.includes('/api/v1/web')) { fourGetCalls++; return jsonResponse({ status: 'ok', web: [] }); }
      return realFetch(url, opts);
    };

    return await getJson('/api/search?type=movie&title=Real%20Steel&year=2011');
  });

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { list: [{ id: 'DBKEY111', mid: 'DBKEY111', title: 'Real Steel', year: '2011', box_type: 1 }] });
  assert.equal(fourGetCalls, 0);
  assert.equal(febboxCalls, 1);

  const searchLog = findLog(entries, 'search_result', 'info');
  assert.ok(searchLog && searchLog.parsed);
  assert.equal(searchLog.parsed.source, 'supabase');
  assert.equal(searchLog.parsed.supabaseAttempted, true);
  assert.equal(searchLog.parsed.supabaseStatus, 200);
  assert.equal(searchLog.parsed.supabaseSelected, true);
  assert.equal(searchLog.parsed.fourgetAttempted, false);
  assert.equal(searchLog.parsed.fourgetFallbackUsed, false);
  assert.equal(searchLog.parsed.resultCount, 1);

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed);
  assert.equal(reqLog.parsed.method, 'GET');
  assert.equal(reqLog.parsed.path, '/api/search');
  assert.equal(reqLog.parsed.status, 200);
  assert.equal(typeof reqLog.parsed.requestId, 'string');
  assert.equal(typeof reqLog.parsed.durationMs, 'number');

  const joined = entries.map((e) => e.text).join('\n');
  assert.doesNotMatch(joined, /test-key/);
  assert.doesNotMatch(joined, /Bearer /);
});

test('GET /api/search: Supabase returns no results -> falls back to 4get', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let fourGetCalls = 0;
  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'WEBKEY22') return [{ fid: 5, is_dir: 0, file_name: 'movie.mp4' }];
    throw new Error('unexpected shareKey ' + shareKey);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      const p = new URL(u);
      if (p.pathname === '/rest/v1/movies') return jsonResponse([]);
      if (p.pathname === '/rest/v1/febbox_shares') return jsonResponse([]);
      return jsonResponse([]);
    }
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      fourGetCalls++;
      return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/WEBKEY22' }] });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Unknown%20Movie&year=2099');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'WEBKEY22');
  assert.equal(fourGetCalls, 1);
});

test('GET /api/search: Supabase has invalid share -> falls back to 4get', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let fourGetCalls = 0;

  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'DEAD_DB_KEY') throw new Error('Febbox returned an invalid file list');
    if (shareKey === 'LIVEWEBKEY') return [{ fid: 9, is_dir: 0, file_name: 'ok.mkv' }];
    throw new Error('unexpected ' + shareKey);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      const p = new URL(u);
      if (p.pathname === '/rest/v1/movies') return jsonResponse([sampleMovieRow()]);
      if (p.pathname === '/rest/v1/febbox_shares') return jsonResponse([{ share_key: 'DEAD_DB_KEY', movie_id: 1177, id: 1 }]);
      return jsonResponse([]);
    }
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      fourGetCalls++;
      return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/LIVEWEBKEY' }] });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Real%20Steel&year=2011');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'LIVEWEBKEY');
  assert.equal(fourGetCalls, 1);
});

test('GET /api/search: Supabase unavailable (network error) -> falls back to 4get', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let fourGetCalls = 0;

  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'WEBOK') return [{ fid: 1, is_dir: 0, file_name: 'f.mp4' }];
    throw new Error('unexpected');
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      throw new Error('ECONNREFUSED');
    }
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      fourGetCalls++;
      return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/WEBOK' }] });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Real%20Steel&year=2011');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'WEBOK');
  assert.equal(fourGetCalls, 1);
});

test('GET /api/search: 4get first result invalid share, second valid -> returns second', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'BAD1') return []; // empty share
    if (shareKey === 'GOOD2') return [{ fid: 10, is_dir: 0, file_name: 'movie.mkv' }];
    throw new Error('unexpected ' + shareKey);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) return jsonResponse([]);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://www.febbox.com/share/BAD1' },
          { url: 'https://www.febbox.com/share/GOOD2' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Test&year=2000');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'GOOD2');
});

test('GET /api/search: first four 4get results invalid, fifth valid -> returns fifth', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'BAD1') throw new Error('Febbox returned an invalid file list');
    if (shareKey === 'BAD2') return []; // empty
    if (shareKey === 'BAD3') return [{ fid: 0, is_dir: 1, file_name: 'folder' }]; // only dir, no video fid usable
    if (shareKey === 'BAD4') return [{ is_dir: 0, file_name: 'nofid' }]; // no fid
    if (shareKey === 'GOOD5') return [{ fid: 55, is_dir: 0, file_name: 'real.mp4' }];
    throw new Error('unexpected ' + shareKey);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://www.febbox.com/share/BAD1' },
          { url: 'https://www.febbox.com/share/BAD2' },
          { url: 'https://www.febbox.com/share/BAD3' },
          { url: 'https://www.febbox.com/share/BAD4' },
          { url: 'https://www.febbox.com/share/GOOD5' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Test&year=2000');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'GOOD5');
});

test('GET /api/search: all five 4get results invalid -> clear 404', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  stubFebboxFileList(async () => {
    throw new Error('Febbox returned an invalid file list');
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://www.febbox.com/share/BAD1' },
          { url: 'https://www.febbox.com/share/BAD2' },
          { url: 'https://www.febbox.com/share/BAD3' },
          { url: 'https://www.febbox.com/share/BAD4' },
          { url: 'https://www.febbox.com/share/BAD5' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Nothing&year=2000');
  assert.equal(res.status, 404);
  assert.match(res.body.error, /No valid FebBox share found/i);
});

test('GET /api/search: duplicate share URLs in 4get results are not validated twice', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const calls = [];

  stubFebboxFileList(async (shareKey) => {
    calls.push(shareKey);
    if (shareKey === 'DUPEKEY') return []; // invalid
    if (shareKey === 'GOODKEY') return [{ fid: 1, is_dir: 0, file_name: 'x.mkv' }];
    throw new Error('unexpected');
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://www.febbox.com/share/DUPEKEY' },
          { url: 'https://www.febbox.com/share/DUPEKEY' }, // dup
          { url: 'https://febbox.com/share/DUPEKEY' },      // dup different host form
          { url: 'https://www.febbox.com/share/GOODKEY' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Dup&year=2000');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'GOODKEY');
  // DUPEKEY validated only once, GOODKEY once
  assert.deepEqual(calls, ['DUPEKEY', 'GOODKEY']);
});

test('GET /api/search: ignores invalid domains/malformed URLs and uses valid febbox share', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  stubFebboxFileList(async (shareKey, parentId) => {
    if (shareKey === 'REALKEY' && String(parentId) === '0') return [{ fid: 77, is_dir: 1, file_name: 'Season 1' }];
    if (shareKey === 'REALKEY' && String(parentId) === '77') return [{ fid: 7, is_dir: 0, file_name: 'Show.S01E01.mkv' }];
    throw new Error('unexpected ' + shareKey + '/' + parentId);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://evil.febbox.com/share/BAD' },
          { url: 'https://febbox.com.evil/share/BAD' },
          { url: 'javascript:alert(1)' },
          { url: 'https://www.febbox.com/share/' },
          { url: 'https://www.febbox.com/share/REALKEY' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=tv&title=Show&year=2021');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'REALKEY');
  assert.equal(res.body.list[0].box_type, 2);
});

test('GET /api/search: empty share (no files) and share without video files are skipped', async () => {
  // Use an explicit fake Supabase configuration so CI environment secrets
  // cannot change this test's expected 4get fallback path.
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const calls = [];

  stubFebboxFileList(async (shareKey) => {
    calls.push(shareKey);
    if (shareKey === 'EMPTY') return [];
    if (shareKey === 'NOVIDEO') return [
      { fid: 1, is_dir: 1, file_name: 'Season 1' }, // dir only
      { fid: 0, is_dir: 0, file_name: 'readme.txt' } // fid 0 / not usable
    ];
    if (shareKey === 'HASVIDEO') return [
      { fid: 1, is_dir: 1, file_name: 'Extras' },
      { fid: 22, is_dir: 0, file_name: 'Episode.01.mkv' }
    ];
    throw new Error('unexpected ' + shareKey);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) return jsonResponse([]);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          { url: 'https://www.febbox.com/share/EMPTY' },
          { url: 'https://www.febbox.com/share/NOVIDEO' },
          { url: 'https://www.febbox.com/share/HASVIDEO' }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=tv&title=Show&year=2021');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'HASVIDEO');
  assert.deepEqual(calls, ['EMPTY', 'NOVIDEO', 'HASVIDEO']);
});

test('GET /api/search: movie and TV type are preserved in response and used for supabase filter', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const seenTypes = [];

  stubFebboxFileList(async (shareKey, parentId) => {
    if (shareKey === 'TVKEY' && String(parentId) === '0') return [{ fid: 88, is_dir: 1, file_name: 'Season 1' }];
    if (shareKey === 'TVKEY' && String(parentId) === '88') return [{ fid: 1, is_dir: 0, file_name: 'Real.Steel.S01E01.mkv' }];
    return [{ fid: 1, is_dir: 0, file_name: 'Real.Steel.2011.mkv' }];
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      const p = new URL(u);
      if (p.pathname === '/rest/v1/movies') {
        seenTypes.push(p.searchParams.get('media_type'));
        const mt = p.searchParams.get('media_type');
        return jsonResponse([sampleMovieRow({ id: mt === 'eq.tv' ? 200 : 100, media_type: mt === 'eq.tv' ? 'tv' : 'movie' })]);
      }
      if (p.pathname === '/rest/v1/febbox_shares') {
        const movieId = p.searchParams.get('movie_id');
        return jsonResponse([{ share_key: movieId === 'eq.200' ? 'TVKEY' : 'MOVIEKEY', movie_id: movieId === 'eq.200' ? 200 : 100, id: 1 }]);
      }
      return jsonResponse([]);
    }
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    return realFetch(url, opts);
  };

  const movie = await getJson('/api/search?type=movie&title=Real%20Steel&year=2011');
  assert.equal(movie.status, 200);
  assert.equal(movie.body.list[0].box_type, 1);
  assert.equal(movie.body.list[0].id, 'MOVIEKEY');

  clearValidationCache();
  const tv = await getJson('/api/search?type=tv&title=Real%20Steel&year=2011');
  assert.equal(tv.status, 200);
  assert.equal(tv.body.list[0].box_type, 2);
  assert.equal(tv.body.list[0].id, 'TVKEY');

  assert.deepEqual(seenTypes, ['eq.movie', 'eq.tv']);
});

test('GET /api/search: 4get timeout returns 504', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Slow&year=2000');
  assert.equal(res.status, 504);
  assert.match(res.body.error, /timed out/i);
});

test('GET /api/search: 4get 500/invalid JSON returns 502', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  // HTTP 500
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) return new Response('oops', { status: 500 });
    return realFetch(url, opts);
  };
  const res1 = await getJson('/api/search?type=movie&title=X&year=2000');
  assert.equal(res1.status, 502);

  // invalid JSON
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) return new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } });
    return realFetch(url, opts);
  };
  clearValidationCache();
  const res2 = await getJson('/api/search?type=movie&title=X&year=2001');
  assert.equal(res2.status, 502);
});

test('GET /api/health is logged as structured request (no query/body secrets)', async () => {
  const { result, entries } = await captureLogs(async () => getJson('/api/health'));
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(typeof result.body.febboxAuthConfigured, 'boolean');

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed);
  assert.equal(reqLog.parsed.method, 'GET');
  assert.equal(reqLog.parsed.path, '/api/health');
  assert.equal(reqLog.parsed.status, 200);
  assert.equal(typeof reqLog.parsed.requestId, 'string');
  assert.equal(typeof reqLog.parsed.durationMs, 'number');
  assert.equal(typeof reqLog.parsed.ts, 'string');

  // No cookie secret is exposed in the health response or logs.
  const responseText = JSON.stringify(result.body);
  assert.doesNotMatch(responseText, /cookie/i);
  const joined = entries.map((e) => e.text).join('\n');
  assert.doesNotMatch(joined, /Authorization/i);
  assert.doesNotMatch(joined, /SUPABASE_/);
  assert.doesNotMatch(joined, /cookie/i);
});

test('GET /api/search failed request (400) is logged server-side and response unchanged', async () => {
  const { result, entries } = await captureLogs(async () => getJson('/api/search?type=movie'));
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { error: "Invalid or missing 'title'" });

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed);
  assert.equal(reqLog.parsed.method, 'GET');
  assert.equal(reqLog.parsed.path, '/api/search');
  assert.equal(reqLog.parsed.status, 400);
  assert.equal(typeof reqLog.parsed.durationMs, 'number');

  // No query param values logged (title missing but ensure we didn't dump URL/query)
  const joined = entries.map((e) => e.text).join('\n');
  assert.doesNotMatch(joined, /title=/);
});

test('GET /api/search: both sources return no valid result -> logs source=none and 404 response unchanged', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  stubFebboxFileList(async () => []); // any validated share would be unusable

  const { result, entries } = await captureLogs(async () => {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
        const p = new URL(u);
        if (p.pathname === '/rest/v1/movies') return jsonResponse([]);
        return jsonResponse([]);
      }
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
      if (u.includes('/api/v1/web')) {
        return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/NOVALID1' }] });
      }
      return realFetch(url, opts);
    };

    return await getJson('/api/search?type=movie&title=Nope&year=2099');
  });

  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { error: 'No valid FebBox share found for this title' });

  const searchLog = findLog(entries, 'search_result');
  assert.ok(searchLog && searchLog.parsed);
  assert.equal(searchLog.parsed.source, 'none');
  assert.equal(searchLog.parsed.supabaseAttempted, true);
  assert.equal(searchLog.parsed.supabaseStatus, 200);
  assert.equal(searchLog.parsed.fourgetAttempted, true);
  assert.equal(searchLog.parsed.fourgetFallbackUsed, true);
  assert.equal(searchLog.parsed.fourgetSelected, false);
  assert.equal(searchLog.parsed.resultCount, 0);

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed);
  assert.equal(reqLog.parsed.status, 404);
  assert.equal(reqLog.parsed.path, '/api/search');
});

test('FebBoxApi reads session cookie from process.env.FEBBOX_SESSION_COOKIE (raw token)', () => {
  process.env.FEBBOX_SESSION_COOKIE = 'raw-session-token-123';
  const api = new FebboxAPI();
  assert.equal(api.headers.cookie, 'ui=raw-session-token-123');
});

test('FebBoxApi accepts a complete "ui=" cookie string without duplicating the prefix', () => {
  process.env.FEBBOX_SESSION_COOKIE = 'ui=complete-cookie-string';
  const api = new FebboxAPI();
  assert.equal(api.headers.cookie, 'ui=complete-cookie-string');
});

test('FebBoxApi handles missing cookie gracefully (no auth header)', () => {
  delete process.env.FEBBOX_SESSION_COOKIE;
  const api = new FebboxAPI();
  assert.equal(api.headers.cookie, undefined);
});

test('FEBBOX_AUTH_CONFIGURED reflects env var presence', () => {
  delete process.env.FEBBOX_SESSION_COOKIE;
  // Re-evaluate the module-level flag by re-importing is not possible here;
  // instead verify the constructor behavior directly.
  const api = new FebboxAPI();
  assert.equal(api.headers.cookie, undefined);

  process.env.FEBBOX_SESSION_COOKIE = 'some-token';
  const api2 = new FebboxAPI();
  assert.equal(api2.headers.cookie, 'ui=some-token');
});

test('GET /api/febbox/links reports FebBox HTTP status separately from JSON login code', async () => {
  const originalCookie = febboxAPI.headers.cookie;
  febboxAPI.headers.cookie = 'ui=test-session-token';

  globalThis.fetch = async (url, opts) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) {
      return realFetch(url, opts);
    }
    if (target.startsWith('https://www.febbox.com/console/video_quality_list')) {
      assert.equal(opts.headers.cookie, 'ui=test-session-token');
      return new Response(JSON.stringify({ code: -1, msg: 'Please login' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`unexpected outbound request: ${target}`);
  };

  try {
    const result = await getJson('/api/febbox/links?shareKey=fNBTg8at&fid=19569253');
    assert.equal(result.status, 401);
    assert.match(result.body.error, /Upstream HTTP status: 200/);
    assert.match(result.body.error, /FebBox response code: -1/);
    assert.doesNotMatch(result.body.error, /Upstream HTTP status: 401/);
  } finally {
    febboxAPI.headers.cookie = originalCookie;
  }
});

test('FebBoxApi cookie is not exposed in health response or logs', async () => {
  process.env.FEBBOX_SESSION_COOKIE = 'secret-session-value-xyz';
  const { result, entries } = await captureLogs(async () => getJson('/api/health'));
  assert.equal(result.status, 200);

  const responseText = JSON.stringify(result.body);
  assert.doesNotMatch(responseText, /secret-session-value-xyz/);
  assert.doesNotMatch(responseText, /cookie/i);

  const joined = entries.map((e) => e.text).join('\n');
  assert.doesNotMatch(joined, /secret-session-value-xyz/);
  assert.doesNotMatch(joined, /cookie/i);
});

test('GET /api/search: Supabase HTTP error falls back to 4get (no 500)', async () => {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  let fourGetCalls = 0;
  stubFebboxFileList(async () => [{ fid: 1, is_dir: 0, file_name: 'ok.mkv' }]);

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('.supabase.co') || u.includes('/rest/v1/')) {
      return new Response('err', { status: 500 });
    }
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      fourGetCalls++;
      return jsonResponse({ status: 'ok', web: [{ url: 'https://www.febbox.com/share/FALLBACK1' }] });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=X&year=2000');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'FALLBACK1');
  assert.equal(fourGetCalls, 1);
});


// ---------------- Subtitles: multilingual discovery ----------------
test('normalizeLang accepts only Arabic, English, Polish and Spanish aliases', () => {
  assert.deepEqual(normalizeLang('ar'), { code: 'ar', name: 'Arabic' });
  assert.equal(normalizeLang('ara').code, 'ar');
  assert.equal(normalizeLang('English').code, 'en');
  assert.equal(normalizeLang('pl-PL').code, 'pl');
  assert.equal(normalizeLang('spa').code, 'es');
  assert.equal(normalizeLang('fr'), null);
  assert.equal(normalizeLang('zu'), null);
  assert.equal(normalizeLang('not a code'), null);
});

test('normalizeResult requires provider, language and allowed https URL', () => {
  const ok = normalizeResult({
    id: '1', provider: 'mysubs', lang: 'pl', languageName: 'Polish',
    name: 'Film.FR.srt', format: 'srt',
    directUrl: 'https://www.mysubs.org/s/1.vtt'
  });
  assert.ok(ok);
  assert.equal(ok.lang, 'pl');
  assert.equal(ok.format, 'vtt');
  assert.ok(ok.url.startsWith('/api/subtitles/file?url='));
  assert.equal(normalizeResult({ provider: 'mysubs', lang: 'pl', directUrl: 'http://evil.example/x.srt' }), null);
  assert.equal(normalizeResult({ provider: 'mysubs', lang: 'pl', directUrl: 'https://localhost/x.srt' }), null);
  assert.equal(normalizeResult({ provider: '', lang: 'pl', directUrl: 'https://www.mysubs.org/s/1.vtt' }), null);
});

test('languages derive only from valid results with counts', () => {
  const results = [
    normalizeResult({ id: 'a', provider: 'mysubs', lang: 'ar', directUrl: 'https://www.mysubs.org/s/a.srt' }),
    normalizeResult({ id: 'b', provider: 'subtitles-website', lang: 'pl', directUrl: 'https://subtitles.website/strapi/uploads/b.srt' }),
    normalizeResult({ id: 'c', provider: 'mysubs', lang: 'pl', directUrl: 'https://www.mysubs.org/s/c.srt' }),
    normalizeResult({ id: 'd', provider: 'subtitles-website', lang: 'fr', directUrl: 'https://subtitles.website/strapi/uploads/d.srt' })
  ].filter(Boolean);
  const langs = languagesFromResults(results, [{ code: 'en', name: 'English' }]);
  const byCode = Object.fromEntries(langs.map((l) => [l.code, l]));
  assert.equal(byCode.pl.count, 2);
  assert.equal(byCode.ar.count, 1);
  assert.equal(byCode.fr, undefined);
  assert.equal(byCode.en, undefined, 'server languages without results are excluded');
});

test('dedupe keeps different releases and languages', () => {
  const a = normalizeResult({ id: '1', provider: 'mysubs', lang: 'ar', name: 'A', directUrl: 'https://www.mysubs.org/s/a.srt' });
  const b = normalizeResult({ id: '2', provider: 'mysubs', lang: 'ar', name: 'B', directUrl: 'https://www.mysubs.org/s/b.srt' });
  const c = normalizeResult({ id: '3', provider: 'mysubs', lang: 'pl', name: 'A', directUrl: 'https://www.mysubs.org/s/a.srt' });
  assert.equal(dedupeResults([a, a, b, c]).length, 3);
});

test('episodeMatch matches exact season/episode only', () => {
  assert.equal(episodeMatch('Show.S02E05.720p.srt', 2, 5), true);
  assert.equal(episodeMatch('Show.2x05.srt', 2, 5), true);
  assert.equal(episodeMatch('Show.S02E06.720p.srt', 2, 5), false);
  assert.equal(episodeMatch('Show.S01E05.720p.srt', 2, 5), false);
});

test('parseFebboxCatalog extracts verified data-lang language catalog', () => {
  const langs = parseFebboxCatalog('<p class="lang" data-lang="ar">Arabic</p><p class="lang" data-lang="pl">Polish</p><p class="lang" data-lang="fr">French</p>');
  assert.deepEqual(langs.map((l) => l.code), ['ar', 'pl']);
});

test('SRT to VTT conversion and URL allowlist', () => {
  const vtt = srtToVtt('1\n00:00:01,000 --> 00:00:02,500\nHello\n');
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:01.000'));
  assert.equal(isAllowedSubtitleDownloadUrl('https://www.mysubs.org/s/1.srt') !== null, true);
  assert.equal(isAllowedSubtitleDownloadUrl('https://subtitles.website/strapi/uploads/x.vtt') !== null, true);
  assert.equal(isAllowedSubtitleDownloadUrl('http://www.mysubs.org/s/1.srt'), null);
  assert.equal(isAllowedSubtitleDownloadUrl('https://attacker.example/x.srt'), null);
});

test('searchSubtitles aggregates multilingual results and survives a failing provider', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 1, data: { html3: '<p data-lang="ar">Arabic</p><p data-lang="pl">Polish</p>' } }) };
    }
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [
        { id: 1, language: { code: 'ar', name: 'Arabic' }, file: { name: 'Film.ar.srt' }, urls: { vtt: 'https://www.mysubs.org/s/ar.vtt' } },
        { id: 2, language: { code: 'pl', name: 'Polish' }, file: { name: 'Film.pl.srt' }, urls: { vtt: 'https://www.mysubs.org/s/pl.vtt' } }
      ] }) };
    }
    if (u.hostname === 'subtitles.website') {
      // Simulate provider failure; must not block other providers.
      return { ok: false, status: 500, headers: { get: () => 'text/html' }, text: async () => 'boom' };
    }
    return real(url, opts);
  };
  const data = await searchSubtitles({ imdbId: 'tt0133093', type: 'movie', fid: 2611613, provider: 'auto' });
  globalThis.fetch = real;
  assert.ok(data.results.length >= 1);
  const codes = data.languages.map((l) => l.code);
  assert.ok(codes.includes('ar'));
  assert.ok(codes.includes('pl'));
  assert.ok(data.errors.some((e) => e.source === 'subtitles-website'));
  assert.ok(data.results.every((r) => r.url && r.lang && r.provider));
});

test('GET /api/subtitles/search returns results/languages/errors contract', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com') return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 1, data: { html3: '<p data-lang="ar">Arabic</p>' } }) };
    if (u.hostname === 'www.mysubs.org') return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 1, language: { code: 'ar', name: 'Arabic' }, file: { name: 'F.srt' }, urls: { vtt: 'https://www.mysubs.org/s/1.vtt' } }] }) };
    if (u.hostname === 'subtitles.website') return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    return real(url, opts);
  };
  const { status, body } = await getJson('/api/subtitles/search?imdb=tt0133093&type=movie&fid=2611613');
  globalThis.fetch = real;
  assert.equal(status, 200);
  assert.ok(Array.isArray(body.results));
  assert.ok(Array.isArray(body.languages));
  assert.ok(Array.isArray(body.errors));
  assert.ok(body.subtitle && body.subtitle.lang === 'ar');
  assert.equal(body.languages[0].code, 'ar');
});

test('removed keyed providers and their download hosts are not used', async () => {
  const real = globalThis.fetch;
  const calledHosts = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    calledHosts.push(u.hostname);
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 1, language: { code: 'en', name: 'English' }, file: { name: 'Film.en.srt' }, urls: { vtt: 'https://www.mysubs.org/s/en.vtt' } }] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 2, language: { code: 'pl', name: 'Polish' }, release: 'Film.PL', download_url: '/uploads/pl.vtt' }] }) };
    }
    if (u.hostname === 'www.febbox.com') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 1, data: { html3: '' } }) };
    }
    throw new Error('unexpected provider host: ' + u.hostname);
  };
  try {
    for (const [i, removed] of ['subdl', 'wyzie', 'opensubtitles'].entries()) {
      const data = await searchSubtitles({ imdbId: `tt710000${i}`, type: 'movie', provider: removed });
      assert.ok(data.results.length > 0);
      const providers = new Set(data.results.map((r) => r.provider));
      assert.deepEqual([...providers].sort(), ['mysubs', 'subtitles-website']);
      const langs = Object.fromEntries(data.languages.map((l) => [l.code, l.count]));
      assert.deepEqual(langs, { en: 1, pl: 1 });
      assert.equal(data.errors.length, 0);
    }
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(calledHosts.every((h) => h === 'www.mysubs.org' || h === 'subtitles.website' || h === 'www.febbox.com'));
  for (const host of ['dl.subdl.com', 'api.subdl.com', 'sub.wyzie.ru', 'api.opensubtitles.com', 's4.opensubtitles.com', 'vip-api.opensubtitles.com']) {
    assert.equal(isAllowedSubtitleDownloadUrl(`https://${host}/x.srt`), null);
    assert.equal(normalizeResult({ provider: 'mysubs', lang: 'en', directUrl: `https://${host}/x.srt` }), null);
  }
  // Removed provider names must not reach the request log.
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return real(url, opts);
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 3, language: { code: 'ar', name: 'Arabic' }, file: { name: 'F.srt' }, urls: { vtt: 'https://www.mysubs.org/s/3.vtt' } }] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' };
  };
  try {
    const { status, body } = await getJson('/api/subtitles/search?imdb=tt7100009&type=movie&provider=subdl');
    assert.equal(status, 200);
    assert.ok(body.results.every((r) => r.provider === 'mysubs' || r.provider === 'subtitles-website'));
    assert.ok(!JSON.stringify(body).includes('subdl'));
    const searchLog = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => e && e.event === 'subtitles_search');
    assert.ok(searchLog);
    assert.equal(searchLog.provider, 'auto');
  } finally {
    globalThis.fetch = real;
    console.log = origLog;
  }
});

test('both working providers merge multilingual results with exact language counts', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [
        { id: 1, language: { code: 'en', name: 'English' }, file: { name: 'Film.en.srt' }, urls: { vtt: 'https://www.mysubs.org/s/en.vtt' } },
        { id: 2, language: { code: 'ar', name: 'Arabic' }, file: { name: 'Film.ar.srt' }, urls: { vtt: 'https://www.mysubs.org/s/ar.vtt' } }
      ] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [
        { id: 3, language: { code: 'es', name: 'Spanish' }, release: 'Film.ES.one', download_url: '/uploads/es1.srt' },
        { id: 4, language: { code: 'es', name: 'Spanish' }, release: 'Film.ES.two', download_url: '/uploads/es2.vtt' },
        { id: 5, language: { code: 'pl', name: 'Polish' }, release: 'Film.PL', download_url: '/uploads/pl.vtt' }
      ] }) };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
  };
  try {
    const data = await searchSubtitles({ imdbId: 'tt7200001', type: 'movie', provider: 'auto' });
    assert.equal(data.results.length, 5);
    assert.equal(data.errors.length, 0);
    const langs = Object.fromEntries(data.languages.map((l) => [l.code, l.count]));
    assert.deepEqual(langs, { en: 1, ar: 1, es: 2, pl: 1 });
    assert.equal(data.languages.reduce((sum, l) => sum + l.count, 0), data.results.length);
    assert.deepEqual(new Set(data.results.map((r) => r.provider)), new Set(['mysubs', 'subtitles-website']));
  } finally {
    globalThis.fetch = real;
  }
});

test('a title-specific provider 404 does not drop the other working provider', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.mysubs.org') {
      return { ok: false, status: 404, headers: { get: () => 'application/json' }, text: async () => '{"error":"not found"}' };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [
        { id: 9, language: { code: 'pl', name: 'Polish' }, release: 'Film.PL', download_url: '/uploads/pl.vtt' }
      ] }) };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' };
  };
  try {
    const data = await searchSubtitles({ imdbId: 'tt7200002', type: 'movie', provider: 'auto' });
    assert.equal(data.results.length, 1);
    assert.equal(data.results[0].provider, 'subtitles-website');
    assert.equal(data.results[0].lang, 'pl');
    assert.ok(data.errors.some((e) => e.source === 'mysubs' && e.message.includes('404')));
    assert.ok(!JSON.stringify(data.errors).match(/subdl|wyzie|opensubtitles/i));
  } finally {
    globalThis.fetch = real;
  }
});

test('FebBox provider parses real SRT URLs and returns them before external providers (Matrix fixture)', async () => {
  const { __clearSubtitleCachesForTests } = await import('../src/SubtitlesAPI.js');
  __clearSubtitleCachesForTests();
  const { configureSubtitleService, searchSubtitles } = await import('../src/SubtitlesAPI.js');
  let febboxPlayerCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com' && u.pathname === '/file/player') {
      febboxPlayerCalls++;
      const html = `<!doctype html><html><body><ul>
        <li data-sid="1684571" data-lang="ar" data-language="Arabic" data-url="https://images.febbox.com/subtilte/tt0133093.ar.srt">Arabic</li>
        <li data-sid="1684572" data-lang="en" data-language="English" data-url="https://images.febbox.com/subtilte/tt0133093.en.srt">English</li>
        <li data-sid="1684573" data-lang="pl" data-language="Polish" data-url="https://images.febbox.com/subtilte/tt0133093.pl.srt">Polish</li>
        <li data-sid="1684574" data-lang="es" data-language="Spanish" data-url="https://images.febbox.com/subtilte/tt0133093.es.srt">Spanish</li>
        <li data-sid="1684575" data-lang="fr" data-language="French" data-url="https://images.febbox.com/subtilte/tt0133093.fr.srt">French</li>
      </ul></body></html>`;
      return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => html };
    }
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 1, language: 'en', release: 'MySubs EN', file: { name: 'MySubs EN.srt' }, urls: { srt: 'https://www.mysubs.org/s/1.srt' } }] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    }
    throw new Error('unexpected ' + u.href);
  };
  configureSubtitleService({ febboxCookie: 'testcookie', fetchImpl });
  try {
    const data = await searchSubtitles({ imdbId: 'tt0133093', type: 'movie', fid: 48906043, shareKey: 'rSCLxEpz', provider: 'auto' });
    assert.ok(Array.isArray(data.results));
    assert.equal(data.results[0].provider, 'febbox');
    assert.ok(data.results.some(r => r.provider === 'febbox' && r.lang === 'ar'));
    assert.ok(data.results.some(r => r.provider === 'febbox' && r.lang === 'pl'));
    assert.ok(data.results.some(r => r.provider === 'febbox' && r.lang === 'es'));
    assert.ok(!data.results.some(r => r.lang === 'fr'), 'unsupported languages are filtered');
    assert.ok(data.results.some(r => r.provider === 'mysubs'));
    const firstNonFeb = data.results.findIndex(r => r.provider !== 'febbox');
    const lastFeb = data.results.map((r,i)=>r.provider==='febbox'?i:-1).filter(i=>i>=0).pop();
    assert.ok(firstNonFeb === -1 || lastFeb < firstNonFeb);
    assert.ok(data.results.filter(r=>r.provider==='febbox').every(r => String(r.url).startsWith('/api/subtitles/file?provider=febbox')));
    assert.equal(febboxPlayerCalls, 1);
  } finally {
    configureSubtitleService({});
  }
});

test('FebBox placeholder URLs/templates are rejected and external fallback still works (Friends S01E04 fixture)', async () => {
  const { __clearSubtitleCachesForTests } = await import('../src/SubtitlesAPI.js');
  __clearSubtitleCachesForTests();
  const { configureSubtitleService, searchSubtitles } = await import('../src/SubtitlesAPI.js');
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com' && u.pathname === '/file/player') {
      const html = `<!doctype html><html><body><ul>
        <li data-sid="100" data-lang="en" data-language="English" data-url="'+srt_info.url+'">English</li>
        <li data-sid="101" data-lang="ar" data-language="Arabic" data-url="">Arabic</li>
      </ul></body></html>`;
      return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => html };
    }
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 77, language: 'en', release: 'Friends EN', file: { name: 'Friends.S01E04.en.srt' }, urls: { srt: 'https://www.mysubs.org/s/friends.srt' } }] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    }
    throw new Error('unexpected ' + u.href);
  };
  configureSubtitleService({ febboxCookie: 'testcookie', fetchImpl });
  try {
    const data = await searchSubtitles({ imdbId: 'tt0583521', type: 'series', season: 1, episode: 4, fid: 35762823, shareKey: 'E1k7dQHM', provider: 'auto' });
    assert.ok(!data.results.some(r => r.provider === 'febbox'));
    assert.ok(data.results.some(r => r.provider === 'mysubs'));
  } finally {
    configureSubtitleService({});
  }
});

test('FebBox sid fallback uses subtitle_download and converts SRT to VTT; caches content', async () => {
  const { __clearSubtitleCachesForTests } = await import('../src/SubtitlesAPI.js');
  __clearSubtitleCachesForTests();
  const { configureSubtitleService, searchSubtitles, fetchSubtitleFile } = await import('../src/SubtitlesAPI.js');
  let downloadCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com' && u.pathname === '/file/player') {
      const html = `<ul><li data-sid="555" data-lang="en" data-language="English" data-url="">English</li></ul>`;
      return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => html };
    }
    if (u.hostname === 'www.febbox.com' && u.pathname === '/console/subtitle_download') {
      downloadCalls++;
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: 1, data: { content: "1\n00:00:01,000 --> 00:00:02,000\nHello\n" } }) };
    }
    if (u.hostname === 'www.mysubs.org' || u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    }
    throw new Error('unexpected ' + u.href);
  };
  configureSubtitleService({ febboxCookie: 'testcookie', fetchImpl });
  try {
    const data = await searchSubtitles({ imdbId: 'tt0133093', type: 'movie', fid: 48906043, shareKey: 'rSCLxEpz', provider: 'auto' });
    const fb = data.results.find(r => r.provider === 'febbox');
    assert.ok(fb);
    const out1 = await fetchSubtitleFile({ provider: 'febbox', fid: fb.fid, sid: fb.sid, shareKey: 'rSCLxEpz' });
    assert.ok(out1.vtt.startsWith('WEBVTT'));
    assert.ok(out1.vtt.includes('00:00:01.000 --> 00:00:02.000'));
    const out2 = await fetchSubtitleFile({ provider: 'febbox', fid: fb.fid, sid: fb.sid, shareKey: 'rSCLxEpz' });
    assert.ok(out2.vtt.includes('Hello'));
    assert.equal(downloadCalls, 1); // cached
  } finally {
    configureSubtitleService({});
  }
});

test('FebBox auth failure falls back to external providers and is not cached as empty success', async () => {
  const { __clearSubtitleCachesForTests } = await import('../src/SubtitlesAPI.js');
  __clearSubtitleCachesForTests();
  const { configureSubtitleService, searchSubtitles } = await import('../src/SubtitlesAPI.js');
  let playerCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com' && u.pathname === '/file/player') {
      playerCalls++;
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ code: -1, msg: 'Please login', login_required: 1 }) };
    }
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [{ id: 2, language: 'en', release: 'Fallback', file: { name: 'Fallback.srt' }, urls: { srt: 'https://www.mysubs.org/s/fallback.srt' } }] }) };
    }
    if (u.hostname === 'subtitles.website') {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ data: [] }) };
    }
    throw new Error('unexpected ' + u.href);
  };
  configureSubtitleService({ febboxCookie: 'bad', fetchImpl });
  try {
    const data = await searchSubtitles({ imdbId: 'tt0133093', type: 'movie', fid: 48906043, shareKey: 'rSCLxEpz', provider: 'auto' });
    assert.ok(data.results.some(r => r.provider === 'mysubs'));
    assert.ok(data.errors.some(e => e.source === 'febbox'));
    assert.ok(playerCalls >= 1);
  } finally {
    configureSubtitleService({});
  }
});
test('subtitle file proxy converts SRT to VTT and rejects removed hosts', async () => {
  const real = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return real(url, opts);
    fetchCalls++;
    if (u.hostname === 'www.mysubs.org') {
      return { ok: true, status: 200, headers: { get: (h) => h.toLowerCase() === 'content-type' ? 'application/x-subrip' : '' }, text: async () => '1\r\n00:00:01,000 --> 00:00:02,500\r\nHello <i>world</i>\r\n' };
    }
    throw new Error('unexpected download host: ' + u.hostname);
  };
  try {
    const res = await fetch(base + '/api/subtitles/file?url=' + encodeURIComponent('https://www.mysubs.org/s/test.srt'));
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/vtt; charset=utf-8');
    assert.match(res.headers.get('cache-control') || '', /max-age=86400/);
    assert.ok(body.startsWith('WEBVTT'));
    assert.ok(body.includes('00:00:01.000 --> 00:00:02.500'));
    assert.ok(body.includes('Hello <i>world</i>'));
    assert.ok(!body.includes('00:00:01,000'));
    assert.equal(fetchCalls, 1);

    for (const host of ['dl.subdl.com', 'sub.wyzie.ru', 'api.opensubtitles.com']) {
      const bad = await fetch(base + '/api/subtitles/file?url=' + encodeURIComponent(`https://${host}/x.srt`));
      assert.equal(bad.status, 400);
      const json = await bad.json();
      assert.equal(json.error, 'Invalid subtitle URL');
    }
    assert.equal(fetchCalls, 1, 'rejected URLs must not trigger an outbound fetch');
  } finally {
    globalThis.fetch = real;
  }
});


test('GET /api/search: Breaking Bad TV results reject El Camino and select the series folder', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const calls = [];

  stubFebboxFileList(async (shareKey, parentId) => {
    calls.push(`${shareKey}:${parentId}`);
    if (shareKey === 'qg-BiSlE' && String(parentId) === '0') {
      return [{ fid: 900, is_dir: 0, file_name: 'El.Camino.2019.mkv' }];
    }
    if (shareKey === 'fNBTg8at' && String(parentId) === '0') {
      return [{ fid: 100, is_dir: 1, file_name: 'Season 1' }, { fid: 200, is_dir: 1, file_name: 'Season 2' }];
    }
    if (shareKey === 'fNBTg8at' && String(parentId) === '100') {
      return [{ fid: 101, is_dir: 0, file_name: 'Breaking.Bad.S01E01.mkv' }];
    }
    throw new Error(`unexpected share lookup ${shareKey}/${parentId}`);
  });

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      return jsonResponse({
        status: 'ok',
        web: [
          {
            title: 'El Camino: A Breaking Bad Movie (2019) Shared by ShowBox',
            description: 'El Camino movie',
            url: 'https://www.febbox.com/share/qg-BiSlE'
          },
          {
            title: 'Breaking Bad Shared by ShowBox - FebBox',
            description: 'Breaking Bad. 82 files. season 1. season 2. Folder.',
            url: 'https://www.febbox.com/share/fNBTg8at'
          }
        ]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=tv&title=Breaking%20Bad&year=2008');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'fNBTg8at');
  assert.ok(!calls.some((call) => call.startsWith('qg-BiSlE:')));
});

test('GET /api/search: retries without year when the year-qualified search has no results', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const queries = [];

  stubFebboxFileList(async () => [{ fid: 55, is_dir: 0, file_name: 'Movie.2000.mkv' }]);

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return realFetch(url, opts);
    if (u.includes('/api/v1/web')) {
      const query = new URL(u).searchParams.get('s') || '';
      queries.push(query);
      if (query.includes('"2000"')) return jsonResponse({ status: 'ok', web: [] });
      return jsonResponse({
        status: 'ok',
        web: [{
          title: 'Sample Movie Shared by ShowBox',
          description: 'Movie folder',
          url: 'https://www.febbox.com/share/FALLBACKYEAR'
        }]
      });
    }
    return realFetch(url, opts);
  };

  const res = await getJson('/api/search?type=movie&title=Sample%20Movie&year=2000');
  assert.equal(res.status, 200);
  assert.equal(res.body.list[0].id, 'FALLBACKYEAR');
  assert.equal(queries.length, 2);
  assert.ok(queries[0].includes('"2000"'));
  assert.ok(!queries[1].includes('"2000"'));
});


test('FebBox auth cookie survives redirects between official FebBox and FebCloud domains only', async () => {
  const api = new FebboxAPI();
  api.headers.cookie = 'ui=test-session';
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(String(url));
    calls.push({ host: target.hostname, cookie: options.headers && options.headers.cookie, redirect: options.redirect });
    if (target.hostname === 'www.febbox.com') {
      return new Response(null, { status: 302, headers: { location: 'https://www.febcloud.com/console/video_quality_list?fid=123' } });
    }
    return new Response(JSON.stringify({ code: 1, html: '<div></div>' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const data = await api._fetchJson('https://www.febbox.com/console/video_quality_list?fid=123');
    assert.equal(data.code, 1);
    assert.deepEqual(calls.map((call) => call.host), ['www.febbox.com', 'www.febcloud.com']);
    assert.ok(calls.every((call) => call.cookie === 'ui=test-session'));
    assert.ok(calls.every((call) => call.redirect === 'manual'));
  } finally {
    globalThis.fetch = original;
  }
});

test('FebBox auth cookie is never forwarded to an untrusted redirect host', async () => {
  const api = new FebboxAPI();
  api.headers.cookie = 'ui=test-session';
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, {
    status: 302,
    headers: { location: 'https://attacker.example/steal' }
  });
  try {
    await assert.rejects(
      () => api._fetchJson('https://www.febbox.com/console/video_quality_list?fid=123'),
      /redirected outside the official FebBox\/FebCloud domains/
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('subtitle decoder handles UTF-16 BOM and Windows-1256 Arabic', () => {
  assert.equal(decodeSubtitleBuffer(Buffer.from([0xff, 0xfe, 0x41, 0x00])), 'A');
  const arabicWindows1256 = Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);
  assert.equal(decodeSubtitleBuffer(arabicWindows1256), 'مرحبا');
});

test('series episode matching rejects missing or wrong identifiers', () => {
  assert.equal(episodeMatch('Show.S01E04.1080p.mkv', 1, 4), true);
  assert.equal(episodeMatch('Show.S02E04.1080p.mkv', 1, 4), false);
  assert.equal(episodeMatch('Show.1080p.WEB-DL.mkv', 1, 4), false);
  assert.equal(episodeMatch('', 1, 4), false);
});

test('FebBox official FebCloud subtitle hosts are allowed only for subtitle files', () => {
  assert.ok(isAllowedFebboxSubtitleUrl('https://images.febcloud.com/subtitle/test.ar.srt'));
  assert.ok(isAllowedFebboxSubtitleUrl('https://static.febcloud.com/subtitle/test.en.vtt'));
  assert.equal(isAllowedFebboxSubtitleUrl('https://attacker.example/test.srt'), null);
});

test('FebBox subtitle discovery works with fid/shareKey even when IMDb is unavailable', async () => {
  const { __clearSubtitleCachesForTests, configureSubtitleService, searchSubtitles } = await import('../src/SubtitlesAPI.js');
  __clearSubtitleCachesForTests();

  let playerCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === 'www.febbox.com' && u.pathname === '/file/player') {
      playerCalls++;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        text: async () => '<ul><li data-sid="9001" data-lang="ar" data-language="Arabic" data-url="https://images.febbox.com/subtitle/movie.ar.srt">Arabic</li></ul>'
      };
    }
    throw new Error('Unexpected provider request without IMDb: ' + u.hostname);
  };

  configureSubtitleService({ febboxCookie: 'test-session', fetchImpl });
  try {
    const data = await searchSubtitles({
      type: 'movie',
      fid: 48906043,
      shareKey: 'rSCLxEpz',
      provider: 'auto'
    });

    assert.equal(playerCalls, 1);
    assert.ok(data.results.some((item) => item.provider === 'febbox' && item.lang === 'ar'));
    assert.equal(data.results[0].provider, 'febbox');
    assert.equal(data.errors.length, 0);
  } finally {
    configureSubtitleService({});
    __clearSubtitleCachesForTests();
  }
});
