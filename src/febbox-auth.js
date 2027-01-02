import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const CACHE_TTL_MS = 15_000;
let cached = { value: '', source: 'none', expiresAt: 0 };

function env(name) {
  return String(process.env[name] || '').trim();
}

function normalizeCookie(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.startsWith('ui=') ? raw : `ui=${raw}`;
}

function supabaseConfig() {
  const url = env('SUPABASE_URL').replace(/\/$/, '');
  const key = env('SUPABASE_SECRET_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
  return { url, key };
}

async function readDatabaseCookie() {
  const { url, key } = supabaseConfig();
  if (!url || !key) return '';
  const headers = {
    apikey: key,
    accept: 'application/json',
    ...(key.startsWith('sb_secret_') ? {} : { authorization: `Bearer ${key}` })
  };
  const endpoint = `${url}/rest/v1/febbox_auth_settings?select=session_cookie&id=eq.1&limit=1`;
  const response = await fetch(endpoint, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`Central FebBox auth lookup failed (HTTP ${response.status})`);
  const rows = await response.json();
  return Array.isArray(rows) && rows[0] ? normalizeCookie(rows[0].session_cookie) : '';
}

async function readLocalCookie() {
  const path = env('FEBBOX_COOKIE_FILE') || resolve(process.cwd(), '.secrets', 'febbox-cookie.txt');
  try {
    return normalizeCookie(await readFile(path, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw new Error('Unable to read the local FebBox cookie file');
  }
}

/**
 * Resolve the current FebBox cookie in this order:
 * 1. Central Supabase row (shared by all services).
 * 2. Local-only cookie file (development fallback).
 * 3. Legacy FEBBOX_SESSION_COOKIE environment variable (migration fallback).
 *
 * Never log or expose the returned value.
 */
export async function getFebboxSessionCookie({ forceRefresh = false } = {}) {
  if (!forceRefresh && cached.expiresAt > Date.now()) return cached.value;

  let value = '';
  let source = 'none';
  try {
    value = await readDatabaseCookie();
    if (value) source = 'supabase';
  } catch {
    // Continue to local/legacy fallback so a temporary DB outage does not stop playback.
  }

  if (!value) {
    try {
      value = await readLocalCookie();
      if (value) source = 'file';
    } catch {
      // Continue to the legacy environment fallback.
    }
  }

  if (!value) {
    value = normalizeCookie(env('FEBBOX_SESSION_COOKIE'));
    if (value) source = 'environment';
  }

  cached = { value, source, expiresAt: Date.now() + CACHE_TTL_MS };
  return value;
}

export async function getFebboxAuthStatus() {
  const cookie = await getFebboxSessionCookie();
  return { configured: Boolean(cookie), source: cached.source };
}

export function clearFebboxCookieCache() {
  cached = { value: '', source: 'none', expiresAt: 0 };
}
