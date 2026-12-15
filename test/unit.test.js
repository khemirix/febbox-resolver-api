import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import app, { febboxAPI } from '../src/server.js';
import { buildSearchQuery, extractShareKey, findShareKey, search4getCandidates } from '../src/search.js';
import { clearValidationCache } from '../src/shareValidation.js';
import { buildSupabaseAuthHeaders, formatSupabaseHttpError, isSupabaseSecretApiKey, readSupabaseErrorDetails, searchSupabaseShares } from '../src/supabase.js';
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
  assert.deepEqual(body, { ok: true, febboxAuthConfigured: true });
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

  stubFebboxFileList(async (shareKey) => {
    if (shareKey === 'REALKEY') return [{ fid: 7, is_dir: 0, file_name: 'v.mp4' }];
    throw new Error('unexpected ' + shareKey);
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
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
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

  stubFebboxFileList(async () => [{ fid: 1, is_dir: 0, file_name: 'v.mkv' }]);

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
  assert.deepEqual(result.body, { ok: true, febboxAuthConfigured: true });

  const reqLog = findLog(entries, 'http_request');
  assert.ok(reqLog && reqLog.parsed);
  assert.equal(reqLog.parsed.method, 'GET');
  assert.equal(reqLog.parsed.path, '/api/health');
  assert.equal(reqLog.parsed.status, 200);
  assert.equal(typeof reqLog.parsed.requestId, 'string');
  assert.equal(typeof reqLog.parsed.durationMs, 'number');
  assert.equal(typeof reqLog.parsed.ts, 'string');

  const joined = entries.map((e) => e.text).join('\n');
  assert.doesNotMatch(joined, /Authorization/i);
  assert.doesNotMatch(joined, /SUPABASE_/);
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
