import test from 'node:test';
import assert from 'node:assert/strict';
import { clearFebboxCookieCache, getFebboxAuthStatus, getFebboxSessionCookie } from '../src/febbox-auth.js';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ['SUPABASE_URL','SUPABASE_SECRET_KEY','SUPABASE_SERVICE_ROLE_KEY','FEBBOX_SESSION_COOKIE','FEBBOX_COOKIE_FILE']) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  clearFebboxCookieCache();
});

test('reads and normalizes the shared Supabase cookie before legacy environment fallback', async () => {
  process.env.SUPABASE_URL = 'https://central.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';
  process.env.FEBBOX_SESSION_COOKIE = 'legacy-cookie';
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /febbox_auth_settings/);
    assert.equal(options.headers.apikey, 'service-test');
    assert.equal(options.headers.authorization, 'Bearer service-test');
    return new Response(JSON.stringify([{ session_cookie: 'central-cookie' }]), { status: 200 });
  };
  assert.equal(await getFebboxSessionCookie(), 'ui=central-cookie');
  assert.deepEqual(await getFebboxAuthStatus(), { configured: true, source: 'supabase' });
});

test('uses legacy environment fallback when central database has no cookie', async () => {
  process.env.SUPABASE_URL = 'https://central.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';
  process.env.FEBBOX_SESSION_COOKIE = 'legacy-cookie';
  globalThis.fetch = async () => new Response('[]', { status: 200 });
  assert.equal(await getFebboxSessionCookie(), 'ui=legacy-cookie');
  assert.deepEqual(await getFebboxAuthStatus(), { configured: true, source: 'environment' });
});

test('reports missing auth without exposing any credential', async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.FEBBOX_SESSION_COOKIE;
  const status = await getFebboxAuthStatus();
  assert.deepEqual(status, { configured: false, source: 'none' });
});
