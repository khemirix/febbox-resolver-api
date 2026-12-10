import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import app from '../src/server.js';
import { buildSearchQuery, extractShareKey, findShareKey } from '../src/search.js';
import {
  isShareKey,
  normalizeTitle,
  normalizeYear,
  parseMediaType,
  parseNumericId
} from '../src/validation.js';

let server;
let base;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
});

async function getJson(path) {
  const response = await fetch(base + path);
  const body = await response.json();
  return { status: response.status, body };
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

async function withFakeSearch(body, fn) {
  const fake = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    return await fn(`http://127.0.0.1:${fake.address().port}`);
  } finally {
    fake.close();
  }
}

test('findShareKey uses web[0] and never falls back to web[1]', async () => {
  await withFakeSearch(
    {
      status: 'ok',
      web: [
        { url: 'https://evil.example/share/BADKEY' },
        { url: 'https://www.febbox.com/share/GOODKEY1' }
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
